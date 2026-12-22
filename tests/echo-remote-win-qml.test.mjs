// echo-remote-win 设置面板的 QML 闸。
//
// 为什么需要这道闸：`npm run check` 里的 qml-lint 只拦「Could not find property」与语法错误，
// 未定义标识符（ReferenceError）不在其列，tsc / npm test 也碰不到 .qml —— 2026-12-22 那轮审查里
// `Settings.qml` 的 `settings.colors.danger` 笔误就是这么一路绿灯进了包。这里补两层：
//   1) qmllint 的 `[unqualified]` 计数棘轮（静态，覆盖到运行期跑不到的分支）；
//   2) qmltestrunner 的真实例化 + 绑定求值（行为锁：那行提示必须真的变红）。
// 宿主类型（EchoTag / EchoSpinBox / EchoPluginContext …）在 qmltestrunner 里拿不到——插件进程的
// `plugin` 对象无法在纯 QML 侧构造，host 模块的 plugin DLL 也装载不了（缺宿主依赖库），
// 所以按本仓 `music-share-plus-qml.test.mjs` 的既有做法用桩模块顶替 EchoMusic.* 三个命名空间，
// 被测的 Settings.qml 本身逐字节拷进临时环境，不在测试里复刻任何逻辑。
// 工具与宿主声明目录都不是每台机器一定有（CI 没装 Qt），缺了整段 skip，绝不让没工具的环境变红。

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findQmllint } from './helpers/qt-toolchain.mjs';

const repoRoot = new URL('../', import.meta.url);
const pluginRoot = new URL('plugins/echo-remote-win/', repoRoot);
const settingsFile = new URL('qml/Settings.qml', pluginRoot);
const settingsSource = readFileSync(settingsFile, 'utf8');
const iconSource = readFileSync(new URL('icon.svg', pluginRoot));

/** 宿主 build/release/qml：EchoMusic.* 的类型声明，qmllint 缺了会退化成一片未知类型。 */
function resolveHostQml() {
  const configured = process.env.ECHO_HOST_QML || process.env.ECHO_QML_IMPORT_PATH;
  if (configured) return existsSync(configured) ? configured : null;
  const fallbacks = [
    path.join(fileURLToPath(repoRoot), '..', 'EchoMusicNext', 'build', 'release', 'qml'),
    'D:/Code/EchoMusicNext/build/release/qml',
  ];
  return fallbacks.find((dir) => existsSync(dir)) || null;
}

const qmllint = findQmllint();
const runner = qmllint
  ? path.join(
      path.dirname(qmllint),
      process.platform === 'win32' ? 'qmltestrunner.exe' : 'qmltestrunner',
    )
  : null;

test('Settings.qml 不得有未限定/未定义标识符（qmllint 的 unqualified 棘轮，上限 0）', (t) => {
  if (!qmllint) return t.skip('未找到 qmllint（可设 ECHO_QMLLINT / ECHO_QT_DIR / ECHO_QSB）');
  const hostQml = resolveHostQml();
  if (!hostQml) return t.skip('未找到宿主 build/release/qml（可设 ECHO_HOST_QML）');
  const file = fileURLToPath(settingsFile);
  // qmllint 把告警写在 stderr 上，且「有告警」时的退出码口径随版本变化：两个流都收下再按文本判。
  const run = spawnSync(qmllint, ['-I', hostQml, file], {
    encoding: 'utf8',
    cwd: fileURLToPath(repoRoot),
  });
  const noise = String(run.stdout || '') + String(run.stderr || '');
  assert.ok(!run.error, `qmllint 无法执行：${run.error && run.error.message}`);
  assert.doesNotMatch(
    noise,
    /\bError\b/,
    `qmllint 报错，环境没准备好（宿主声明目录版本不匹配？）：${noise}`,
  );
  const unqualified = noise.split(/\r?\n/).filter((line) => /\[unqualified\]/.test(line));
  assert.deepEqual(
    unqualified,
    [],
    `Settings.qml 出现未限定标识符引用（宿主侧就是运行期 ReferenceError，绑定永久失效）：\n${unqualified.join('\n')}`,
  );
});

// ------------------------------------------------------------------ 桩模块

