pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.Controls
import EchoMusic.PluginSdk
import EchoMusic.Theme

// 面板正文：页面（VipPanel）与主窗口弹窗（PanelDialog）共享的内容组件。
// 数据来自插件 ui.state（entry.ts 发布），操作经插件命令回流到状态机。
//
// 两个形态：
//   - 未登录：展示酷狗扫码登录二维码（服务端下发的 base64 PNG），扫码即自动开跑
//   - 已登录：展示今日进度、天卡状态与上次结果，并提供「立即领取」「退出登录」
ColumnLayout {
    id: bodyRoot

    required property EchoPluginContext plugin
    readonly property var s: plugin.ui.state
    readonly property bool loggedIn: !!(s && s.loggedIn)
    readonly property bool running: !!(s && s.running)
    readonly property string loginPhase: s ? String(s.loginPhase || '') : ''
    readonly property bool qrVisible: !!s && !!s.loginImage
    readonly property bool loginBusy: loginPhase === 'registering' || loginPhase === 'authorizing'
    readonly property string phase: s ? String(s.phase || '') : ''

    // 弹窗里宿主弹层已显示标题，仅页面显示正文大标题
    property bool showTitle: true
    property EchoPluginOperation pending: null
    property string lastCommand: ""

    spacing: 14

    function run(command: string, args: var): void {
        bodyRoot.lastCommand = command;
        bodyRoot.pending = bodyRoot.plugin.executeCommand(command, args);
    }

    // 页面开合上报：直接执行命令，不占用 pending/lastCommand
    function notifyPanel(active: bool): void {
        bodyRoot.plugin.executeCommand("panel.opened", { active: active });
    }

    // ---------- 头部 ----------

    RowLayout {
        Layout.fillWidth: true
        visible: bodyRoot.showTitle || bodyRoot.running
        spacing: 10
        Label {
            Layout.fillWidth: true
            visible: bodyRoot.showTitle
            text: "自动领豪华VIP"
            font: Theme.font(17, Theme.boldWeight)
            color: Theme.text
            elide: Text.ElideRight
        }
        EchoTag {
            visible: bodyRoot.running
            text: "领取中"
            tone: EchoTag.Accent
        }
    }

    // ---------- 未登录：扫码登录 ----------

    Rectangle {
        Layout.fillWidth: true
        visible: !bodyRoot.loggedIn
        implicitHeight: loginBox.implicitHeight + 24
        radius: Theme.cardRadius
        color: Theme.colors.card
        border.color: Theme.colors.subtleBorder

        ColumnLayout {
            id: loginBox
            anchors.fill: parent
            anchors.margins: 12
            spacing: 10

            Label {
                Layout.fillWidth: true
                text: bodyRoot.loginPhase === "waiting"
                      ? "请用酷狗 APP 扫描二维码"
                      : bodyRoot.loginPhase === "scanned"
                        ? "已扫码，请在手机上确认登录"
                        : bodyRoot.loginPhase === "expired"
                          ? "二维码已过期"
                          : bodyRoot.loginPhase === "failed"
                            ? "二维码加载失败"
                            : "正在生成登录二维码…"
                font: Theme.font(13, Theme.semiboldWeight)
                color: Theme.text
                horizontalAlignment: Text.AlignHCenter
                wrapMode: Text.Wrap
            }

            // 二维码：服务端直接下发的 387×387 PNG（data URL）
            Item {
                Layout.alignment: Qt.AlignHCenter
                Layout.preferredWidth: 196
                Layout.preferredHeight: 196
                visible: bodyRoot.qrVisible

                Rectangle {
                    anchors.fill: parent
                    anchors.margins: -8
                    radius: Theme.controlRadius
                    color: "#ffffff"
                }
                Image {
                    id: qrImage
                    anchors.fill: parent
                    source: bodyRoot.s ? String(bodyRoot.s.loginImage || "") : ""
                    fillMode: Image.PreserveAspectFit
                    smooth: false
                    asynchronous: true
                    cache: false
                }
                // 过期/失败时压一层遮罩，提示刷新
                Rectangle {
                    anchors.fill: parent
                    visible: bodyRoot.loginPhase === "expired" || bodyRoot.loginPhase === "failed"
                    radius: Theme.controlRadius
                    color: Theme.withAlpha("#000000", 0.55)
                    Label {
                        anchors.centerIn: parent
                        text: bodyRoot.loginPhase === "expired" ? "已过期" : "加载失败"
                        font: Theme.font(13, Theme.semiboldWeight)
                        color: "#ffffff"
                    }
                }
                // 已扫码待确认：边框脉冲，表明轮询仍在进行
                Rectangle {
                    anchors.fill: parent
                    radius: Theme.controlRadius
                    color: "transparent"
                    border.color: Theme.accent
                    border.width: 2
                    visible: bodyRoot.loginPhase === "scanned"
                    // 动画独占 opacity：不再给该属性写常量，避免绑定与动画互相覆盖
                    SequentialAnimation on opacity {
                        running: bodyRoot.loginPhase === "scanned"
                        loops: Animation.Infinite
                        NumberAnimation { from: 0.75; to: 0.15; duration: 700; easing.type: Easing.InOutQuad }
                        NumberAnimation { from: 0.15; to: 0.75; duration: 700; easing.type: Easing.InOutQuad }
                    }
                }
            }

            // 无图时（注册/出码阶段）用 spinner 占位
            RowLayout {
                Layout.fillWidth: true
                Layout.alignment: Qt.AlignHCenter
                visible: !bodyRoot.qrVisible
                spacing: 8
                EchoSpinner {
                    visible: bodyRoot.loginBusy
                    Layout.preferredWidth: 14
                    Layout.preferredHeight: 14
                    color: Theme.secondaryText
                }
                Label {
                    Layout.fillWidth: true
                    text: bodyRoot.s && bodyRoot.s.loginMessage
                          ? String(bodyRoot.s.loginMessage)
                          : "首次使用需要登录：插件使用独立的标准版会话，与宿主账号互不影响"
                    font: Theme.font(11, Theme.regularWeight)
                    color: Theme.secondaryText
                    wrapMode: Text.Wrap
                    horizontalAlignment: Text.AlignHCenter
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                Item { Layout.fillWidth: true }
                EchoButton {
                    text: bodyRoot.loginPhase === "expired" || bodyRoot.loginPhase === "failed"
                          ? "重新获取"
                          : "刷新二维码"
                    accent: bodyRoot.loginPhase === "expired" || bodyRoot.loginPhase === "failed"
                    loading: bodyRoot.loginBusy
                    onClicked: bodyRoot.run("qr-start", {})
                }
                EchoButton {
                    visible: bodyRoot.qrVisible
                    text: "复制链接"
                    accent: false
                    onClicked: bodyRoot.run("qr-url", {})
                }
                Item { Layout.fillWidth: true }
            }
        }
    }

    // ---------- 已登录：进度与结果 ----------

    Rectangle {
        Layout.fillWidth: true
        visible: bodyRoot.loggedIn
        implicitHeight: accountBox.implicitHeight + 20
        radius: Theme.cardRadius
        color: Theme.colors.card
        border.color: Theme.colors.subtleBorder

        RowLayout {
            id: accountBox
            anchors.fill: parent
            anchors.margins: 10
            spacing: 10
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 4
                Label {
                    Layout.fillWidth: true
                    text: bodyRoot.s && bodyRoot.s.nickname
                          ? String(bodyRoot.s.nickname)
                          : "酷狗标准版账号"
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.text
                    elide: Text.ElideRight
                }
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 6
                    EchoTag {
                        // 已登录时登录流程早已结束（expired/failed 只属于二维码阶段），
                        // 直接显示登录态，避免残留上一次出码的失败文案
                        text: bodyRoot.loggedIn
                              ? "已登录"
                              : (bodyRoot.s && bodyRoot.s.loginPhaseLabel
                                 ? String(bodyRoot.s.loginPhaseLabel)
                                 : "未登录")
                        tone: EchoTag.Muted
                    }
                    EchoTag {
                        visible: bodyRoot.loggedIn && bodyRoot.phase === "done"
                                 && !!bodyRoot.s && bodyRoot.s.claimed === true
                        text: "已领取"
                        tone: EchoTag.Accent
                    }
                    Item { Layout.fillWidth: true }
                }
            }
            EchoButton {
                text: "退出登录"
                accent: false
                onClicked: bodyRoot.run("sign-out", {})
            }
        }
    }

    // 领取进度：5 档里程碑 + 兑换天卡，共 6 步
    Rectangle {
        Layout.fillWidth: true
        visible: bodyRoot.loggedIn
        implicitHeight: progressBox.implicitHeight + 24
        radius: Theme.cardRadius
        color: Theme.colors.card
        border.color: Theme.colors.subtleBorder

        ColumnLayout {
            id: progressBox
            anchors.fill: parent
            anchors.margins: 12
            spacing: 10

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                Label {
                    text: "领取进度"
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.text
                }
                Item { Layout.fillWidth: true }
                EchoTag {
                    text: {
                        if (!bodyRoot.s) return "";
                        const total = Number(bodyRoot.s.totalSteps || 6);
                        const steps = Math.min(total, Number(bodyRoot.s.steps || 0));
                        return steps + " / " + total;
                    }
                    tone: EchoTag.Muted
                }
            }

            // 六段进度条：前 5 段是里程碑档位，最后一段是兑换天卡
            RowLayout {
                Layout.fillWidth: true
                spacing: 6
                Repeater {
                    model: Math.max(1, Number(bodyRoot.s && bodyRoot.s.totalSteps
                                              ? bodyRoot.s.totalSteps : 6))
                    delegate: Rectangle {
                        id: stepBar
                        required property int index
                        Layout.fillWidth: true
                        Layout.preferredHeight: 6
                        radius: 3
                        readonly property bool reached: bodyRoot.s
                                                        && stepBar.index < Number(bodyRoot.s.steps || 0)
                        color: stepBar.reached ? Theme.accent : Theme.colors.mutedSurface
                    }
                }
            }

            Label {
                Layout.fillWidth: true
                text: {
                    const label = bodyRoot.s && bodyRoot.s.phaseLabel
                                  ? String(bodyRoot.s.phaseLabel)
                                  : "待运行";
                    const detail = bodyRoot.s ? String(bodyRoot.s.message || "") : "";
                    return detail ? label + "：" + detail : label;
                }
                font: Theme.font(12, Theme.regularWeight)
                color: bodyRoot.phase === "failed" ? Theme.colors.warning : Theme.secondaryText
                wrapMode: Text.Wrap
            }

            EchoButton {
                text: bodyRoot.running ? "领取中…" : "立即领取"
                loading: bodyRoot.running
                enabled: !bodyRoot.running
                onClicked: bodyRoot.run("claim-now", {})
            }
        }
    }

    // 字符串结果（qr-url 返回链接）进剪贴板
    Connections {
        target: bodyRoot.pending
        function onCompleted(): void {
            if (!bodyRoot.pending) return;
            if (bodyRoot.pending.state === 3) {
                bodyRoot.plugin.toast.warning(
                    '操作失败：' + (bodyRoot.pending.errorMessage || bodyRoot.pending.errorCode));
                return;
            }
            if (bodyRoot.pending.state !== 2) return;
            const result = bodyRoot.pending.result;
            if (typeof result === "string" && result.length > 0
                    && bodyRoot.lastCommand === "qr-url") {
                const op = bodyRoot.plugin.clipboard.write(result);
                op.completed.connect(function(): void {
                    if (op.state === 3) bodyRoot.plugin.toast.warning("复制失败");
                    else bodyRoot.plugin.toast.success("登录链接已复制");
                });
            }
        }
    }
}
