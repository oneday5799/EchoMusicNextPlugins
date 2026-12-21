import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// 宿主 AppearanceHost 把皮肤加载期的任何 QML 警告判为「加载失败」并下线皮肤。
// 实机教训两次，形态不同：
//   1) LyricFlow 里 onWidthChanged 紧挨着写了两遍；
//   2) AmlGroupView 已有的 onWidthChanged: reportMeasure() 之后隔了一行注释和一条
//      property 声明，又写了第二个 onWidthChanged —— 第一版扫描器只认「紧邻」，
//      这个形态直接漏判，装机才炸出 "Type LyricFlow unavailable"。
// Qt 报 "Property value set multiple times"。qmllint 退出码 0 不报，qmlscene 解析不了
// 宿主内置模块（EchoMusic.* 编进 exe，-I 指不到），只能在这里静态拦。
//
// 判据：按花括号栈确定「当前对象」，同一对象内同名信号处理器声明两次即重复。
// 兄弟对象各写一次 onTriggered（多个 Timer）落在各自的作用域里，不会误报；
// 嵌套对象里的同名声明属于内层对象，也不算。
const PLUGIN_ROOT = fileURLToPath(new URL('../plugins/', import.meta.url));
const DECL = /^( {4,})on([A-Z]\w*(?:Changed)?):/;
// 对象/成员声明行：`Foo {`、`foo: Bar {`、`onXChanged: {`、裸 `{`
const OPENER = /\{\s*$/;

export function duplicateHandlers(source) {
  const dups = [];
  const lines = source.split(/\r?\n/);
  // 栈顶 = 当前所属对象的作用域 id；每开一个块分配新 id
  let nextId = 1;
  let stack = [{ id: 0, indent: -1 }];
  const seen = new Map(); // scopeId -> Map(signal -> firstLine)
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*'))
      continue;

    const m = DECL.exec(raw);
    if (m) {
      const scope = stack[stack.length - 1];
      const name = `on${m[2]}`;
      let perScope = seen.get(scope.id);
      if (!perScope) {
        perScope = new Map();
        seen.set(scope.id, perScope);
      }
      if (perScope.has(name)) dups.push({ signal: name, first: perScope.get(name), line: idx + 1 });
      else perScope.set(name, idx + 1);
    }

    // 花括号净增减决定作用域进出；一行内配对的（对象字面量、`})`）净值为 0
    const delta = (raw.match(/\{/g) || []).length - (raw.match(/\}/g) || []).length;
    if (delta > 0) {
      // 一行开多个块（罕见）按净数压栈
      for (let k = 0; k < delta; k++) stack.push({ id: nextId++, indent: -1 });
    } else if (delta < 0) {
      for (let k = 0; k < -delta && stack.length > 1; k++) stack.pop();
    }
  }
  return dups;
}

// 兼容旧名字：等价于 duplicateHandlers（不再要求相邻）
export const adjacentDuplicateHandlers = duplicateHandlers;

async function qmlFiles(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await qmlFiles(full, out);
    else if (entry.name.endsWith('.qml')) out.push(full);
  }
  return out;
}

test('插件 QML 同一对象内不得重复声明同名信号处理器', async () => {
  const files = await qmlFiles(PLUGIN_ROOT);
  assert.ok(files.length > 30, `应扫描到插件 QML（实际 ${files.length}）`);
  const problems = [];
  for (const file of files) {
    for (const d of duplicateHandlers(await readFile(file, 'utf8')))
      problems.push(
        `${path.relative(PLUGIN_ROOT, file)}: ${d.signal} 重复声明（第 ${d.first} 与 ${d.line} 行）`,
      );
  }
  assert.deepEqual(
    problems,
    [],
    `同一对象内重复的 onChanged 会让皮肤判加载失败：\n${problems.join('\n')}`,
  );
});

test('扫描器：抓非相邻重复（第二次实机事故的确切形态）', () => {
  // 中间隔着注释 + 一条 property 声明，不再是「紧邻」
  assert.deepEqual(
    duplicateHandlers(
      [
        'Item {',
        '    onWidthChanged: reportMeasure()',
        '    // SPIKE comment line',
        '    property int padProbe: 0',
        '    onWidthChanged: {',
        '        padProbe += 1',
        '    }',
        '}',
      ].join('\n'),
    ),
    [{ signal: 'onWidthChanged', first: 2, line: 5 }],
  );
  // 中间隔着别的信号声明，仍属同一对象
  assert.deepEqual(
    duplicateHandlers(
      [
        'Item {',
        '    onWidthChanged: 1',
        '    onHeightChanged: 2',
        '    onWidthChanged: 3',
        '}',
      ].join('\n'),
    ),
    [{ signal: 'onWidthChanged', first: 2, line: 4 }],
  );
});

test('扫描器：不误报兄弟对象、嵌套对象与注释分隔', () => {
  // 两个兄弟 Timer 各写 onTriggered：各自作用域，不是重复
  assert.deepEqual(
    duplicateHandlers(
      [
        'Item {',
        '    Timer {',
        '        onTriggered: a()',
        '    }',
        '    Timer {',
        '        onTriggered: b()',
        '    }',
        '}',
      ].join('\n'),
    ),
    [],
  );
  // 嵌套对象里的同名声明属于内层
  assert.deepEqual(
    duplicateHandlers(
      [
        'Item {',
        '    onWidthChanged: 1',
        '    Item {',
        '        onWidthChanged: 3',
        '    }',
        '}',
      ].join('\n'),
    ),
    [],
  );
  // 一行内配对的块（对象字面量 / 立即调用）不改变作用域
  assert.deepEqual(
    duplicateHandlers(
      ['Item {', '    onWidthChanged: 1', '    property var s: ({ a: 1 })', '}'].join('\n'),
    ),
    [],
  );
  // 同层不同信号不算重复
  assert.deepEqual(
    duplicateHandlers(
      ['Item {', '    onWidthChanged: 1', '    onHeightChanged: 2', '}'].join('\n'),
    ),
    [],
  );
  // Connections 里的 function onX 不是成员声明，不参与判定
  assert.deepEqual(
    duplicateHandlers(
      [
        'Item {',
        '    Connections {',
        '        target: t',
        '        function onWidthChanged(): void { a() }',
        '    }',
        '    onWidthChanged: 1',
        '}',
      ].join('\n'),
    ),
    [],
  );
});

