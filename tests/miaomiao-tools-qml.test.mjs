// miaomiao-tools 的 QML 静态闸。
//
// 为什么需要这道闸：`npm run check` 只做 prettier + tsc + 工具自检，`.qml` 文件从头到尾
// 不参与编译，也不会被任何测试执行——prettier 的 .prettierignore 里明确排除了 `*.qml`。
// 于是 `id` 遮蔽 Item 属性、覆盖 Item 内置属性名（如 `property var state`）、共享控件在
// 浮层里漏绑 `colors: Theme.floating`、首帧直接解引用 `plugin.ui.state` 这类 qmllint 一眼
// 就能看出的问题，过去只能靠人工审查发现。这里把 qmllint 纳入 `node --test`，沿用
// music-share-plus 的白名单棘轮：存量告警按 (code, 文件) 逐个记账，出现未知 code、
// 新文件或同类告警变多即失败；修掉一条请把上限调小，只允许收紧。
//
// qmllint 与宿主构建产物都不是每台机器一定有（CI 上通常没有 Qt），所以那一节在缺工具时
// 整段 t.skip()，绝不让没装工具的环境变红。下面的结构检查是纯文本的，永远会跑。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const qmlRoot = path.join(repoRoot, 'plugins', 'miaomiao-tools', 'qml');

/** 递归收集 .qml，返回相对 qml/ 的 POSIX 风格路径，保证跨机器排序一致 */
function listQml(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listQml(full));
    else if (entry.name.endsWith('.qml')) out.push(full);
  }
  return out.sort();
}

const qmlFiles = listQml(qmlRoot);

/** 相对 qml/ 的规范名，用作白名单键的文件部分（qmllint 回的是正斜杠绝对路径） */
function relQml(file) {
  const norm = String(file).split('\\').join('/');
  const marker = '/miaomiao-tools/qml/';
  const at = norm.indexOf(marker);
  if (at >= 0) return norm.slice(at + marker.length);
  const base = qmlRoot.split('\\').join('/') + '/';
  return norm.startsWith(base) ? norm.slice(base.length) : norm;
}

// ---------------------------------------------------------------- qmllint 闸

/**
 * 解析 qmllint 可执行文件。顺序：ECHO_QMLLINT → ECHO_QT_DIR/bin → ECHO_QSB 同目录
 * （AGENTS.md 要求 ECHO_QSB 指向 Qt 6.12.1 的 qsb.exe，同一 bin 目录里就有 qmllint）
 * → 常见的 Qt/6.12.1 安装位置 → PATH。全部落空返回 null，由调用方 skip。
 */
function resolveQmllint() {
  const candidates = [];
  if (process.env.ECHO_QMLLINT) candidates.push(process.env.ECHO_QMLLINT);
  if (process.env.ECHO_QT_DIR) {
    candidates.push(path.join(process.env.ECHO_QT_DIR, 'bin', 'qmllint.exe'));
    candidates.push(path.join(process.env.ECHO_QT_DIR, 'bin', 'qmllint'));
  }
  if (process.env.ECHO_QSB) {
    candidates.push(path.join(path.dirname(process.env.ECHO_QSB), 'qmllint.exe'));
    candidates.push(path.join(path.dirname(process.env.ECHO_QSB), 'qmllint'));
  }
  for (const root of ['D:/Code/Qt', 'C:/Qt', path.join(os.homedir(), 'Qt')]) {
    for (const kit of ['6.12.1/mingw_64', '6.12.1/msvc2022_64']) {
      candidates.push(path.join(root, kit, 'bin', 'qmllint.exe'));
    }
  }
  candidates.push('qmllint.exe', 'qmllint');
  for (const candidate of candidates) {
    // PATH 兜底的裸名字交给 which/version 判定，其余必须先确认文件在场
    if (candidate.includes(path.sep) || candidate.includes('/')) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      /* 不在 PATH 上，继续往下找 */
    }
  }
  return null;
}

/** 宿主 build/release/qml：EchoMusic.Controls 等类型声明在这里，缺了会退化成一片未知类型 */
function resolveHostQml() {
  const configured = process.env.ECHO_HOST_QML || process.env.ECHO_QML_IMPORT_PATH;
  if (configured) return existsSync(configured) ? configured : null;
  const fallbacks = [
    path.join(repoRoot, '..', 'EchoMusicNext', 'build', 'release', 'qml'),
    'D:/Code/EchoMusicNext/build/release/qml',
  ];
  return fallbacks.find((dir) => existsSync(dir)) || null;
}

/**
 * 存量告警白名单（上限棘轮）。每项 = qmllint 的 code + 文件 + 允许条数 + 为什么先留着。
 * 2026-12 这轮审查后基线是干净的：唯一的告警是 QuickSwitchDialog 用 `property var state`
 * 覆盖了 Item.state，已随本轮改名（published）消除。新增条目必须写清「为什么不能修」。
 */
const QMLLINT_ALLOWED = [];

