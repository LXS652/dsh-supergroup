/** 重启恢复单测：账本重放、uncertain 判定、绝不自动重发。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Coordinator } from '../src/core/coordinator.mjs';
import { SessionRegistry } from '../src/core/registry.mjs';
import { DeliveryChannel, ResultTracker } from '../src/core/delivery.mjs';
import { TaskLedger, rebuildTasks } from '../src/core/ledger.mjs';

const MEMBER = 'session-member-a';

function make(ledgerFile, calls = []) {
    const registry = new SessionRegistry({ lead: 'session-lead', members: [{ sessionId: MEMBER, label: '执行助手', roleClass: 'assistant' }] });
    const channel = new DeliveryChannel({
        prompt: async (request) => {
            calls.push(request.requestId);
            return { accepted: true };
        }
    });
    const ledger = new TaskLedger({ file: ledgerFile });
    return { coordinator: new Coordinator({ registry, channel, tracker: new ResultTracker(), ledger }), calls };
}

test('重启后：已结算的工单保持完成，不会被重放成未完成', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ms-recovery-'));
    try {
        const file = join(directory, 'tasks.jsonl');
        const first = make(file);
        await first.coordinator.dispatch(MEMBER, '工单一', { requestId: 'r-1' });
        first.coordinator.observe(MEMBER, { type: 'turn/start', data: { turn: 1 } });
        first.coordinator.observe(MEMBER, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r-1' } } });
        first.coordinator.observe(MEMBER, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '做完了' }] } } });
        first.coordinator.observe(MEMBER, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });

        // 等账本落盘（append 是异步的）
        await first.coordinator.flush();

        const second = make(file);
        const plan = await second.coordinator.recover();
        assert.deepEqual(plan, [], '已结算的工单不该进恢复清单');
        const [task] = second.coordinator.tasks();
        assert.equal(task.state, 'completed');
        assert.equal(task.result, '做完了');
        assert.equal(second.calls.length, 0, '恢复过程不得自动重发');
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('重启后：退出时仍未结算 → uncertain，需人工；幂等任务只给 retry 建议', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ms-recovery2-'));
    try {
        const file = join(directory, 'tasks.jsonl');
        const first = make(file);
        await first.coordinator.dispatch(MEMBER, '普通工单', { requestId: 'r-normal' });
        await first.coordinator.dispatch(MEMBER, '幂等工单', { requestId: 'r-idem', idempotent: true });
        await first.coordinator.flush();

        const second = make(file);
        const plan = await second.coordinator.recover();
        const byId = new Map(plan.map(item => [item.requestId, item]));
        assert.equal(byId.get('r-normal').state, 'uncertain');
        assert.equal(byId.get('r-normal').decision, 'needs_human');
        assert.equal(byId.get('r-idem').decision, 'retry');
        assert.equal(second.calls.length, 0, '即使幂等也不得自动重发，只给建议');

        // 恢复后的任务表里状态一律 uncertain，绝不冒充 completed
        for (const task of second.coordinator.tasks()) assert.equal(task.state, 'uncertain');
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('人类插话会被记进账本，重启后仍是 needs_human', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ms-recovery3-'));
    try {
        const file = join(directory, 'tasks.jsonl');
        const first = make(file);
        await first.coordinator.dispatch(MEMBER, '工单', { requestId: 'r-h' });
        first.coordinator.observe(MEMBER, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r-h' } } });
        first.coordinator.observe(MEMBER, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'human-1' } } });
        await first.coordinator.flush();

        const second = make(file);
        await second.coordinator.recover();
        const [task] = second.coordinator.tasks();
        assert.equal(task.state, 'needs_human');
        assert.equal(task.reason, 'human_interrupt');
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('旧账本没有 groupId：只有迁移整体认领，另一个整体不会复制这批工单', async () => {
    const ledger = new TaskLedger();
    await ledger.append({ kind: 'dispatch', requestId: 'r-old', sessionId: MEMBER, text: '历史工单' });
    const registry = new SessionRegistry({ lead: 'session-lead', members: [{ sessionId: MEMBER }] });
    const channel = new DeliveryChannel({ prompt: async () => ({ accepted: true }) });

    const migrated = new Coordinator({ registry, channel, tracker: new ResultTracker(), ledger, groupId: 'g-old' });
    const plan = await migrated.recover({ adoptNullGroup: true });
    assert.equal(plan.length, 1);
    assert.equal(migrated.tasks()[0].groupId, 'g-old');
    await migrated.flush();

    const other = new Coordinator({ registry, channel, tracker: new ResultTracker(), ledger, groupId: 'g-new' });
    const otherPlan = await other.recover({ adoptNullGroup: true });
    assert.deepEqual(otherPlan, [], '已经归属 g-old 的工单不能被 g-new 再认领');
    assert.equal(other.tasks().length, 0);
});

test('账本容错：半截行（上次崩溃）不影响其它记录', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ms-recovery4-'));
    try {
        const file = join(directory, 'tasks.jsonl');
        const ledger = new TaskLedger({ file });
        await ledger.append({ kind: 'dispatch', requestId: 'r-x', sessionId: MEMBER, text: 't' });
        await appendFile(file, '{"kind":"settled","requestId":"r-x"', 'utf8');
        const events = await ledger.load();
        assert.equal(events.length, 1);
        const tasks = rebuildTasks(events);
        assert.equal(tasks.get('r-x').state, 'delivered');
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('账本重放守卫：needs_human / failed / verified completed 不会被后续 settled 翻盘', () => {
    const base = { kind: 'dispatch', requestId: 'r-g', sessionId: MEMBER, text: '做一件事', idempotent: false, groupId: 'g' };
    const settled = { kind: 'settled', requestId: 'r-g', state: 'completed', turn: 2, result: '事件文本', reason: 'completed', groupId: 'g' };

    // member blocked → needs_human；旧账本里混入的 settled 不得覆盖。
    const blocked = rebuildTasks([
        base,
        { kind: 'report', requestId: 'r-g', status: 'blocked', summary: '缺权限', detail: null, turn: null, groupId: 'g' },
        settled
    ]).get('r-g');
    assert.equal(blocked.state, 'needs_human');
    assert.equal(blocked.reason, 'member_blocked');
    assert.equal(blocked.result, '缺权限');
    assert.equal(blocked.verified, false);
    assert.equal(blocked.provisional, false);

    // member failed → failed；settled 不得翻盘，也不得被后续 report 覆盖。
    const failed = rebuildTasks([
        base,
        { kind: 'report', requestId: 'r-g', status: 'failed', summary: '报错了', detail: null, turn: null, groupId: 'g' },
        settled,
        { kind: 'report', requestId: 'r-g', status: 'completed', summary: '其实好了', detail: null, turn: null, groupId: 'g' }
    ]).get('r-g');
    assert.equal(failed.state, 'failed');
    assert.equal(failed.reason, 'member_failed');
    assert.equal(failed.result, '报错了');
    assert.equal(failed.verified, false);
    assert.equal(failed.provisional, false);

    // 人工插话 → needs_human(human_interrupt)；settled 不得翻盘，人工裁决后才落 completed。
    const interrupted = rebuildTasks([
        base,
        { kind: 'human', requestId: 'r-g', evidence: { text: '人工插话' } },
        settled
    ]).get('r-g');
    assert.equal(interrupted.state, 'needs_human');
    assert.equal(interrupted.reason, 'human_interrupt');

    const resolved = rebuildTasks([
        base,
        { kind: 'human', requestId: 'r-g' },
        settled,
        { kind: 'resolve', requestId: 'r-g', state: 'completed', reason: 'human_accepted', at: '2026-01-01T00:00:00.000Z' }
    ]).get('r-g');
    assert.equal(resolved.state, 'completed');
    assert.equal(resolved.reason, 'human_accepted');
    assert.equal(resolved.verified, false);
    assert.equal(resolved.resolvedBy, 'human');

    // 人类插话打断后，人工判失败是终态：迟到的 settled 也不得把工单改回 completed。
    const rejectedAfterSettled = rebuildTasks([
        base,
        { kind: 'human', requestId: 'r-g' },
        settled,
        { kind: 'resolve', requestId: 'r-g', state: 'failed', reason: 'human_failed', at: '2026-01-01T00:00:00.000Z' }
    ]).get('r-g');
    assert.equal(rejectedAfterSettled.state, 'failed');
    assert.equal(rejectedAfterSettled.reason, 'human_failed');
    assert.equal(rejectedAfterSettled.resolvedBy, 'human');

    // 对已核实的 completed 再写一条 resolve 是伪造/迟到记录：不得改写终态。
    const forgedResolve = rebuildTasks([
        base,
        settled,
        { kind: 'resolve', requestId: 'r-g', state: 'failed', reason: 'human_failed', at: '2026-01-01T00:00:00.000Z' }
    ]).get('r-g');
    assert.equal(forgedResolve.state, 'completed');
    assert.equal(forgedResolve.verified, true);
    assert.equal(forgedResolve.reason, 'completed');
    assert.equal(forgedResolve.resolvedBy, undefined);
});

test('账本重放守卫：verified completed 是终态，provisional completed 只接受一次升级', () => {
    const base = { kind: 'dispatch', requestId: 'r-v', sessionId: MEMBER, text: '做一件事', idempotent: false };
    const verified = rebuildTasks([
        base,
        { kind: 'settled', requestId: 'r-v', state: 'completed', turn: 3, result: '事件文本一', reason: 'completed' }
    ]).get('r-v');
    assert.equal(verified.state, 'completed');
    assert.equal(verified.verified, true);
    assert.equal(verified.result, '事件文本一');

    // 已经 verified 的工单：后来的 settled / report / uncertain / human 都不能覆盖结果。
    const late = rebuildTasks([
        base,
        { kind: 'settled', requestId: 'r-v', state: 'completed', turn: 3, result: '事件文本一', reason: 'completed' },
        { kind: 'settled', requestId: 'r-v', state: 'failed', turn: 4, result: '后到的失败', reason: 'member_failed' },
        { kind: 'report', requestId: 'r-v', status: 'blocked', summary: '后到的阻塞', detail: null, turn: 4 },
        { kind: 'uncertain', requestId: 'r-v', reason: 'turn-aborted', turn: 4, result: '后到的中止' },
        { kind: 'resolve', requestId: 'r-v', state: 'failed', reason: 'human_failed', at: '2026-01-01T00:00:00.000Z' }
    ]).get('r-v');
    assert.equal(late.state, 'completed');
    assert.equal(late.verified, true);
    assert.equal(late.turn, 3);
    assert.equal(late.result, '事件文本一');
    assert.equal(late.reason, 'completed');
    assert.equal(late.resolvedBy, undefined);

    // provisional completed（成员上报）可被事件证据升级一次，也可以是 failed 降级。
    const upgraded = rebuildTasks([
        base,
        { kind: 'report', requestId: 'r-v', status: 'completed', summary: '自报完成', detail: null, turn: null },
        { kind: 'settled', requestId: 'r-v', state: 'completed', turn: 5, result: '事件文本二', reason: 'completed' }
    ]).get('r-v');
    assert.equal(upgraded.state, 'completed');
    assert.equal(upgraded.verified, true);
    assert.equal(upgraded.provisional, false);
    assert.equal(upgraded.turn, 5);
    assert.equal(upgraded.result, '事件文本二');

    const downgraded = rebuildTasks([
        base,
        { kind: 'report', requestId: 'r-v', status: 'completed', summary: '自报完成', detail: null, turn: null },
        { kind: 'settled', requestId: 'r-v', state: 'failed', turn: 5, result: '实际失败', reason: 'member_failed' }
    ]).get('r-v');
    assert.equal(downgraded.state, 'failed');
    // 与内存状态机一致：settled 证据（含失败结论）已核实，verified 记 true；
    // 失败行的终态保护靠 state==='failed'，而不是靠 verified。
    assert.equal(downgraded.verified, true);
    assert.equal(downgraded.result, '实际失败');
});

test('账本重放守卫：投递失败保留错误详情，后续任何记录都不能把它变成可结算或可重发', () => {
    const base = { kind: 'dispatch', requestId: 'r-f', sessionId: MEMBER, text: '发不出去', idempotent: true, state: 'failed', error: 'session/not-found', errorMessage: '会话不存在' };
    const failed = rebuildTasks([
        base,
        { kind: 'settled', requestId: 'r-f', state: 'completed', turn: 1, result: '不该存在', reason: 'completed' },
        { kind: 'report', requestId: 'r-f', status: 'completed', summary: '不该存在', detail: null, turn: null },
        { kind: 'uncertain', requestId: 'r-f', reason: 'turn-aborted', turn: null, result: '' },
        { kind: 'human', requestId: 'r-f' },
        { kind: 'resolve', requestId: 'r-f', state: 'completed', reason: 'human_accepted', at: '2026-01-01T00:00:00.000Z' }
    ]).get('r-f');
    assert.equal(failed.state, 'failed');
    assert.equal(failed.reason, null);
    assert.equal(failed.error, 'session/not-found');
    assert.equal(failed.errorMessage, '会话不存在');
    assert.equal(failed.verified, false);
    assert.equal(failed.provisional, false);
    assert.equal(failed.turn, null);
    assert.equal(failed.result, '');
});

test('账本容错：旧版无 state 的 dispatch 仍按 delivered 重放，不算投递失败', () => {
    const tasks = rebuildTasks([
        { kind: 'dispatch', requestId: 'r-legacy', sessionId: MEMBER, text: '旧工单' },
        { kind: 'settled', requestId: 'r-legacy', state: 'completed', turn: 1, result: '旧结果', reason: 'completed' }
    ]);
    const task = tasks.get('r-legacy');
    assert.equal(task.state, 'completed');
    assert.equal(task.verified, true);
    assert.equal(task.result, '旧结果');
    const onlyDispatch = rebuildTasks([{ kind: 'dispatch', requestId: 'r-legacy', sessionId: MEMBER, text: '旧工单' }]).get('r-legacy');
    assert.equal(onlyDispatch.state, 'delivered');
});

test('重启恢复：投递失败与 aborted 的 uncertain 都从账本恢复原状，不重发、不丢证据', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ms-recovery5-'));
    try {
        const file = join(directory, 'tasks.jsonl');
        const first = make(file);
        // 构造一次投递失败：注册表里有该成员，但宿主投递时报会话不存在。
        const missing = new SessionRegistry({ lead: 'session-lead', members: [{ sessionId: MEMBER }, { sessionId: 'session-ghost' }] });
        const failing = new Coordinator({
            registry: missing,
            channel: new DeliveryChannel({
                prompt: async () => {
                    const error = new Error('boom');
                    error.code = 'session/not-found';
                    throw error;
                }
            }),
            tracker: new ResultTracker(),
            ledger: new TaskLedger({ file })
        });
        const failedTask = await failing.dispatch('session-ghost', '发不出去', { requestId: 'r-ghost', idempotent: true });
        assert.equal(failedTask.state, 'failed');
        assert.equal(failedTask.error, 'session/not-found');
        assert.equal(failedTask.errorMessage, 'boom');
        await failing.flush();

        // 再派一单：回合进行中收到 aborted。
        await first.coordinator.dispatch(MEMBER, '长任务', { requestId: 'r-abort' });
        first.coordinator.observe(MEMBER, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r-abort' } } });
        first.coordinator.observe(MEMBER, { type: 'turn/start', data: { turn: 7 } });
        first.coordinator.observe(MEMBER, { type: 'assistant/message', data: { turn: 7, message: { content: [{ type: 'text', text: '做到一半' }] } } });
        first.coordinator.observe(MEMBER, { type: 'turn/end', data: { turn: 7, reason: 'aborted' } });
        await first.coordinator.flush();

        const second = make(file);
        const plan = await second.coordinator.recover();
        assert.equal(second.calls.length, 0, '恢复不得自动重发任何工单');
        assert.deepEqual(plan.map(item => item.requestId), ['r-abort'], '只有未结算的 r-abort 进恢复清单');
        assert.equal(plan[0].state, 'uncertain');
        assert.equal(plan[0].decision, 'needs_human');
        const byId = new Map(second.coordinator.tasks().map(task => [task.requestId, task]));
        assert.equal(byId.get('r-ghost').state, 'failed');
        assert.equal(byId.get('r-ghost').error, 'session/not-found');
        assert.equal(byId.get('r-ghost').errorMessage, 'boom');
        assert.equal(byId.get('r-ghost').idempotent, true);
        assert.equal(byId.get('r-ghost').provisional, false);
        assert.equal(byId.get('r-abort').state, 'uncertain');
        assert.equal(byId.get('r-abort').reason, 'turn-aborted');
        assert.equal(byId.get('r-abort').turn, 7);
        assert.equal(byId.get('r-abort').result, '做到一半');
        assert.equal(byId.get('r-abort').verified, false);
        assert.equal(second.coordinator.recoveryPlan().length, 1);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
