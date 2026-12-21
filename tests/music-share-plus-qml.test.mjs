// music-share-plus 的 QML 静态闸。
//
// 为什么需要这道闸：`npm run check` 只做 prettier + tsc + 工具自检，`.qml` 文件从头到尾
// 不参与编译，也不会被任何测试执行——prettier 的 .prettierignore 里明确排除了 `*.qml`。
// 于是 id 遮蔽 Item 属性、Layout 管理下直写 height、Loader.item 未做类型收窄这类
// qmllint 一眼就能看出的问题，过去只能靠人工审查发现（2026-12 那轮审查一次就攒出 6 条）。
// 这里把 qmllint 纳入 `node --test`，采用白名单棘轮：存量告警按 (code, 文件) 逐个记账，
// 出现未知 code、新文件或同类告警变多即失败；修掉一条请把上限调小，只允许收紧。
//
// qmllint 与宿主构建产物都不是每台机器一定有（CI 上通常没有 Qt），所以那一节在缺工具时
// 整段 t.skip()，绝不让没装工具的环境变红。下面的结构检查是纯文本的，永远会跑。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { SHARE_LINK_STYLES } from '../plugins/music-share-plus/src/cardData.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const qmlRoot = path.join(repoRoot, 'plugins', 'music-share-plus', 'qml');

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
  const marker = '/music-share-plus/qml/';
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

/**
 * 宿主 build/release/qml：EchoMusic.Controls 等类型声明在这里，缺了会退化成一片未知类型。
 * 顺序：ECHO_HOST_QML → ECHO_QML_IMPORT_PATH（两者等价，取先命中的）→ 仓库同级的
 * `../EchoMusicNext/build/release/qml` → D:/Code 下的装机位置。全部落空返回 null，由调用方 skip。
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
 * 存量告警白名单（上限棘轮）。每项 = qmllint 的 code + 文件 + 允许条数 + 为什么先留着。
 * 2026-12 这轮修完之后剩下的都是既有设计取舍，不是新 bug。
 */
const QMLLINT_ALLOWED = [
  // ../entry.mjs 只在打包后的包根生成，源码树里刻意不存在（见 AGENTS.md 的发布模型），
  // 所以 qmllint 必然报缺文件。ShareDialog.qml:7 的 import 本身是对的。
  {
    code: 'import',
    file: 'ShareDialog.qml',
    max: 1,
    why: 'entry.mjs 是构建产物，源码树里本就不存在',
  },
  // 嵌套子对象里不加 id 限定地引用外层属性（Backend 别名、宿主 Theme 单例、委托的 modelData）。
  // ComponentBehavior: Bound 下解析结果是对的，逐条补 root./chip. 限定属于独立一轮清理。
  {
    code: 'unqualified',
    file: 'ShareDialog.qml',
    max: 8,
    why: 'Backend 别名与宿主单例的非限定引用',
  },
  {
    code: 'unqualified',
    file: 'ResourceShareDialog.qml',
    max: 4,
    why: '委托子对象里非限定引用 modelData',
  },
  { code: 'unqualified', file: 'Settings.qml', max: 1, why: '子控件里非限定引用 plugin / checked' },
  // 导出管线与递归计数里的历史 var。改成 const/let 属于运行时语义审计，本次不顺手改。
  {
    code: 'block-scope-var-declaration',
    file: 'ShareDialog.qml',
    max: 2,
    why: '导出管线的历史 var，留待独立审计',
  },
  {
    code: 'block-scope-var-declaration',
    file: 'shared/CardSlot.qml',
    max: 1,
    why: '递归计数的历史 var',
  },
  // vendor/qrcode.mjs 的实例成员是动态挂的，静态类型看不到 qrcode()。
  {
    code: 'missing-property',
    file: 'shared/QrCode.qml',
    max: 1,
    why: 'vendor qrcode 动态成员，静态类型不可见',
  },
];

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

