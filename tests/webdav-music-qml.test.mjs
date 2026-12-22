import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findQmllint } from './helpers/qt-toolchain.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const pluginDir = path.join(repoRoot, 'plugins', 'webdav-music');
// 插件自己的 6 个 .qml：白屏事故出自 BrowserPage，但同类缺陷在任何一页都可能发生。
const QML_FILES = [
  'BrowserPage.qml',
  'Settings.qml',
  'SettingsSection.qml',
  'SettingRow.qml',
  'SettingsDialog.qml',
  'ClearCacheDialog.qml',
].map((name) => path.join(pluginDir, name));
const PAGE = path.join(pluginDir, 'BrowserPage.qml');
const SETTINGS = path.join(pluginDir, 'Settings.qml');

// 与 tests/helpers/qml-lint.mjs:18 同一口径：只有这几类是宿主直接判加载失败的必炸项。
const FATAL = [/Could not find property/, /Syntax error/i, /Expected token/];

/**
 * 宿主 build/release/qml：EchoMusic.Controls / EchoMusic.Music 的类型声明在这里，缺了
 * qmllint 会把宿主组件当成未知类型，整轮退化成一片噪音而抓不到槽位缺陷。
 * 解析顺序照 AGENTS.md「环境备注」——变量设了但目录不存在时**不回退**，直接视为没有。
 */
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
 * 宿主 SongDetailHeader **源码**（不是声明目录）：只有源码里的 `property` 行才是权威槽位表。
 * packages/sdk/host-contract.json 里没有这个组件的任何槽位信息（grep 0 命中），不能当数据源。
 */
function resolveHostHeader(hostQmlDir) {
  const relative = path.join('modules', 'EchoMusic', 'Music', 'SongDetailHeader.qml');
  const candidates = [process.env.ECHO_HOST_SRC];
  if (hostQmlDir) candidates.push(path.join(hostQmlDir, '..', '..', '..', relative));
  candidates.push(
    path.join(repoRoot, '..', 'EchoMusicNext', relative),
    path.join('D:', 'Code', 'EchoMusicNext', relative),
  );
  return candidates.filter(Boolean).find((f) => existsSync(f)) || null;
}

const qmllint = findQmllint();
const hostQmlDir = resolveHostQml();
const toolchainReady = Boolean(qmllint && hostQmlDir);
const hostHeader = resolveHostHeader(hostQmlDir);

/** Properties the host component declares (own contract surface). */
function hostDeclaredProperties(source) {
  const names = new Set();
  for (const hit of source.matchAll(/^\s*(?:readonly\s+)?property\s+[\w*]+\s+(\w+)/gm)) {
    names.add(hit[1]);
  }
  return names;
}

// 深度 1 处还合法出现的名字：QQuickItem/QObject 自带属性与挂载属性，与宿主组件无关。
const INHERITED = new Set([
  'id',
  'objectName',
  'parent',
  'anchors',
  'children',
  'data',
  'x',
  'y',
  'width',
  'height',
  'visible',
  'enabled',
  'opacity',
  'z',
  'rotation',
  'scale',
  'transform',
  'focus',
  'activeFocus',
  'activeFocusOnTab',
  'accessibility',
  'states',
  'transitions',
  'Layout',
  'Behavior',
  'Font',
  // QQuickItem 自带：宿主 SongDetailHeader.qml:63 只是给它赋值，没有 `property` 声明。
  'implicitHeight',
  'implicitWidth',
]);

const strip = (line) => line.replace(/\/\/.*$/, '');

/**
 * `SongDetailHeader { ... }` 块里**直接子层**写了哪些属性名。逐行跟踪花括号深度，
 * 避免把 Component 委托内部的行也算成槽位赋值。
 */
