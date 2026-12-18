/** v3.2 唤醒：成员上报后只叫醒 lead，且不拖慢/不污染上报。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/plugin2.mjs';
import { SessionRegistry } from '../src/core/registry.mjs';
import { createWaker } from '../src/core/wake.mjs';

const LEAD = 'session-lead';
const MEMBER = 'session-member-a';

/** 最小假宿主：只做本文件需要的工具/命令/会话控制器。 */
async function makeHost({ prompt } = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'ms2-wake-'));
    const file = join(directory, 'registry.json');
    const registry = new SessionRegistry(
        { lead: LEAD, members: [{ sessionId: MEMBER, roleClass: 'assistant' }] },
        { file }
    );
    await registry.save();

    const calls = [];
    const handlers = new Map();
    const commandDefs = new Map();
    const listeners = new Map();
    const commands = {
        register(definition) {
            commandDefs.set(definition.name, definition);
        }
    };
    const tools = {
        layers: {},
        register(definition) {
            assert.equal(typeof definition.execute, 'function');
            handlers.set(definition.name, definition.execute);
        },
        guard() {}
    };
    const on = (event, listener, options) => {
        const entries = listeners.get(event) ?? [];
        entries.push({ listener, global: options && options.global === true });
        listeners.set(event, entries);
    };
    const controller = {
        async prompt(request, signal) {
            calls.push({ request, signal });
            if (typeof prompt === 'function') return prompt(request, signal);
            return { accepted: true };
        },
        liveProjections(sessionId) {
            return { kind: 'sequenced', asOfSeq: 100, values: {}, sessionId };
        },
        async page() {
            return { records: [], hasMore: false };
        }
    };
    const ctx = {
        tools,
        on,
        root: {
            get(name) { return name === 'tools' ? tools : undefined; },
            on
        },
        get(name) {
            if (name === 'commands') return commands;
            if (name === 'sessionController') return controller;
            return undefined;
        }
    };

    apply(ctx, {
        registryFile: file,
        ledgerFile: join(directory, 'tasks.jsonl'),
        eventsLogFile: join(directory, 'session-events.log')
    });

    const call = async (toolName, args, callerId) => {
        const handler = handlers.get(toolName);
        assert.ok(handler, `工具未注册 ${toolName}`);
        return handler(args, { agent: { id: callerId }, name: toolName });
    };

    return {
        calls,
        call,
        directory,
        async cleanup() {
            await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
        }
    };
}

async function dispatchOne(host, text = '做一件事') {
    const dispatched = await host.call('ms2_dispatch', {
        request: JSON.stringify({ memberId: MEMBER, text })
    }, LEAD);
    assert.equal(dispatched.status, 'ok', dispatched.summary);
    const match = /requestId=(ms-[^\s]+)/.exec(dispatched.summary);
    assert.ok(match, `派工结果里应有 requestId：${dispatched.summary}`);
    return match[1];
}

async function waitFor(predicate, timeoutMs = 3000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const value = await predicate();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('WAIT_TIMEOUT');
}

test('a) completed 上报后只向 lead 投一次固定格式唤醒', async () => {
    const host = await makeHost();
    try {
        const taskRequestId = await dispatchOne(host);
        const reported = await host.call('ms2_report', {
            request: JSON.stringify({ status: 'completed', summary: '整理完了' })
        }, MEMBER);
        assert.equal(reported.status, 'ok', reported.summary);

        const wakes = host.calls.filter(item => item.request.requestId.startsWith('ms-wake-'));
        assert.equal(wakes.length, 1);
        assert.equal(wakes[0].request.sessionId, LEAD);
        assert.equal(wakes[0].request.requestId, `ms-wake-${taskRequestId}-completed`);
    // DSH 0.3 的 SessionPromptRequest.mode 只有 'queue' | 'steer'。
    assert.equal(wakes[0].request.mode, 'queue');
        const text = wakes[0].request.content[0].text;
        assert.match(text, /^\[成员上报\] /);
        assert.match(text, new RegExp(MEMBER));
        assert.match(text, new RegExp(taskRequestId));
        assert.match(text, /· completed：整理完了（详情：调用 ms2_status）$/);
        assert.doesNotMatch(text, /[\u0000-\u001f\u007f]/);
    } finally {
        await host.cleanup();
    }
});