test('ShareAction uses local-size and state signals, preserves retired geometry and accepts keyboard activation', (t) => {
  const lint = resolveQmllint();
  const runner = lint && path.join(path.dirname(lint), 'qmltestrunner.exe');
  if (!runner || !existsSync(runner)) return t.skip('未找到 qmltestrunner');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'echo-share-action-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const put = (relative, source) => {
    const file = path.join(directory, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  put(
    'EchoMusic/PluginSdk/qmldir',
    `module EchoMusic.PluginSdk
EchoPluginContext 1.0 EchoPluginContext.qml
EchoUiPartRef 1.0 EchoUiPartRef.qml
EchoUiPartPalette 1.0 EchoUiPartPalette.qml
`,
  );
  put(
    'EchoMusic/PluginSdk/EchoPluginContext.qml',
    `import QtQuick
QtObject {
    property int calls: 0
    property string lastCommand
    property var lastArguments
    function executeCommand(command, arguments) {
        calls += 1
        lastCommand = command
        lastArguments = arguments
    }
}
`,
  );
  put(
    'EchoMusic/PluginSdk/EchoUiPartRef.qml',
    `import QtQuick
QtObject {
    property string id: "original-share"
    property string key: ""
    property string owner: "apple-music-style"
    property string surface: "playback"
    property bool valid: true
    property size localSize: Qt.size(36, 36)
    property rect geometry: Qt.rect(100, 100, 72, 72)
    property var state: ({enabled: true, activeFocus: false})
    property var visuals: ({glyph: "share", text: ""})
    signal invalidated()
    onValidChanged: { if (!valid) invalidated() }
    function mapPoint(point, space) { return {valid: true, x: point.x, y: point.y} }
}
`,
  );
  put(
    'EchoMusic/PluginSdk/EchoUiPartPalette.qml',
    `import QtQuick
QtObject {
    required property EchoUiPartRef part
    property color iconMain: "white"
    property color accentText: "cyan"
}
`,
  );
  put(
    'EchoMusic/Controls/qmldir',
    `module EchoMusic.Controls
EchoSoftButton 1.0 EchoSoftButton.qml
EchoIconButton 1.0 EchoIconButton.qml
`,
  );
  const control = `import QtQuick
import QtQuick.Controls.Basic
Button {
    property string glyph
    property real glyphSize: 16
    property var colors
    property color foreground: "white"
    property bool hoverBackground: false
    property bool scaleFeedback: false
}
`;
  put('EchoMusic/Controls/EchoSoftButton.qml', control);
  put('EchoMusic/Controls/EchoIconButton.qml', control);
  put('ShareAction.qml', readFileSync(path.join(qmlRoot, 'ShareAction.qml'), 'utf8'));
  put(
    'tst_shareaction.qml',
    `import QtQuick
import QtQuick.Controls.Basic
import QtTest
import EchoMusic.PluginSdk
Item {
    id: scene
    width: 300
    height: 300
    EchoPluginContext { id: context }
    property EchoUiPartRef original: EchoUiPartRef {}
    Component {
        id: actionComponent
        ShareAction { plugin: context; part: original; width: 36; height: 36 }
    }
    TestCase {
        name: "ShareActionSpecificSignals"
        when: windowShown
        function init() {
            original.valid = true
            original.localSize = Qt.size(36, 36)
            original.geometry = Qt.rect(100, 100, 72, 72)
            original.state = {enabled: true, activeFocus: false}
            original.visuals = {glyph: "share", text: ""}
            context.calls = 0
        }
        function createAction() {
            const action = createTemporaryObject(actionComponent, scene)
            verify(action !== null)
            tryVerify(() => findChild(action, "music-share-plus-action") !== null)
            return action
        }
        function test_local_size_not_transformed_geometry() {
            const action = createAction()
            compare(action.implicitWidth, 36)
            compare(action.implicitHeight, 36)
            original.localSize = Qt.size(44, 40)
            tryCompare(action, "implicitWidth", 44)
            compare(action.implicitHeight, 40)
            original.geometry = Qt.rect(500, 500, 88, 80)
            compare(action.implicitWidth, 44)
        }
        function test_retired_reference_preserves_last_size() {
            const action = createAction()
            original.valid = false
            original.localSize = Qt.size(NaN, NaN)
            original.geometry = Qt.rect(NaN, NaN, NaN, NaN)
            compare(action.implicitWidth, 36)
            compare(action.implicitHeight, 36)
            compare(action.enabled, false)
        }
        function test_pointer_keyboard_and_disabled_state() {
            const action = createAction()
            const button = findChild(action, "music-share-plus-action")
            mouseClick(button, 18, 18)
            compare(context.calls, 1)
            button.forceActiveFocus()
            keyClick(Qt.Key_Space)
            compare(context.calls, 2)
            compare(context.lastCommand, "share-entry")
            compare(context.lastArguments.partId, "original-share")
            original.state = {enabled: false, activeFocus: false}
            tryCompare(button, "enabled", false)
            mouseClick(button, 18, 18)
            keyClick(Qt.Key_Space)
            compare(context.calls, 2)
        }
        function test_state_signal_transfers_focus() {
            const action = createAction()
            const button = findChild(action, "music-share-plus-action")
            original.state = {enabled: true, activeFocus: true}
            tryCompare(button, "activeFocus", true)
        }
    }
}
`,
  );
  const report = path.join(directory, 'result.txt');
  let failure;
  try {
    execFileSync(runner, ['-import', directory, '-input', directory, '-o', `${report},txt`], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, QT_QPA_PLATFORM: 'offscreen', QT_QUICK_BACKEND: 'software' },
    });
  } catch (error) {
    failure = error;
  }
  const output = existsSync(report) ? readFileSync(report, 'utf8') : String(failure);
  assert.match(
    output,
    /ShareActionSpecificSignals::test_pointer_keyboard_and_disabled_state/,
    output,
  );
  assert.match(output, /Totals:\s*6 passed, 0 failed/, output);
  assert.equal(failure, undefined, output);
});