// 宿主 0.1.16（宿主提交 7703a1df）移除全量监听接口：ctx.onPlayerChanged、
// player.changed / player.eventOccurred、page.changed、part.changed、
// ui.parts.observe。迁移指南口径：「引用已删除信号的 QML 可能无法加载或停止更新」，
// 而 AppearanceHost 把皮肤加载期的 QML 警告直接判为加载失败。实机 2026-12-22
// 02:36:42 就是 LyricFlow 里残留的 onEventOccurred 让整款皮肤下线：
//   Appearance <key>:skin:apple-music … LyricFlow.qml:462:5: QML Connections:
//   Detected function "onEventOccurred" … no signal of the target matches the name
// 配置与读模型等对象仍各有自己的 changed（EchoPluginReadModel::changed、glyph 租约
// changed），所以不能一刀切禁 onChanged——只按 Connections 的 target 归属判定。
const REMOVED_JS = [
  [/\bonPlayerChanged\b/, 'ctx.onPlayerChanged'],
  [/\bplayer\.changed\b/, 'player.changed'],
  [/\bplayer\.eventOccurred\b/, 'player.eventOccurred'],
  [/\bpage\.changed\b/, 'page.changed'],
  [/\bpart\.changed\b/, 'part.changed'],
  [/\bparts\.observe\s*\(/, 'ui.parts.observe'],
];
// target 表达式以这三个名字收尾时，它的 changed / eventOccurred 已由宿主删除
const REMOVED_OWNER = /(?:^|\.)(?:player|page|part)$/;
const REMOVED_HANDLER = /^\s*(?:function\s+)?(onChanged|onEventOccurred)\b/;

function connectionsBlocks(source) {
  const out = [];
  const re = /Connections\s*\{/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    let depth = 0;
    const open = m.index + m[0].length - 1;
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') ++depth;
      else if (source[i] === '}') {
        --depth;
        if (depth === 0) {
          out.push(source.slice(open + 1, i));
          break;
        }
      }
    }
  }
  return out;
}

export function removedNotificationUses(source) {
  const hits = [];
  const strip = (l) => l.replace(/\/\/.*$/, '');
  source.split(/\r?\n/).forEach((raw, i) => {
    const l = strip(raw);
    for (const [re, name] of REMOVED_JS) {
      if (re.test(l)) hits.push(`引用已移除接口 ${name}（第 ${i + 1} 行）`);
    }
  });
  for (const block of connectionsBlocks(source)) {
    const t = /target:\s*([^\n]+)/.exec(block);
    if (!t) continue;
    const expr = strip(t[1]).trim();
    if (!REMOVED_OWNER.test(expr)) continue;
    for (const l of block.split(/\r?\n/)) {
      const h = REMOVED_HANDLER.exec(strip(l));
      if (h) hits.push(`Connections target=${expr} 仍声明 ${h[1]}`);
    }
  }
  return hits;
}

async function pluginSources(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await pluginSources(full, out);
    else if (/\.(qml|mjs|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('自研插件不得引用宿主 0.1.16 已移除的通知接口', async () => {
  const files = await pluginSources(PLUGIN_ROOT);
  const upstream = new Set([
    'folia-lyrics-skin',
    'liquid-glass',
    'spectrum-visualizer',
    'webdav-backup',
    'dynamic-themes',
  ]);
  const pluginOf = (f) => path.relative(PLUGIN_ROOT, f).split(path.sep)[0];
  const own = files.filter((f) => !upstream.has(pluginOf(f)));
  assert.ok(own.length > 40, `应扫描到自研插件源码（实际 ${own.length}）`);
  const problems = [];
  for (const file of own) {
    for (const hit of removedNotificationUses(await readFile(file, 'utf8')))
      problems.push(`${path.relative(PLUGIN_ROOT, file)}: ${hit}`);
  }
  assert.deepEqual(problems, [], `旧监听接口已删，皮肤会被判加载失败：\n${problems.join('\n')}`);
});

test('扫描器：读模型/租约的 changed 不误报，player 的 onChanged 与残留处理器要报', () => {
  // 合法：target 是读模型（EchoPluginReadModel::changed 仍在）
  assert.deepEqual(
    removedNotificationUses(
      [
        'Item {',
        '    Connections {',
        '        target: root.climaxModel',
        '        function onChanged(): void { s() }',
        '    }',
        '}',
      ].join('\n'),
    ),
    [],
  );
  // 非法：target 直接是 player
  assert.deepEqual(
    removedNotificationUses(
      [
        'Item {',
        '    Connections {',
        '        target: flow.page.player',
        '        function onEventOccurred(kind): void { s(kind) }',
        '    }',
        '}',
      ].join('\n'),
    ).length,
    1,
  );
  // 非法：脚本里连 player.changed
  assert.equal(removedNotificationUses('ctx.player.changed.connect(tick);').length, 1);
  // 非法：ui.parts.observe 旧签名
  assert.equal(removedNotificationUses('const l = ctx.ui.parts.observe(sel, cb);').length, 1);
});