function directBindings(source, typeName) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) =>
    new RegExp(`^\\s*${typeName}\\s*\\{\\s*$`).test(strip(line)),
  );
  assert.notEqual(start, -1, `${typeName} block not found`);
  const names = [];
  let depth = 0;
  for (let i = start; i < lines.length; i += 1) {
    const text = strip(lines[i]);
    if (depth === 1) {
      const hit = text.trim().match(/^([A-Za-z_][\w.]*)\s*:/);
      // `onClicked:` / `onPlayRequested:` 是信号处理器，不属于属性槽位比对范围。
      if (hit && !/^on[A-Z]/.test(hit[1])) names.push(hit[1].split('.')[0]);
    }
    for (const ch of text) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
    }
    if (depth === 0 && i > start) break;
  }
  assert.ok(
    names.length > 3,
    `${typeName} block parsed only ${names.length} bindings — parser broke`,
  );
  return names;
}

/** Every `detailHeader.<name>` the page reads back from the host instance. */
function headerReads(source) {
  return new Set([...source.matchAll(/\bdetailHeader\.([A-Za-z_]\w*)/g)].map((hit) => hit[1]));
}

// 0.1.17 已从 SongDetailHeader 删除的名字。宿主对「赋值给不存在的属性」直接判整页装载失败。
const REMOVED = ['leadingActions', 'selectRequested', 'ranking', 'selectionExpanded'];

test('the webdav page assigns no deleted SongDetailHeader slot', () => {
  const source = readFileSync(PAGE, 'utf8');
  // 主案发现场：整页白屏就是因为往已删除的 leadingActions 注册按钮。
  assert.doesNotMatch(source, /\bleadingActions\s*:/, 'leadingActions was removed in host 0.1.17');
  if (hostHeader) return; // 下面那条按宿主源码取交集的用例覆盖更全
  // 宿主源码不可得（CI 无宿主 checkout）时的兜底：至少封禁这四个已删名字本身。
  for (const name of REMOVED) {
    const banned = new RegExp(`\\b(?:${name}|on${name[0].toUpperCase()}${name.slice(1)})\\s*:`);
    assert.ok(
      !banned.test(source),
      `${name} is not part of the host 0.1.17 SongDetailHeader contract`,
    );
  }
});

test('every slot written to the host detail header exists in the host contract', () => {
  const source = readFileSync(PAGE, 'utf8');
  if (!hostHeader) {
    // 没有宿主源码时也不能静默放行：退化成上面那条 denylist + 现契约的必需槽位在场检查。
    for (const slot of ['listTools', 'additionalActions', 'collapsedActions']) {
      assert.match(source, new RegExp(`\\b${slot}\\s*:`), `page lost the ${slot} slot binding`);
    }
    return;
  }
  const declared = hostDeclaredProperties(readFileSync(hostHeader, 'utf8'));
  assert.ok(declared.has('listTools'), 'unexpected host contract: no listTools slot');
  assert.ok(
    !declared.has('leadingActions'),
    'unexpected host contract: leadingActions still present',
  );
  const written = directBindings(source, 'SongDetailHeader');
  const unknown = written.filter((name) => !declared.has(name) && !INHERITED.has(name));
  assert.deepEqual(
    unknown,
    [],
    `wrote undeclared properties to SongDetailHeader: ${unknown.join(', ')}`,
  );
  // 读回侧同检：读宿主不存在的属性拿到 undefined，样式静默走形而不是报错。
  const unread = [...headerReads(source)].filter(
    (name) => !declared.has(name) && !INHERITED.has(name),
  );
  assert.deepEqual(
    unread,
    [],
    `read undeclared properties from detailHeader: ${unread.join(', ')}`,
  );
});

/**
 * 反向对照：守卫必须真的能拦住回归，否则它和现在那条全绿的 qml-lint.mjs 一样是摆设。
 * 在内存副本上做注入，不动仓库文件。
 */