// A9：异步 Image 拿到 source 的那一拍 status 还停在 Null，旧实现只认 Loading，
// 于是 settleStage 的 pendingImages()===0 立刻成立，导出图会缺封面。
test('CardSlot.imagePending：图片等待谓词在可达状态下的判定（qmllint 之外的运行时闸）', (t) => {
  const lint = resolveQmllint();
  const runner = lint && path.join(path.dirname(lint), 'qmltestrunner.exe');
  if (!runner || !existsSync(runner)) return t.skip('未找到 qmltestrunner');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'echo-card-slot-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const put = (relative, source) => {
    const file = path.join(directory, ...relative.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  const shared = path.join(repoRoot, 'plugins', 'music-share-plus', 'qml', 'shared');
  // 直接拷被测文件，别在测试里复刻一份逻辑
  for (const name of ['CardSlot.qml', 'CardSkeleton.qml'])
    put(`qml/shared/${name}`, readFileSync(path.join(shared, name), 'utf8'));
  put('qml/EchoMusic/Theme/qmldir', 'module EchoMusic.Theme\nsingleton Theme 254.0 Theme.qml\n');
  put(
    'qml/EchoMusic/Theme/Theme.qml',
    `pragma Singleton
import QtQuick
QtObject {
    property QtObject floating: QtObject { property color text: "#ffffff" }
    function withAlpha(c, a) { return Qt.rgba(c.r, c.g, c.b, a) }
}
`,
  );
  put(
    'qml/tst_card_slot.qml',
    `import QtQuick
import QtTest
import "shared"
import "EchoMusic/Theme"

TestCase {
    name: "CardSlotPendingImages"

    CardSlot {
        id: cs
        width: 180
        height: 240
    }

    // 空 source 的永久 Null：CardCover / BlurCover 实例化后的初始态
    Image {
        id: idle
        asynchronous: true
        source: ""
    }
    Image {
        id: inflight
        asynchronous: true
        source: ""
    }
    // 同步加载：组件完成时就落在终态，不依赖事件循环，避免 tryCompare 抖动
    Image {
        id: failed
        source: Qt.resolvedUrl("no-such-image.png")
    }

    // D2：占位条原先读的是 Column 自己的高度（Column.height ← implicitHeight ← 子项高度），
    // 构成绑定环；Qt 收敛到不动点后，Math.max 的 12/8/7 下限把比例整个吞掉，
    // 换卡高毫无反应。改成钉住 root.height 后，两档尺寸必须给出两档条高。
    Item {
        id: smallBox
        width: 400
        height: 640
        visible: true
        CardSkeleton {
            id: smallSkeleton
            anchors.fill: parent
        }
    }
    Item {
        id: bigBox
        width: 720
        height: 1146
        visible: true
        CardSkeleton {
            id: bigSkeleton
            anchors.fill: parent
        }
    }

    function test_image_pending_predicate() {
        compare(idle.status, Image.Null)
        compare(idle.source.toString().length, 0)
        // 关键闸：空 source 的永久 Null 不能算等待，否则 settleStage 每次都白等满 6s
        compare(cs.imagePending(idle), false)
        compare(cs.pendingImages(), 0)
        inflight.source = Qt.resolvedUrl("no-such-image.png")
        compare(inflight.status, Image.Loading)
        compare(cs.imagePending(inflight), true)
        compare(failed.status, Image.Error)
        compare(cs.imagePending(failed), false)
    }

    // Column 在 QML 侧认不出类型（不暴露 metaObject），按结构认：有 spacing 且没有 radius 的子项
    function barHeights(skeleton) {
        for (var i = 0; i < skeleton.children.length; i += 1) {
            var child = skeleton.children[i]
            if ("spacing" in child && !("radius" in child)) {
                var out = []
                for (var j = 0; j < child.children.length; j += 1)
                    out.push(Math.round(child.children[j].height))
                return out
            }
        }
        return null
    }

    function test_skeleton_bars_follow_card_height() {
        var small = barHeights(smallSkeleton)
        var big = barHeights(bigSkeleton)
        verify(small !== null, "小卡里找不到占位条所在的 Column")
        verify(big !== null, "大卡里找不到占位条所在的 Column")
        // 720x1146：round(1146 * 0.045/0.025/0.02) = 52/29/23
        compare(big[0], 52, "大卡第一根占位条")
        compare(big[1], 29, "大卡第二根占位条")
        compare(big[2], 23, "大卡第三根占位条")
        // 400x640：同一比例应缩到 29/16/13，而不是被下限钉死成 12/8/7
        compare(small[0], 29, "小卡第一根占位条")
        compare(small[1], 16, "小卡第二根占位条")
        compare(small[2], 13, "小卡第三根占位条")
    }
}
`,
  );
  const report = path.join(directory, 'result.txt');
  let failure;
  try {
    execFileSync(
      runner,
      [
        '-import',
        path.join(directory, 'qml'),
        '-input',
        path.join(directory, 'qml', 'tst_card_slot.qml'),
        '-o',
        `${report},txt`,
      ],
      {
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, QT_QPA_PLATFORM: 'offscreen', QT_QUICK_BACKEND: 'software' },
      },
    );
  } catch (error) {
    failure = error;
  }
  const output = existsSync(report) ? readFileSync(report, 'utf8') : String(failure);
  assert.equal(failure, undefined, output);
  assert.match(
    output,
    /PASS\s+: qmltestrunner::CardSlotPendingImages::test_image_pending_predicate/,
    output,
  );
  assert.match(
    output,
    /PASS\s+: qmltestrunner::CardSlotPendingImages::test_skeleton_bars_follow_card_height/,
    output,
  );
  assert.match(output, /Totals:\s*\d+ passed, 0 failed/, output);
});

