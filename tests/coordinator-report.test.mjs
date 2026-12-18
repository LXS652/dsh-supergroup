/** 成员上报：状态机、幂等、身份边界、账本失败与对账复核。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Coordinator } from '../src/core/coordinator.mjs';
import { SessionRegistry } from '../src/core/registry.mjs';
import { DeliveryChannel, ResultTracker } from '../src/core/delivery.mjs';
import { TaskLedger, rebuildTasks } from '../src/core/ledger.mjs';

function setup({ prompt, ledger } = {}) {
    const registry = new SessionRegistry({
        lead: 'session-lead-a',
        members: [
            { sessionId: 'session-member-a', label: '执行助手', roleClass: 'assistant' },
            { sessionId: 'persona-mailbox', label: '人设邮箱', roleClass: 'persona' }
        ]
    });
    const channel = new DeliveryChannel({ prompt: prompt ?? (async () => ({ accepted: true })) });
    const tracker = new ResultTracker();
    return new Coordinator({ registry, channel, tracker, ledger, groupId: 'g-test' });
}

async function deliver(coordinator, member = 'session-member-a', requestId = 'r-1') {
    return coordinator.dispatch(member, '做一件事', { requestId });
}

function report(coordinator, patch = {}) {
    return coordinator.report('session-member-a', {
        status: 'completed',
        summary: '已完成，证据见 detail',
        detail: { ok: true },
        ...patch
    });
}

function taskOf(coordinator, requestId) {
    return coordinator.tasks().find(task => task.requestId === requestId);
}

test('completed 上报：终态但标未核实，账本记 report 而不是 settled', async () => {
    const ledger = new TaskLedger();
    const coordinator = setup({ ledger });
    await deliver(coordinator, 'session-member-a', 'r-c1');
    const outcome = await report(coordinator, { summary: '做完了' });
    assert.equal(outcome.taskState, 'completed');
    assert.equal(outcome.provisional, true);
    assert.equal(outcome.duplicate, false);
    const task = taskOf(coordinator, 'r-c1');
    assert.equal(task.state, 'completed');
    assert.equal(task.provisional, true);
    assert.equal(task.verified, false);
    assert.equal(task.source, 'member-report');
    assert.equal(task.result, '做完了');
    const records = await ledger.load();
    assert.equal(records.filter(record => record.kind === 'report').length, 1);
    assert.equal(records.filter(record => record.kind === 'settled').length, 0);
});

test('blocked 上报：进入 needs_human，reason 标记 member_blocked', async () => {
    const coordinator = setup();
    await deliver(coordinator, 'session-member-a', 'r-c2');
    await report(coordinator, { status: 'blocked', summary: '缺少权限' });
    const task = taskOf(coordinator, 'r-c2');
    assert.equal(task.state, 'needs_human');
    assert.equal(task.reason, 'member_blocked');
    assert.equal(task.provisional, false);
});

test('failed 上报：直接失败，provisional 为 false', async () => {
    const coordinator = setup();
    await deliver(coordinator, 'session-member-a', 'r-c3');
    await report(coordinator, { status: 'failed', summary: '命令报错' });
    const task = taskOf(coordinator, 'r-c3');
    assert.equal(task.state, 'failed');
    assert.equal(task.reason, 'member_failed');
    assert.equal(task.provisional, false);
});

test('幂等：同一 reportKey 重复上报返回 duplicate，不追加第二条 report', async () => {
    const ledger = new TaskLedger();
    const coordinator = setup({ ledger });
    await deliver(coordinator, 'session-member-a', 'r-c4');
    await report(coordinator, { summary: '同样内容' });
    const again = await report(coordinator, { summary: '同样内容' });
    assert.equal(again.duplicate, true);
    const records = await ledger.load();
    assert.equal(records.filter(record => record.kind === 'report').length, 1);
});

test('冲突：不同 reportKey 的二次上报被拒绝，不覆盖已有终态', async () => {
    const coordinator = setup();
    await deliver(coordinator, 'session-member-a', 'r-c5');
    await report(coordinator, { summary: '第一次' });
    await assert.rejects(
        report(coordinator, { summary: '第二次' }),
        error => error.code === 'REPORT_CONFLICT'
    );
    assert.equal(taskOf(coordinator, 'r-c5').result, '第一次');
});

test('无在途：名下没有工单时直接报 REPORT_NO_TASK，账本不新增', async () => {
    const ledger = new TaskLedger();
    const coordinator = setup({ ledger });
    await assert.rejects(
        report(coordinator, { summary: '空报' }),
        error => error.code === 'REPORT_NO_TASK'
    );
    assert.equal((await ledger.load()).filter(record => record.kind === 'report').length, 0);
});

test('消歧：两条在途时带自己的 requestId 只结算指定那一条', async () => {
    const coordinator = setup();
    await deliver(coordinator, 'session-member-a', 'r-pick-1');
    await deliver(coordinator, 'session-member-a', 'r-pick-2');
    const outcome = await report(coordinator, { requestId: 'r-pick-2', summary: '只报第二单' });
    assert.equal(outcome.requestId, 'r-pick-2');
    assert.equal(taskOf(coordinator, 'r-pick-1').state, 'delivered');
    assert.equal(taskOf(coordinator, 'r-pick-2').state, 'completed');
});

test('身份边界：requestId 只能在自己的单里查，查别人的单报 REPORT_NO_TASK', async () => {
    const coordinator = setup();
    await deliver(coordinator, 'persona-mailbox', 'r-other');
    await assert.rejects(
        coordinator.report('session-member-a', {
            status: 'completed',
            summary: '冒领',
            requestId: 'r-other'
        }),
        error => error.code === 'REPORT_NO_TASK'
    );
});

test('歧义：不带 requestId 且名下多条在途时返回候选 requestId', async () => {
    const coordinator = setup();
    await deliver(coordinator, 'session-member-a', 'r-m1');
    await deliver(coordinator, 'session-member-a', 'r-m2');
    await assert.rejects(
        report(coordinator),
        error => error.code === 'REPORT_AMBIGUOUS'
            && error.data.requestIds.slice().sort().join(',') === 'r-m1,r-m2'
    );
});

test('账本失败：返回 REPORT_LEDGER_FAILED，内存状态保持 delivered', async () => {
    const brokenLedger = { append: async () => { throw new Error('disk full'); } };
    const coordinator = setup({ ledger: brokenLedger });
    await deliver(coordinator, 'session-member-a', 'r-c8');
    await assert.rejects(
        report(coordinator, { summary: '写不进去' }),
        error => error.code === 'REPORT_LEDGER_FAILED'
    );
    const task = taskOf(coordinator, 'r-c8');
    assert.equal(task.state, 'delivered');
    assert.equal(task.result, '');
});

test('重启后的 uncertain 上报：source 标 member-report-after-restart', async () => {
    const ledger = new TaskLedger();
    const first = setup({ ledger });
    await deliver(first, 'session-member-a', 'r-c9');
    await first.flush();
    const restarted = setup({ ledger });
    await restarted.recover();
    assert.equal(taskOf(restarted, 'r-c9').state, 'uncertain');
    const outcome = await report(restarted, { summary: '重启后补报' });
    assert.equal(outcome.source, 'member-report-after-restart');
    assert.equal(taskOf(restarted, 'r-c9').state, 'completed');
});

test('对账复核：provisional completed 被 turn/end 证据升级为 verified', async () => {
    const coordinator = setup();
    await deliver(coordinator, 'session-member-a', 'r-c10');
    await report(coordinator, { summary: '我先说完成了' });
    assert.equal(taskOf(coordinator, 'r-c10').verified, false);
    const events = [
        { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r-c10' } } },
        { type: 'turn/start', data: { turn: 12 } },
        { type: 'assistant/message', data: { turn: 12, message: { content: [{ type: 'text', text: '实际完成文本' }] } } },
        { type: 'turn/end', data: { turn: 12, reason: 'completed' } }
    ];
    const outcome = await coordinator.reconcileFromHistory('r-c10', events);
    assert.equal(outcome.state, 'settled');
    const task = taskOf(coordinator, 'r-c10');
    assert.equal(task.state, 'completed');
    assert.equal(task.provisional, false);
    assert.equal(task.verified, true);
    assert.equal(task.result, '实际完成文本');
});

/** 模拟一张工单对应的完整回合：锚点 user/message → turn/start → assistant/message → turn/end。 */
function turnEvents(requestId, turn, { text = '', reason = 'completed' } = {}) {
    const events = [
        { type: 'user/message', data: { turn, source: { kind: 'user', rpcId: requestId } } },
        { type: 'turn/start', data: { turn } }
    ];
    if (text.length > 0) {
        events.push({
            type: 'assistant/message',
            data: { turn, message: { content: [{ type: 'text', text }] } }
        });
    }
    events.push({ type: 'turn/end', data: { turn, reason } });
    return events;
}

