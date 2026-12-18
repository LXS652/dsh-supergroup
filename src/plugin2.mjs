/**
 * dsh-supergroup · 多整体协作（v1.1.0）
 *
 * 一个「整体」= 一个主会话 + 若干执行会话，持久落盘、可增删会话、可跨重启。
 * 与上一版的区别：上一版全局只有一个主会话，这一版是多个整体并存，
 * 同一个会话可以在不同整体里担任不同角色。
 *
 * 协调方式仍是“按 sessionId 寻址”——不依赖原生 Team，也不要求执行会话装本插件。
 */
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
    appendFileSync,
    closeSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
    writeSync
} from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { Coordinator } from './core/coordinator.mjs';
import { GroupsStore } from './core/groups.mjs';
import { TaskLedger } from './core/ledger.mjs';
import { DeliveryChannel, ResultTracker } from './core/delivery.mjs';
import { checkToolAllowed, policiesFor } from './core/roles.mjs';
import { parseCommand, runCommand } from './core/commands.mjs';
import { cleanWakeSummary, createWaker, truncateWakeSummary } from './core/wake.mjs';

export const name = 'dsh-supergroup';
export const inject = ['tools', 'commands'];

const LEGACY_DATA_DIR = fileURLToPath(new URL('../data/', import.meta.url));
const LEGACY_FILES = ['groups.json', 'tasks.jsonl', 'registry.json'];

/** 解析数据根：显式 dataDir → DSH_HOME → ~/.dsh；必须是绝对路径。 */
function resolveDshHome(config) {
    const configured = config && typeof config.dataDir === 'string' ? config.dataDir.trim() : '';
    const configuredEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
    const base = configured !== '' ? configured : (configuredEnv !== '' ? configuredEnv : join(homedir(), '.dsh'));
    if (!isAbsolute(base)) throw new Error('DATA_DIR_NOT_ABSOLUTE');
    mkdirSync(base, { recursive: true });
    return base;
}

/**
 * 解析运行期路径。显式文件配置优先（测试与自定义安装），否则落到
 * <DSH_HOME>/supergroup/。所有目录在 apply 同步建立，失败直接报给调用方。
 */
function resolveDataPaths(config) {
    const cfg = config && typeof config === 'object' ? config : {};
    const explicitRegistry = typeof cfg.registryFile === 'string' ? cfg.registryFile : null;
    const explicitGroups = typeof cfg.groupsFile === 'string' ? cfg.groupsFile : null;
    const explicitLedger = typeof cfg.ledgerFile === 'string' ? cfg.ledgerFile : null;

    let dataDir;
    if (typeof cfg.dataDir === 'string' && cfg.dataDir.trim() !== '') {
        dataDir = resolveDshHome(cfg);
    } else if (explicitGroups !== null || explicitRegistry !== null || explicitLedger !== null) {
        dataDir = dirname(explicitGroups ?? explicitRegistry ?? explicitLedger);
        if (!isAbsolute(dataDir)) throw new Error('DATA_DIR_NOT_ABSOLUTE');
        mkdirSync(dataDir, { recursive: true });
    } else {
        dataDir = join(resolveDshHome(cfg), 'supergroup');
        mkdirSync(dataDir, { recursive: true });
    }

    const registryFile = explicitRegistry ?? join(dataDir, 'registry.json');
    const groupsFile = explicitGroups ?? (explicitRegistry !== null ? join(dirname(explicitRegistry), 'groups.json') : join(dataDir, 'groups.json'));
    const ledgerFile = explicitLedger ?? join(dataDir, 'tasks.jsonl');
    const eventLogFile = typeof cfg.eventsLogFile === 'string'
        ? cfg.eventsLogFile
        : join(dirname(ledgerFile), 'session-events.log');
    return {
        dataDir,
        registryFile,
        groupsFile,
        ledgerFile,
        eventLogFile,
        reportDir: join(dataDir, 'reports'),
        pluginLog: join(dataDir, 'plugin.log'),
        lockFile: join(dataDir, '.instance.lock'),
        migrationMarker: join(dataDir, '.migrated')
    };
}

/** 只追加一行 JSON；日志失败不得阻断插件。 */
function appendJsonLine(file, entry, onError) {
    try {
        appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (error) {
        if (typeof onError === 'function') onError(error);
    }
}

/**
 * 旧版数据在包目录 ../data/。按文件逐个补到新数据根，不用“目录存在”判断新旧；
 * 三个核心文件都到位才写 .migrated，session-events.log 不计入完整性。
 */
function migrateLegacyData(paths, log) {
    if (resolve(paths.dataDir) === resolve(LEGACY_DATA_DIR)) return;
    if (existsSync(paths.migrationMarker)) return;
    if (!existsSync(LEGACY_DATA_DIR)) return;
    let copied = 0;
    for (const name of LEGACY_FILES) {
        const source = join(LEGACY_DATA_DIR, name);
        const target = join(paths.dataDir, name);
        try {
            if (existsSync(source) && !existsSync(target)) {
                copyFileSync(source, target);
                copied += 1;
            }
        } catch (error) {
            log({ event: 'legacy-copy-error', file: name, error: error instanceof Error ? error.message : String(error) });
        }
    }
    const complete = LEGACY_FILES.every(name => existsSync(join(paths.dataDir, name)));
    if (!complete) return;
    try {
        writeFileSync(paths.migrationMarker, `${JSON.stringify({ at: new Date().toISOString(), source: LEGACY_DATA_DIR, copied }, null, 2)}\n`, 'utf8');
    } catch (error) {
        log({ event: 'migration-marker-error', error: error instanceof Error ? error.message : String(error) });
    }
    log({ event: 'legacy-migration', copied, complete });
}

/** 判断 pid 是否还活着；EPERM 说明进程存在但无权发信号，也按活着算。 */
function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error && error.code === 'EPERM';
    }
}

/**
 * 跨进程单实例锁：apply 一开始同步抢占，抢不到直接返回。
 * 锁文件只含 {pid,at}；死进程留下的锁会被回收，回收后继续抢。
 */
function acquireInstanceLock(lockFile) {
    const payload = `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`;
    let reclaimed = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            const fd = openSync(lockFile, 'wx');
            try {
                writeSync(fd, payload, null, 'utf8');
            } finally {
                closeSync(fd);
            }
            return { acquired: true, reclaimed };
        } catch (error) {
            if (error === null || error === undefined || error.code !== 'EEXIST') {
                return { acquired: false, error };
            }
        }
        let pid = null;
        try {
            const parsed = JSON.parse(readFileSync(lockFile, 'utf8'));
            pid = Number.isSafeInteger(parsed.pid) ? parsed.pid : null;
        } catch {
            pid = null;
        }
        if (pid !== null && isProcessAlive(pid)) return { acquired: false, pid };
        try {
            unlinkSync(lockFile);
            if (pid !== null) reclaimed = pid;
        } catch (error) {
            return { acquired: false, error };
        }
    }
    return { acquired: false, error: new Error('INSTANCE_LOCK_RETRY_FAILED') };
}

/** 只删自己持有的锁；别的进程接管后不能误删。 */
function releaseInstanceLock(lockFile) {
    try {
        const parsed = JSON.parse(readFileSync(lockFile, 'utf8'));
        if (parsed.pid === process.pid) unlinkSync(lockFile);
    } catch {
        // 锁已不存在或内容损坏：退出时忽略。
    }
}

/** 写一份人能读的 JSON 报告；失败不抛，报告不是主流程。 */
async function writeReport(directory, payload) {
    try {
        await mkdir(directory, { recursive: true });
        const file = join(directory, 'latest.json');
        await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        return file;
    } catch {
        // 报告失败不影响协调
        return null;
    }
}

/** 统一的工具返回形状：status 给策略层看，summary 给模型看，data 给复核用。 */
function reply(status, summary, data) {
    return { status, summary, data: data === null ? '' : JSON.stringify(data) };
}

function toolDefinition(toolName, description, hint) {
    return {
        name: toolName,
        description,
        parameters: {
            type: 'object',
            properties: { request: { type: 'string', description: hint } },
            required: ['request'],
            additionalProperties: false
        },
        output: {
            schema: {
                type: 'object',
                properties: { status: { type: 'string' }, summary: { type: 'string' }, data: { type: 'string' } },
                required: ['status', 'summary', 'data'],
                additionalProperties: false
            },
            render: (_args, value) => {
                const data = typeof value.data === 'string' ? value.data : '';
                const body = data === '' ? '' : `\n${data.length > 4000 ? `${data.slice(0, 4000)}…（已截断）` : data}`;
                return [{ type: 'text', text: `${value.status}: ${value.summary}${body}` }];
            }
        }
    };
}

