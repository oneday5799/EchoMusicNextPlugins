import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// 宿主 AppearanceHost 把皮肤加载期的任何 QML 警告判为「加载失败」并下线皮肤。
// 实机教训：LyricFlow 里给 onWidthChanged 写了两遍处理器（新加的紧挨着原有的），
// Qt 报 "Property value set multiple times" → "Type LyricFlow unavailable"，整张
// 皮肤起不来。qmllint 退出码 0 不报，qmlscene 解析不了宿主内置模块（EchoMusic.*
// 编进 exe，-I 指不到），只能在这里静态拦。
//
// 判据刻意保守：只抓「同一缩进、同名信号、两条声明之间没有代码」——重复粘贴或
// 忘了删旧处理器就是这个形态。兄弟对象各写一次 onTriggered（多个 Timer）之间必然
// 隔着对象声明与闭合，不会被误报。
const PLUGIN_ROOT = fileURLToPath(new URL('../plugins/', import.meta.url));
const DECL = /^( {4,})on([A-Z]\w*(?:Changed)?):/;

export function adjacentDuplicateHandlers(source) {
  const dups = [];
  const lines = source.split(/\r?\n/);
  let prev = null; // { indent, name, line }
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    const m = DECL.exec(raw);
    if (!m) {
      // 纯花括号行属于上一条声明的块体，不切断相邻关系；真代码行才重置
      if (!/^[{}]+$/.test(trimmed)) prev = null;
      continue;
    }
    const entry = { indent: m[1].length, name: m[2], line: idx + 1 };
    if (prev && prev.indent === entry.indent && prev.name === entry.name)
      dups.push({ signal: `on${entry.name}`, first: prev.line, second: entry.line });
    prev = entry;
  }
  return dups;
}

async function qmlFiles(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await qmlFiles(full, out);
    else if (entry.name.endsWith('.qml')) out.push(full);
  }
  return out;
}

test('插件 QML 不得出现紧邻的同名信号处理器声明', async () => {
  const files = await qmlFiles(PLUGIN_ROOT);
  assert.ok(files.length > 30, `应扫描到插件 QML（实际 ${files.length}）`);
  const problems = [];
  for (const file of files) {
    for (const d of adjacentDuplicateHandlers(await readFile(file, 'utf8')))
      problems.push(
        `${path.relative(PLUGIN_ROOT, file)}: ${d.signal} 重复声明（第 ${d.first} 与 ${d.second} 行）`,
      );
  }
  assert.deepEqual(
    problems,
    [],
    `紧邻重复的 onChanged 会让皮肤判加载失败：\n${problems.join('\n')}`,
  );
});

test('扫描器：抓紧邻重复，不误报兄弟对象与注释分隔', () => {
  assert.deepEqual(
    adjacentDuplicateHandlers(
      ['Item {', '    onWidthChanged: {', '    }', '    onWidthChanged: root.a = 2', '}'].join(
        '\n',
      ),
    ),
    [{ signal: 'onWidthChanged', first: 2, second: 4 }],
  );
  assert.deepEqual(
    adjacentDuplicateHandlers(
      [
        'Item {',
        '    onWidthChanged: {',
        '    }',
        '    // 注释行不算代码',
        '    onWidthChanged: root.a = 2',
        '}',
      ].join('\n'),
    ),
    [{ signal: 'onWidthChanged', first: 2, second: 5 }],
  );
  // 两个兄弟 Timer 各写 onTriggered：中间隔着对象声明，不是重复
  assert.deepEqual(
    adjacentDuplicateHandlers(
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
  // 同层不同信号、嵌套层同名都不算
  assert.deepEqual(
    adjacentDuplicateHandlers(
      [
        'Item {',
        '    onWidthChanged: 1',
        '    onHeightChanged: 2',
        '    Item {',
        '        onWidthChanged: 3',
        '    }',
        '}',
      ].join('\n'),
    ),
    [],
  );
});
