import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findQmllint } from './helpers/qt-toolchain.mjs';

const PAGE = new URL('../plugins/ai-picks/qml/PicksPage.qml', import.meta.url);
const SETTINGS = new URL('../plugins/ai-picks/qml/Settings.qml', import.meta.url);
const ENTRY = new URL('../plugins/ai-picks/src/entry.ts', import.meta.url);

// 与 tests/helpers/qml-lint.mjs:16 同一口径：只有这两类是宿主直接判加载失败的必炸项。
const FATAL = [/Could not find property/, /Syntax error/i, /Expected token/];

/**
 * 宿主 build/release/qml：EchoMusic.Controls 等类型声明在这里，缺了会退化成一片未知类型。
 * 解析顺序照 tests/miaomiao-tools-qml.test.mjs:56 —— 变量设了但目录不存在时**不回退**，直接视为没有。
 */
function resolveHostQml() {
  const configured = process.env.ECHO_HOST_QML || process.env.ECHO_QML_IMPORT_PATH;
  if (configured) return existsSync(configured) ? configured : null;
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const fallbacks = [
    path.join(repoRoot, '..', 'EchoMusicNext', 'build', 'release', 'qml'),
    'D:/Code/EchoMusicNext/build/release/qml',
  ];
  return fallbacks.find((dir) => existsSync(dir)) || null;
}

const qmllint = findQmllint();
const hostQmlDir = resolveHostQml();
const toolchainReady = Boolean(qmllint && hostQmlDir);