const allowedKey = (code, file) => `${code}|${file}`;
const allowedMap = new Map(QMLLINT_ALLOWED.map((e) => [allowedKey(e.code, e.file), e]));
const QMLLINT_TOTAL_MAX = QMLLINT_ALLOWED.reduce((sum, e) => sum + e.max, 0);

test('qmllint: 告警必须落在白名单棘轮内（缺工具或宿主构建则跳过）', (t) => {
  const tool = resolveQmllint();
  if (!tool) return t.skip('未找到 qmllint（可设 ECHO_QMLLINT 或 ECHO_QT_DIR）');
  const hostQml = resolveHostQml();
  if (!hostQml) return t.skip('未找到宿主 build/release/qml（可设 ECHO_HOST_QML）');
  assert.ok(qmlFiles.length > 0, '没找到任何 .qml，qmlRoot 路径可能错了');

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'echo-qmllint-'));
  const jsonOut = path.join(tmpDir, 'warnings.json');
  let stdout = '';
  try {
    // qmllint 有告警时退出码非 0，属于预期；产物只在 --json 文件里
    stdout = execFileSync(tool, ['-I', hostQml, '--json', jsonOut, ...qmlFiles], {
      encoding: 'utf8',
      cwd: repoRoot,
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    if (!existsSync(jsonOut)) {
      const detail = String((error && (error.stdout || error.stderr)) || error);
      assert.fail(`qmllint 未能产出 JSON（工具版本不匹配？）：${detail.slice(0, 800)}`);
    }
  }
  try {
    assert.ok(
      existsSync(jsonOut),
      `qmllint 没有写出 --json 产物${stdout ? `；stdout: ${stdout.slice(0, 400)}` : ''}`,
    );
    const report = JSON.parse(readFileSync(jsonOut, 'utf8'));
    const emitted = [];
    for (const file of report.files || []) {
      const name = relQml(file.filename || '');
      for (const warning of file.warnings || [])
        emitted.push({ key: allowedKey(warning.id, name), ...warning, name });
    }

    const counts = new Map();
    for (const w of emitted) counts.set(w.key, (counts.get(w.key) || 0) + 1);

    const violations = [];
    for (const [key, seen] of counts) {
      const entry = allowedMap.get(key);
      if (!entry) {
        violations.push(`未知告警 ${key} ×${seen}：${emitted.find((w) => w.key === key).message}`);
      } else if (seen > entry.max) {
        violations.push(`${key} 从上限 ${entry.max} 涨到 ${seen}（白名单理由：${entry.why}）`);
      }
    }
    const covered = new Set(counts.keys());
    for (const entry of QMLLINT_ALLOWED) {
      if (!covered.has(allowedKey(entry.code, entry.file))) {
        // 修掉一条不算失败，但提示把上限收紧，避免白名单悄悄漏出「已修好」的状态
        console.log(
          `  [qmllint] ${entry.code}|${entry.file} 已不再出现，请把 max: ${entry.max} 删掉`,
        );
      }
    }
    assert.ok(
      emitted.length <= QMLLINT_TOTAL_MAX,
      `告警总数 ${emitted.length} 超过棘轮总量 ${QMLLINT_TOTAL_MAX}`,
    );
    assert.deepEqual(
      violations,
      [],
      `qmllint 白名单被突破：\n${violations.map((v) => '  - ' + v).join('\n')}`,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ 纯文本结构闸

test('六个 .qml 都在册，首个非空行必须是 pragma 或 import，且不用 Tab 缩进', () => {
  assert.deepEqual(
    qmlFiles.map((file) => relQml(file)),
    [
      'MvQualityInjector.qml',
      'MvQualityRow.qml',
      'QuickSwitchDialog.qml',
      'QuickToBottom.qml',
      'Settings.qml',
      'SpeedRun.qml',
    ],
    '插件的 QML 清单变了：新增/改名文件要一并纳入这道闸',
  );
  const badHeader = [];
  const badTabs = [];
  for (const file of qmlFiles) {
    const name = relQml(file);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    const first = lines.find((line) => line.trim() !== '') || '';
    if (!/^(pragma|import)\b/.test(first.trim()))
      badHeader.push(`${name}: "${first.trim().slice(0, 40)}"`);
    lines.forEach((line, i) => {
      // 只认缩进位置的 Tab（行首空白里含 Tab，或整行以 Tab 开头）；字符串内的 Tab 不管
      const lead = line.match(/^[ \t]*/)[0];
      if (lead.includes('\t')) badTabs.push(`${name}:${i + 1}`);
    });
  }
  assert.deepEqual(badHeader, [], 'QML 文件头不是 pragma/import：\n' + badHeader.join('\n'));
  assert.deepEqual(badTabs, [], 'QML 用了 Tab 缩进：\n' + badTabs.join('\n'));
});

test('每个 .qml 都必须保留 pragma ComponentBehavior: Bound', () => {
  const offenders = [];
  for (const file of qmlFiles) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    const first = lines.find((line) => line.trim() !== '') || '';
    if (!/^pragma\s+ComponentBehavior:\s*Bound\s*$/.test(first.trim()))
      offenders.push(`${relQml(file)}: "${first.trim().slice(0, 40)}"`);
  }
  assert.deepEqual(offenders, [], '缺少 ComponentBehavior: Bound：\n' + offenders.join('\n'));
});

test('QML id 不得遮蔽 Item 自身的属性（qmllint 的 id-shadows-member）', () => {
  // 与宿主约定一致：只列无歧义的 Item 成员，避免误伤 Control/Text 上合法的 id。
  const ITEM_MEMBERS = new Set([
    'activeFocus',
    'antialiasing',
    'anchors',
    'baseline',
    'cache',
    'children',
    'clip',
    'data',
    'enabled',
    'focus',
    'height',
    'implicitHeight',
    'implicitWidth',
    'layer',
    'opacity',
    'parent',
    'resources',
    'rotation',
    'scale',
    'smooth',
    'states',
    'transform',
    'transformOrigin',
    'transitions',
    'visible',
    'width',
    'x',
    'y',
    'z',
  ]);
  const offenders = [];
  for (const file of qmlFiles) {
    const name = relQml(file);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      const match = line.match(/^\s*id:\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:#.*)?$/);
      if (match && ITEM_MEMBERS.has(match[1])) offenders.push(`${name}:${i + 1} id: ${match[1]}`);
    });
  }
  assert.deepEqual(offenders, [], 'id 与 Item 属性同名：\n' + offenders.join('\n'));
});

test('根对象的属性名不得覆盖 Item / Control 内置属性', () => {
  // QuickSwitchDialog 曾经把发布状态挂在 `state` 上——那是 Item.state（状态机字符串）。
  // 覆盖它 qmllint 报 property-override，宿主侧的 states/transition 也会跟着失灵。
  const RESERVED = new Set([
    'state',
    'states',
    'transitions',
    'children',
    'data',
    'parent',
    'resources',
    'font',
    'palette',
    'text',
  ]);
  const offenders = [];
  for (const file of qmlFiles) {
    const name = relQml(file);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      // 只看缩进一级的根属性（文件级元素本身就在第 0 列）。
      const match = line.match(/^    (?:readonly )?property \w[\w.]* (\w+)/);
      if (match && RESERVED.has(match[1])) offenders.push(`${name}:${i + 1} property ${match[1]}`);
    });
  }
  assert.deepEqual(offenders, [], '覆盖了内置属性名：\n' + offenders.join('\n'));
});

