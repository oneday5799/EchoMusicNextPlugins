pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

ColumnLayout {
    id: settingsRoot
    objectName: "echoRemoteSettings"

    required property EchoPluginContext plugin

    readonly property var s: plugin.ui.state
    readonly property bool running: settingsRoot.s.running === true
    readonly property bool busy: settingsRoot.s.busy === true
    readonly property int port: typeof settingsRoot.s.port === "number" ? settingsRoot.s.port : 1987
    // 「自动启动」开关：未加载前视为默认关闭。
    readonly property bool autoStart: settingsRoot.s.autoStart === true
    // ui.state 是 QVariantMap，其嵌套 QVariantList 在 QML 中是宿主引擎的序列对象
    // 而非真数组：JSON.stringify/下标可用，但 Array.isArray 为 false。归一化成真数组。
    readonly property var urls: settingsRoot.toList(settingsRoot.s.urls)
    readonly property string message: typeof settingsRoot.s.message === "string" ? settingsRoot.s.message : ""
    readonly property string versionLabel: typeof settingsRoot.s.version === "string" ? settingsRoot.s.version : ""
    // 面板上两个设置的目标值：改了就存，存成后端状态（port / autoStart）会跟上来。
    property int portDraft: 1987
    property bool autoStartDraft: false
    /** 启停等命令的在途操作。 */
    property EchoPluginOperation pending: null
    /** 保存设置的在途操作；改端口时包含它触发的自动停止。 */
    property EchoPluginOperation saveOp: null
    readonly property bool saving: settingsRoot.saveOp !== null && (settingsRoot.saveOp.state === 0 || settingsRoot.saveOp.state === 1)
    // 保存期间不禁用控件：按下按钮或开关的那一刻输入框先失焦保存，这时禁用会把那次点击吞掉。
    readonly property bool working: (settingsRoot.busy && !settingsRoot.saving) || (settingsRoot.pending !== null && (settingsRoot.pending.state === 0 || settingsRoot.pending.state === 1))
    property string lastResult: ""

    spacing: 14

    onPortChanged: settingsRoot.portDraft = settingsRoot.port
    onAutoStartChanged: settingsRoot.autoStartDraft = settingsRoot.autoStart
    Component.onCompleted: {
        settingsRoot.portDraft = settingsRoot.port
        settingsRoot.autoStartDraft = settingsRoot.autoStart
    }

    function run(command: string, args: var): void {
        lastResult = "";
        pending = plugin.executeCommand(command, args);
    }

    /** 把面板上的设置存下来；和已保存的一样就不发。 */
    function save(): void {
        portSaveTimer.stop();
        if (settingsRoot.portDraft === settingsRoot.port && settingsRoot.autoStartDraft === settingsRoot.autoStart)
            return;
        lastResult = "";
        saveOp = plugin.executeCommand("remote.save", {
            port: settingsRoot.portDraft,
            autoStart: settingsRoot.autoStartDraft
        });
    }

    /** 命令失败的原因显示在面板的操作行。 */
    function report(operation: EchoPluginOperation): void {
        if (operation && operation.state === 3) settingsRoot.lastResult = operation.errorMessage;
    }

    function toList(value: var): var {
        if (Array.isArray(value)) return value;
        if (typeof value === "string") {
            try {
                const parsed = JSON.parse(value);
                return Array.isArray(parsed) ? parsed : [];
            } catch (error) {
                return [];
            }
        }
        if (value !== null && value !== undefined && typeof value === "object") {
            try {
                const parsed = JSON.parse(JSON.stringify(value));
                return Array.isArray(parsed) ? parsed : [];
            } catch (error) {
                return [];
            }
        }
        return [];
    }

    Connections {
        target: settingsRoot.pending
        function onCompleted(): void {
            settingsRoot.report(settingsRoot.pending);
        }
    }

    Connections {
        target: settingsRoot.saveOp
        function onCompleted(): void {
            settingsRoot.report(settingsRoot.saveOp);
        }
    }

    // 箭头、滚轮的修改没有「离开输入框」的时刻：停手 400ms 后保存。
    Timer {
        id: portSaveTimer
        interval: 400

        onTriggered: settingsRoot.save()
    }

    // ── 概览：品牌 + 状态 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: overviewBody.implicitHeight + 28

        ColumnLayout {
            id: overviewBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 10

            RowLayout {
                id: overviewTop
                Layout.fillWidth: true
                spacing: 14

                Rectangle {
                    Layout.preferredWidth: 52
                    Layout.preferredHeight: 52
                    radius: 16
                    gradient: Gradient {
                        orientation: Gradient.Horizontal
                        GradientStop {
                            position: 0
                            color: "#31cfa1"
                        }
                        GradientStop {
                            position: 1
                            color: "#2a7de1"
                        }
                    }
                    Label {
                        anchors.centerIn: parent
                        text: "⌁"
                        font: Theme.font(24, 700)
                        color: "#f7ffffff"
                    }
                }
                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 4
                    Label {
                        Layout.fillWidth: true
                        text: qsTr("局域网遥控 (WIN)")
                        font: Theme.font(13, 700)
                        color: Theme.floatingText
                    }
                    Label {
                        Layout.fillWidth: true
                        text: settingsRoot.busy && !settingsRoot.running ? qsTr("正在启动局域网服务，如弹出「插件授权」请选择「允许」")
                            : settingsRoot.running ? (settingsRoot.urls.length > 0 ? qsTr("运行中：手机连上同一局域网，用浏览器打开下方地址即可遥控") : qsTr("运行中：正在获取局域网地址…"))
                            : qsTr("启动后可在手机、平板的浏览器上遥控播放、点歌与查看歌词")
                        font: Theme.font(12, Theme.regularWeight)
                        color: Theme.floatingSecondaryText
                        wrapMode: Text.Wrap
                    }
                }
                EchoTag {
                    text: settingsRoot.busy ? qsTr("处理中")
                        : settingsRoot.running ? qsTr("运行中")
                        : settingsRoot.message !== "" ? qsTr("已停止")
                        : qsTr("未启动")
                    tone: settingsRoot.running ? EchoTag.Accent
                        : EchoTag.Neutral
                }
            }
        }
    }

    // ── 手机访问地址 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: addressBody.implicitHeight + 28

        ColumnLayout {
            id: addressBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 10

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                Label {
                    text: qsTr("手机访问地址")
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.floatingText
                }
                Item {
                    Layout.fillWidth: true
                }
                Label {
                    visible: settingsRoot.urls.length > 1
                    text: qsTr("%1 个地址").arg(settingsRoot.urls.length)
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                }
                Label {
                    visible: settingsRoot.versionLabel !== ""
                    text: qsTr("v%1").arg(settingsRoot.versionLabel)
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                }
            }

            // 空态：未启动 / 等待桥接程序上报地址
            RowLayout {
                Layout.fillWidth: true
                visible: settingsRoot.urls.length === 0
                spacing: 8

                EchoSpinner {
                    visible: settingsRoot.running
                    Layout.preferredWidth: 14
                    Layout.preferredHeight: 14
                    color: Theme.floatingSecondaryText
                }
                Label {
                    Layout.fillWidth: true
                    text: settingsRoot.running ? qsTr("正在获取局域网地址…") : qsTr("启动服务后自动显示")
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                    wrapMode: Text.Wrap
                }
            }

            Repeater {
                model: settingsRoot.urls

                delegate: RowLayout {
                    id: urlRow
                    required property string modelData
                    required property int index

                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 8

                    Label {
                        Layout.fillWidth: true
                        Layout.minimumWidth: 0
                        elide: Text.ElideMiddle
                        text: urlRow.modelData
                        textFormat: Text.PlainText
                        font: Theme.font(12, urlRow.index === 0 ? 700 : 500)
                        color: urlRow.index === 0 ? Theme.colors.accent : Theme.floatingText
                    }
                    EchoIconButton {
                        glyph: "copy"
                        tooltipText: qsTr("复制地址")
                        Accessible.name: qsTr("复制地址")
                        onClicked: settingsRoot.run("remote.copy", { url: urlRow.modelData })
                    }
                }
            }

            Label {
                Layout.fillWidth: true
                visible: settingsRoot.message !== ""
                text: settingsRoot.message
                font: Theme.font(12, Theme.regularWeight)
                color: Theme.colors.danger
                wrapMode: Text.Wrap
            }
        }
    }

    // ── 偏好：端口 + 自动启动 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: prefBody.implicitHeight + 28

        ColumnLayout {
            id: prefBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 12

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 3
                    Label {
                        text: qsTr("监听端口")
                        font: Theme.font(13, Theme.semiboldWeight)
                        color: Theme.floatingText
                    }
                    Label {
                        Layout.fillWidth: true
                        text: qsTr("手机访问 http://电脑IP:端口；修改后自动保存，服务运行中改端口会自动停止，需重新启动")
                        font: Theme.font(12, Theme.regularWeight)
                        color: Theme.floatingSecondaryText
                        wrapMode: Text.Wrap
                    }
                }
                EchoSpinBox {
                    id: portInput
                    objectName: "echoRemotePort"
                    enabled: !settingsRoot.working
                    from: 1024
                    to: 65535
                    stepSize: 1
                    implicitWidth: 130
                    value: settingsRoot.portDraft
                    colors: Theme.floating
                    Accessible.name: qsTr("监听端口")
                    onValueModified: {
                        settingsRoot.portDraft = Math.round(value);
                        portSaveTimer.restart();
                    }
                    // 离开输入框（点了别处、回车、Tab 走）就保存；commit() 先把还没收进来的草稿算上
                    onActiveFocusChanged: {
                        if (!activeFocus && settingsRoot.portDraft !== settingsRoot.port) {
                            commit();
                            settingsRoot.save();
                        }
                    }
                }
            }

            EchoDivider {
                Layout.fillWidth: true
                lineColor: Theme.withAlpha(Theme.floatingText, 0.12)
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 3
                    Label {
                        text: qsTr("自动启动")
                        font: Theme.font(13, Theme.semiboldWeight)
                        color: Theme.floatingText
                    }
                    Label {
                        Layout.fillWidth: true
                        text: qsTr("启用插件后自动开启局域网服务")
                        font: Theme.font(12, Theme.regularWeight)
                        color: Theme.floatingSecondaryText
                        wrapMode: Text.Wrap
                    }
                }
                EchoSwitch {
                    objectName: "echoRemoteAutoStartSwitch"
                    enabled: !settingsRoot.working
                    checked: settingsRoot.autoStartDraft
                    Accessible.name: qsTr("自动启动")
                    onToggled: {
                        settingsRoot.autoStartDraft = checked;
                        portInput.commit();
                        settingsRoot.save();
                    }
                }
            }
        }
    }

    // ── 操作与状态 ──
    RowLayout {
        Layout.fillWidth: true
        spacing: 8

            EchoButton {
                objectName: "echoRemoteToggleButton"
                text: settingsRoot.busy ? qsTr("处理中…")
                    : settingsRoot.running ? qsTr("停止服务")
                    : qsTr("启动服务")
                colors: Theme.floating
                accent: !settingsRoot.running
                enabled: !settingsRoot.working
                Accessible.name: text
                onClicked: {
                    // 先把输入框里的草稿收进来，随这次启停一起落盘
                    portInput.commit();
                    settingsRoot.run("remote.toggle", {
                        port: settingsRoot.portDraft,
                        autoStart: settingsRoot.autoStartDraft
                    });
                }
            }
        Item {
            Layout.fillWidth: true
        }
        Label {
            Layout.fillWidth: true
            horizontalAlignment: Text.AlignRight
            elide: Text.ElideRight
            visible: settingsRoot.working || settingsRoot.lastResult !== ""
            text: settingsRoot.working ? qsTr("执行中…") : settingsRoot.lastResult
            font: Theme.font(12, Theme.regularWeight)
            color: settingsRoot.working ? Theme.floatingSecondaryText : settings.colors.danger
        }
    }

    Label {
        Layout.fillWidth: true
        text: qsTr("首次启动会先后弹出两次「插件授权」：「启动本机 HTTP / WebSocket 服务」与「运行插件附带的程序」，都选「允许」；Windows 防火墙提示请勾选当前网络类型后允许访问。局域网内任何能访问该端口的设备都可以控制播放器，请只在信任的网络使用，不用时点「停止服务」。")
        font: Theme.font(12, Theme.regularWeight)
        color: Theme.floatingSecondaryText
        wrapMode: Text.Wrap
    }
}