test('b) 同一单重复上报不再唤醒第二次', async () => {
    const host = await makeHost();
    try {
        await dispatchOne(host);
        const request = JSON.stringify({ status: 'completed', summary: '同一份结论' });
        const first = await host.call('ms2_report', { request }, MEMBER);
        assert.equal(first.status, 'ok', first.summary);
        const second = await host.call('ms2_report', { request }, MEMBER);
        assert.equal(second.status, 'ok', second.summary);

        const wakes = host.calls.filter(item => item.request.requestId.startsWith('ms-wake-'));
        assert.equal(wakes.length, 1);
    } finally {
        await host.cleanup();
    }
});

test('c) 上报者就是 lead 时跳过，不调用 prompt', () => {
    let controllerCalls = 0;
    const waker = createWaker({
        getController() {
            controllerCalls += 1;
            return { prompt() { throw new Error('不应该被调用'); } };
        }
    });
    const result = waker.wake({
        leadSessionId: 'session-same',
        reporterSessionId: 'session-same',
        taskRequestId: 'ms-same',
        status: 'completed',
        state: 'completed',
        label: '主会话自己',
        summary: '自己报给自己'
    });
    assert.deepEqual(result, { status: 'skipped-self' });
    assert.equal(controllerCalls, 0);
});

test('d) prompt 抛错时上报仍成功，wakeErrors 记录失败', async () => {
    const host = await makeHost({
        prompt(request) {
            if (request.requestId.startsWith('ms-wake-')) throw new Error('lead 会话唤不醒');
            return { accepted: true };
        }
    });
    try {
        await dispatchOne(host);
        const reported = await host.call('ms2_report', {
            request: JSON.stringify({ status: 'blocked', summary: '需要主会话决定' })
        }, MEMBER);
        assert.equal(reported.status, 'ok', reported.summary);

        const status = await host.call('ms2_status', { request: '' }, LEAD);
        assert.equal(status.status, 'ok', status.summary);
        const data = JSON.parse(status.data);
        assert.ok(Array.isArray(data.wakeErrors));
        assert.equal(data.wakeErrors.length, 1);
        assert.match(data.wakeErrors[0].message, /唤不醒/);
        assert.match(data.wakeErrors[0].requestId, /^ms-wake-/);
    } finally {
        await host.cleanup();
    }
});

test('e) 超长/控制字符 summary 被截到 200 字且清洗', () => {
    let captured = null;
    const waker = createWaker({
        getController() {
            return {
                prompt(request) {
                    captured = request;
                    return { accepted: true };
                }
            };
        }
    });
    const long = `${'a'.repeat(260)}\n\t尾巴`;
    const result = waker.wake({
        leadSessionId: LEAD,
        reporterSessionId: MEMBER,
        taskRequestId: 'ms-long',
        status: 'failed',
        state: 'failed',
        label: '执行助手',
        summary: long
    });
    assert.equal(result.status, 'sent');
    const text = captured.content[0].text;
    assert.doesNotMatch(text, /[\u0000-\u001f\u007f]/);
    assert.match(text, new RegExp(`${'a'.repeat(200)}（详情`));
    assert.doesNotMatch(text, new RegExp(`${'a'.repeat(201)}`));
});