// ------------------------------------------------------------ 纯文本结构闸

test('A9 CardSlot 图片等待谓词：改名 imagePending 并覆盖 Null+source 窗口，且不得用取反捷径', () => {
  const source = readFileSync(
    path.join(repoRoot, 'plugins', 'music-share-plus', 'qml', 'shared', 'CardSlot.qml'),
    'utf8',
  );
  assert.ok(!source.includes('function imageLoading('), '旧名 imageLoading 仍在，调用处语义已漂移');
  assert.match(source, /function imagePending\(node: Image\): bool/, '谓词未改名 imagePending');
  assert.match(
    source,
    /node\.status === Image\.Loading \|\| \(node\.status === Image\.Null && node\.source\.toString\(\)\.length > 0\)/,
    '谓词未覆盖「status 还是 Null 但 source 已赋值」的在途窗口',
  );
  // 工作照明令禁止的捷径：!==Ready && !==Error 会把空 source 的永久 Null 也算进等待，
  // settleStage 于是每次导出都烧满 6s —— 用户能直接看到卡顿。
  assert.ok(!source.includes('!== Image.Ready'), '出现 !== Image.Ready 取反捷径');
  assert.ok(!source.includes('!== Image.Error'), '出现 !== Image.Error 取反捷径');
  assert.ok(!source.includes('imageLoading('), '仍有调用点引用旧名 imageLoading');
});