/** 从 JSON 文本解析参数；空串直接报错，避免“缺参数”变成“没反应”。 */
function parseJson(raw, hint) {
    let payload;
    try {
        payload = JSON.parse(typeof raw === 'string' ? raw : '');
    } catch {
        throw new Error(`参数必须是 JSON：${hint}`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(`参数必须是 JSON 对象：${hint}`);
    return payload;
}

/** 当前主会话判定（dispatch 等跨会话通道只认当前 lead；无主恢复走 canManageGroup）。 */
export function isGroupLead(group, caller) {
    return group !== null && group !== undefined
        && typeof caller === 'string' && caller.length > 0
        && group.registry.isLead(caller);
}

/**
 * 查询会话是否存在：优先宿主 sessionQuery 语义读服务（DSH 0.3 的 listSessions()）。
 * - 'exists'：listSessions 里有这个会话（live 或 persisted 都算）；
 * - 'missing'：服务可用且列表里没有它；
 * - 'unknown'：服务缺失、调用失败或返回形状不可识别 —— 旧宿主/测试 mock 允许继续，不阻断管理动作。
 * 只读，不修改任何会话状态。
 */
export async function sessionExists(ctx, sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return 'missing';
    let query;
    try {
        query = ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
    } catch {
        query = undefined;
    }
    if ((query === undefined || query === null) && ctx && ctx.sessionQuery !== undefined) {
        query = ctx.sessionQuery;
    }
    if (!query || typeof query.listSessions !== 'function') return 'unknown';
    let records;
    try {
        records = await query.listSessions();
    } catch {
        return 'unknown';
    }
    const list = Array.isArray(records)
        ? records
        : (records && Array.isArray(records.sessions) ? records.sessions : null);
    if (list === null) return 'unknown';
    const found = list.some((record) => {
        if (record === null || typeof record !== 'object') return false;
        const id = record.header && typeof record.header.id === 'string'
            ? record.header.id
            : (typeof record.id === 'string' ? record.id : null);
        return id === sessionId;
    });
    return found ? 'exists' : 'missing';
}

export function apply(ctx, config) {
    let paths;
    try {
        paths = resolveDataPaths(config);
    } catch (error) {
        console.error(`dsh-supergroup: 数据目录解析失败：${error instanceof Error ? error.message : String(error)}`);
        return;
    }
    let logErrorReported = false;
    const log = (entry) => appendJsonLine(paths.pluginLog, entry, (error) => {
        if (logErrorReported) return;
        logErrorReported = true;
        console.error(`dsh-supergroup: plugin.log 写入失败：${error instanceof Error ? error.message : String(error)}`);
    });
    // 单实例锁必须在 apply 最开头、ready 启动之前同步拿到；抢不到就不注册工具。
    // 锁忙时仍注册一条最小 /ms2 命令：面板能读到 lock 字段并解释“本窗口未启用”，
    // 而不是一片空白；也不碰别人的 .instance.lock。
    const lock = acquireInstanceLock(paths.lockFile);
    if (!lock.acquired) {
        let lockInfo;
        if (lock.pid !== undefined && lock.pid !== null) {
            log({ event: 'lock-busy', pid: lock.pid });
            console.warn(`dsh-supergroup: lock busy pid=${lock.pid}`);
            lockInfo = {
                busy: true,
                pid: lock.pid,
                message: '另一个 DSH 宿主正在使用同一份 supergroup 数据；本窗口未启用工具与事件归集'
            };
        } else {
            log({ event: 'lock-error', error: lock.error instanceof Error ? lock.error.message : String(lock.error) });
            console.error(`dsh-supergroup: 单实例锁创建失败：${lock.error instanceof Error ? lock.error.message : String(lock.error)}`);
            lockInfo = {
                busy: true,
                pid: null,
                message: '单实例锁创建失败；本窗口未启用工具与事件归集'
            };
        }
        const lockCommands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined;
        if (lockCommands && typeof lockCommands.register === 'function') {
            try {
                lockCommands.register({
                    name: 'ms2',
                    description: '超级代理部署（本窗口未启用）：panel 只返回锁忙提示',
                    input: { hint: 'panel' },
                    async handler(invocation) {
                        const text = invocation && typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : '';
                        if (text === '' || text === 'panel') {
                            return { kind: 'success', text: JSON.stringify({ groups: [], wakeEvents: [], lock: lockInfo }) };
                        }
                        return { kind: 'error', text: `LOCK_BUSY: ${lockInfo.message}` };
                    }
                });
            } catch (error) {
                log({ event: 'lock-command-error', error: error instanceof Error ? error.message : String(error) });
            }
        }
        return;
    }
    if (lock.reclaimed !== null && lock.reclaimed !== undefined) log({ event: 'lock-reclaimed', stalePid: lock.reclaimed });
    if (typeof ctx.effect === 'function') {
        try {
            ctx.effect(() => () => releaseInstanceLock(paths.lockFile), 'dsh-supergroup-instance-lock');
        } catch (error) {
            log({ event: 'lock-dispose-register-error', error: error instanceof Error ? error.message : String(error) });
        }
    }
    // 启动首行：把实际解析出的数据根写进日志，现场排查不必猜路径。
    log({ event: 'startup', dataDir: paths.dataDir, pid: process.pid });
    migrateLegacyData(paths, log);

    const { groupsFile, ledgerFile, eventLogFile } = paths;
    // 旧 registry 回退与数据根同目录；测试显式 registryFile 时也按它走。
    const legacyFile = paths.registryFile;
    const DEFAULT_REPORT_DIR = paths.reportDir;
    const EVENT_LOG_LIMIT = 256 * 1024;
    // 启动期 sessionController 可能晚于插件装载；最多等 50×200ms（约 10s），
    // 测试可缩小次数/间隔，但上限仍被夹在 50 次、200ms，避免启动被无限拖住。
    const STARTUP_RECONCILE_ATTEMPTS = config && Number.isSafeInteger(config.startupReconcileAttempts)
        ? Math.min(Math.max(config.startupReconcileAttempts, 1), 50)
        : 50;
    const STARTUP_RECONCILE_INTERVAL_MS = config && Number.isSafeInteger(config.startupReconcileIntervalMs)
        ? Math.min(Math.max(config.startupReconcileIntervalMs, 1), 200)
        : 200;
    // 成员可用的 ms2_* 工具；必须精确匹配，防止 ms2_report_v2 这类前缀绕过。
    const MEMBER_WAKE_TOOLS = new Set(['ms2_report', 'ms2_notify']);
    // 热卸载后置 true：所有事件归集/日志写入都先看它，避免卸载后把被删的数据目录重建出来。
    let disposed = false;
    const eventLog = {
        file: eventLogFile,
        bytes: 0,
        truncated: false,
        error: null
    };

    /**
     * 到上限时只保留一代 .1：先删旧 .1，再把当前文件改名过去，当前文件从 0 继续写。
     * 轮转失败只把 eventLog 标成 truncated 并留错误，绝不让日志拖垮归集。
     */
    function rotateEventLog() {
        if (disposed) return false;
        const rotated = `${eventLog.file}.1`;
        try {
            mkdirSync(dirname(eventLog.file), { recursive: true });
            if (existsSync(rotated)) unlinkSync(rotated);
            if (existsSync(eventLog.file)) renameSync(eventLog.file, rotated);
            eventLog.bytes = 0;
            eventLog.truncated = false;
            eventLog.error = null;
            return true;
        } catch (error) {
            eventLog.error = error instanceof Error ? error.message : String(error);
            eventLog.truncated = true;
            return false;
        }
    }

    try {
        if (existsSync(eventLogFile)) eventLog.bytes = statSync(eventLogFile).size;
        // 上次进程可能正好停在上限；启动时先轮转，别让旧文件把诊断通道永久锁死。
        if (eventLog.bytes >= EVENT_LOG_LIMIT) rotateEventLog();
    } catch (error) {
        eventLog.error = error instanceof Error ? error.message : String(error);
    }

    /** 只追加紧凑的观测字段，永远不写消息正文；到上限轮转一代，不删旧行。 */
    function appendEventLog(entry) {
        if (disposed || eventLog.truncated) return;
        const line = `${JSON.stringify(entry)}\n`;
        try {
            mkdirSync(dirname(eventLog.file), { recursive: true });
            appendFileSync(eventLog.file, line, 'utf8');
            eventLog.bytes += Buffer.byteLength(line);
            if (eventLog.bytes >= EVENT_LOG_LIMIT) rotateEventLog();
        } catch (error) {
            // 日志写不进去不能拖垮归集；状态里留一次错误，避免每个事件都重试刷屏。
            eventLog.error = error instanceof Error ? error.message : String(error);
            eventLog.truncated = true;
        }
    }

    // DSH 0.3 起 cordis 不再暴露 ctx.root（访问会抛 cannot get property "root"
    // without inject）；tools 已在 inject 里声明，直接用当前 ctx 取即可。
    const safetyTools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools;

    const state = {
        dataDir: paths.dataDir,
        groups: null,
        coordinators: new Map(),
        channel: null,
        ledger: null,
        wakeErrors: [],
        wakeWriteErrors: [],
        error: null,
        recovery: [],
        observeStats: {
            eventsSeen: 0,
            lastAt: null,
            lastSessionId: null,
            lastType: null,
            lastReconcileError: null,
            lastReconcileReason: null,
            startupReconcile: {
                attempts: 0,
                waitedMs: 0,
                outcome: 'pending',
                settled: [],
                error: null
            }
        },
        eventLog
    };
    const tracker = new ResultTracker();
    // 上报唤醒只投给 lead；getController 延迟取，避免 ready 早期拿不到 sessionController。
    const waker = createWaker({
        getController() {
            const controller = ctx.get('sessionController');
            return controller && typeof controller.prompt === 'function' ? controller : null;
        },
        onFailure(entry) {
            // 已热卸载：在途唤醒的失败不再落账本（否则会重建被删掉的数据目录）。
            if (disposed) return;
            // 内存 ring 兜底：账本写失败或还没 ready 时，面板仍能看见。
            state.wakeErrors.push(entry);
            if (state.wakeErrors.length > 20) state.wakeErrors.splice(0, state.wakeErrors.length - 20);
            const ledger = state.ledger;
            if (ledger === null) return;
            ledger.append({ kind: 'wake-failed', ...entry }).catch(error => {
                state.wakeWriteErrors.push({
                    at: new Date().toISOString(),
                    message: error instanceof Error ? error.message : String(error),
                    requestId: entry.requestId
                });
                if (state.wakeWriteErrors.length > 20) state.wakeWriteErrors.splice(0, state.wakeWriteErrors.length - 20);
            });
        },
        onSuccess(entry) {
            // 已热卸载：在途唤醒即使成功也不再写 wake-sent，不能把数据目录重建出来。
            if (disposed) return;
            // 成功唤醒落账（wake-sent）：只记结构化字段，不写整段唤醒文本。
            // append 失败只留 writeErrors，不能反过来影响投递；面板的唤醒失败列表只看 wake-failed。
            const ledger = state.ledger;
            if (ledger === null) return;
            const record = {
                kind: 'wake-sent',
                wakeKind: entry.kind === 'notify' ? 'notify' : 'report',
                groupId: typeof entry.groupId === 'string' ? entry.groupId : null,
                requestId: typeof entry.requestId === 'string' ? entry.requestId : null,
                taskRequestId: typeof entry.taskRequestId === 'string' ? entry.taskRequestId : null,
                memberSessionId: typeof entry.memberSessionId === 'string' ? entry.memberSessionId : null,
                outcome: 'sent'
            };
            if (typeof entry.summary === 'string') record.summary = entry.summary;
            if (typeof entry.detail === 'string') record.detail = entry.detail;
            ledger.append(record).catch(error => {
                state.wakeWriteErrors.push({
                    at: new Date().toISOString(),
                    message: error instanceof Error ? error.message : String(error),
                    requestId: entry.requestId === undefined ? null : entry.requestId
                });
                if (state.wakeWriteErrors.length > 20) state.wakeWriteErrors.splice(0, state.wakeWriteErrors.length - 20);
            });
        }
    });
    state.waker = waker;
    const onReported = payload => waker.wake(payload);

    /** 延迟初始化：读盘、建协调器、跑一次恢复。工具执行时等它就绪。 */
    const ready = (async () => {
        try {
            state.groups = await GroupsStore.load(groupsFile, { legacyFile, migrationName: '迁移整体' });
            const channel = new DeliveryChannel({
                prompt: async (request, signal) => {
                    // 宿主启动早期 sessionController 可能还没注册好；等一会儿再判失败，
                    // 否则重启后立刻派工会误报 NO_SESSION_CONTROLLER。
                    let controller = ctx.get('sessionController');
                    for (let attempt = 0; attempt < 50; attempt += 1) {
                        if (controller && typeof controller.prompt === 'function') break;
                        await new Promise(resolve => setTimeout(resolve, 200));
                        if (signal !== undefined && signal !== null && signal.aborted) throw new Error('DELIVERY_ABORTED');
                        controller = ctx.get('sessionController');
                    }
                    if (!controller || typeof controller.prompt !== 'function') throw new Error('NO_SESSION_CONTROLLER');
                    return controller.prompt(request, signal);
                }
            });
            const ledger = new TaskLedger({ file: ledgerFile });
            state.ledger = ledger;
            state.channel = channel;
            // 配置里可以预置整体：只在同名整体不存在时创建，重启不会重复建。
            const bootstrapNotes = [];
            if (config && Array.isArray(config.bootstrapGroups)) {
                let created = 0;
                for (const seed of config.bootstrapGroups) {
                    if (seed === null || typeof seed !== 'object' || typeof seed.name !== 'string') continue;
                    if (state.groups.findByName(seed.name) !== undefined) continue;
                    try {
                        state.groups.create({ name: seed.name, lead: seed.lead, members: Array.isArray(seed.members) ? seed.members : [] });
                        created += 1;
                    } catch (error) {
                        // 预置失败不该拖垮插件：记在启动状态里，面板照样能打开。
                        bootstrapNotes.push({ phase: 'bootstrap-group', name: seed.name, error: error instanceof Error ? error.message : String(error) });
                    }
                }
                if (created > 0) await state.groups.save();
            }
            const recovered = [];
            for (const group of state.groups.list()) {
                const coordinator = new Coordinator({
                    registry: group.registry,
                    channel,
                    tracker,
                    ledger,
                    groupId: group.id,
                    onReported
                });
                state.coordinators.set(group.id, coordinator);
                // 只有从旧 registry 迁来的整体认领旧账本里没有 groupId 的工单；其它整体不抢。
                const plan = await coordinator.recover({ adoptNullGroup: group.migrated === true });
                for (const item of plan) recovered.push({ groupId: group.id, group: group.name, ...item });
            }
            state.recovery = [...bootstrapNotes, ...recovered];
            // 重启恢复完成后立刻对账一次：delivered 已被 recover 降级成 uncertain，
            // 若历史里已有完整 completed 证据，不必等外部调用 ms2_status 才收敛。
            await reconcileTasks(state.groups.list(), { startup: true });
            if (config && config.startupReport === true) {
                await writeReport(DEFAULT_REPORT_DIR, { phase: 'startup', startupRecovery: recovered, groups: groupsSnapshot() });
            }
        } catch (error) {
            state.error = error instanceof Error ? error.message : String(error);
        }
    })();

    /** 面板/工具共用的整体快照：带上成员可读的标签与任务计数。 */
    function groupsSnapshot(groups = state.groups === null ? [] : state.groups.list()) {
        const storeSaved = state.groups === null ? false : state.groups.saved;
        return groups.map(group => {
            const snapshot = group.registry.snapshot();
            const coordinator = state.coordinators.get(group.id);
            const tasks = coordinator === undefined ? [] : coordinator.tasks();
            return {
                id: group.id,
                name: group.name,
                lead: snapshot.lead,
                previousLead: group.previousLead ?? null,
                members: snapshot.members.map(member => ({ sessionId: member.sessionId, label: member.label, roleClass: member.roleClass })),
                tasks: tasks.length,
                inFlight: tasks.filter(task => task.state === 'delivered' || task.state === 'uncertain').length,
                provisional: tasks.filter(task => task.state === 'completed' && task.provisional === true).length,
                // saved 反映 groups.json 的真实持久化状态（不是组注册表自己的 snapshot.saved）。
                saved: storeSaved,
                fingerprint: snapshot.fingerprint,
                registrySaved: snapshot.saved
            };
        });
    }

    /**
     * 面板/状态用：在 groupsSnapshot 基础上补 leadStatus（exists/missing/unknown）与 leadMissing。
     * 只读、尽力而为：sessionQuery 不可用时状态是 'unknown'，不当作缺失，也不影响原有字段。
     */
    async function groupsSnapshotWithLead(groups = state.groups === null ? [] : state.groups.list()) {
        const snapshot = groupsSnapshot(groups);
        const statuses = await Promise.all(snapshot.map(async group => {
            const lead = typeof group.lead === 'string' ? group.lead : '';
            if (lead === '') return 'missing';
            return sessionExists(ctx, lead);
        }));
        return snapshot.map((group, index) => ({
            ...group,
            leadStatus: statuses[index],
            leadMissing: statuses[index] === 'missing'
        }));
    }

    /**
     * 唤醒失败面板数据：账本为主、内存 ring 兜底，按可见整体过滤后取最近 20 条。
     * 只读，不改变任何工单状态。
     */
    async function wakeEventsFor(visibleIds) {
        const merged = new Map();
        const add = item => {
            if (item === null || typeof item !== 'object') return;
            if (typeof item.groupId === 'string' && !visibleIds.has(item.groupId)) return;
            const key = `${item.at === undefined ? '' : item.at}|${item.requestId === undefined ? '' : item.requestId}|${item.code === undefined ? '' : item.code}|${item.outcome === undefined ? '' : item.outcome}`;
            if (!merged.has(key)) merged.set(key, item);
        };
        for (const item of state.wakeErrors) add(item);
        if (state.ledger !== null) {
            try {
                for (const item of await state.ledger.recentKind('wake-failed', 200)) add(item);
            } catch (error) {
                state.wakeWriteErrors.push({
                    at: new Date().toISOString(),
                    message: error instanceof Error ? error.message : String(error),
                    requestId: null
                });
                if (state.wakeWriteErrors.length > 20) state.wakeWriteErrors.splice(0, state.wakeWriteErrors.length - 20);
            }
        }
        return [...merged.values()]
            .sort((left, right) => String(right.at === undefined ? '' : right.at).localeCompare(String(left.at === undefined ? '' : left.at)))
            .slice(0, 20)
            .map(item => {
                const group = state.groups !== null && typeof item.groupId === 'string' ? state.groups.get(item.groupId) : undefined;
                const member = group !== undefined && typeof item.memberSessionId === 'string'
                    ? group.registry.get(item.memberSessionId)
                    : undefined;
                return {
                    at: item.at === undefined ? null : item.at,
                    groupId: item.groupId === undefined ? null : item.groupId,
                    groupName: group === undefined ? null : group.name,
                    memberSessionId: item.memberSessionId === undefined ? null : item.memberSessionId,
                    memberLabel: member === undefined ? (item.memberSessionId === undefined ? null : item.memberSessionId) : member.label,
                    outcome: item.outcome === undefined ? null : item.outcome,
                    code: item.code === undefined ? null : item.code,
                    message: item.message === undefined ? null : item.message,
                    summary: item.summary === undefined ? null : item.summary,
                    requestId: item.requestId === undefined ? null : item.requestId,
                    retryAfterMs: item.retryAfterMs === undefined ? null : item.retryAfterMs
                };
            });
    }

    /**
     * 成功唤醒回执（wake-sent）：只读，按可见整体过滤后取最近 20 条。
     * 与 wakeEventsFor 分开：「通知与唤醒失败」只展示失败，成功记录进 ms2_status.wakeSent。
     */
    async function wakeSentFor(visibleIds) {
        if (state.ledger === null) return [];
        try {
            const rows = await state.ledger.recentKind('wake-sent', 200);
            return rows
                .filter(item => item && typeof item === 'object' && (typeof item.groupId !== 'string' || visibleIds.has(item.groupId)))
                .slice(-20)
                .map(item => {
                    const group = state.groups !== null && typeof item.groupId === 'string' ? state.groups.get(item.groupId) : undefined;
                    return {
                        at: item.at === undefined ? null : item.at,
                        groupId: item.groupId === undefined ? null : item.groupId,
                        groupName: group === undefined ? null : group.name,
                        wakeKind: item.wakeKind === undefined ? null : item.wakeKind,
                        outcome: item.outcome === undefined ? null : item.outcome,
                        requestId: item.requestId === undefined ? null : item.requestId,
                        taskRequestId: item.taskRequestId === undefined ? null : item.taskRequestId,
                        memberSessionId: item.memberSessionId === undefined ? null : item.memberSessionId,
                        summary: item.summary === undefined ? null : item.summary
                    };
                });
        } catch (error) {
            state.wakeWriteErrors.push({
                at: new Date().toISOString(),
                message: error instanceof Error ? error.message : String(error),
                requestId: null
            });
            if (state.wakeWriteErrors.length > 20) state.wakeWriteErrors.splice(0, state.wakeWriteErrors.length - 20);
            return [];
        }
    }

    /** 调用者能看到的整体：自己当主会话的，或自己当成员的。 */
    function groupsFor(caller) {
        if (state.groups === null || typeof caller !== 'string') return [];
        return state.groups.list().filter(group => group.registry.isLead(caller) || group.registry.get(caller) !== undefined);
    }

    /**
     * 管理权限（rename / members / dissolve / lead / claim 的前置校验）：
     * - 当前主会话总是可以；
     * - 当前主会话为空，或被 sessionQuery 明确确认不存在时，上一任主会话可恢复管理；
     * - 其余会话一律拒绝，避免成员或路人接管仍有主的整体。
     * dispatch 等跨会话通道不走这里，只认当前主会话（resolveGroup）。
     */
    async function canManageGroup(group, caller) {
        if (group === null || group === undefined) return false;
        if (typeof caller !== 'string' || caller.length === 0) return false;
        if (isGroupLead(group, caller)) return true;
        if (typeof group.previousLead !== 'string' || group.previousLead !== caller) return false;
        const lead = group.registry.lead();
        if (typeof lead !== 'string' || lead.length === 0) return true;
        return (await sessionExists(ctx, lead)) === 'missing';
    }

    /** ms2_members 找整体：当前主会话，或当前主会话缺失时的上一任主会话（恢复通道）。 */
    async function resolveManagedGroup(caller, hint) {
        if (typeof caller !== 'string' || caller.length === 0) throw new Error('仅主会话可执行该操作');
        if (typeof hint === 'string' && hint.length > 0) {
            const found = state.groups.get(hint) ?? state.groups.findByName(hint);
            if (found === undefined) throw new Error('找不到这个整体');
            if (!(await canManageGroup(found, caller))) throw new Error('仅主会话可执行该操作');
            return found;
        }
        const managed = [];
        for (const group of state.groups.list()) {
            if (await canManageGroup(group, caller)) managed.push(group);
        }
        if (managed.length === 1) return managed[0];
        if (managed.length === 0) throw new Error('仅主会话可执行该操作');
        throw new Error('你管理多个整体，请用 group 指定');
    }

    /**
     * 换主时更新 previousLead：
     * - 正常换主：旧主进入 previousLead；
     * - 旧主已确认缺失、由上一任主会话主导恢复：把恢复者记入 previousLead，便于再次无主时恢复；
     * - 自己认领 / 自己复位：旧主进入 previousLead（认领后 previousLead 合理更新）。
     */
    function assignPreviousLead(group, { oldLead, newLead, caller, oldStatus }) {
        if (typeof oldLead !== 'string' || oldLead.length === 0 || oldLead === newLead) return;
        if (oldStatus === 'missing' && typeof caller === 'string' && caller.length > 0 && caller !== newLead) {
            group.previousLead = caller;
            return;
        }
        group.previousLead = oldLead;
    }

    /**
     * 把整体主会话换成 targetLead（调用前已校验存在性与管理权限）。
     * 旧主记入 previousLead 并落盘；写盘失败时尽量回滚内存名单，避免界面与磁盘各说各话。
     */
    async function changeGroupLead(group, targetLead, caller) {
        const oldLead = group.registry.lead();
        const oldStatus = typeof oldLead === 'string' && oldLead.length > 0 ? await sessionExists(ctx, oldLead) : 'missing';
        const previousLead = group.previousLead;
        const previousMembers = group.registry.list().map(member => ({
            sessionId: member.sessionId,
            label: member.label,
            roleClass: member.roleClass,
            tools: [...member.tools]
        }));
        const audit = await runCommand(group.registry, `lead ${targetLead}`);
        if (!audit.ok) throw new Error(String(audit.reason));
        assignPreviousLead(group, { oldLead, newLead: targetLead, caller, oldStatus });
        try {
            await state.groups.save();
        } catch (error) {
            try {
                group.registry.setLead(oldLead);
                group.registry.replaceMembers(previousMembers);
            } catch {
                // 回滚失败不掩盖原始写盘错误。
            }
            group.previousLead = previousLead;
            throw error;
        }
        return group;
    }

    /**
     * 面板/命令层换主会话：当前主会话或（当前主会话缺失时的）上一任主会话可发起；
     * 目标会话必须存在（sessionQuery 可用时；状态未知则允许，保持旧宿主兼容）。
     */
    async function changeLeadByCommand(caller, groupId, targetLead) {
        if (state.groups === null) throw new Error('整体尚未加载');
        if (typeof caller !== 'string' || caller.length === 0) throw new Error('无法识别调用会话，不能换主会话');
        if (typeof groupId !== 'string' || groupId.length === 0) throw new Error('缺少 group');
        const group = state.groups.get(groupId) ?? state.groups.findByName(groupId);
        if (group === undefined) throw new Error('GROUP_NOT_FOUND: 找不到这个整体');
        if (!(await canManageGroup(group, caller))) {
            throw new Error('只有该整体主会话（或主会话缺失时的上一任主会话）能换主会话');
        }
        if (typeof targetLead !== 'string' || targetLead.trim().length === 0) {
            throw new Error('LEAD_SESSION_NOT_FOUND: 缺少目标主会话 sessionId');
        }
        const lead = targetLead.trim();
        if (lead === group.registry.lead()) return group;
        if ((await sessionExists(ctx, lead)) === 'missing') {
            throw new Error(`LEAD_SESSION_NOT_FOUND: 目标会话不存在，不能把主会话换成它：${lead}`);
        }
        return changeGroupLead(group, lead, caller);
    }

    /**
     * 认领无主整体：只有当前主会话为空，或 sessionQuery 明确报告当前主会话不存在时才允许。
     * 主会话仍存在或状态未知（无法证明无主）时拒绝，避免普通会话抢走仍有主的整体。
     */
    async function claimGroup(caller, groupId) {
        if (state.groups === null) throw new Error('整体尚未加载');
        if (typeof caller !== 'string' || caller.length === 0) throw new Error('无法识别调用会话，不能认领整体');
        if (typeof groupId !== 'string' || groupId.length === 0) throw new Error('缺少 group');
        const group = state.groups.get(groupId) ?? state.groups.findByName(groupId);
        if (group === undefined) throw new Error('GROUP_NOT_FOUND: 找不到这个整体');
        const currentLead = group.registry.lead();
        if (typeof currentLead === 'string' && currentLead.length > 0) {
            const status = await sessionExists(ctx, currentLead);
            if (status === 'exists') throw new Error(`GROUP_HAS_LEAD: 整体仍有主会话（${currentLead}），不能认领`);
            if (status === 'unknown') throw new Error(`GROUP_LEAD_STATUS_UNKNOWN: 无法确认主会话（${currentLead}）是否还存在，暂不能认领`);
        }
        if (currentLead === caller) return group;
        return changeGroupLead(group, caller, caller);
    }

    /**
     * 解散一个整体：只删登记并落盘，绝不碰会话、历史或任务账本。
     * 有在途工单（delivered/uncertain）时拒绝，让主会话先裁决或等对账收敛。
     */
    async function dissolveGroup(caller, groupId) {
        if (state.groups === null) throw new Error('整体尚未加载');
        if (typeof caller !== 'string' || caller === '') throw new Error('无法识别调用会话，不能解散整体');
        if (typeof groupId !== 'string' || groupId === '') throw new Error('用法：/ms2 dissolve <groupId>');
        const group = state.groups.get(groupId);
        if (group === undefined) throw new Error('GROUP_NOT_FOUND: 找不到这个整体');
        if (!(await canManageGroup(group, caller))) {
            throw new Error('只有该整体主会话（或主会话缺失时的上一任主会话）能解散自己的整体');
        }
        const coordinator = state.coordinators.get(group.id);
        const pending = coordinator === undefined
            ? []
            : coordinator.tasks().filter(task => task.state === 'delivered' || task.state === 'uncertain');
        const dispatching = coordinator === undefined || typeof coordinator.pendingDispatchIds !== 'function'
            ? []
            : coordinator.pendingDispatchIds();
        if (pending.length > 0 || dispatching.length > 0) {
            const ids = pending.map(task => task.requestId).concat(dispatching).join(', ');
            throw new Error(`GROUP_IN_FLIGHT: 还有在途工单（${ids}）；先用 ms2_resolve 或等对账收敛再解散`);
        }
        const removed = await state.groups.remove(group.id);
        state.coordinators.delete(group.id);
        return removed;
    }

    /**
     * 改名只改登记，不动会话；权限与创建一致，只有该整体 lead 能改。
     * 具体校验（长度/字符集/重名）复用 GroupsStore.rename。
     */
    async function renameGroup(caller, groupId, name) {
        if (state.groups === null) throw new Error('整体尚未加载');
        if (typeof caller !== 'string' || caller === '') throw new Error('无法识别调用会话，不能改名');
        if (typeof groupId !== 'string' || groupId === '') throw new Error('缺少 group');
        const group = state.groups.get(groupId);
        if (group === undefined) throw new Error('GROUP_NOT_FOUND: 找不到这个整体');
        if (!(await canManageGroup(group, caller))) {
            throw new Error('只有该整体主会话（或主会话缺失时的上一任主会话）能改名');
        }
        return state.groups.rename(group.id, name);
    }

    /**
     * 全量替换成员。先挡住“移除的成员还有在途工单”，
     * 再交给 GroupsStore 校验/落盘；注册表对象不变，guard 会立即按新名单生效。
     */
    async function updateGroupMembers(caller, groupId, members) {
        if (state.groups === null) throw new Error('整体尚未加载');
        if (typeof caller !== 'string' || caller === '') throw new Error('无法识别调用会话，不能改成员');
        if (typeof groupId !== 'string' || groupId === '') throw new Error('缺少 group');
        const group = state.groups.get(groupId);
        if (group === undefined) throw new Error('GROUP_NOT_FOUND: 找不到这个整体');
        if (!(await canManageGroup(group, caller))) {
            throw new Error('只有该整体主会话（或主会话缺失时的上一任主会话）能改成员');
        }
        if (!Array.isArray(members) || members.length === 0) throw new Error('GROUP_MISSING_MEMBERS: members 不能为空');
        if (members.length > 8) throw new Error('GROUP_TOO_MANY_MEMBERS: 一个整体最多 8 个执行会话');
        const nextIds = new Set(members.map((item) => (typeof item === 'string' ? item : item && item.sessionId)));
        if ([...nextIds].some(id => typeof id !== 'string' || id.length === 0)) throw new Error('GROUP_INVALID_MEMBER');
        if ([...nextIds].includes(group.registry.lead())) throw new Error('GROUP_LEAD_CANNOT_BE_MEMBER');
        const removed = group.registry.list()
            .map(member => member.sessionId)
            .filter(sessionId => !nextIds.has(sessionId));
        const coordinator = state.coordinators.get(group.id);
        const blocked = coordinator === undefined
            ? []
            : coordinator.tasks().filter(task =>
                removed.includes(task.sessionId)
                && (task.state === 'delivered' || task.state === 'uncertain'));
        if (blocked.length > 0) {
            const ids = blocked.map(task => task.requestId).join(', ');
            throw new Error(`GROUP_MEMBER_IN_FLIGHT: 被移除成员还有在途工单（${ids}）；先用 ms2_resolve 或等对账收敛再改成员`);
        }
        return state.groups.updateMembers(group.id, members);
    }

    /**
     * 同一会话可能在多个整体里当成员。策略按“更严”合并：
     * allow 取交集（一方不限制就听另一方的），deny 取并集；主会话策略优先。
     * 每次按当前名单现算，不缓存，避免成员被移除后旧策略还在拒人。
     */
    function mergePolicies(first, second) {
        const allow = first.allow === null
            ? second.allow
            : (second.allow === null ? first.allow : first.allow.filter(name => second.allow.includes(name)));
        return Object.freeze({
            sessionId: first.sessionId,
            role: `${first.role}+${second.role}`,
            allow: allow === null ? null : Object.freeze([...allow]),
            deny: Object.freeze([...new Set([...first.deny, ...second.deny])])
        });
    }

    /** 汇总可见整体的策略表；同会话跨整体时取严。 */
    function policiesTable(groups = state.groups === null ? [] : state.groups.list()) {
        const table = new Map();
        for (const group of groups) {
            for (const [sessionId, policy] of policiesFor(group.registry)) {
                const previous = table.get(sessionId);
                if (previous === undefined || policy.role === 'lead') table.set(sessionId, policy);
                else if (previous.role !== 'lead') table.set(sessionId, mergePolicies(previous, policy));
            }
        }
        return table;
    }

    const HISTORY_PAGE_SIZE = 200;
    const HISTORY_MAX_PAGES = 5;

    /** page/follow 的 records 可能已经是事件本身，也可能还包着 {type:'event', event}。 */
    function historyEvents(records) {
        if (!Array.isArray(records)) return [];
        const events = [];
        for (const record of records) {
            const event = record && record.type === 'event' && record.event !== undefined ? record.event : record;
            if (event && typeof event.type === 'string') events.push(event);
        }
        return events;
    }

    /** 只认 rpcId 精确相等；任何“猜下一个回合”的锚定都不做。 */
    function anchorIndex(events, requestId) {
        for (let index = 0; index < events.length; index += 1) {
            const event = events[index];
            if (event !== null && event.type === 'user/message' && event.data && event.data.source && event.data.source.rpcId === requestId) return index;
        }
        return -1;
    }

    /** 真实顺序里 turn/start 可能早于 user/message，也可能在锚点之后。 */
    function turnAt(events, anchor) {
        for (let index = anchor; index < events.length; index += 1) {
            const event = events[index];
            if (event !== null && event.data !== undefined && Number.isSafeInteger(event.data.turn)) return event.data.turn;
        }
        return null;
    }

    /** 冷会话没有 liveProjections 时，用 follow 的首个 snapshot 拿 cursor 和尾部记录。 */
    async function firstSnapshot(controller, sessionId) {
        if (typeof controller.follow !== 'function') return null;
        const abort = new AbortController();
        try {
            for await (const frame of controller.follow({ address: { kind: 'session', sessionId }, maxMessages: HISTORY_PAGE_SIZE }, abort.signal)) {
                if (frame === null || frame === undefined) continue;
                if (frame.type === 'snapshot') return frame;
                if (frame.type === 'event') return { type: 'snapshot', cursor: frame.event && frame.event.seq, records: [frame] };
            }
        } finally {
            abort.abort();
        }
        return null;
    }

    /**
     * 读取一个工单所在会话的历史窗口，从最新向旧翻。
     * 只在“锚点还没找到”或“锚点后连 turn 号都还没出现”时继续翻页；
     * 锚点已找到但没有 turn/end，是回合还没结束，继续往旧翻没有意义。
     */
    async function readTaskHistory(controller, task) {
        let cursor = null;
        let events = [];
        let pages = 0;
        let hasMore = false;
        const live = typeof controller.liveProjections === 'function' ? controller.liveProjections(task.sessionId) : undefined;
        if (live !== null && live !== undefined && Number.isSafeInteger(live.asOfSeq) && live.asOfSeq >= 0) {
            cursor = live.asOfSeq;
        } else {
            const snapshot = await firstSnapshot(controller, task.sessionId);
            if (snapshot === null) throw new Error('NO_SESSION_SNAPSHOT');
            cursor = snapshot.cursor;
            events = historyEvents(snapshot.records);
            pages = 1;
            hasMore = events.length > 0;
        }

        while (pages < HISTORY_MAX_PAGES) {
            const anchor = anchorIndex(events, task.requestId);
            if (anchor >= 0 && turnAt(events, anchor) !== null) break;
            if (pages > 0 && !hasMore) break;
            if (!Number.isSafeInteger(cursor)) break;
            if (typeof controller.page !== 'function') throw new Error('NO_SESSION_HISTORY_PAGE');
            const request = {
                address: { kind: 'session', sessionId: task.sessionId },
                throughSeq: cursor,
                maxMessages: HISTORY_PAGE_SIZE
            };
            if (events.length > 0 && Number.isSafeInteger(events[0].seq)) request.beforeSeq = events[0].seq;
            const page = await controller.page(request, new AbortController().signal);
            pages += 1;
            const older = historyEvents(page && page.records);
            if (older.length === 0) {
                hasMore = false;
                break;
            }
            events = [...older, ...events];
            hasMore = page.hasMore === true;
        }

        const anchor = anchorIndex(events, task.requestId);
        return { events, pages, hasMore, exhausted: anchor < 0 && hasMore === true };
    }

    /**
     * 启动期有界等待历史接口：sessionController 晚注册时轮询，最多 attempts 次。
     * 不无限重试，也不把插件装载拖过约 10 秒。
     */
    async function waitForHistoryController(attempts, intervalMs) {
        const started = Date.now();
        let checks = 0;
        for (let index = 0; index < attempts; index += 1) {
            checks += 1;
            const controller = ctx.get('sessionController');
            if (controller && typeof controller.page === 'function') {
                return { controller, attempts: checks, waitedMs: Date.now() - started };
            }
            if (index < attempts - 1) await new Promise(resolve => setTimeout(resolve, intervalMs));
        }
        return { controller: null, attempts: checks, waitedMs: Date.now() - started };
    }

    /**
     * 历史对账主路径：事件监听收不到别的会话时，把 delivered / uncertain 工单读历史补回来。
     * 只读、不投递；已经结算的工单在协调器里会直接跳过，事件快路径和这里不会重复写账。
     * startup=true 时先有界等待 sessionController，并把这次启动对账的观测写进 startupReconcile。
     */
    async function reconcileTasks(visible, { startup = false } = {}) {
        const stats = state.observeStats;
        let controller;
        if (startup) {
            const waited = await waitForHistoryController(STARTUP_RECONCILE_ATTEMPTS, STARTUP_RECONCILE_INTERVAL_MS);
            controller = waited.controller;
            stats.startupReconcile.attempts = waited.attempts;
            stats.startupReconcile.waitedMs = waited.waitedMs;
            if (controller === null) {
                stats.startupReconcile.outcome = 'no-controller';
                stats.startupReconcile.error = 'NO_SESSION_HISTORY_API';
                stats.lastReconcileError = 'NO_SESSION_HISTORY_API';
                return;
            }
        } else {
            controller = ctx.get('sessionController');
        }
        stats.lastReconcileError = null;
        stats.lastReconcileReason = null;
        if (!controller || typeof controller.page !== 'function') {
            stats.lastReconcileError = 'NO_SESSION_HISTORY_API';
            if (startup) {
                stats.startupReconcile.outcome = 'no-controller';
                stats.startupReconcile.error = 'NO_SESSION_HISTORY_API';
            }
            return;
        }
        const settled = [];
        let lastError = null;
        for (const group of visible) {
            const coordinator = state.coordinators.get(group.id);
            if (coordinator === undefined) continue;
            for (const task of coordinator.tasks()) {
                if (task.state !== 'delivered' && task.state !== 'uncertain'
                    && !(task.state === 'completed' && task.provisional === true)) continue;
                try {
                    const window = await readTaskHistory(controller, task);
                    const outcome = await coordinator.reconcileFromHistory(task.requestId, window.events);
                    if (outcome.state === 'settled') {
                        settled.push(task.requestId);
                        stats.lastReconcileReason = `settled:${task.requestId}`;
                    } else if (outcome.state === 'missing') {
                        stats.lastReconcileReason = `${window.exhausted ? 'page-limit' : 'rpc-not-found'}:${task.requestId}`;
                    } else if (outcome.state === 'pending') {
                        stats.lastReconcileReason = `${outcome.turn === null ? 'anchor-without-turn' : 'no-turn-end'}:${task.requestId}`;
                    } else if (outcome.state === 'unconfirmed') {
                        stats.lastReconcileReason = `unconfirmed-${outcome.reason}:${task.requestId}`;
                    }
                } catch (error) {
                    // 历史读取失败不能拖垮 ms2_status；原文留在状态里供重启后排查。
                    lastError = `${task.requestId}: ${error instanceof Error ? error.message : String(error)}`;
                    stats.lastReconcileError = lastError;
                }
            }
        }
        if (startup) {
            stats.startupReconcile.settled = settled;
            stats.startupReconcile.error = lastError;
            stats.startupReconcile.outcome = lastError !== null ? 'error' : settled.length > 0 ? 'settled' : 'idle';
        }
    }

    /** 解析目标整体：显式 id/名字优先；没给时，调用者只领导一个整体就用它。 */
    function resolveGroup(caller, hint) {
        const led = state.groups.list().filter(group => group.registry.isLead(caller));
        if (typeof hint === 'string' && hint.length > 0) {
            const found = state.groups.get(hint) ?? state.groups.findByName(hint);
            if (found === undefined) throw new Error('找不到这个整体');
            if (!found.registry.isLead(caller)) throw new Error('仅主会话可执行该操作');
            return found;
        }
        if (led.length === 1) return led[0];
        if (led.length === 0) throw new Error('仅主会话可执行该操作');
        throw new Error('你领导多个整体，请用 group 指定');
    }

    async function readyError() {
        await ready;
        return state.error === null ? null : reply('error', `协调体不可用：${state.error}`, null);
    }

    /**
     * 读视角可见的整体：当前主会话、当前成员，以及「当前主会话缺失」时作为上一任主会话
     * 可恢复管理的整体（与 ms2_members 的权限口径一致）。
     */
    async function visibleGroupsFor(caller) {
        if (state.groups === null || typeof caller !== 'string' || caller.length === 0) return [];
        const visible = [];
        for (const group of state.groups.list()) {
            if (group.registry.isLead(caller) || group.registry.get(caller) !== undefined || await canManageGroup(group, caller)) {
                visible.push(group);
            }
        }
        return visible;
    }

    /** 只读检查：调用者至少属于一个整体（或可恢复管理一个无主整体），才能看状态。 */
    async function readable(exec) {
        const failed = await readyError();
        if (failed !== null) return { failed };
        const caller = exec && exec.agent && exec.agent.id;
        if ((await visibleGroupsFor(caller)).length === 0) return { failed: reply('denied', '不在任何整体内', null) };
        return { caller };
    }

    const tools = [
        {
            definition: toolDefinition('ms2_status', '查看所有整体：主会话、成员、在途工单与重启恢复项。仅主会话可用；成员请用 ms2_report 上报结果或 ms2_notify 通知主会话。', '留空或填 list 即可'),
            async execute(_args, exec) {
                const gate = await readable(exec);
                if (gate.failed !== undefined) return gate.failed;
                const visible = await visibleGroupsFor(gate.caller);
                const visibleIds = new Set(visible.map(group => group.id));
                // 事件快路径收不到别的会话时，这里用历史窗口把 delivered/uncertain 工单捞回来。
                await reconcileTasks(visible);
                const lines = visible.map(group => {
                    const coordinator = state.coordinators.get(group.id);
                    const tasks = coordinator === undefined ? [] : coordinator.tasks();
                    const inFlight = tasks.filter(task => task.state === 'delivered' || task.state === 'uncertain').length;
                    return `${group.name}(${group.id}) 主=${group.registry.lead()} 成员=${group.registry.list().length} 在途 ${inFlight}/${tasks.length}`;
                });
                // 兼容旧形状：data 顶层仍给出“第一个可见整体”的 lead/members/policies，
                // 面板与工具复用同一份数据，老调用方不用改。
                const visibleLeadStatuses = await Promise.all(visible.map(async group => {
                    const lead = group.registry.lead();
                    if (typeof lead !== 'string' || lead.length === 0) return 'missing';
                    return sessionExists(ctx, lead);
                }));
                const primary = visible.length > 0 ? visible[0] : null;
                const primarySnapshot = primary === null ? { lead: null, members: [] } : primary.registry.snapshot();
                const primaryCoordinator = primary === null ? undefined : state.coordinators.get(primary.id);
                return reply('ok', lines.length === 0 ? '还没有整体' : lines.join('；'), {
                    // 调用会话身份显式回传，模型与面板不用再从上下文猜“我是谁”。
                    caller: gate.caller,
                    // 兼容旧形状：顶层仍给出“第一个可见整体”的名单与工单。
                    lead: primarySnapshot.lead,
                    members: primarySnapshot.members,
                    tasks: primaryCoordinator === undefined ? [] : primaryCoordinator.tasks(),
                    recovery: primaryCoordinator === undefined ? [] : primaryCoordinator.recoveryPlan(),
                    policies: [...policiesTable(visible).values()].map(policy => ({
                        sessionId: policy.sessionId,
                        role: policy.role,
                        allow: policy.allow,
                        denyCount: policy.deny.length
                    })),
                    groups: visible.map((group, index) => {
                        const coordinator = state.coordinators.get(group.id);
                        const registrySnapshot = group.registry.snapshot();
                        return {
                            ...registrySnapshot,
                            id: group.id,
                            name: group.name,
                            previousLead: group.previousLead ?? null,
                            leadStatus: visibleLeadStatuses[index],
                            leadMissing: visibleLeadStatuses[index] === 'missing',
                            // saved 是 groups.json 的真实持久化状态；注册表自身没有文件，另给 registrySaved 供排查。
                            saved: state.groups.saved,
                            registrySaved: registrySnapshot.saved,
                            tasks: coordinator === undefined ? [] : coordinator.tasks()
                        };
                    }),
                    startupRecovery: state.recovery.filter(item => item.groupId === undefined || visibleIds.has(item.groupId)),
                    observeStats: {
                        eventsSeen: state.observeStats.eventsSeen,
                        lastAt: state.observeStats.lastAt,
                        lastSessionId: state.observeStats.lastSessionId,
                        lastType: state.observeStats.lastType,
                        lastReconcileError: state.observeStats.lastReconcileError,
                        lastReconcileReason: state.observeStats.lastReconcileReason,
                        startupReconcile: {
                            attempts: state.observeStats.startupReconcile.attempts,
                            waitedMs: state.observeStats.startupReconcile.waitedMs,
                            outcome: state.observeStats.startupReconcile.outcome,
                            settled: [...state.observeStats.startupReconcile.settled],
                            error: state.observeStats.startupReconcile.error
                        },
                        coordinators: state.coordinators.size
                    },
                    logTruncated: state.eventLog.truncated === true,
                    writeErrors: visible.flatMap(group => {
                        const coordinator = state.coordinators.get(group.id);
                        if (coordinator === undefined) return [];
                        return coordinator.writeErrors().map(item => ({ groupId: group.id, ...item }));
                    }).slice(-20),
                    wakeErrors: waker.errors()
                        .filter(item => item.groupId === null || visibleIds.has(item.groupId))
                        .slice(-20),
                    wakeEvents: await wakeEventsFor(visibleIds),
                    wakeSent: await wakeSentFor(visibleIds),
                    wakeWriteErrors: state.wakeWriteErrors.slice(-20)
                });
            }
        },
        {
            definition: toolDefinition(
                'ms2_notify',
                '通知你所在整体的主会话（不需要工单）。summary 必填；同一摘要 60 秒内只唤醒一次；每分钟最多 6 条。',
                '{"summary":"...","detail":"..."}'
            ),
            async execute(args, exec) {
                const failed = await readyError();
                if (failed !== null) return reply('error', failed.summary, { code: 'NOTIFY_NOT_READY' });
                const caller = exec && exec.agent && exec.agent.id;
                if (typeof caller !== 'string' || caller.length === 0) {
                    return reply('error', 'NOTIFY_BAD_ARGUMENT: 无法识别调用会话', { code: 'NOTIFY_BAD_ARGUMENT' });
                }
                let payload;
                try {
                    payload = parseJson(args && args.request, '{"summary":"...","detail":"..."}');
                } catch (error) {
                    return reply('error', `NOTIFY_BAD_ARGUMENT: ${error instanceof Error ? error.message : String(error)}`, { code: 'NOTIFY_BAD_ARGUMENT' });
                }
                if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
                    return reply('error', 'NOTIFY_BAD_ARGUMENT: request 必须是 JSON 对象', { code: 'NOTIFY_BAD_ARGUMENT' });
                }
                for (const key of Object.keys(payload)) {
                    if (key !== 'summary' && key !== 'detail') {
                        return reply('error', `NOTIFY_BAD_ARGUMENT: 不接受字段 ${key}；身份只从调用会话推断`, { code: 'NOTIFY_BAD_ARGUMENT' });
                    }
                }
                if (typeof payload.summary !== 'string' || cleanWakeSummary(payload.summary).length === 0) {
                    return reply('error', 'NOTIFY_BAD_ARGUMENT: summary 必填且不能为空', { code: 'NOTIFY_BAD_ARGUMENT' });
                }
                let detail = null;
                if (payload.detail !== undefined && payload.detail !== null) {
                    if (typeof payload.detail !== 'string') {
                        return reply('error', 'NOTIFY_BAD_ARGUMENT: detail 必须是字符串', { code: 'NOTIFY_BAD_ARGUMENT' });
                    }
                    const cleanedDetail = cleanWakeSummary(payload.detail);
                    if ([...cleanedDetail].length > 2000) {
                        return reply('error', 'NOTIFY_BAD_ARGUMENT: detail 超过 2000 字', { code: 'NOTIFY_BAD_ARGUMENT' });
                    }
                    detail = cleanedDetail;
                }
                const memberships = state.groups === null ? [] : state.groups.groupsWithMember(caller);
                if (memberships.length === 0) {
                    return reply('error', 'NOTIFY_NO_GROUP: 你不在任何整体里，无法通知主会话', { code: 'NOTIFY_NO_GROUP' });
                }
                if (memberships.length > 1) {
                    return reply('error', 'NOTIFY_AMBIGUOUS: 你同时属于多个整体，请先明确归属', {
                        code: 'NOTIFY_AMBIGUOUS',
                        candidates: memberships.map(group => ({ id: group.id, name: group.name, lead: group.registry.lead() }))
                    });
                }
                const group = memberships[0];
                const member = group.registry.get(caller);
                const summary = cleanWakeSummary(payload.summary);
                const outcome = await waker.wakeNotify({
                    groupId: group.id,
                    groupName: group.name,
                    leadSessionId: group.registry.lead(),
                    reporterSessionId: caller,
                    label: member === undefined ? null : member.label,
                    summary,
                    detail
                });
                const data = {
                    wake: outcome.status,
                    groupId: group.id,
                    groupName: group.name,
                    leadSessionId: group.registry.lead(),
                    requestId: outcome.requestId === undefined ? null : outcome.requestId,
                    dedupeKey: outcome.dedupeKey === undefined ? null : outcome.dedupeKey
                };
                if (outcome.wakeCode !== undefined) data.wakeCode = outcome.wakeCode;
                if (outcome.retryAfterMs !== undefined) data.retryAfterMs = outcome.retryAfterMs;
                const label = outcome.status === 'sent'
                    ? '通知已发送给主会话'
                    : (outcome.status === 'duplicate'
                        ? '同一摘要在 60 秒内已通知过，未重复发送'
                        : (outcome.status === 'rate-limited'
                            ? '通知太频繁，已限流；失败已记录'
                            : (outcome.status === 'skipped-self' ? '上报者就是主会话，跳过' : '通知未送达，失败已记录')));
                return reply('ok', label, data);
            }
        },
        {
            definition: toolDefinition(
                'ms2_report',
                '执行会话上报自己名下、当前在途工单的结果。status 必填（completed/blocked/failed），summary 必填；requestId 只用于同会话多单消歧。',
                '{"status":"completed","summary":"做了什么、证据","detail":{},"requestId":"可选"}'
            ),
            async execute(args, exec) {
                const failed = await readyError();
                if (failed !== null) return reply('error', failed.summary, { code: 'REPORT_NOT_READY' });
                const caller = exec && exec.agent && exec.agent.id;
                if (typeof caller !== 'string' || caller.length === 0) {
                    return reply('error', 'REPORT_NOT_MEMBER: 无法识别调用会话', { code: 'REPORT_NOT_MEMBER' });
                }
                let payload;
                try {
                    payload = parseJson(args && args.request, '{"status":"completed","summary":"...","detail":{},"requestId":"可选"}');
                } catch (error) {
                    return reply('error', error instanceof Error ? error.message : String(error), { code: 'REPORT_BAD_ARGUMENT' });
                }
                if (!['completed', 'blocked', 'failed'].includes(payload.status)) {
                    return reply('error', 'REPORT_BAD_ARGUMENT: status 只能是 completed / blocked / failed', { code: 'REPORT_BAD_ARGUMENT' });
                }
                const summary = typeof payload.summary === 'string'
                    ? payload.summary.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
                    : '';
                const summaryLength = [...summary].length;
                if (summaryLength === 0 || summaryLength > 2000) {
                    return reply('error', 'REPORT_BAD_ARGUMENT: summary 必须是 1–2000 个字符', { code: 'REPORT_BAD_ARGUMENT' });
                }
                const detail = payload.detail === undefined ? null : payload.detail;
                let detailJson;
                try {
                    detailJson = JSON.stringify(detail);
                } catch {
                    return reply('error', 'REPORT_BAD_ARGUMENT: detail 必须是可序列化的 JSON 值', { code: 'REPORT_BAD_ARGUMENT' });
                }
                if (typeof detailJson !== 'string' || Buffer.byteLength(detailJson, 'utf8') > 8 * 1024) {
                    return reply('error', 'REPORT_BAD_ARGUMENT: detail 序列化后不能超过 8KB', { code: 'REPORT_BAD_ARGUMENT' });
                }
                let requestId = null;
                if (payload.requestId !== undefined) {
                    if (typeof payload.requestId !== 'string' || payload.requestId.length === 0) {
                        return reply('error', 'REPORT_BAD_ARGUMENT: requestId 必须是非空字符串', { code: 'REPORT_BAD_ARGUMENT' });
                    }
                    requestId = payload.requestId;
                }

                const memberships = groupsFor(caller);
                if (memberships.length === 0) {
                    return reply('error', 'REPORT_NOT_MEMBER: 不在任何整体内', { code: 'REPORT_NOT_MEMBER' });
                }
                // 候选集始终先按 sessionId === caller 过滤；requestId 只负责在“自己的单”里消歧。
                const entries = [];
                for (const group of memberships) {
                    const coordinator = state.coordinators.get(group.id);
                    if (coordinator === undefined) continue;
                    for (const task of coordinator.tasks()) {
                        if (task.sessionId !== caller) continue;
                        if (task.state === 'delivered' || task.state === 'uncertain'
                            || (task.state === 'completed' && task.provisional === true)) {
                            entries.push({ group, coordinator, task });
                        }
                    }
                }
                let chosen;
                if (requestId !== null) {
                    chosen = entries.find(entry => entry.task.requestId === requestId);
                    if (chosen === undefined) {
                        return reply('error', 'REPORT_NO_TASK: 你名下没有这张工单', { code: 'REPORT_NO_TASK' });
                    }
                } else {
                    const inFlight = entries.filter(entry => entry.task.state === 'delivered' || entry.task.state === 'uncertain');
                    if (inFlight.length > 1) {
                        return reply('error', `REPORT_AMBIGUOUS: 你有 ${inFlight.length} 条在途工单`, {
                            code: 'REPORT_AMBIGUOUS',
                            requestIds: inFlight.map(entry => entry.task.requestId)
                        });
                    }
                    if (inFlight.length === 0 && entries.length !== 1) {
                        return reply('error', 'REPORT_NO_TASK: 你名下没有在途工单', { code: 'REPORT_NO_TASK' });
                    }
                    chosen = inFlight[0] ?? entries[0];
                }
                try {
                    const outcome = await chosen.coordinator.report(caller, {
                        status: payload.status,
                        summary,
                        detail,
                        requestId: requestId === null ? undefined : requestId
                    });
                    return reply('ok', `${payload.status} → ${outcome.taskState}${outcome.duplicate ? '（重复上报）' : ''}（${chosen.group.name}）`, {
                        ...outcome,
                        group: chosen.group.name
                    });
                } catch (error) {
                    const code = error && typeof error.code === 'string' ? error.code : 'REPORT_LEDGER_FAILED';
                    return reply('error', error instanceof Error ? error.message : String(error), {
                        code,
                        ...(error && error.data && typeof error.data === 'object' ? error.data : {})
                    });
                }
            }
        },
        {
            definition: toolDefinition('ms2_group', '仅主会话可用：创建或列出整体；成员请用 ms2_report / ms2_notify。创建参数：{"action":"create","name":"团队 A","members":["session-..."]}；lead 可省略，默认就是调用者本人（工具通道只能以自己为主会话创建）。', '{"action":"create","name":"...","members":["session-..."]}'),
            async execute(args, exec) {
                const failed = await readyError();
                if (failed !== null) return failed;
                const payload = parseJson(args && args.request, '{"action":"create","name":"...","lead":"session-...","members":["session-..."]}');
                const caller = exec && exec.agent && exec.agent.id;
                if (payload.action === 'list' || payload.action === undefined) {
                    const visible = await visibleGroupsFor(caller);
                    return reply('ok', `${visible.length} 个整体`, groupsSnapshot(visible));
                }
                if (payload.action !== 'create') return reply('error', 'action 只能是 create 或 list', null);
                // 工具通道只允许“以自己为主会话”创建：lead 省略时默认就是调用者；
                // 显式传了别的会话则拒绝，否则任何会话都能把自己塞进别人领导的整体。
                // 面板是人工操作，走命令通道，不受这条限制。
                if (typeof caller !== 'string' || caller.length === 0) {
                    return reply('error', '无法识别调用会话，不能在工具通道创建整体', null);
                }
                if (payload.lead !== undefined && payload.lead !== null && payload.lead !== caller) {
                    return reply('error', '工具通道只能以自己为主会话创建整体；要指定别的主会话请用面板', null);
                }
                try {
                    const group = state.groups.create({ name: payload.name, lead: caller, members: payload.members });
                    const coordinator = new Coordinator({
                        registry: group.registry,
                        channel: state.channel,
                        tracker,
                        ledger: new TaskLedger({ file: ledgerFile }),
                        groupId: group.id,
                        onReported
                    });
                    state.coordinators.set(group.id, coordinator);
                    await state.groups.save();
                    return reply('ok', `已创建整体「${group.name}」（主会话 ${group.registry.lead()}）`, { ...group.toJSON(), caller, lead: group.registry.lead() });
                } catch (error) {
                    return reply('error', error instanceof Error ? error.message : String(error), null);
                }
            }
        },
        {
            definition: toolDefinition('ms2_members', '仅主会话可用：查看/增删某个整体的成员、换主会话；成员请用 ms2_report / ms2_notify。参数：{"group":"整体名","request":"list|add <id> [role] [label]|remove <id>|lead <id>"}。lead <id> 为换主：目标须存在（宿主支持会话查询时）；旧主记入 previousLead；当前主会话缺失时上一任主会话可管理（或用 /ms2 group claim 认领）。', '{"group":"迁移整体","request":"list"}'),
            async execute(args, exec) {
                const failed = await readyError();
                if (failed !== null) return failed;
                const raw = args && typeof args.request === 'string' ? args.request.trim() : '';
                // 旧调用方式直接写命令串，新调用方式用 JSON 指定整体；两种都认。
                const payload = raw.startsWith('{') ? parseJson(raw, '{"group":"整体名","request":"list"}') : { request: raw };
                const caller = exec && exec.agent && exec.agent.id;
                let group;
                try {
                    // 管理通道：当前主会话，或当前主会话缺失时的上一任主会话（恢复）。
                    group = await resolveManagedGroup(caller, payload.group);
                } catch (error) {
                    return reply('denied', error instanceof Error ? error.message : String(error), null);
                }
                const request = typeof payload.request === 'string' && payload.request.trim() !== '' ? payload.request.trim() : 'list';
                let parsedCommand = null;
                try {
                    parsedCommand = parseCommand(request);
                } catch (error) {
                    return reply('error', error instanceof Error ? error.message : String(error), null);
                }
                const leadChange = parsedCommand.verb === 'lead';
                const oldLead = group.registry.lead();
                let oldLeadStatus = null;
                if (leadChange) {
                    const targetLead = parsedCommand.args.sessionId;
                    oldLeadStatus = oldLead !== '' ? await sessionExists(ctx, oldLead) : 'missing';
                    // 换成本身是幂等操作，不查存在性；换给别人前目标必须存在（状态未知则放行，兼容旧宿主）。
                    if (targetLead !== oldLead && (await sessionExists(ctx, targetLead)) === 'missing') {
                        return reply('error', `LEAD_SESSION_NOT_FOUND: 目标会话不存在，不能把主会话换成它：${targetLead}`, { code: 'LEAD_SESSION_NOT_FOUND' });
                    }
                }
                try {
                    const audit = await runCommand(group.registry, request);
                    if (!audit.ok) return reply('error', String(audit.reason), audit);
                    if (leadChange) {
                        const newLead = group.registry.lead();
                        assignPreviousLead(group, {
                            oldLead,
                            newLead,
                            caller,
                            oldStatus: oldLeadStatus === null ? 'unknown' : oldLeadStatus
                        });
                        await state.groups.save();
                    } else if (!request.startsWith('list') && !request.startsWith('show')) {
                        await state.groups.save();
                    }
                    return reply('ok', `${group.name}: ${request}`, { ...audit, group: group.toJSON() });
                } catch (error) {
                    return reply('error', error instanceof Error ? error.message : String(error), null);
                }
            }
        },
        {
            definition: toolDefinition('ms2_dispatch', '仅主会话可用（当前主会话）：把一张工单投给成员；成员请用 ms2_report / ms2_notify。参数：{"group":"整体名","memberId":"session-...","text":"..."}。', '{"group":"团队 A","memberId":"session-...","text":"..."}'),
            async execute(args, exec) {
                const failed = await readyError();
                if (failed !== null) return failed;
                const payload = parseJson(args && args.request, '{"group":"整体名","memberId":"session-...","text":"..."}');
                if (typeof payload.memberId !== 'string' || typeof payload.text !== 'string') {
                    return reply('error', '缺少 memberId 或 text', null);
                }
                const caller = exec && exec.agent && exec.agent.id;
                let group;
                try {
                    group = resolveGroup(caller, payload.group);
                } catch (error) {
                    return reply('denied', error instanceof Error ? error.message : String(error), null);
                }
                const coordinator = state.coordinators.get(group.id);
                try {
                    const task = await coordinator.dispatch(payload.memberId, payload.text, {
                        mode: payload.mode,
                        idempotent: payload.idempotent === true
                    });
                    return reply(task.state === 'failed' ? 'error' : 'ok', `${task.state} requestId=${task.requestId} → ${task.label}`, { ...task, group: group.name });
                } catch (error) {
                    return reply('error', error instanceof Error ? error.message : String(error), null);
                }
            }
        },
        {
            definition: toolDefinition('ms2_resolve', '仅主会话可用（当前主会话）：裁决一条“等待人工”的工单；成员请用 ms2_report / ms2_notify。参数：{"requestId":"...","action":"accept|fail"}。', '{"requestId":"...","action":"accept|fail"}'),
            async execute(args, exec) {
                const failed = await readyError();
                if (failed !== null) return failed;
                const payload = parseJson(args && args.request, '{"requestId":"...","action":"accept|fail"}');
                if (typeof payload.requestId !== 'string' || typeof payload.action !== 'string') {
                    return reply('error', '缺少 requestId 或 action', null);
                }
                const caller = exec && exec.agent && exec.agent.id;
                for (const group of state.groups.list()) {
                    if (!group.registry.isLead(caller)) continue;
                    const coordinator = state.coordinators.get(group.id);
                    if (coordinator === undefined) continue;
                    const task = coordinator.tasks().find(item => item.requestId === payload.requestId);
                    if (task === undefined) continue;
                    try {
                        const resolved = coordinator.resolveHuman(payload.requestId, payload.action);
                        return reply('ok', `${payload.action} → ${resolved.state}（${group.name}）`, resolved);
                    } catch (error) {
                        return reply('error', error instanceof Error ? error.message : String(error), null);
                    }
                }
                return reply('error', '找不到这条工单（可能不属于你领导的整体）', null);
            }
        }
    ];

    // 宿主的 register 只收“一个完整的工具定义”，执行体必须在定义里的 execute 上。
    for (const tool of tools) {
        ctx.tools.register({
            ...tool.definition,
            async execute(args, exec) {
                try {
                    return await tool.execute(args, exec);
                } catch (error) {
                    return reply('error', error instanceof Error ? error.message : String(error), null);
                }
            }
        });
    }

    // 宿主命令：面板读数据、创建整体都走这里，避免往主会话日志里塞自定义事件。
    const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined;
    if (commands && typeof commands.register === 'function') {
        commands.register({
            name: 'ms2',
            description: '超级代理部署：panel 读面板数据，create 建整体（lead 省略时默认当前会话），dissolve 解散整体，group rename/members/claim/lead 管理整体',
            input: { hint: 'panel / create {"name":"...","members":[...]}（lead 可省略，默认当前会话）/ dissolve <groupId> / group rename {"group":"g-...","name":"..."} / group members {"group":"g-...","members":["session-..."]} / group claim <groupId|名字> / group lead {"group":"g-...","lead":"session-..."}' },
            // 宿主传的是 invocation { commandId, agent, rawInput, attachments, signal }，
            // 不是 { input }；rawInput 是命令名之后的全部内容（含分隔空格）。
            async handler(invocation) {
                const text = invocation && typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : '';
                if (text === '' || text === 'panel') {
                    const failed = await readyError();
                    if (failed !== null) return { kind: 'error', text: failed.summary };
                    // 面板轮询是用户最常走的路径：顺带做一次幂等对账，失败也不能让面板打不开。
                    try {
                        await reconcileTasks(state.groups.list());
                    } catch (error) {
                        state.observeStats.lastReconcileError = error instanceof Error ? error.message : String(error);
                    }
                    const groups = await groupsSnapshotWithLead();
                    const wakeEvents = await wakeEventsFor(new Set(groups.map(group => group.id)));
                    const wakeSent = await wakeSentFor(new Set(groups.map(group => group.id)));
                    return { kind: 'success', text: JSON.stringify({ groups, wakeEvents, wakeSent }) };
                }
                if (text === 'create' || text.startsWith('create ')) {
                    await ready;
                    const raw = text.slice('create'.length).trim();
                    let payload;
                    try {
                        payload = parseJson(raw, '{"name":"...","lead":"session-...","members":["session-..."]}');
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                    const caller = invocation && invocation.agent && invocation.agent.id;
                    const explicitLead = typeof payload.lead === 'string' && payload.lead.trim() !== '' ? payload.lead.trim() : null;
                    let lead = explicitLead;
                    if (explicitLead === null || explicitLead === caller) {
                        if (typeof caller !== 'string' || caller.length === 0) {
                            return { kind: 'error', text: '无法识别调用会话；请在 payload.lead 显式指定主会话 sessionId' };
                        }
                        // 面板/命令通道：lead 省略时默认就是发起创建的当前会话。
                        lead = caller;
                    } else if ((await sessionExists(ctx, explicitLead)) === 'missing') {
                        return { kind: 'error', text: `LEAD_SESSION_NOT_FOUND: 目标会话不存在，不能设为整体主会话：${explicitLead}` };
                    }
                    try {
                        const group = state.groups.create({ name: payload.name, lead, members: payload.members });
                        state.coordinators.set(group.id, new Coordinator({
                            registry: group.registry,
                            channel: state.channel,
                            tracker,
                            ledger: new TaskLedger({ file: ledgerFile }),
                            groupId: group.id,
                            onReported
                        }));
                        await state.groups.save();
                        return { kind: 'success', text: JSON.stringify({ group: group.toJSON(), caller: caller ?? null, lead: group.registry.lead() }) };
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                }
                if (text === 'dissolve' || text.startsWith('dissolve ')) {
                    const failed = await readyError();
                    if (failed !== null) return { kind: 'error', text: failed.summary };
                    const groupId = text.slice('dissolve'.length).trim();
                    const caller = invocation && invocation.agent && invocation.agent.id;
                    try {
                        const group = await dissolveGroup(caller, groupId);
                        return { kind: 'success', text: JSON.stringify({ dissolved: group.toJSON() }) };
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                }
                if (text === 'group rename' || text.startsWith('group rename ')) {
                    const failed = await readyError();
                    if (failed !== null) return { kind: 'error', text: failed.summary };
                    let payload;
                    try {
                        payload = parseJson(text.slice('group rename'.length).trim(), '{"group":"g-...","name":"..."}');
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                    const caller = invocation && invocation.agent && invocation.agent.id;
                    try {
                        const group = await renameGroup(caller, payload.group, payload.name);
                        return { kind: 'success', text: JSON.stringify({ group: group.toJSON() }) };
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                }
                if (text === 'group members' || text.startsWith('group members ')) {
                    const failed = await readyError();
                    if (failed !== null) return { kind: 'error', text: failed.summary };
                    let payload;
                    try {
                        payload = parseJson(text.slice('group members'.length).trim(), '{"group":"g-...","members":["session-..."]}');
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                    const caller = invocation && invocation.agent && invocation.agent.id;
                    try {
                        const group = await updateGroupMembers(caller, payload.group, payload.members);
                        return { kind: 'success', text: JSON.stringify({ group: group.toJSON() }) };
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                }
                if (text === 'group claim' || text.startsWith('group claim ')) {
                    const failed = await readyError();
                    if (failed !== null) return { kind: 'error', text: failed.summary };
                    const rawArg = text.slice('group claim'.length).trim();
                    let groupId = rawArg;
                    // 也接受 JSON 形式：/ms2 group claim {"group":"g-..."}
                    if (rawArg.startsWith('{')) {
                        try {
                            const payload = parseJson(rawArg, '{"group":"g-..."}');
                            groupId = typeof payload.group === 'string' ? payload.group : '';
                        } catch (error) {
                            return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                        }
                    }
                    const caller = invocation && invocation.agent && invocation.agent.id;
                    try {
                        const group = await claimGroup(caller, groupId);
                        return { kind: 'success', text: JSON.stringify({ group: group.toJSON() }) };
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                }
                if (text === 'group lead' || text.startsWith('group lead ')) {
                    const failed = await readyError();
                    if (failed !== null) return { kind: 'error', text: failed.summary };
                    let payload;
                    try {
                        payload = parseJson(text.slice('group lead'.length).trim(), '{"group":"g-...","lead":"session-..."}');
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                    const caller = invocation && invocation.agent && invocation.agent.id;
                    try {
                        const group = await changeLeadByCommand(caller, payload.group, payload.lead);
                        return { kind: 'success', text: JSON.stringify({ group: group.toJSON() }) };
                    } catch (error) {
                        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
                    }
                }
                return { kind: 'error', text: '只支持 panel、create、dissolve、group rename、group members、group claim 或 group lead' };
            }
        });
    }

    // 会话事件 → 归集；每个协调器只认自己成员的会话。
    // 注册在插件自己的 ctx 上（宿主 dsh-tools/lib/index.js:899-902 就是这么做的），
    // 同时保留 root 上的注册作兼容；两处可能收到同一条事件，必须去重，绝不能结算两次。
    const seenEventSeqs = new Set();
    const seenEventObjects = new WeakSet();

    /** 首参可能是 Session 实例、字符串或包装对象；取不到时返回可读的兜底串，别抛异常。 */
    function resolveSession(session) {
        try {
            if (typeof session === 'string' && session.length > 0) return { id: session, usable: true };
            const id = session && (session.id ?? session.sessionId);
            if (typeof id === 'string' && id.length > 0) return { id, usable: true };
            return { id: String(session && (session.id ?? session.sessionId ?? typeof session)), usable: false };
        } catch {
            return { id: 'unreadable', usable: false };
        }
    }

    function eventTurn(event) {
        if (event && event.data && Number.isSafeInteger(event.data.turn)) return event.data.turn;
        if (event && Number.isSafeInteger(event.turn)) return event.turn;
        return null;
    }

    /** 收到事件却没结算时，给出一个可判读的原因；正常锚定/无关事件返回 undefined。 */
    function missReason(sessionId, event, settled) {
        if (settled.length > 0) return undefined;
        if (!event || typeof event !== 'object') return undefined;
        if (event.type !== 'user/message' && event.type !== 'turn/start' && event.type !== 'turn/end') return undefined;
        const pending = tracker.outstanding();
        if (pending.length === 0) return undefined;
        const own = pending.filter(item => item.sessionId === sessionId);
        if (own.length === 0) return 'session-mismatch';
        if (event.type === 'user/message') {
            const rpcId = event.data && event.data.source && event.data.source.rpcId;
            if (typeof rpcId === 'string' && own.some(item => item.requestId === rpcId)) return undefined;
            return 'anchor-miss';
        }
        if (own.some(item => item.anchored !== true)) return 'anchor-miss';
        const turn = eventTurn(event);
        if (turn !== null && own.every(item => item.turn !== null && item.turn !== turn)) return 'turn-mismatch';
        return 'awaiting-turn-end';
    }

    function handleSessionEvent(session, event) {
        // 热卸载后即使宿主仍把已排队的事件递过来，也不再归集/写账本/写日志（避免重建被删的数据目录）。
        if (disposed) return;
        const resolved = resolveSession(session);
        const sessionId = resolved.id;
        if (event && typeof event === 'object') {
            if (seenEventObjects.has(event)) return;
            if (event.seq !== undefined) {
                const key = `${sessionId}\u0000${String(event.seq)}`;
                if (seenEventSeqs.has(key)) return;
                seenEventSeqs.add(key);
                if (seenEventSeqs.size > 4096) seenEventSeqs.clear();
            }
            seenEventObjects.add(event);
        }
        const type = event && typeof event.type === 'string' ? event.type : 'unknown';
        const turn = eventTurn(event);
        const at = new Date().toISOString();
        state.observeStats.eventsSeen += 1;
        state.observeStats.lastAt = at;
        state.observeStats.lastSessionId = sessionId;
        state.observeStats.lastType = type;

        let settled = [];
        if (resolved.usable) {
            for (const coordinator of state.coordinators.values()) {
                try {
                    settled = settled.concat(coordinator.observe(sessionId, event));
                } catch {
                    // 单个整体归集失败不影响其它整体与宿主事件分发。
                }
            }
        }
        const reason = missReason(sessionId, event, settled);
        appendEventLog(reason === undefined
            ? { at, sessionId, type, turn }
            : { at, sessionId, type, turn, reason });
    }

    const eventTargets = [];
    const eventDisposers = [];
    for (const target of [ctx]) {
        if (!target || typeof target.on !== 'function' || eventTargets.includes(target)) continue;
        eventTargets.push(target);
        try {
            // global：宿主用 carrier 的 Context.filter 过滤监听器（cordis events.ts:171-173）。
            const dispose = target.on('session/event', handleSessionEvent, { global: true });
            if (typeof dispose === 'function') eventDisposers.push(dispose);
            // 兼容只提供 off() 的宿主：没有返回 disposer 时用同一 listener 引用反注册。
            else if (typeof target.off === 'function') eventDisposers.push(() => target.off('session/event', handleSessionEvent));
        } catch {
            // 注册失败留给观测日志与 ms2_status 暴露，不阻断插件加载。
        }
    }

    // 热卸载：先摘掉事件监听并置 disposed（已排队的 append/rotate 静默退出）；实例锁由更早注册的 effect 释放。
    if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
            disposed = true;
            for (const dispose of eventDisposers.splice(0)) {
                try {
                    dispose();
                } catch {
                    // 单个注销失败不影响其余清理。
                }
            }
        }, 'dsh-supergroup-event-listeners');
    }

    // 权限面：跨会话通道只归各自整体的主会话；成员按角色策略执行。
    // 守卫只做「当前身份」的快速判定：每次调用现算当前 lead / 当前名单，不信任 previousLead 的旧主权限，
    // 也不缓存成员身份（被移除后立刻恢复普通权限）；previousLead 仅能经 ms2_members 进入异步核验。
    if (safetyTools && typeof safetyTools.guard === 'function') {
        safetyTools.guard((exec) => {
            let caller;
            let rawName;
            try {
                caller = exec && exec.agent && exec.agent.id;
                rawName = exec && exec.name;
            } catch {
                // 读取字段就抛异常的可疑调用：不能按「放行」处理。
                return 'MS2_DENIED: malformed tool execution';
            }
            if (typeof caller !== 'string' || caller.length === 0 || state.groups === null) return;
            const groups = state.groups.list();
            // 身份每次现算：lead 身份只在本人当 lead 的组里生效；其它组仍按成员策略走。
            const ledAny = groups.some(group => group.registry.isLead(caller));
            const memberships = groups.filter(group => group.registry.get(caller) !== undefined);
            if (memberships.length === 0) return;
            // 工具名先归一化再判：非字符串 / 空名 / 大小写 / 首尾空白的 ms2_* 变体都不能绕过。
            if (typeof rawName !== 'string' || rawName.trim().length === 0) {
                return ledAny ? undefined : 'MS2_DENIED: 无法识别的工具名';
            }
            const normalizedName = rawName.trim().toLowerCase();
            if (!ledAny && normalizedName.startsWith('ms2_') && !MEMBER_WAKE_TOOLS.has(normalizedName)) {
                // 上一任主会话的恢复入口：放行给 ms2_members 的 handler 用 sessionQuery 异步核验当前主会话是否缺失。
                if (normalizedName === 'ms2_members' && groups.some(group => group.previousLead === caller)) return;
                return 'MS2_MEMBER_DENIED: 成员不能直接使用协调体工具，请用 ms2_report 上报结果，或用 ms2_notify 通知主会话';
            }
            // 逐组按当前名单查策略，任一组成员身份拒绝即拒绝；双角色（A 组 lead + B 组成员）在 B 组照常受限。
            for (const group of memberships) {
                const policy = policiesFor(group.registry).get(caller);
                if (policy === undefined) continue;
                let verdict;
                try {
                    verdict = checkToolAllowed(policy, normalizedName);
                    if (verdict.allowed && rawName !== normalizedName) verdict = checkToolAllowed(policy, rawName);
                } catch {
                    return 'MS2_DENIED: 工具名不合法';
                }
                if (!verdict.allowed) return `MS2_DENIED: ${verdict.reason}`;
            }
        });
    }

    // 可选自检：配置里给了 selfTest，就在加载后走一次真实派工并写报告。
    // 只用于“重启后能不能真机跑通”的可判读结论，不是功能入口。
    const selfTest = config && config.selfTest;
    if (selfTest && typeof selfTest === 'object' && typeof selfTest.memberId === 'string' && typeof selfTest.text === 'string') {
        const directory = typeof selfTest.reportDir === 'string' ? selfTest.reportDir : DEFAULT_REPORT_DIR;
        const timeoutMs = Number.isFinite(selfTest.timeoutMs) ? selfTest.timeoutMs : 120000;
        void (async () => {
            await ready;
            if (state.error !== null) {
                await writeReport(directory, { phase: 'registry-error', message: state.error });
                return;
            }
            const group = state.groups.list()[0];
            if (group === undefined) {
                await writeReport(directory, { phase: 'no-group' });
                return;
            }
            const coordinator = state.coordinators.get(group.id);
            let task;
            try {
                task = await coordinator.dispatch(selfTest.memberId, selfTest.text);
            } catch (error) {
                await writeReport(directory, { phase: 'dispatch-threw', message: String(error).slice(0, 400) });
                return;
            }
            await writeReport(directory, { phase: 'dispatched', task });
            const startedAt = Date.now();
            while (Date.now() - startedAt < timeoutMs) {
                const current = coordinator.tasks().find(item => item.requestId === task.requestId);
                if (current && current.state !== 'delivered') {
                    await writeReport(directory, { phase: 'settled', task: current, elapsedMs: Date.now() - startedAt });
                    return;
                }
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
            await writeReport(directory, {
                phase: 'timeout',
                task: coordinator.tasks().find(item => item.requestId === task.requestId) ?? null,
                outstanding: coordinator.outstanding()
            });
        })().catch(error => {
            void writeReport(directory, { phase: 'crashed', message: String(error).slice(0, 400) });
        });
    }

    void ready;
}