test('f) 成功上报写 wake-sent 账本，并在 ms2_status.wakeSent 可见', async () => {
    const host = await makeHost();
    try {
        const taskRequestId = await dispatchOne(host);
        const reported = await host.call('ms2_report', {
            request: JSON.stringify({ status: 'completed', summary: '整理完了' })
        }, MEMBER);
        assert.equal(reported.status, 'ok', reported.summary);

        let data;
        await waitFor(async () => {
            const status = await host.call('ms2_status', { request: '' }, LEAD);
            if (status.status !== 'ok') return false;
            data = JSON.parse(status.data);
            return Array.isArray(data.wakeSent) && data.wakeSent.length === 1;
        });
        const sent = data.wakeSent[0];
        assert.equal(sent.wakeKind, 'report');
        assert.equal(sent.outcome, 'sent');
        assert.equal(sent.taskRequestId, taskRequestId);
        assert.equal(sent.memberSessionId, MEMBER);
        assert.equal(sent.requestId, `ms-wake-${taskRequestId}-completed`);
        assert.equal(sent.summary, '整理完了');
        assert.equal(typeof sent.groupId, 'string');
        assert.deepEqual(data.wakeEvents, [], '成功唤醒不应进失败列表');

        const rows = (await readFile(join(host.directory, 'tasks.jsonl'), 'utf8'))
            .trim()
            .split('\n')
            .map(line => JSON.parse(line))
            .filter(row => row.kind === 'wake-sent');
        assert.equal(rows.length, 1, '账本里只写一行 wake-sent');
        assert.equal(rows[0].wakeKind, 'report');
        assert.equal(rows[0].taskRequestId, taskRequestId);
        assert.equal(rows[0].outcome, 'sent');
        assert.equal(typeof rows[0].at, 'string');
    } finally {
        await host.cleanup();
    }
});

test('g) wake 已投递去重表有界：超上限后旧 taskRequestId 可再投，近期仍去重', () => {
    let prompts = 0;
    const waker = createWaker({
        sentLimit: 2,
        getController() {
            return {
                prompt() {
                    prompts += 1;
                    return { accepted: true };
                }
            };
        }
    });
    const payload = id => ({
        leadSessionId: LEAD,
        reporterSessionId: MEMBER,
        taskRequestId: id,
        status: 'completed',
        state: 'completed',
        label: '执行助手',
        summary: '有界缓存测试'
    });
    assert.equal(waker.wake(payload('ms-a')).status, 'sent');
    assert.equal(waker.wake(payload('ms-a')).status, 'duplicate');
    assert.equal(waker.sentCount(), 1);
    assert.equal(waker.wake(payload('ms-b')).status, 'sent');
    assert.equal(waker.wake(payload('ms-c')).status, 'sent');
    assert.equal(waker.sentCount(), 2, '去重表最多保留 sentLimit 条');
    // a 最旧已被淘汰：可再次投递；c 仍在表内：仍判 duplicate。
    assert.equal(waker.wake(payload('ms-a')).status, 'sent');
    assert.equal(waker.wake(payload('ms-c')).status, 'duplicate');
    assert.equal(prompts, 4);
    assert.equal(waker.sentCount(), 2);
});

test('h) wake 去重表 TTL 过期后可重新投递，窗口内仍去重', () => {
    let now = 1_000_000;
    let prompts = 0;
    const waker = createWaker({
        limit: { now: () => now },
        sentTtlMs: 1000,
        getController() {
            return {
                prompt() {
                    prompts += 1;
                    return { accepted: true };
                }
            };
        }
    });
    const payload = {
        leadSessionId: LEAD,
        reporterSessionId: MEMBER,
        taskRequestId: 'ms-ttl',
        status: 'completed',
        state: 'completed',
        label: '执行助手',
        summary: 'TTL 测试'
    };
    assert.equal(waker.wake(payload).status, 'sent');
    now += 500;
    assert.equal(waker.wake(payload).status, 'duplicate');
    now += 600;
    assert.equal(waker.wake(payload).status, 'sent', 'TTL 过期后旧请求可再投');
    assert.equal(prompts, 2);
});