test('读取 plugin.ui.state 的位置必须集中做首帧兜底', () => {
  // 首帧 setState 可能还没送到，ui.state 是 undefined；每个文件只允许「一处读取 + 就地兜底」，
  // 免得在每个取值点重复 || ({})，也免得漏掉某处直接抛 TypeError。
  const offenders = [];
  for (const file of qmlFiles) {
    const name = relQml(file);
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!line.includes('plugin.ui.state')) return;
      if (/^\s*(\/\/|\*)/.test(line)) return; // 注释里的说明不算
      if (!/plugin\.ui\.state\s*\|\|\s*\(\{\}\)/.test(line))
        offenders.push(`${name}:${i + 1} ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], 'ui.state 读取缺少 || ({}) 兜底：\n' + offenders.join('\n'));
});

test('ListModel 角色名避开内置名与委托控件成员名', () => {
  // 委托的 required property 会成为 Repeater 上下文里的名字，撞上 ListModel 内置角色
  // （index/model/modelData）或控件成员（text/checked/enabled…）就会静默取到错值。
  // 本插件刻意统一用 row 前缀（rowName / rowEnabled…），只有可寻址的 installId 例外。
  const FORBIDDEN = new Set([
    'index',
    'model',
    'modelData',
    'rowCount',
    'columnCount',
    'text',
    'checked',
    'enabled',
    'visible',
    'color',
    'font',
    'value',
    'state',
  ]);
  const source = readFileSync(path.join(qmlRoot, 'QuickSwitchDialog.qml'), 'utf8');
  const names = [...source.matchAll(/^\s+required property \w+ (\w+)$/gm)].map((m) => m[1]);
  assert.ok(names.length >= 6, `委托属性清单读不到，实际 ${names.length} 项`);
  const offenders = names.filter((entry) => FORBIDDEN.has(entry));
  assert.deepEqual(offenders, [], '角色名与内置名冲突：\n' + offenders.join('\n'));
  // 宿主注入的两个必需属性与可寻址键除外，其余一律是 ListModel 角色，必须带 row 前缀。
  const roles = names.filter((entry) => !['installId', 'plugin', 'dialog'].includes(entry));
  assert.deepEqual(
    roles.filter((entry) => !entry.startsWith('row')),
    [],
    `ListModel 角色必须用 row 前缀，实际：${JSON.stringify(roles)}`,
  );
  assert.ok(
    roles.length >= 5,
    '角色数量至少 5（name/version/enabled/toggleable/hint），疑似同步逻辑被改坏',
  );
});
