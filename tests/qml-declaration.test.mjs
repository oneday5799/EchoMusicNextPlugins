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
