/**
 * 成员 → 主会话的唤醒出口。
 *
 * 两条链路共用这里：
 * - report：成员上报后唤醒 lead，requestId 由工单决定；
 * - notify：成员无工单时主动通知，按「成员 + 整体 + 摘要」去重。
 *
 * 约束：
 * - 直接走 sessionController.prompt，不经过工具 guard；
 * - report 路径不 await，失败只记下来，绝不能让上报失败或变慢；
 * - notify 路径 await 一次有界 ack（默认 5 秒），超时只 abort 准入，不 steer；
 * - 每成员 60 秒 6 条，report 与 notify 共用同一个计数器。
 * - 确定性失败（无 controller / 同步抛错 / Promise 拒绝）退还本次频控额度；
 *   timeout 视为可能已排队（maybeQueued），不退还，计入当分钟额度。
 */
import { createHash } from 'node:crypto';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const MAX_SUMMARY_CHARS = 200;
const MAX_DETAIL_CHARS = 2000;
const REPORT_DEDUPE_WINDOW_MS = 60_000;
/** 已投递唤醒的去重表上限：只是防重入/近期重复，不需要无限记忆。 */
const DEFAULT_SENT_LIMIT = 1000;
const DEFAULT_SENT_TTL_MS = 24 * 60 * 60 * 1000;

