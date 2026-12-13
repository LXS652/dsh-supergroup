import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = relative => readFileSync(join(root, relative), 'utf8');

function sourceFiles(directory) {
    const found = [];
    for (const entry of readdirSync(join(root, directory))) {
        const relative = `${directory}/${entry}`;
        const full = join(root, relative);
        if (statSync(full).isDirectory()) found.push(...sourceFiles(relative));
        else if (entry.endsWith('.mjs') || entry.endsWith('.js')) found.push(relative);
    }
    return found;
}

test('DSH 0.3：宿主半不再访问 ctx.root（0.3 起访问会抛 without inject）', () => {
    for (const file of sourceFiles('src')) {
        // 只检查代码行：注释里可以提到 ctx.root 解释为何不能用。
        const code = read(file)
            .split('\n')
            .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
            .join('\n');
        assert.equal(/\bctx\.root\b/.test(code), false, `${file} 仍引用 ctx.root`);
    }
});

test('DSH 0.3：唤醒投递使用 mode:"queue"，不再使用已移除的 followup', () => {
    const wake = read('src/core/wake.mjs');
    assert.equal(/mode: 'followup'/.test(wake), false, 'wake.mjs 仍有 mode: followup');
    assert.equal((wake.match(/mode: 'queue'/g) ?? []).length, 2, 'report 与 notify 两条唤醒都应排队投递');
});

test('DSH 0.3：session/event 只在自身 ctx 注册一次，不再双处注册', () => {
    const plugin = read('src/plugin2.mjs');
    assert.ok(/for \(const target of \[ctx\]\)/.test(plugin), '事件监听应只注册一次');
    assert.equal(/\[ctx, ctx\.root\]/.test(plugin), false, '不应再尝试在 ctx.root 上注册');
});

test('DSH 0.3：package.json 声明 engines.dsh 且接受 0.3.0-rc.1', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.equal(typeof pkg.engines?.dsh, 'string');
    assert.equal(pkg.engines.dsh, '^0.3.0-rc.1');
    assert.equal(pkg.version, '1.4.0');
});