test('i) onSuccess：notify/report 成功各只回调一次，字段完整；抛错不影响 sent', async () => {
    // 同步 prompt：notify 成功一次。
    const successes = [];
    const waker = createWaker({
        getController() {
            return { prompt() { return { accepted: true }; } };
        },
        onSuccess(entry) {
            successes.push(entry);
        }
    });
    const base = { groupId: 'g-1', groupName: '测试整体', leadSessionId: LEAD, reporterSessionId: MEMBER, label: '执行助手' };
    const first = await waker.wakeNotify({ ...base, summary: '同步成功' });
    assert.equal(first.status, 'sent');
    assert.equal(successes.length, 1);
    assert.equal(successes[0].kind, 'notify');
    assert.equal(successes[0].outcome, 'sent');
    assert.equal(successes[0].groupId, 'g-1');
    assert.equal(successes[0].taskRequestId, null);
    assert.equal(successes[0].requestId, first.requestId);
    assert.equal(successes[0].memberSessionId, MEMBER);
    assert.equal(successes[0].summary, '同步成功');
    // 重复通知不再触发 onSuccess。
    const duplicate = await waker.wakeNotify({ ...base, summary: '同步成功' });
    assert.equal(duplicate.status, 'duplicate');
    assert.equal(successes.length, 1);

    // 异步 resolve 的 prompt：report 成功恰好回调一次。
    const reportSuccesses = [];
    const asyncWaker = createWaker({
        getController() {
            return { prompt() { return Promise.resolve({ accepted: true }); } };
        },
        onSuccess(entry) {
            reportSuccesses.push(entry);
        }
    });
    const result = asyncWaker.wake({
        leadSessionId: LEAD,
        reporterSessionId: MEMBER,
        taskRequestId: 'ms-async',
        status: 'completed',
        state: 'completed',
        label: '执行助手',
        summary: '异步成功'
    });
    assert.equal(result.status, 'sent');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(reportSuccesses.length, 1);
    assert.equal(reportSuccesses[0].kind, 'report');
    assert.equal(reportSuccesses[0].outcome, 'sent');
    assert.equal(reportSuccesses[0].taskRequestId, 'ms-async');
    assert.equal(reportSuccesses[0].requestId, 'ms-wake-ms-async-completed');
    assert.equal(reportSuccesses[0].memberSessionId, MEMBER);

    // 回调自己抛错：投递仍算成功，不影响返回。
    const throwing = createWaker({
        getController() {
            return { prompt() { return { accepted: true }; } };
        },
        onSuccess() {
            throw new Error('回调炸了');
        }
    });
    const still = await throwing.wakeNotify({ ...base, summary: '回调抛错也成功' });
    assert.equal(still.status, 'sent');
    assert.equal(throwing.errors().length, 0, 'onSuccess 抛错不能算投递失败');
});

test('j) 确定性失败退还额度：report 连续 6 次失败后第 7 次仍可发送，同一单可重试', () => {
    let attempts = 0;
    const waker = createWaker({
        getController() {
            return {
                prompt() {
                    attempts += 1;
                    if (attempts <= 6) throw new Error('boom');
                    return Promise.resolve({ accepted: true });
                }
            };
        }
    });
    const base = { leadSessionId: LEAD, reporterSessionId: MEMBER, label: '执行助手' };
    for (let index = 1; index <= 6; index += 1) {
        const failed = waker.wake({ ...base, taskRequestId: `ms-fail-${index}`, status: 'completed', state: 'completed', summary: '失败重试' });
        assert.equal(failed.status, 'error', `第 ${index} 次应失败`);
    }
    assert.equal(waker.errors().length, 6);
    const ok = waker.wake({ ...base, taskRequestId: 'ms-fail-7', status: 'completed', state: 'completed', summary: '失败重试' });
    assert.equal(ok.status, 'sent', '6 次确定性失败后不应被限流');
    assert.equal(attempts, 7);

    // 同一单第一次确定性失败后重试：不能被误判 duplicate。
    let tries = 0;
    const retryWaker = createWaker({
        getController() {
            return {
                prompt() {
                    tries += 1;
                    if (tries === 1) throw new Error('first fails');
                    return { accepted: true };
                }
            };
        }
    });
    const same = { ...base, taskRequestId: 'ms-same', status: 'completed', state: 'completed', summary: '同单重试' };
    assert.equal(retryWaker.wake(same).status, 'error');
    assert.equal(retryWaker.wake(same).status, 'sent', '确定性失败后同一 requestId 可重试');
    assert.equal(tries, 2);
});