test('每个 .qml 的首个非空行必须是 pragma 或 import，且不用 Tab 缩进', () => {
  assert.ok(qmlFiles.length >= 30, `只扫到 ${qmlFiles.length} 个 .qml，可能漏了目录`);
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

test('A10 A11 A12 单槽 Timer 的在途状态收口 + LetterCard 片段高度非负', () => {
  const sdFile = path.join(repoRoot, 'plugins/music-share-plus', 'qml', 'ShareDialog.qml');
  const sd = readFileSync(sdFile, 'utf8');
  const body = (name) => {
    const at = sd.indexOf('function ' + name + '(');
    assert.notEqual(at, -1, `ShareDialog.qml 缺少 ${name}()`);
    const open = sd.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < sd.length; i += 1) {
      if (sd[i] === '{') depth += 1;
      else if (sd[i] === '}' && (depth -= 1) === 0) return sd.slice(open, i + 1);
    }
    return '';
  };

  // A10：所有「在途」状态集中在一处收口，导出结束与弹窗销毁都必须走它
  const cancel = body('cancelPending');
  for (const stmt of [
    'poll.job = null',
    'poll.check = null',
    'once.callback = null',
    'grabJob = null',
    'poll.stop()',
    'once.stop()',
    'grabWatchdog.stop()',
    'stage.width = 0',
    'stage.height = 0',
    'stage.textureScale = 1',
  ])
    assert.ok(cancel.includes(stmt), `cancelPending() 没有 ${stmt}`);
  assert.ok(
    body('finishExport').includes('root.cancelPending()'),
    'finishExport 未复用 cancelPending()',
  );
  assert.ok(!body('finishExport').includes('poll.stop()'), 'finishExport 仍在自行收拾 poll');
  const destructionAt = sd.indexOf('Component.onDestruction:');
  assert.notEqual(destructionAt, -1, 'Component.onDestruction 不见了');
  assert.ok(
    sd.slice(destructionAt, destructionAt + 220).includes('cancelPending()'),
    '弹窗销毁时没有取消在途的轮询/延时/看门狗',
  );
  assert.equal(
    (sd.match(/cancelPending\(\)/g) || []).length,
    3,
    'cancelPending 的定义 + 两处调用（finishExport、onDestruction）数量变了',
  );

  // A11：单槽 Timer 被复用时，先把上一个还挂着的等待判负/放行，否则它的 Promise 永不 settle
  assert.match(body('waitUntil'), /var stale = poll\.job/, 'waitUntil 没有处理被复用的旧 job');
  assert.match(body('waitUntil'), /stale\.reject\(/, 'waitUntil 的旧 job 没有被判负');
  assert.match(body('delay'), /var stale = once\.callback/, 'delay 没有处理被复用的旧回调');
  assert.match(body('delay'), /stale\(\)/, 'delay 的旧回调没有被放行');

  // A12：小封面上边距不足时 Math.min 会给出负高度，Item.height 为负会连累 clip 与布局
  const letter = readFileSync(
    path.join(repoRoot, 'plugins/music-share-plus', 'qml', 'cards', 'LetterCard.qml'),
    'utf8',
  );
  assert.match(
    letter,
    /height: Math\.max\(0, Math\.min\(lyric\.contentHeight, coverMini\.y - layout\.y - snippet\.y\)\)/,
    'LetterCard 的 .snippet 高度未做非负钳制',
  );
  // 钳制只能加在最外层：内层 min 的两个操作数不能变，否则可见尺寸就变了
  assert.ok(letter.includes('coverMini.y - layout.y - snippet.y'), '钳制改写掉了原始的高度表达式');
});

test('QML id 不得遮蔽 Item 自身的属性（qmllint 的 id-shadows-member）', () => {
  // QQuickItem 上人人都有的一批属性。id 撞上去会让 `xxx.clip` 之类的引用歧义，
  // RoundedClip.qml 以前就是 `id: clip` 撞 Item.clip。这里只列无歧义的 Item 成员，
  // 不列 Control/Text 才有的（font、text、palette…），免得误伤合法的 id。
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

test('ShareDialog 的格式菜单不得裸解引用 root.linkStyles[n]', () => {
  // 四条静态 EchoMenuEntry 只在 visible 上做了长度门，text/checked 若直接写
  // root.linkStyles[n].id 会在清单变短时逐条抛 TypeError。统一走 linkStyleAt(n)。
  const file = path.join(qmlRoot, 'ShareDialog.qml');
  const src = readFileSync(file, 'utf8');
  const naked = [...src.matchAll(/root\.linkStyles\[\s*\d+\s*\]\s*\./g)].map((m) => m[0]);
  assert.deepEqual(
    naked,
    [],
    `裸下标解引用会抛 TypeError，请改用 root.linkStyleAt(n)：${naked.join(' , ')}`,
  );
  assert.match(
    src,
    /function\s+linkStyleAt\s*\(\s*index:\s*int\s*\)\s*:\s*var/,
    'linkStyleAt 收窄入口被删掉了',
  );
});

test('ShareDialog 静态格式条目数与 SHARE_LINK_STYLES 长度耦合', () => {
  // 格式菜单是静态 EchoMenuEntry（Menu.contentModel 首次打开才物化，Repeater 顺序不可靠），
  // 条目数写死在 QML 里、清单来自 src/cardData.ts 的 SHARE_LINK_STYLES。
  // 加第 5 种格式却漏加菜单条目时，TS 侧的 deepEqual 测试照样绿（它们只看常量），
  // 用户却永远选不到新格式——只有把两边的数量绑起来才会变红。
  const src = readFileSync(path.join(qmlRoot, 'ShareDialog.qml'), 'utf8');
  const gates = [...src.matchAll(/(^|[^A-Za-z0-9_$])visible:\s*root\.linkStyles\.length > (\d+)/g)];
  const indexes = gates.map((m) => Number(m[2]));
  assert.ok(indexes.length > 0, '格式菜单的长度门不见了');
  assert.deepEqual(
    indexes,
    indexes.map((_, i) => i),
    `visible 门必须是 0..n-1 连续下标，实际：${JSON.stringify(indexes)}`,
  );
  assert.equal(
    indexes.length,
    SHARE_LINK_STYLES.length,
    `QML 里有 ${indexes.length} 条静态格式条目，SHARE_LINK_STYLES 却有 ${SHARE_LINK_STYLES.length} 项`,
  );

  // 条目块本身也要同数量：只留一条 visible 门、删掉 EchoMenuEntry 容器同样是漏
  const start = src.indexOf('id: formatMenu');
  assert.ok(start >= 0, '找不到 formatMenu');
  const block = src.slice(start);
  const entries = [...block.matchAll(/\bEchoMenuEntry\s*\{/g)];
  assert.equal(entries.length, SHARE_LINK_STYLES.length, 'formatMenu 的 EchoMenuEntry 数量不匹配');
  // 每条条目都按下标取名字与 id，且触发同一命令
  for (const i of indexes) {
    assert.ok(
      new RegExp(`linkStyleAt\\(\\s*${i}\\s*\\)\\.name`).test(block),
      `第 ${i} 条缺 linkStyleAt(${i}).name`,
    );
    assert.ok(
      new RegExp(`selectLinkStyle\\(String\\(root\\.linkStyleAt\\(\\s*${i}\\s*\\)\\.id`).test(
        block,
      ),
      `第 ${i} 条缺 selectLinkStyle 派发`,
    );
  }
  // 反向：TS 侧多出的下标不能被 QML 引用（越界由 linkStyleAt 兜底成空对象，这里只查数量一致性）
  for (const m of block.matchAll(/root\.linkStyleAt\(\s*(\d+)\s*\)/g))
    assert.ok(Number(m[1]) < SHARE_LINK_STYLES.length, `QML 引用了越界下标 ${m[1]}`);
});