test('blocked 上报后同回合 turn/end(completed) 不得翻盘：内存、重放、对账都保持 needs_human', async () => {
    const ledger = new TaskLedger();
    const coordinator = setup({ ledger });
    await deliver(coordinator, 'session-member-a', 'r-block-1');
    const reported = await report(coordinator, { requestId: 'r-block-1', status: 'blocked', summary: '缺少写权限，需要人工处理' });
    assert.equal(reported.taskState, 'needs_human');
    // 成员上报 blocked 之后，同一回合随后正常收尾；tracker 已放弃跟踪，turn/end 不得把它结算成 completed。
    for (const event of turnEvents('r-block-1', 3, { text: '顺手把能做的做了', reason: 'completed' })) {
        coordinator.observe('session-member-a', event);
    }
    const task = taskOf(coordinator, 'r-block-1');
    assert.equal(task.state, 'needs_human');
    assert.equal(task.reason, 'member_blocked');
    assert.equal(task.result, '缺少写权限，需要人工处理');
    assert.equal(task.provisional, false);
    assert.equal(task.verified, false);
    await coordinator.flush();

    const records = await ledger.load();
    assert.equal(records.filter(record => record.kind === 'settled').length, 0, 'blocked 后不得写 settled');
    // 账本重放：即使账本里混入一条旧版本写下的 settled(completed)，也不得覆盖 needs_human。
    const forged = [
        ...records,
        {
            at: new Date().toISOString(),
            kind: 'settled',
            requestId: 'r-block-1',
            state: 'completed',
            turn: 3,
            result: '顺手把能做的做了',
            reason: 'completed'
        }
    ];
    const rebuilt = rebuildTasks(forged).get('r-block-1');
    assert.equal(rebuilt.state, 'needs_human');
    assert.equal(rebuilt.reason, 'member_blocked');
    assert.equal(rebuilt.result, '缺少写权限，需要人工处理');
    assert.equal(rebuilt.verified, false);

    // 对账也不能绕开 needs_human：有完整 completed 历史也只回 skipped。
    const reconciled = await coordinator.reconcileFromHistory('r-block-1', turnEvents('r-block-1', 3, { text: '顺手把能做的做了' }));
    assert.equal(reconciled.state, 'skipped');
    assert.equal(taskOf(coordinator, 'r-block-1').state, 'needs_human');

    // 人工裁决仍可接受，采用成员上报的结论与摘要。
    const resolved = coordinator.resolveHuman('r-block-1', 'accept');
    assert.equal(resolved.state, 'completed');
    assert.equal(resolved.reason, 'human_accepted');
    assert.equal(resolved.result, '缺少写权限，需要人工处理');
    assert.equal(resolved.resolvedBy, 'human');
});