test('k) notify 确定性失败退还额度且不占去重窗口：6 次失败后第 7 次仍可发送，同一摘要可重试', async () => {
    let attempts = 0;
    const waker = createWaker({
        getController() {
            return {
                prompt() {
                    attempts += 1;
                    if (attempts <= 6) throw new Error('boom');
                    return Promise.resolve({ accepted: true });
                }
            };
        }
    });
    const base = { groupId: 'g-x', groupName: '测试整体', leadSessionId: LEAD, reporterSessionId: MEMBER, label: '执行助手' };
    for (let index = 1; index <= 6; index += 1) {
        const failed = await waker.wakeNotify({ ...base, summary: `失败-${index}` });
        assert.equal(failed.status, 'error', `第 ${index} 次应失败`);
    }
    const ok = await waker.wakeNotify({ ...base, summary: '失败-7' });
    assert.equal(ok.status, 'sent', '6 次确定性失败后第 7 次仍可发送');
    assert.equal(attempts, 7);

    let tries = 0;
    const retryWaker = createWaker({
        getController() {
            return {
                prompt() {
                    tries += 1;
                    if (tries === 1) throw new Error('first fails');
                    return { accepted: true };
                }
            };
        }
    });
    assert.equal((await retryWaker.wakeNotify({ ...base, summary: '同一句' })).status, 'error');
    assert.equal((await retryWaker.wakeNotify({ ...base, summary: '同一句' })).status, 'sent', '确定性失败后同一摘要可重试');
    assert.equal(tries, 2);
});

test('l) notify 超时（maybeQueued）不退额度、保留去重：6 次超时后第 7 个摘要被限流', async () => {
    const timers = [];
    let attempts = 0;
    const waker = createWaker({
        timeoutMs: 5_000,
        timers: {
            setTimeout(callback) {
                timers.push(callback);
                return timers.length;
            },
            clearTimeout() {}
        },
        getController() {
            return {
                prompt() {
                    attempts += 1;
                    return new Promise(() => {});
                }
            };
        }
    });
    const base = { groupId: 'g-x', groupName: '测试整体', leadSessionId: LEAD, reporterSessionId: MEMBER, label: '执行助手' };
    for (let index = 1; index <= 6; index += 1) {
        const pending = waker.wakeNotify({ ...base, summary: `超时-${index}` });
        assert.equal(timers.length, 1, '每次通知都应登记一个看门狗');
        timers.shift()();
        const result = await pending;
        assert.equal(result.status, 'error');
        assert.equal(result.wakeCode, 'WAKE_TIMEOUT');
    }
    assert.equal(waker.errors().length, 6);
    assert.ok(waker.errors().every(entry => entry.outcome === 'timeout' && entry.maybeQueued === true));
    // 超时保留去重窗口：同一摘要立即再发判 duplicate，不消耗新 prompt。
    const duplicate = await waker.wakeNotify({ ...base, summary: '超时-1' });
    assert.equal(duplicate.status, 'duplicate');
    assert.equal(attempts, 6);
    // 超时占用额度：第 7 个不同摘要被限流。
    const limited = await waker.wakeNotify({ ...base, summary: '超时-7' });
    assert.equal(limited.status, 'rate-limited');
    assert.equal(attempts, 6);
    assert.equal(waker.errors().length, 7);
    assert.equal(waker.errors()[6].outcome, 'rate-limited');
});