test('page uses the host page contract and no implicit sizing', async () => {
  const source = await readFile(PAGE, 'utf8');
  assert.match(source, /^EchoPluginPage \{/m);
  // RouteHost 的 Loader 已 anchors.fill，页面设 implicit 尺寸会撑出空白
  assert.doesNotMatch(source, /implicitWidth|implicitHeight/);
  // ui.state 是整包发布，列表模型必须是 ListModel，不能直接绑 JS 数组
  assert.match(source, /ListModel\s*\{/);
  assert.doesNotMatch(source, /model:\s*\(?\s*root\.s\.songs/);
  assert.match(source, /model:\s*songModel/);
  // 页面配色用宿主页面态，不得混入弹窗配色
  assert.doesNotMatch(source, /Theme\.floating/);
  // F1：处理器与派生函数一律重读活动态；把 root.s 这条缓存别名塞回来就得红
  assert.match(source, /var state = root\.plugin\.ui\.state;/);
  assert.doesNotMatch(source, /var state = root\.s;/);
  // F2：EchoSoftButton 消费的是 accent；highlighted 是 Controls 的只读状态位，赋了没人读，qmllint 也不报
  assert.doesNotMatch(source, /highlighted:\s*true/);
  // F3：类型化 color 赋 undefined 落到 invalid QVariant，不是「解绑回默认」
  assert.doesNotMatch(source, /:\s*undefined\b/);
});

/**
 * 终审 B-1：思考态的逃生门只在 QML 这一层，装配层拦不住「把清空一起禁用」的回归。
 * 一轮最长 45 s，其间输入框与「生成」都已置灰，若「清空」也跟着灰掉，README 承诺的
 * 「想提前恢复只能点清空」就是一句假话，整页被锁死。
 */
test('the page keeps the reset escape hatch clickable while a round is in flight', async () => {
  const source = await readFile(PAGE, 'utf8');
  const hatch = source.match(/text: "清空"[\s\S]{0,460}?onClicked: root\.run\("ai\.reset"/);
  assert.ok(hatch, 'the 清空 button no longer reads as the reset escape hatch');
  // 三个放行条件按序钉死：思考态（逃生门）、有行可清、以及复审建议 1 补的「有错误要关」。
  // 失败一轮后列表是空的（`entry.ts:151` 发请求前就清屏），少了第三条就只能等下一次生成覆盖错误横幅。
  assert.match(hatch[0], /enabled:\s*root\.thinking \|\| songModel\.count > 0 \|\| root\.hasError/);
  // 反向兜底：把 thinking 重新当成禁用条件（`!root.thinking &&`）就得红。
  assert.doesNotMatch(hatch[0], /!\s*root\.thinking/);
  // 第三条不能是死条件：hasError 必须在 refreshFlags 里从活的 state 取（与 thinking/canGenerate 同处）。
  assert.match(source, /root\.hasError = Boolean\(state && state\.errorText\)/);
});

test('settings page never reads or writes the key through ui.state', async () => {
  const source = await readFile(SETTINGS, 'utf8');
  assert.match(source, /required property EchoPluginContext plugin/);
  // 已存的 key 不回显；trim 后非空才带上 apiKey —— 纯空格同样视为没输入（task-10-fix1）
  assert.match(source, /if \(keyField\.text\.trim\(\)\.length > 0\)/);
  assert.doesNotMatch(source, /keyField\.text = settings/);
  // 复审点名的真凶写法：seed 里的局部 state、以及 settingsRoot.s 这条缓存别名，一律拦住
  assert.doesNotMatch(source, /\b(?:s|state)\.apiKey\b/);
  // F1 同型：seed() 读活动态
  assert.match(source, /var state = settingsRoot\.plugin\.ui\.state;/);
  assert.doesNotMatch(source, /var state = settingsRoot\.s;/);
  // F5：save() 是异步结算，不同步读返回值；没有成功路径就不许留「已保存」这条死支
  assert.doesNotMatch(source, /savedText/);
  assert.doesNotMatch(source, /highlighted:\s*true/);
  assert.doesNotMatch(source, /:\s*undefined\b/);
});

/**
 * N6 缺口：QML 里的命令名此前全靠人肉和 entry.ts 的注册表对齐。
 * 只做文本抓取（不 import TS 模块），要求调用点是注册表的子集，且覆盖面不掉链子。
 */
test('every qml command name is registered in entry.ts COMMANDS', async () => {
  const entry = await readFile(ENTRY, 'utf8');
  const declared = entry.match(/const COMMANDS = \[([^\]]*)\]/);
  assert.ok(declared, 'entry.ts must keep a literal `const COMMANDS = [...]` registry');
  const registered = [...declared[1].matchAll(/['"]([^'"]+)['"]/g)].map((hit) => hit[1]);
  assert.ok(registered.length >= 4, 'unexpected COMMANDS shape: ' + registered.join(', '));

  const used = new Map();
  const perFile = new Map();
  for (const file of [PAGE, SETTINGS]) {
    const where = path.basename(fileURLToPath(file));
    const source = await readFile(file, 'utf8');
    const names = new Set();
    for (const hit of source.matchAll(/\b(?:run|executeCommand)\(\s*['"]([^'"]+)['"]/g)) {
      names.add(hit[1]);
      used.set(hit[1], where);
    }
    perFile.set(where, names);
  }
  for (const [name, where] of used) {
    assert.ok(registered.includes(name), `${name} is called from ${where} but not registered`);
  }
  // 覆盖面按文件逐个钉死：删掉或变量化任一字面调用点都得红，不靠全局「至少四个」兜底
  const expected = {
    'PicksPage.qml': ['ai.generate', 'ai.reset', 'ai.playOne', 'ai.playAll'],
    'Settings.qml': ['ai.config.save'],
  };
  for (const [where, names] of Object.entries(expected)) {
    const missing = names.filter((name) => !perFile.get(where)?.has(name));
    assert.deepEqual(missing, [], `${where} lost call sites for: ${missing.join(', ')}`);
  }
});

test('qmllint accepts both QML files', { skip: !toolchainReady }, async () => {
  for (const file of [PAGE, SETTINGS]) {
    const run = spawnSync(qmllint, ['-I', hostQmlDir, fileURLToPath(file)], { encoding: 'utf8' });
    const noise = String(run.stdout || '') + String(run.stderr || '');
    // 告警不拦（delegate 里的 unqualified model、未用到的 import 都是噪音，宿主不在意）；
    // 退出码在不同 Qt 版本上对「有告警」的口径不一致，所以先按文本判必炸项，再要求 0。
    assert.deepEqual(
      FATAL.filter((re) => re.test(noise)),
      [],
      String(file) + '\n' + noise,
    );
    assert.equal(run.status, 0, String(file) + '\n' + noise);
  }
});