test('failed 上报后同回合 turn/end(completed) 不得翻盘：内存与重放都保持 failed', async () => {
    const ledger = new TaskLedger();
    const coordinator = setup({ ledger });
    await deliver(coordinator, 'session-member-a', 'r-fail-1');
    const reported = await report(coordinator, { requestId: 'r-fail-1', status: 'failed', summary: '命令报错：exit 1' });
    assert.equal(reported.taskState, 'failed');
    for (const event of turnEvents('r-fail-1', 5, { text: '最后一条输出', reason: 'completed' })) {
        coordinator.observe('session-member-a', event);
    }
    const task = taskOf(coordinator, 'r-fail-1');
    assert.equal(task.state, 'failed');
    assert.equal(task.reason, 'member_failed');
    assert.equal(task.provisional, false);
    assert.equal(task.verified, false);
    assert.equal(task.result, '命令报错：exit 1');
    await coordinator.flush();

    const records = await ledger.load();
    assert.equal(records.filter(record => record.kind === 'settled').length, 0);
    const forged = [
        ...records,
        {
            at: new Date().toISOString(),
            kind: 'settled',
            requestId: 'r-fail-1',
            state: 'completed',
            turn: 5,
            result: '最后一条输出',
            reason: 'completed'
        }
    ];
    const rebuilt = rebuildTasks(forged).get('r-fail-1');
    assert.equal(rebuilt.state, 'failed');
    assert.equal(rebuilt.reason, 'member_failed');
    assert.equal(rebuilt.verified, false);
    assert.equal(rebuilt.result, '命令报错：exit 1');

    // failed 不是待人工事项：对账跳过、人工不能 accept、另一次上报也翻不了案。
    const reconciled = await coordinator.reconcileFromHistory('r-fail-1', turnEvents('r-fail-1', 5, { text: '最后一条输出' }));
    assert.equal(reconciled.state, 'skipped');
    assert.throws(() => coordinator.resolveHuman('r-fail-1', 'accept'), /COORDINATOR_NOT_NEEDS_HUMAN/);
    await assert.rejects(
        () => report(coordinator, { requestId: 'r-fail-1', status: 'completed', summary: '其实完成了' }),
        /REPORT_CONFLICT/
    );
    assert.equal(taskOf(coordinator, 'r-fail-1').state, 'failed');
    assert.equal(taskOf(coordinator, 'r-fail-1').result, '命令报错：exit 1');
    await coordinator.flush();
    assert.equal((await ledger.load()).filter(record => record.kind === 'settled').length, 0);
});

