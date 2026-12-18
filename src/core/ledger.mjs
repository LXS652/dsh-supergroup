/**
 * 工单账本：append-only 的 JSONL，用来跨重启回答一件事——
 * “上次退出时，哪些工单已经派出去、但还没结算”。
 * 只记录我们自己的动作与观察到的事实，不复制会话内容。
 *
 * 内存镜像只保留最近 LEDGER_MEMORY_LIMIT 条，避免长期运行把进程撑大；
 * 文件账本本身不封顶，需要完整/最近历史时按文件读。
 */
import { appendFile, mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const KINDS = new Set(['dispatch', 'settled', 'report', 'human', 'resolve', 'uncertain', 'adopt', 'wake-failed', 'wake-sent']);

/** 内存镜像的条数上限；超过后只留最近的记录（文件账本不受影响）。 */
export const LEDGER_MEMORY_LIMIT = 5000;

/** recentKind 从文件尾部倒着读的块大小：大账本不必整本读进内存。 */
const TAIL_CHUNK_BYTES = 64 * 1024;

/** 解析一行账本；空行、半截行、未知 kind 都返回 null。 */
function parseLedgerLine(line) {
    if (line.trim().length === 0) return null;
    try {
        const record = JSON.parse(line);
        if (record && typeof record.kind === 'string' && KINDS.has(record.kind)) return record;
    } catch {
        // 半截行（上次崩溃）直接跳过，不让它污染恢复。
    }
    return null;
}

function parseLedgerText(text) {
    const events = [];
    for (const line of text.split('\n')) {
        const record = parseLedgerLine(line);
        if (record !== null) events.push(record);
    }
    return events;
}

/**
 * 从文件尾部倒着读最近 limit 条指定 kind 的记录。
 * - 只读需要的块，大文件不整本加载；
 * - 按字节找 0x0a 再解码整行，不会把多字节字符从中间切断；
 * - 行跨块时用 carry 拼接，保证半截行不会漏也不会被当成坏行丢掉；
 * - 读到文件头时，第一行（前面没有换行符）单独收尾。
 */
async function readRecentKindFromFile(file, kind, limit) {
    let handle;
    try {
        handle = await open(file, 'r');
    } catch (error) {
        if (error && error.code === 'ENOENT') return [];
        throw error;
    }
    try {
        const { size } = await handle.stat();
        const found = [];
        let position = size;
        // carry：从后一块带过来的“缺少行首”的字节，下一轮接在新块后面。
        let carry = Buffer.alloc(0);
        while (position > 0 && found.length < limit) {
            const length = Math.min(TAIL_CHUNK_BYTES, position);
            position -= length;
            const chunk = Buffer.allocUnsafe(length);
            let filled = 0;
            while (filled < length) {
                const { bytesRead } = await handle.read(chunk, filled, length - filled, position + filled);
                if (bytesRead === 0) break;
                filled += bytesRead;
            }
            if (filled === 0) break;
            const data = filled === length ? chunk : chunk.subarray(0, filled);
            const combined = carry.length === 0 ? data : Buffer.concat([data, carry]);
            let end = combined.length;
            let newline = combined.lastIndexOf(0x0a, end - 1);
            while (newline !== -1 && found.length < limit) {
                const line = combined.subarray(newline + 1, end);
                const record = parseLedgerLine(line.toString('utf8'));
                if (record !== null && record.kind === kind) found.push(record);
                if (newline === 0) {
                    end = 0;
                    break;
                }
                end = newline;
                newline = combined.lastIndexOf(0x0a, end - 1);
            }
            carry = combined.subarray(0, end);
        }
        if (position === 0 && found.length < limit && carry.length > 0) {
            const record = parseLedgerLine(carry.toString('utf8'));
            if (record !== null && record.kind === kind) found.push(record);
        }
        // found 是“新→旧”，返回时恢复成写入顺序（最新在后）。
        return found.reverse();
    } finally {
        await handle.close();
    }
}

/** 极简账本：内存里也留一份（有上限），便于没有文件时做测试。 */
export class TaskLedger {
    #file;
    #memory = [];
    #queue = Promise.resolve();

    constructor({ file = null } = {}) {
        this.#file = file;
    }

    get persistent() {
        return this.#file !== null;
    }

    /** 读回全部记录；文件不存在视为空账本。没有文件时返回内存镜像（受条数上限约束）。 */
    async load() {
        if (this.#file === null) return [...this.#memory];
        let text;
        try {
            text = await readFile(this.#file, 'utf8');
        } catch (error) {
            if (error && error.code === 'ENOENT') return [];
            throw error;
        }
        return parseLedgerText(text);
    }

    /** 追加一条记录；写盘失败不阻塞主流程，但会被调用方看到。 */
    async append(event) {
        if (!event || !KINDS.has(event.kind)) throw new Error('LEDGER_INVALID_KIND');
        const record = { at: new Date().toISOString(), ...event };
        this.#memory.push(record);
        if (this.#memory.length > LEDGER_MEMORY_LIMIT) {
            this.#memory.splice(0, this.#memory.length - LEDGER_MEMORY_LIMIT);
        }
        // 串行化写盘：appendFile 并发时行序可能与动作顺序不一致，重放就会把
        // “结算”排在“派工”前面而被丢掉，所以这里必须排队。
        const task = this.#queue.then(async () => {
            if (this.#file === null) return record;
            await mkdir(dirname(this.#file), { recursive: true });
            await appendFile(this.#file, `${JSON.stringify(record)}\n`, 'utf8');
            return record;
        });
        this.#queue = task.catch(() => {});
        return task;
    }

    /**
     * 取最近 N 条指定 kind 的记录（按写入顺序，最新的在后）。
     * 唤醒失败不进工单重放，但必须能被状态面板看到；wake-sent 审计同理。
     * 有文件账本时从文件尾部倒着读，不把整本账读进内存；没有文件时读内存镜像。
     */
    async recentKind(kind, limit = 20) {
        if (typeof kind !== 'string' || kind.length === 0 || !KINDS.has(kind)) return [];
        const capped = Number.isSafeInteger(limit) && limit > 0 ? limit : 20;
        if (this.#file === null) {
            return this.#memory.filter(event => event.kind === kind).slice(-capped);
        }
        // 等排队中的写入落盘，避免刚 append 的记录在面板上“看不见”。
        await this.#queue;
        return readRecentKindFromFile(this.#file, kind, capped);
    }
}

/**
 * 把账本重放成工单表。
 * 关键点：退出时仍是 delivered 的工单不会凭空变成完成，
 * 也不会被当成“可以安全重发”——恢复阶段统一按 uncertain 处理。
 *
 * 重放与内存状态机保持同一套“谁能被结案”的规则：
 * - settled 只能结案 delivered / uncertain / 成员自报 completed 但尚未核实（provisional）的行；
 *   不得覆盖 needs_human、failed（成员上报失败、投递失败、人工判失败）或已 verified 的完成；
 * - uncertain 只能把还没结案的行降级，不能把已失败/已人工处理的行改回不确定；
 * - report 只落在还没结案的行上，不能改写终态；
 * - 投递失败（dispatch state:'failed'）重放后就是 failed，不会变成 delivered。
 */
export function rebuildTasks(events) {
    const tasks = new Map();
    for (const event of events) {
        if (event.kind === 'dispatch') {
            // 投递失败也记 dispatch，用 state:'failed' 区分；旧账本没有 state 字段，按 delivered 处理。
            const failed = event.state === 'failed';
            const task = {
                requestId: event.requestId,
                // 多整体之后，每个工单必须记住自己属于哪个整体，
                // 否则重启恢复时会把 A 整体的单算到 B 整体头上。
                groupId: event.groupId === undefined ? null : event.groupId,
                sessionId: event.sessionId,
                label: event.label === undefined ? event.sessionId : event.label,
                roleClass: event.roleClass === undefined ? 'assistant' : event.roleClass,
                text: typeof event.text === 'string' ? event.text : '',
                state: failed ? 'failed' : 'delivered',
                reason: null,
                turn: null,
                result: '',
                source: null,
                provisional: false,
                verified: false,
                reportKey: null,
                idempotent: event.idempotent === true
            };
            if (failed) {
                task.error = typeof event.error === 'string' ? event.error : 'delivery/unknown';
                task.errorMessage = typeof event.errorMessage === 'string' ? event.errorMessage : null;
            }
            tasks.set(event.requestId, task);
            continue;
        }
        const task = tasks.get(event.requestId);
        if (!task) continue;
        if (event.kind === 'adopt') {
            // 旧工单第一次被某个整体认领时写一条，之后重启都能直接归位。
            if (typeof event.groupId === 'string') task.groupId = event.groupId;
            continue;
        }
        if (event.kind === 'uncertain') {
            // 恢复阶段把 delivered 降级成 uncertain；回合被中止（turn-aborted）也落这种记录。
            // 已失败 / 等待人工 / 已核实的行不允许被降级记录改写。
            const downgradeable = task.state === 'delivered'
                || task.state === 'uncertain'
                || (task.state === 'completed' && task.provisional === true && task.verified !== true);
            if (!downgradeable) continue;
            task.state = 'uncertain';
            task.provisional = false;
            task.verified = false;
            task.reason = event.reason === undefined ? 'restart' : event.reason;
            if (Number.isSafeInteger(event.turn)) task.turn = event.turn;
            if (typeof event.result === 'string') task.result = event.result;
            if (typeof event.groupId === 'string') task.groupId = event.groupId;
            continue;
        }
        if (event.kind === 'report') {
            // 已核实结论不能被旧上报覆盖；正常顺序里 report 先于 settled，
            // 重放时会自然被后面的 settled 盖掉。blocked / failed 上报后的行是终态，
            // 也不能被后来的上报记录改写。
            if (task.verified === true) continue;
            if (task.state !== 'delivered' && task.state !== 'uncertain') continue;
            const status = event.status === 'blocked' ? 'needs_human' : (event.status === 'failed' ? 'failed' : 'completed');
            task.state = status;
            task.provisional = status === 'completed';
            task.verified = false;
            task.source = typeof event.source === 'string' ? event.source : 'member-report';
            task.result = typeof event.summary === 'string' ? event.summary : '';
            if (Number.isSafeInteger(event.turn)) task.turn = event.turn;
            task.reportKey = typeof event.reportKey === 'string' ? event.reportKey : null;
            task.reportDetail = event.detail === undefined ? null : event.detail;
            if (status === 'needs_human') task.reason = 'member_blocked';
            else if (status === 'failed') task.reason = 'member_failed';
            continue;
        }
        if (event.kind === 'settled') {
            // 只有还没结案的行能被 settled 结案：delivered / uncertain /
            // 成员自报 completed 但尚未核实（provisional）。needs_human、failed
            // （成员上报、投递失败、人工判失败）与已 verified 的 completed 一律不覆盖。
            const settleable = task.state === 'delivered'
                || task.state === 'uncertain'
                || (task.state === 'completed' && task.provisional === true && task.verified !== true);
            if (!settleable) continue;
            task.state = event.state === undefined ? 'completed' : event.state;
            task.turn = event.turn === undefined ? null : event.turn;
            task.result = typeof event.result === 'string' ? event.result : '';
            task.reason = event.reason === undefined ? null : event.reason;
            task.source = typeof event.source === 'string' ? event.source : null;
            task.provisional = false;
            task.verified = true;
            if (typeof event.priorReason === 'string') task.priorReason = event.priorReason;
            if (typeof event.settlementReason === 'string') task.settlementReason = event.settlementReason;
            if (typeof event.supersededBy === 'string') task.supersededBy = event.supersededBy;
            continue;
        }
        if (event.kind === 'human') {
            // 与内存状态机一致：只有还在等结果的 delivered 工单会被人类插话打断。
            if (task.state !== 'delivered') continue;
            task.state = 'needs_human';
            task.reason = 'human_interrupt';
            task.provisional = false;
            task.humanInterventions = task.humanInterventions === undefined ? [] : task.humanInterventions;
            if (event.evidence !== undefined) task.humanInterventions.push(event.evidence);
            continue;
        }
        if (event.kind === 'resolve') {
            // 人工裁决只对 needs_human / uncertain 生效；重复或迟到的 resolve 不得改写已定案的工单。
            if (task.state !== 'needs_human' && task.state !== 'uncertain') continue;
            task.state = event.state;
            task.reason = event.reason === undefined ? 'human' : event.reason;
            task.provisional = false;
            task.resolvedBy = 'human';
            task.resolvedAt = event.at;
        }
    }
    return tasks;
}