const STUB_FILES = {
  'EchoMusic/Theme/qmldir': 'module EchoMusic.Theme\nsingleton Theme 1.0 Theme.qml\n',
  'EchoMusic/Theme/Theme.qml': `pragma Singleton
import QtQuick
import QtQuick.Controls.Basic

QtObject {
    property color floatingText: "#f5f5f7"
    property color floatingSecondaryText: "#8e8e93"
    property color floatingBorder: "#3a3a3c"
    property int regularWeight: 400
    property int semiboldWeight: 600
    property QtObject floating: QtObject {
        property color elevated: "#1c1c1e"
        property color text: "#f5f5f7"
    }
    property QtObject colors: QtObject {
        property color accent: "#31cfa1"
        property color danger: "#ff3b30"
    }
    property Label probe: Label {
        font.pixelSize: 12
    }
    function font(size, weight) {
        probe.font.pixelSize = size
        probe.font.weight = weight
        return probe.font
    }
    function withAlpha(c, a) {
        return Qt.rgba(c.r, c.g, c.b, a)
    }
}
`,
  'EchoMusic/PluginSdk/qmldir':
    'module EchoMusic.PluginSdk\nEchoPluginContext 1.0 EchoPluginContext.qml\nEchoPluginOperation 1.0 EchoPluginOperation.qml\n',
  'EchoMusic/PluginSdk/EchoPluginOperation.qml': `import QtQuick

QtObject {
    property int state: 0
    property string errorMessage: ""
    signal completed()
}
`,
  'EchoMusic/PluginSdk/EchoPluginContext.qml': `import QtQuick

QtObject {
    property var calls: []
    property QtObject ui: QtObject {
        property var state: ({})
    }
    property Component operationProto: Component {
        EchoPluginOperation {}
    }
    function executeCommand(name, args) {
        calls.push({ name: name, args: args })
        return operationProto.createObject()
    }
}
`,
  'EchoMusic/Controls/qmldir':
    'module EchoMusic.Controls\nEchoButton 1.0 EchoButton.qml\nEchoDivider 1.0 EchoDivider.qml\nEchoIconButton 1.0 EchoIconButton.qml\nEchoSpinner 1.0 EchoSpinner.qml\nEchoSpinBox 1.0 EchoSpinBox.qml\nEchoSwitch 1.0 EchoSwitch.qml\nEchoTag 1.0 EchoTag.qml\n',
  'EchoMusic/Controls/EchoButton.qml': `import QtQuick.Controls.Basic

Button {
    property var colors: null
    property bool accent: false
}
`,
  'EchoMusic/Controls/EchoTag.qml': `import QtQuick

Item {
    property string text: ""
    // QML 桩给不了 EchoTag.Accent 这种大写枚举（属性名不许大写开头），
    // 用 var 接住 undefined，免得桩的缺口在报告里刷成一片赋值告警。
    property var tone: 0
}
`,
  'EchoMusic/Controls/EchoSpinner.qml': `import QtQuick

Item {
    property color color: "#ffffff"
}
`,
  'EchoMusic/Controls/EchoIconButton.qml': `import QtQuick

Item {
    property string glyph: ""
    property string tooltipText: ""
    signal clicked()
}
`,
  // 端口框拿到真 SpinBox 做基类：Item.implicitWidth 是只读的，面板上写了 implicitWidth: 130。
  'EchoMusic/Controls/EchoSpinBox.qml': `import QtQuick.Controls.Basic

SpinBox {
    property var colors: null
    function commit() {
    }
}
`,
  'EchoMusic/Controls/EchoSwitch.qml': `import QtQuick

Item {
    property bool checked: false
    signal toggled()
}
`,
  'EchoMusic/Controls/EchoDivider.qml': `import QtQuick

Item {
    property color lineColor: "#8e8e93"
}
`,
};