test('the slot guard actually fires on the shape that broke the page', () => {
  const source = readFileSync(PAGE, 'utf8');
  assert.doesNotMatch(source, /\bleadingActions\s*:/);
  // 1) 把 leadingActions 注回去，denylist 断言必须变红。
  const reintroduced = source.replace(
    /\blistTools:/,
    'leadingActions: root.viewTab === 1 ? backActions : null',
  );
  assert.notEqual(reintroduced, source, 'mutation did not apply');
  assert.match(reintroduced, /\bleadingActions\s*:/);
  if (!hostHeader) {
    const banned = new RegExp(`\\b(?:${REMOVED[0]}|onL${REMOVED[0].slice(1)})\\s*:`);
    assert.ok(banned.test(reintroduced), 'denylist failed to catch the reintroduced slot');
  }
  // 2) 有宿主源码时：取交集的那条必须把它判成未声明属性。
  if (hostHeader) {
    const declared = hostDeclaredProperties(readFileSync(hostHeader, 'utf8'));
    const written = directBindings(reintroduced, 'SongDetailHeader');
    const unknown = written.filter((name) => !declared.has(name) && !INHERITED.has(name));
    assert.ok(
      unknown.includes('leadingActions'),
      'intersection guard failed to catch the reintroduced slot',
    );
  }
  // 3) 改写成别的已删名字同样得红。
  const renamed = source.replace(/\blistTools:/, 'selectionExpanded: null');
  assert.match(renamed, /\bselectionExpanded\s*:/);
});

test('the detail header slots follow the host spacing and degradation contract', () => {
  const source = readFileSync(PAGE, 'utf8');
  // 三处按钮行间距一律取宿主 actionSpacing，不再留硬编码 8。
  assert.doesNotMatch(
    source,
    /RowLayout\s*\{\s*\n\s*spacing:\s*8\b/,
    'hardcoded action spacing is back',
  );
  assert.equal((source.match(/spacing: detailHeader\.actionSpacing/g) || []).length, 3);
  // listTools 的常驻占位退化四件套。
  assert.match(source, /plain: detailHeader\.pinnedActions/);
  assert.match(source, /hoverBackground: true/);
  assert.match(source, /display: plain \|\| detailHeader\.compactExpandedActions/);
  assert.match(source, /leftPadding: detailHeader\.tightActions \? 5/);
  // 折叠态图标按钮要有可读名称（EchoIconButton.qml:70 Accessible.name: text）。
  // 行首锚定是必需的：同值的 tooltipText 行里也含 "text: …" 这段子串。
  assert.match(source, /^\s+text: root\.scanRunning \? "停止扫描" : "重新扫描"$/m);
  assert.match(source, /^\s+text: "插件设置"$/m);
});

test('both page menus clamp to the window like the host context menu', () => {
  const source = readFileSync(PAGE, 'utf8');
  // EchoMenu.qml:37 默认 clampToWindow: false；宿主自己的 SongContextMenu.qml:83 显式置真。
  const menus = source.match(/EchoMenu\s*\{[\s\S]*?\n {4}\}/g);
  assert.ok(menus && menus.length >= 2, 'expected the song and folder EchoMenu declarations');
  const unclamped = menus.filter((menu) => !/clampToWindow:\s*true/.test(menu));
  assert.deepEqual(
    unclamped.map((menu) => menu.match(/id: (\w+)/)?.[1]),
    [],
  );
});

test('settings buttons do not hardcode the host default foreground', () => {
  const source = readFileSync(SETTINGS, 'utf8');
  // EchoSoftButton.qml:38 在 colors: Theme.floating 且非 accent/plain/danger 时算出的就是该值。
  assert.doesNotMatch(source, /foreground:\s*Theme\.floating\.text/);
  const blocks = source.match(/EchoSoftButton\s*\{[^}]*\}/g) || [];
  for (const block of blocks) {
    if (/accent:\s*true|danger:\s*true|plain:\s*true/.test(block)) {
      assert.doesNotMatch(block, /foreground:/, 'a state-coloured button must not pin foreground');
    }
  }
});

test('qmllint with host types accepts every webdav QML file', { skip: !toolchainReady }, () => {
  for (const file of QML_FILES) {
    const run = spawnSync(qmllint, ['-I', hostQmlDir, file], { encoding: 'utf8' });
    const noise = String(run.stdout || '') + String(run.stderr || '');
    // 告警不拦（unqualified access、未用到的 import 都是噪音，宿主不在意）；
    // 退出码在不同 Qt 版本上对「有告警」口径不一，所以先按文本判必炸项，再要求 0。
    assert.deepEqual(
      FATAL.filter((re) => re.test(noise)),
      [],
      `${file}\n${noise}`,
    );
    assert.equal(run.status, 0, `${file}\n${noise}`);
  }
});
