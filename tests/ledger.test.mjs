/** 账本单测：内存上限、按 kind 取最近记录（#6）、文件尾部倒读与大行/半截行容错（#11）、wake-sent 审计。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LEDGER_MEMORY_LIMIT, TaskLedger, rebuildTasks } from '../src/core/ledger.mjs';

async function tempDir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}

test('内存镜像有上限：超过 LEDGER_MEMORY_LIMIT 后只留最近记录，顺序不变', async () => {
    assert.equal(LEDGER_MEMORY_LIMIT, 5000);
    const ledger = new TaskLedger();
    for (let index = 0; index < LEDGER_MEMORY_LIMIT + 5; index += 1) {
        await ledger.append({ kind: 'dispatch', requestId: `r-${index}`, sessionId: 's', text: 't' });
    }
    const records = await ledger.load();
    assert.equal(records.length, LEDGER_MEMORY_LIMIT);
    assert.equal(records[0].requestId, 'r-5');
    assert.equal(records[records.length - 1].requestId, `r-${LEDGER_MEMORY_LIMIT + 4}`);
    const recent = await ledger.recentKind('dispatch', 3);
    assert.deepEqual(recent.map(record => record.requestId), ['r-5002', 'r-5003', 'r-5004']);
    // 不指定 limit 时默认取最近 20 条，仍然是写入顺序（最新在后）。
    const defaulted = await ledger.recentKind('dispatch');
    assert.equal(defaulted.length, 20);
    assert.equal(defaulted[0].requestId, 'r-4985');
    assert.equal(defaulted[19].requestId, 'r-5004');
});

test('recentKind 参数校验：未知 kind / 非法 limit 不抛错，非法 limit 按默认 20', async () => {
    const ledger = new TaskLedger();
    for (let index = 0; index < 25; index += 1) {
        await ledger.append({ kind: 'wake-sent', requestId: `w-${index}` });
    }
    assert.deepEqual(await ledger.recentKind('not-a-kind'), []);
    assert.deepEqual(await ledger.recentKind(''), []);
    assert.deepEqual(await ledger.recentKind(null), []);
    assert.deepEqual(await ledger.recentKind('wake-sent', 0), (await ledger.recentKind('wake-sent', 20)));
    assert.equal((await ledger.recentKind('wake-sent', 0)).length, 20);
    assert.equal((await ledger.recentKind('wake-sent', -3)).length, 20);
    assert.equal((await ledger.recentKind('wake-sent', 3.5)).length, 20);
    assert.equal((await ledger.recentKind('wake-sent', 999)).length, 25);
    await assert.rejects(() => ledger.append({ kind: 'nope' }), /LEDGER_INVALID_KIND/);
    await assert.rejects(() => ledger.append(null), /LEDGER_INVALID_KIND/);
});

test('wake-sent 进账本可查询，但不参与工单重放；wake-failed 与 wake-sent 互不串台', async () => {
    const ledger = new TaskLedger();
    await ledger.append({ kind: 'dispatch', requestId: 'r-w', sessionId: 's', text: '工单' });
    await ledger.append({ kind: 'wake-sent', groupId: 'g', requestId: 'r-w', status: 'sent' });
    await ledger.append({ kind: 'wake-failed', groupId: 'g', requestId: 'r-w', error: 'boom' });
    await ledger.append({ kind: 'wake-sent', groupId: 'g', requestId: 'r-w', status: 'sent' });
    const records = await ledger.load();
    assert.equal(records.length, 4);
    assert.deepEqual((await ledger.recentKind('wake-sent')).map(record => record.kind), ['wake-sent', 'wake-sent']);
    assert.deepEqual((await ledger.recentKind('wake-failed')).map(record => record.error), ['boom']);
    assert.deepEqual(await ledger.recentKind('wake-sent', 1), [{ at: records[3].at, kind: 'wake-sent', groupId: 'g', requestId: 'r-w', status: 'sent' }]);
    // 重放只认工单相关 kind：wake-* 不应生成或改写任何工单。
    const tasks = rebuildTasks(records);
    assert.equal(tasks.size, 1);
    assert.equal(tasks.get('r-w').state, 'delivered');
});

test('文件账本：recentKind 按 kind 过滤、按写入顺序返回、limit 生效，缺文件返回空', async () => {
    const directory = await tempDir('ms-ledger-');
    try {
        const file = join(directory, 'tasks.jsonl');
        const ledger = new TaskLedger({ file });
        assert.deepEqual(await ledger.load(), []);
        assert.deepEqual(await ledger.recentKind('wake-failed'), []);
        assert.equal(ledger.persistent, true);
        const expected = [];
        for (let index = 0; index < 12; index += 1) {
            if (index % 3 === 0) {
                await ledger.append({ kind: 'dispatch', requestId: `r-${index}`, sessionId: 's', text: 't' });
            } else if (index % 3 === 1) {
                await ledger.append({ kind: 'wake-failed', requestId: `w-${index}`, groupId: 'g', error: `e-${index}` });
                expected.push(`e-${index}`);
            } else {
                await ledger.append({ kind: 'wake-sent', requestId: `s-${index}`, groupId: 'g' });
            }
        }
        assert.deepEqual((await ledger.recentKind('wake-failed')).map(record => record.error), expected);
        assert.deepEqual((await ledger.recentKind('wake-failed', 2)).map(record => record.error), expected.slice(-2));
        assert.deepEqual(await ledger.recentKind('wake-sent', 100), (await ledger.load()).filter(record => record.kind === 'wake-sent'));
        assert.deepEqual((await ledger.recentKind('dispatch', 2)).map(record => record.requestId), ['r-6', 'r-9']);
        assert.deepEqual(await ledger.recentKind('report'), []);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('文件尾部倒读：跨 64KB 块边界的记录（含中文与 emoji 多字节字符）不被切坏', async () => {
    const directory = await tempDir('ms-ledger-chunk-');
    try {
        const file = join(directory, 'tasks.jsonl');
        // 每条 ~1.3KB，200 条 → 约 260KB，横跨多个块；chunk 边界必然落在某些多字节字符或行中间。
        const lines = [];
        for (let index = 0; index < 200; index += 1) {
            const text = `第${index}条-工单正文-${'汉字😀abc'.repeat(90)}`;
            lines.push(JSON.stringify({ at: '2026-01-01T00:00:00.000Z', kind: 'wake-failed', requestId: `w-${index}`, groupId: 'g', error: text }));
        }
        await writeFile(file, `${lines.join('\n')}\n`, 'utf8');
        const ledger = new TaskLedger({ file });
        const recent = await ledger.recentKind('wake-failed', 5);
        assert.deepEqual(recent.map(record => record.requestId), ['w-195', 'w-196', 'w-197', 'w-198', 'w-199']);
        for (const record of recent) {
            const index = Number(record.requestId.slice(2));
            assert.equal(record.error, `第${index}条-工单正文-${'汉字😀abc'.repeat(90)}`);
        }
        // 跨块的超长单行（~110KB，比一个读取块还大）：倒读必须拼完整行。
        const bigText = `大记录-${'边界汉字😀'.repeat(16000)}`;
        const big = { at: '2026-01-01T00:00:00.000Z', kind: 'dispatch', requestId: 'r-big', sessionId: 's', text: bigText };
        await appendFile(file, `${JSON.stringify(big)}\n`, 'utf8');
        for (let index = 0; index < 20; index += 1) {
            await appendFile(file, `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', kind: 'wake-sent', requestId: `after-${index}` })}\n`, 'utf8');
        }
        const [found] = await ledger.recentKind('dispatch', 1);
        assert.equal(found.requestId, 'r-big');
        assert.equal(found.text, bigText);
        assert.equal((await ledger.load()).length, 221);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('文件尾部倒读：半截行（开头/中间/末尾）、无换行末行、空行都不影响其它记录', async () => {
    const directory = await tempDir('ms-ledger-torn-');
    try {
        const file = join(directory, 'tasks.jsonl');
        const a = { at: '2026-01-01T00:00:00.000Z', kind: 'wake-failed', requestId: 'w-a', error: '第一条' };
        const b = { at: '2026-01-01T00:00:00.000Z', kind: 'wake-failed', requestId: 'w-b', error: '第二条' };
        const c = { at: '2026-01-01T00:00:00.000Z', kind: 'wake-sent', requestId: 'w-c' };
        await writeFile(
            file,
            `{"kind":"wake-failed","requestId":"half-at-start"\n${JSON.stringify(a)}\n\n{"kind":"wake-failed","requestId":"half-in-middle","error":\n${JSON.stringify(b)}\n${JSON.stringify(c)}\n{"kind":"wake-failed","requestId":"half-at-end"`,
            'utf8'
        );
        const ledger = new TaskLedger({ file });
        assert.deepEqual((await ledger.recentKind('wake-failed')).map(record => record.requestId), ['w-a', 'w-b']);
        assert.deepEqual((await ledger.recentKind('wake-failed', 1)).map(record => record.requestId), ['w-b']);
        assert.deepEqual((await ledger.load()).map(record => record.requestId), ['w-a', 'w-b', 'w-c']);

        // 末行没有换行符：仍要能读到。
        await writeFile(file, `${JSON.stringify(a)}\n${JSON.stringify(b)}`, 'utf8');
        assert.deepEqual((await ledger.recentKind('wake-failed')).map(record => record.requestId), ['w-a', 'w-b']);
        // 只有一条无换行记录 / 空文件 / 只有换行。
        await writeFile(file, JSON.stringify(b), 'utf8');
        assert.deepEqual((await ledger.recentKind('wake-failed', 5)).map(record => record.requestId), ['w-b']);
        await writeFile(file, '', 'utf8');
        assert.deepEqual(await ledger.recentKind('wake-failed'), []);
        await writeFile(file, '\n\n\n', 'utf8');
        assert.deepEqual(await ledger.recentKind('wake-failed'), []);
        assert.deepEqual(await ledger.load(), []);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('recentKind 等待排队写入：append 后不 await 立刻查询也能看到最新记录', async () => {
    const directory = await tempDir('ms-ledger-queue-');
    try {
        const file = join(directory, 'tasks.jsonl');
        const ledger = new TaskLedger({ file });
        for (let index = 0; index < 10; index += 1) {
            void ledger.append({ kind: 'wake-sent', requestId: `q-${index}` });
        }
        void ledger.append({ kind: 'wake-failed', requestId: 'q-fail', error: 'x' });
        const sent = await ledger.recentKind('wake-sent');
        assert.deepEqual(sent.map(record => record.requestId), Array.from({ length: 10 }, (_, index) => `q-${index}`));
        assert.deepEqual((await ledger.recentKind('wake-failed')).map(record => record.requestId), ['q-fail']);
        // 落盘顺序与调用顺序一致。
        const raw = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.deepEqual(raw.map(record => record.requestId), [...Array.from({ length: 10 }, (_, index) => `q-${index}`), 'q-fail']);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('大文件只读尾部：600 条记录里 recentKind 只返回最近 N 条匹配，不整本读也能取对', async () => {
    const directory = await tempDir('ms-ledger-big-');
    try {
        const file = join(directory, 'tasks.jsonl');
        const lines = [];
        for (let index = 0; index < 600; index += 1) {
            const record = index % 100 === 0
                ? { at: '2026-01-01T00:00:00.000Z', kind: 'wake-failed', requestId: `big-${index}`, groupId: 'g', error: `e-${index}` }
                : { at: '2026-01-01T00:00:00.000Z', kind: 'wake-sent', requestId: `big-${index}`, groupId: 'g', status: 'sent' };
            lines.push(JSON.stringify(record));
        }
        await writeFile(file, `${lines.join('\n')}\n`, 'utf8');
        const ledger = new TaskLedger({ file });
        assert.deepEqual((await ledger.recentKind('wake-failed', 3)).map(record => record.requestId), ['big-300', 'big-400', 'big-500']);
        assert.deepEqual((await ledger.recentKind('wake-failed', 10)).map(record => record.requestId), ['big-0', 'big-100', 'big-200', 'big-300', 'big-400', 'big-500']);
        const sent = await ledger.recentKind('wake-sent', 2);
        assert.deepEqual(sent.map(record => record.requestId), ['big-598', 'big-599']);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('账本容错：未知 kind、损坏 JSON 行被 load 与 recentKind 一致跳过；load 文件模式不受内存上限影响', async () => {
    const directory = await tempDir('ms-ledger-tolerance-');
    try {
        const file = join(directory, 'tasks.jsonl');
        const lines = [
            JSON.stringify({ kind: 'dispatch', requestId: 'r-1', sessionId: 's', text: 't' }),
            JSON.stringify({ kind: 'legacy-unknown', requestId: 'r-2' }),
            '{not json',
            JSON.stringify({ kind: 'wake-failed', requestId: 'w-1', error: 'e' })
        ];
        await writeFile(file, `${lines.join('\n')}\n`, 'utf8');
        const ledger = new TaskLedger({ file });
        assert.deepEqual((await ledger.load()).map(record => record.kind), ['dispatch', 'wake-failed']);
        assert.deepEqual((await ledger.recentKind('wake-failed')).map(record => record.requestId), ['w-1']);
        assert.deepEqual(await ledger.recentKind('legacy-unknown'), []);
        assert.equal((await ledger.recentKind('dispatch')).length, 1);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