test('对账遇到 aborted：delivered 工单降为 uncertain 并留证，不写 failed 结算；completed 历史仍可收敛', async () => {
    const ledger = new TaskLedger();
    const coordinator = setup({ ledger });
    await deliver(coordinator, 'session-member-a', 'r-abort-reconcile');
    const abortedEvents = turnEvents('r-abort-reconcile', 9, { text: '只写了一半', reason: 'aborted' });
    const outcome = await coordinator.reconcileFromHistory('r-abort-reconcile', abortedEvents);
    assert.equal(outcome.state, 'uncertain');
    const task = taskOf(coordinator, 'r-abort-reconcile');
    assert.equal(task.state, 'uncertain');
    assert.equal(task.reason, 'turn-aborted');
    assert.equal(task.turn, 9);
    assert.equal(task.result, '只写了一半');
    assert.equal(task.provisional, false);
    assert.equal(task.verified, false);
    assert.equal(coordinator.outstanding().length, 1);
    assert.equal(coordinator.recoveryPlan().length, 1);
    await coordinator.flush();
    const records = await ledger.load();
    assert.equal(records.filter(record => record.kind === 'settled').length, 0, 'aborted 不得写 settled');
    const uncertain = records.filter(record => record.kind === 'uncertain');
    assert.equal(uncertain.length, 1);
    assert.equal(uncertain[0].requestId, 'r-abort-reconcile');
    assert.equal(uncertain[0].reason, 'turn-aborted');
    assert.equal(uncertain[0].turn, 9);
    assert.equal(uncertain[0].result, '只写了一半');

    // 同一份 aborted 历史再次对账：不能自动收敛成 completed 或 failed。
    const again = await coordinator.reconcileFromHistory('r-abort-reconcile', abortedEvents);
    assert.equal(again.state, 'unconfirmed');
    assert.equal(taskOf(coordinator, 'r-abort-reconcile').state, 'uncertain');
    assert.equal((await ledger.load()).filter(record => record.kind === 'settled').length, 0);
    await coordinator.flush();

    // 历史出现完整 completed 证据后，uncertain 仍可自动收敛为 verified completed。
    const settled = await coordinator.reconcileFromHistory('r-abort-reconcile', turnEvents('r-abort-reconcile', 9, { text: '最终完成了', reason: 'completed' }));
    assert.equal(settled.state, 'settled');
    const done = taskOf(coordinator, 'r-abort-reconcile');
    assert.equal(done.state, 'completed');
    assert.equal(done.provisional, false);
    assert.equal(done.verified, true);
    assert.equal(done.result, '最终完成了');
    // 收敛前的 uncertain 来源仍保留为证据；完成原因单独记。
    assert.equal(done.reason, 'turn-aborted');
    assert.equal(done.priorReason, 'turn-aborted');
    assert.equal(done.settlementReason, 'completed');
    const settledRows = (await ledger.load()).filter(record => record.kind === 'settled');
    assert.equal(settledRows.length, 1);
    assert.equal(settledRows[0].reason, 'turn-aborted');
    assert.equal(settledRows[0].priorReason, 'turn-aborted');
    assert.equal(settledRows[0].settlementReason, 'completed');
    assert.equal(settledRows[0].state, 'completed');
});

test('对账遇到 aborted 但历史里没有该回合：仍是 missing，不算成员失败', async () => {
    const ledger = new TaskLedger();
    const coordinator = setup({ ledger });
    await deliver(coordinator, 'session-member-a', 'r-abort-missing');
    // 只有别的工单的 aborted 回合。
    const otherEvents = turnEvents('r-other', 2, { text: '别的任务', reason: 'aborted' });
    const outcome = await coordinator.reconcileFromHistory('r-abort-missing', otherEvents);
    assert.equal(outcome.state, 'missing');
    const task = taskOf(coordinator, 'r-abort-missing');
    assert.equal(task.state, 'delivered');
    assert.notEqual(task.verified, true);
    await coordinator.flush();
    const records = await ledger.load();
    assert.equal(records.filter(record => record.kind === 'settled').length, 0);
    assert.equal(records.filter(record => record.kind === 'uncertain').length, 0);
});