const CASE_QML = `import QtQuick
import QtQuick.Window
import QtTest
import EchoMusic.Theme
import EchoMusic.PluginSdk

TestCase {
    name: "EchoRemoteSettingsPanel"
    // Item.visible 读的是「含祖先与窗口」的有效可见性，不挂到窗口下永远读到 false。
    when: windowShown

    EchoPluginContext {
        id: ctxStub
    }
    EchoPluginOperation {
        id: inflightOp
        state: 1
    }
    EchoPluginOperation {
        id: succeededOp
        state: 2
    }
    EchoPluginOperation {
        id: canceledOp
        state: 4
    }
    EchoPluginOperation {
        id: queuedSaveOp
        state: 0
    }
    Window {
        id: shell
        visible: true
        width: 520
        height: 880
        Settings {
            id: view
            plugin: ctxStub
        }
    }

    function init() {
        view.pending = null
        view.saveOp = null
        view.lastResult = ""
        setState({})
    }

    function setState(extra) {
        var next = {
            running: false, busy: false, port: 1987, autoStart: false,
            urls: [], message: "", version: ""
        }
        for (var key in extra)
            next[key] = extra[key]
        ctxStub.ui.state = next
    }

    function grab(name) {
        return findIn(view, name)
    }

    function findIn(node, name) {
        if (node.objectName === name)
            return node
        var kids = node.children
        for (var i = 0; i < kids.length; i += 1) {
            var hit = findIn(kids[i], name)
            if (hit !== null)
                return hit
        }
        return null
    }

    function test_panel_instantiates() {
        verify(view !== null, "Settings.qml 没能实例化")
        compare(view.objectName, "echoRemoteSettings")
        compare(view.port, 1987)
        compare(view.portDraft, 1987)
        compare(view.autoStartDraft, false)
        verify(grab("echoRemotePort") !== null, "找不到端口输入框")
        verify(grab("echoRemoteAutoStartSwitch") !== null, "找不到自动启动开关")
        verify(grab("echoRemoteToggleButton") !== null, "找不到启停按钮")
        verify(grab("echoRemoteErrorText") !== null, "找不到操作结果行")
    }

    function test_stub_theme_is_usable() {
        // 桩要是没解析开，下面两条颜色断言就是自欺欺人：先证明两色存在且互不相等
        verify(Theme.colors.danger !== undefined, "Theme.colors.danger 未解析")
        verify(Theme.floatingSecondaryText !== undefined, "Theme.floatingSecondaryText 未解析")
        verify(!Qt.colorEqual(Theme.colors.danger, Theme.floatingSecondaryText), "桩里两色相同")
    }

    function test_toggle_line_turns_danger_when_not_working() {
        var label = grab("echoRemoteErrorText")
        setState({ busy: true })
        compare(view.working, true)
        compare(label.visible, true)
        compare(label.text, "执行中…")
        verify(Qt.colorEqual(label.color, Theme.floatingSecondaryText), "在途时不该是错误色")
        setState({ busy: false })
        view.lastResult = "写入失败"
        compare(view.working, false)
        compare(label.visible, true)
        compare(label.text, "写入失败")
        // 这条就是 settings.colors.danger 那个笔误的行为锁：绑定抛错时 color 停在上一次的值
        verify(Qt.colorEqual(label.color, Theme.colors.danger), "命令失败的操作行不是 danger 色")
    }

    function test_busy_disables_the_three_controls() {
        var port = grab("echoRemotePort")
        var toggle = grab("echoRemoteToggleButton")
        setState({ busy: true })
        compare(view.working, true)
        compare(port.enabled, false)
        compare(toggle.enabled, false)
        compare(toggle.text, "处理中…")
        setState({ busy: false, running: true })
        compare(view.working, false)
        compare(port.enabled, true)
        compare(toggle.enabled, true)
        compare(toggle.text, "停止服务")
    }

    function test_pending_operation_is_in_flight_only_for_0_and_1() {
        var port = grab("echoRemotePort")
        view.pending = inflightOp
        compare(view.working, true)
        compare(port.enabled, false)
        view.pending = succeededOp
        compare(view.working, false)
        compare(port.enabled, true)
        view.pending = canceledOp
        compare(view.working, false, "Canceled(4) 不是终态？")
        compare(port.enabled, true)
        setState({ busy: false })
        view.pending = inflightOp
        compare(view.working, true, "busy=false 时在途命令仍应禁用控件")
    }

    function test_saving_does_not_disable_controls() {
        // Settings.qml 的取舍：按下开关那一刻输入框先失焦保存，此时禁用会吞掉同一次点击
        setState({ busy: true })
        view.saveOp = queuedSaveOp
        compare(view.saving, true)
        compare(view.working, false)
        compare(grab("echoRemotePort").enabled, true)
        compare(grab("echoRemoteAutoStartSwitch").enabled, true)
        compare(grab("echoRemoteToggleButton").enabled, true)
    }
}
`;

test('Settings.qml 能在桩宿主下实例化，且绑定求值符合预期（qmltestrunner）', (t) => {
  if (!runner || !existsSync(runner)) return t.skip('未找到与 qmllint 同目录的 qmltestrunner');
  const root = mkdtempSync(path.join(os.tmpdir(), 'echo-remote-qml-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const qmlDir = path.join(root, 'qml');
  const put = (relative, content) => {
    const file = path.join(qmlDir, ...relative.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  for (const [relative, content] of Object.entries(STUB_FILES)) put(relative, content);
  put('Settings.qml', settingsSource);
  put('tst_settings.qml', CASE_QML);
  writeFileSync(path.join(root, 'icon.svg'), iconSource);

  const report = path.join(root, 'result.txt');
  let failure;
  try {
    execFileSync(
      runner,
      ['-import', qmlDir, '-input', path.join(qmlDir, 'tst_settings.qml'), '-o', `${report},txt`],
      {
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, QT_QPA_PLATFORM: 'offscreen', QT_QUICK_BACKEND: 'software' },
      },
    );
  } catch (error) {
    failure = error;
  }
  // qmltestrunner 是 GUI 子系统程序：Git Bash 里看不到 stdout，判定只能落在 -o 写出的报告文件上。
  assert.ok(
    existsSync(report),
    `qmltestrunner 没有写出报告：${String(failure && failure.message).slice(0, 400)}`,
  );
  const output = readFileSync(report, 'utf8');
  for (const name of [
    'test_panel_instantiates',
    'test_stub_theme_is_usable',
    'test_toggle_line_turns_danger_when_not_working',
    'test_busy_disables_the_three_controls',
    'test_pending_operation_is_in_flight_only_for_0_and_1',
    'test_saving_does_not_disable_controls',
  ])
    assert.match(
      output,
      new RegExp(`PASS\\s+: qmltestrunner::EchoRemoteSettingsPanel::${name}\\b`),
      output,
    );
  assert.match(output, /Totals:\s*\d+ passed, 0 failed/, output);
  assert.equal(failure, undefined, output);
});