/** 与上报路径相同的去控制字符处理，再折叠空白，避免换行/制表符破坏固定格式。 */
export function cleanWakeSummary(value) {
    return String(value === undefined || value === null ? '' : value)
        .replace(CONTROL_CHARS, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** 按 Unicode 码点截断，避免把代理对切成半个字符。 */
export function truncateWakeSummary(value, limit = MAX_SUMMARY_CHARS) {
    const text = cleanWakeSummary(value);
    const chars = [...text];
    return chars.length <= limit ? text : chars.slice(0, limit).join('');
}

export function buildWakeText({ label, taskRequestId, state, summary }) {
    const who = typeof label === 'string' && label.length > 0 ? label : '未命名成员';
    return `[成员上报] ${who} · ${taskRequestId} · ${state}：${truncateWakeSummary(summary)}（详情：调用 ms2_status）`;
}

/** notify 的固定模板；摘要永远是清洗后按码点截断的纯文本。 */
export function buildNotifyText({ label, groupName, summary }) {
    const who = typeof label === 'string' && label.length > 0 ? label : '未命名成员';
    const where = typeof groupName === 'string' && groupName.length > 0 ? groupName : '整体';
    return `[成员通知] ${who} · ${where}：${truncateWakeSummary(summary)}（详情：调用 ms2_status）`;
}

/**
 * 每成员 60 秒滑动窗口。内存态，重启归零（设计 §4.3）。
 * reserve 返回 {ok, retryAfterMs, remaining}；成功时额外带 release()，
 * 只移除本次预留的时间戳（不影响同一成员的其他记录），可重复调用但只生效一次。
 */
function createLimiter({ perMinute = 6, windowMs = 60_000, now = () => Date.now() } = {}) {
    const hits = new Map();
    let sequence = 0;
    return {
        reserve(sessionId) {
            const at = now();
            const list = (hits.get(sessionId) ?? []).filter(entry => at - entry.at < windowMs);
            if (list.length >= perMinute) {
                const retryAfterMs = Math.max(1, windowMs - (at - list[0].at));
                hits.set(sessionId, list);
                return { ok: false, retryAfterMs };
            }
            const id = ++sequence;
            list.push({ at, id });
            hits.set(sessionId, list);
            let released = false;
            return {
                ok: true,
                remaining: perMinute - list.length,
                release() {
                    if (released) return false;
                    released = true;
                    const current = hits.get(sessionId);
                    if (current === undefined) return false;
                    const next = current.filter(entry => entry.id !== id);
                    if (next.length === current.length) return false;
                    if (next.length === 0) hits.delete(sessionId);
                    else hits.set(sessionId, next);
                    return true;
                }
            };
        }
    };
}

/** 去掉 g- 前缀后取 8 位；短 id 原样，避免生成空段。 */
function groupPart(groupId) {
    const text = typeof groupId === 'string' ? groupId.replace(/^g-/, '') : '';
    return text.slice(0, 8) || 'unknown';
}

/**
 * notify 去重键：按唤醒文本实际展示的摘要（clean + 200 码点截断）计算，
 * 与 buildNotifyText 同源；前 200 码点相同、尾部不同视为同一通知。
 */
export function notifyDedupeKey(caller, groupId, summary) {
    const presented = truncateWakeSummary(summary);
    return createHash('sha256')
        .update(`${caller}\n${groupId}\n${presented}`, 'utf8')
        .digest('hex')
        .slice(0, 16);
}

/**
 * @param {object} options
 * @param {() => object | undefined | null} options.getController 每次唤醒时取 sessionController
 * @param {number} [options.maxErrors] 最多保留多少条唤醒错误
 * @param {(entry: object) => void | Promise<void>} [options.onFailure] 失败回调（写账本 / 内存 ring）
 * @param {(entry: object) => void | Promise<void>} [options.onSuccess] 成功投递回调（写 wake-sent 账本）
 * @param {{perMinute?: number, windowMs?: number, now?: () => number}} [options.limit] 频控注入
 * @param {number} [options.timeoutMs] 单次 ack 看门狗，默认 5000
 * @param {{setTimeout: Function, clearTimeout: Function}} [options.timers] 测试注入
 * @param {number} [options.sentLimit] 已投递去重表上限，默认 1000
 * @param {number} [options.sentTtlMs] 已投递去重表 TTL，默认 24h
 */
export function createWaker({
    getController,
    maxErrors = 20,
    onFailure = null,
    onSuccess = null,
    limit = {},
    timeoutMs = 5_000,
    timers = {},
    sentLimit = DEFAULT_SENT_LIMIT,
    sentTtlMs = DEFAULT_SENT_TTL_MS
} = {}) {
    if (typeof getController !== 'function') throw new Error('WAKER_GET_CONTROLLER_REQUIRED');
    const clock = typeof limit.now === 'function' ? limit.now : () => Date.now();
    const limiter = createLimiter({
        perMinute: Number.isSafeInteger(limit.perMinute) ? limit.perMinute : 6,
        windowMs: Number.isSafeInteger(limit.windowMs) ? limit.windowMs : 60_000,
        now: clock
    });
    const timerSet = typeof timers.setTimeout === 'function' ? timers.setTimeout : setTimeout;
    const timerClear = typeof timers.clearTimeout === 'function' ? timers.clearTimeout : clearTimeout;
    const sentCap = Number.isSafeInteger(sentLimit) && sentLimit > 0 ? sentLimit : DEFAULT_SENT_LIMIT;
    const sentTtl = Number.isFinite(sentTtlMs) && sentTtlMs > 0 ? sentTtlMs : DEFAULT_SENT_TTL_MS;
    // requestId -> 登记时间；Map 插入顺序即最近使用顺序，超上限淘汰最旧条目。
    const sent = new Map();
    const notifySeen = new Map();
    const errors = [];

    function sentActive(requestId) {
        const at = sent.get(requestId);
        if (at === undefined) return false;
        if (clock() - at >= sentTtl) {
            sent.delete(requestId);
            return false;
        }
        return true;
    }

    function rememberSent(requestId) {
        const at = clock();
        // 刷新最近使用顺序：同一 id 重新登记时移到队尾。
        sent.delete(requestId);
        sent.set(requestId, at);
        for (const [key, timestamp] of sent) {
            if (at - timestamp >= sentTtl) sent.delete(key);
        }
        while (sent.size > sentCap) {
            const oldest = sent.keys().next().value;
            if (oldest === undefined) break;
            sent.delete(oldest);
        }
    }

    function forgetSent(requestId) {
        sent.delete(requestId);
    }

    function recordFailure(entry) {
        errors.push(entry);
        if (errors.length > maxErrors) errors.splice(0, errors.length - maxErrors);
        if (typeof onFailure === 'function') {
            try {
                const pending = onFailure(entry);
                if (pending && typeof pending.catch === 'function') pending.catch(() => {});
            } catch {
                // 失败回调本身不能把调用方拖下水。
            }
        }
    }

    /** 成功回调与失败回调同口径：同步异常/异步拒绝都吞掉，不能影响投递主流程。 */
    function recordSuccess(entry) {
        if (typeof onSuccess !== 'function') return;
        try {
            const pending = onSuccess(entry);
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch {
            // 成功回调自己出错不能把投递判成失败。
        }
    }

    function failureOf(error) {
        const code = error && typeof error.code === 'string' && error.code.length > 0 ? error.code : 'WAKE_FAILED';
        return {
            code,
            message: truncateWakeSummary(error instanceof Error ? error.message : String(error), 300),
            maybeQueued: error && error.maybeQueued === true
        };
    }

    function emitFailure(meta, error, outcome, extra = {}) {
        const info = failureOf(error);
        recordFailure({
            at: new Date(clock()).toISOString(),
            groupId: typeof meta.groupId === 'string' ? meta.groupId : null,
            taskRequestId: typeof meta.taskRequestId === 'string' ? meta.taskRequestId : null,
            requestId: typeof meta.requestId === 'string' ? meta.requestId : null,
            memberSessionId: typeof meta.memberSessionId === 'string' ? meta.memberSessionId : null,
            outcome,
            code: info.code,
            message: info.message,
            summary: truncateWakeSummary(meta.summary),
            detail: meta.detail === undefined ? null : truncateWakeSummary(meta.detail, MAX_DETAIL_CHARS),
            maybeQueued: info.maybeQueued,
            ...extra
        });
    }

    function timeoutRace(abortController) {
        let timer = null;
        const promise = new Promise((resolve, reject) => {
            timer = timerSet(() => {
                try {
                    abortController.abort();
                } catch {
                    // abort 只影响准入，失败照常落账。
                }
                const error = new Error('WAKE_TIMEOUT');
                error.code = 'WAKE_TIMEOUT';
                error.maybeQueued = true;
                reject(error);
            }, timeoutMs);
            if (timer && typeof timer.unref === 'function') timer.unref();
            // 让 Promise.race 拿到同一个计时器；resolve 只用于清理。
            void resolve;
        });
        return {
            promise,
            clear() {
                if (timer !== null) timerClear(timer);
            }
        };
    }

    function isThenable(value) {
        return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
    }

    /**
     * 投递一次。成功/失败回调都只触发一次；同步返回与异步 resolve 走同一套语义。
     * @param {object} options
     * @param {(entry: object) => void} [options.onDelivered] 成功投递后触发一次
     * @param {() => void} [options.refund] 确定性失败时退还频控额度；timeout 不退还
     */
    function promptOnce({ request, meta, shouldAwait, onDelivered, refund }) {
        const controller = getController();
        if (!controller || typeof controller.prompt !== 'function') {
            const error = new Error('NO_SESSION_CONTROLLER');
            error.code = 'NO_SESSION_CONTROLLER';
            if (typeof refund === 'function') refund();
            emitFailure(meta, error, 'failed');
            return { ok: false, error };
        }
        const abortController = new AbortController();
        let pending;
        try {
            pending = controller.prompt(request, abortController.signal);
        } catch (error) {
            if (typeof refund === 'function') refund();
            emitFailure(meta, error, 'failed');
            return { ok: false, error };
        }
        // 同步返回：已经投递成功，无需定时器；此时也保证只回调一次。
        if (!isThenable(pending)) {
            if (typeof onDelivered === 'function') onDelivered();
            return { ok: true, sync: true, promise: Promise.resolve(pending) };
        }
        const race = timeoutRace(abortController);
        const settled = Promise.resolve(pending);
        const guarded = Promise.race([settled, race.promise]).then(
            value => {
                race.clear();
                return value;
            },
            error => {
                race.clear();
                throw error;
            }
        );
        // 只挂一次处理器：成功/失败各只触发一次。timeout（maybeQueued）不退还额度。
        const handled = guarded.then(
            value => {
                if (typeof onDelivered === 'function') onDelivered();
                return value;
            },
            error => {
                const outcome = error && error.code === 'WAKE_TIMEOUT' ? 'timeout' : 'failed';
                if (outcome === 'failed' && typeof refund === 'function') refund();
                emitFailure(meta, error, outcome);
                throw error;
            }
        );
        // report 路径不 await；挂一个空 catch 防止异步失败变成 unhandledRejection。
        handled.catch(() => {});
        void shouldAwait;
        return { ok: true, sync: false, promise: handled };
    }

    /**
     * report 唤醒：保持同步返回，prompt 的失败/超时只落失败记录，不影响上报。
     * status: sent | skipped-self | duplicate | rate-limited | error
     */
    function wake(payload) {
        if (payload === null || typeof payload !== 'object') return { status: 'error' };
        const leadSessionId = payload.leadSessionId;
        const reporterSessionId = payload.reporterSessionId;
        if (typeof leadSessionId !== 'string' || leadSessionId.length === 0) return { status: 'error' };
        if (leadSessionId === reporterSessionId) return { status: 'skipped-self' };
        if (typeof payload.taskRequestId !== 'string' || payload.taskRequestId.length === 0) return { status: 'error' };
        if (typeof payload.status !== 'string' || payload.status.length === 0) return { status: 'error' };

        const wakeRequestId = `ms-wake-${payload.taskRequestId}-${payload.status}`;
        if (sentActive(wakeRequestId)) return { status: 'duplicate', requestId: wakeRequestId };

        const reservation = limiter.reserve(reporterSessionId);
        if (!reservation.ok) {
            emitFailure({
                groupId: payload.groupId,
                taskRequestId: payload.taskRequestId,
                requestId: wakeRequestId,
                memberSessionId: reporterSessionId,
                summary: payload.summary
            }, Object.assign(new Error('WAKE_RATE_LIMITED'), { code: 'WAKE_RATE_LIMITED' }), 'rate-limited', {
                retryAfterMs: reservation.retryAfterMs
            });
            return {
                status: 'rate-limited',
                requestId: wakeRequestId,
                wakeCode: 'WAKE_RATE_LIMITED',
                retryAfterMs: reservation.retryAfterMs
            };
        }

        // 先登记再投递：同步重入（同一事件被两处监听）也不能重复 prompt。
        rememberSent(wakeRequestId);
        const text = buildWakeText({
            label: payload.label,
            taskRequestId: payload.taskRequestId,
            state: payload.state,
            summary: payload.summary
        });
        const successEntry = {
            groupId: typeof payload.groupId === 'string' ? payload.groupId : null,
            taskRequestId: payload.taskRequestId,
            requestId: wakeRequestId,
            memberSessionId: reporterSessionId,
            kind: 'report',
            outcome: 'sent',
            summary: truncateWakeSummary(payload.summary)
        };
        const request = {
            sessionId: leadSessionId,
            requestId: wakeRequestId,
            content: [{ type: 'text', text }],
            // DSH 0.3 的 SessionPromptRequest.mode 只有 'queue' | 'steer'；
            // 'queue' 即非打断的排队投递（旧版的 'followup' 已不存在）。
            mode: 'queue'
        };
        const result = promptOnce({
            request,
            shouldAwait: false,
            onDelivered: () => recordSuccess(successEntry),
            // 确定性失败退还额度并允许同一单稍后重试；timeout 保留登记（可能已排队）。
            refund: () => {
                reservation.release();
                forgetSent(wakeRequestId);
            },
            meta: {
                groupId: payload.groupId,
                taskRequestId: payload.taskRequestId,
                requestId: wakeRequestId,
                memberSessionId: reporterSessionId,
                summary: successEntry.summary
            }
        });
        if (!result.ok) return { status: 'error', requestId: wakeRequestId, wakeCode: result.error.code || 'WAKE_FAILED' };
        return { status: 'sent', requestId: wakeRequestId };
    }

    /**
     * notify：无工单通知。返回 wake: sent | duplicate | rate-limited | skipped-no-lead | error。
     * 失败不会抛给工具调用方，只写失败记录并回状态。
     */
    async function wakeNotify(payload) {
        const leadSessionId = payload && payload.leadSessionId;
        const reporterSessionId = payload && payload.reporterSessionId;
        const groupId = payload && payload.groupId;
        const summary = cleanWakeSummary(payload && payload.summary);
        const detail = payload && payload.detail !== undefined && payload.detail !== null
            ? truncateWakeSummary(payload.detail, MAX_DETAIL_CHARS)
            : null;
        const baseMeta = {
            groupId,
            taskRequestId: null,
            memberSessionId: reporterSessionId,
            summary,
            detail
        };
        if (leadSessionId === reporterSessionId) return { status: 'skipped-self' };
        if (typeof leadSessionId !== 'string' || leadSessionId.length === 0) {
            const requestId = null;
            emitFailure({ ...baseMeta, requestId }, Object.assign(new Error('WAKE_NO_LEAD'), { code: 'WAKE_NO_LEAD' }), 'no-lead');
            return { status: 'skipped-no-lead', wakeCode: 'WAKE_NO_LEAD', requestId };
        }

        // 去重键按实际展示的截断摘要计算（buildNotifyText 同样只看前 200 码点）。
        const dedupeKey = notifyDedupeKey(reporterSessionId, groupId, summary);
        const now = clock();
        const seen = notifySeen.get(dedupeKey);
        if (seen !== undefined && now - seen.at < REPORT_DEDUPE_WINDOW_MS) {
            return { status: 'duplicate', requestId: seen.requestId, dedupeKey };
        }

        const requestId = `ms-wake-notify-${groupPart(groupId)}-${dedupeKey.slice(0, 8)}-${Math.floor(now / 60_000)}`;
        const reservation = limiter.reserve(reporterSessionId);
        if (!reservation.ok) {
            emitFailure({ ...baseMeta, requestId }, Object.assign(new Error('WAKE_RATE_LIMITED'), { code: 'WAKE_RATE_LIMITED' }), 'rate-limited', {
                retryAfterMs: reservation.retryAfterMs
            });
            return {
                status: 'rate-limited',
                requestId,
                dedupeKey,
                wakeCode: 'WAKE_RATE_LIMITED',
                retryAfterMs: reservation.retryAfterMs
            };
        }

        const text = buildNotifyText({
            label: payload.label,
            groupName: payload.groupName,
            summary
        });
        const request = {
            sessionId: leadSessionId,
            requestId,
            content: [{ type: 'text', text }],
            // 同上：0.3 只有 'queue' | 'steer'，这里必须排队而不是打断。
            mode: 'queue'
        };
        const successEntry = {
            groupId: typeof groupId === 'string' ? groupId : null,
            taskRequestId: null,
            requestId,
            memberSessionId: reporterSessionId,
            kind: 'notify',
            outcome: 'sent',
            summary,
            detail
        };
        const result = promptOnce({
            request,
            shouldAwait: true,
            onDelivered: () => recordSuccess(successEntry),
            // 确定性失败退还额度；timeout 不退还（可能已排队，按设计计入当分钟额度）。
            refund: () => reservation.release(),
            meta: { ...baseMeta, requestId }
        });
        if (!result.ok) {
            return { status: 'error', requestId, dedupeKey, wakeCode: result.error.code || 'WAKE_FAILED' };
        }
        // 投递真正开始后才占住去重窗口；被限流/无 controller 的调用不占用，
        // 避免一次临时故障把同一摘要在 60 秒内永久判成 duplicate。
        const seenEntry = { at: now, requestId };
        notifySeen.set(dedupeKey, seenEntry);
        for (const [key, value] of notifySeen) {
            if (now - value.at >= REPORT_DEDUPE_WINDOW_MS) notifySeen.delete(key);
        }
        try {
            await result.promise;
            return { status: 'sent', requestId, dedupeKey };
        } catch (error) {
            const info = failureOf(error);
            // 确定性失败不占去重窗口，允许用同一摘要重试；timeout 可能已排队，保留去重。
            if (info.code !== 'WAKE_TIMEOUT' && notifySeen.get(dedupeKey) === seenEntry) notifySeen.delete(dedupeKey);
            return { status: 'error', requestId, dedupeKey, wakeCode: info.code };
        }
    }

    return {
        wake,
        wakeNotify,
        errors() {
            return errors.slice();
        },
        /** 只读调试钩子：当前已投递去重表里的条目数（用于确认有界）。 */
        sentCount() {
            return sent.size;
        }
    };
}
