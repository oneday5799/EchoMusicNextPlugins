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
// 三个板块（自上而下）：
//   1. 身份信息：概念版 / 标准版两个登录状态标签
//   2. 概念VIP领取进度：1 次听歌 + 8 次广告 = 9 步，复用宿主登录态
//   3. 豪华VIP领取进度：5 档里程碑 + 兑换天卡 = 6 步，插件自带标准版扫码
// 标准版未登录时豪华板块整体置灰，点「立即登录」后才在板块内出码。
ColumnLayout {
    id: bodyRoot

    required property EchoPluginContext plugin
    required property ThemeColors colors
    readonly property var s: plugin.ui.state

    readonly property bool conceptLoggedIn: !!(s && s.conceptLoggedIn)
    readonly property bool stdLoggedIn: !!(s && s.stdLoggedIn)
    readonly property bool stdLoginVisible: !!(s && s.stdLoginVisible)
    readonly property string stdLoginPhase: s ? String(s.stdLoginPhase || '') : ''
    readonly property bool stdQrVisible: !!(s && s.stdLoginImage)
    readonly property bool stdLoginBusy: stdLoginPhase === "registering" || stdLoginPhase === "authorizing"
    readonly property string conceptPhase: s ? String(s.conceptPhase || '') : ''
    readonly property string stdPhase: s ? String(s.stdPhase || '') : ''
    readonly property bool conceptRunning: !!(s && s.conceptRunning)
    readonly property bool stdRunning: !!(s && s.stdRunning)

    /** 标准版账号展示串：「昵称 (酷狗id)」，插件自有会话 */
    readonly property string stdAccountLabel: {
        const state = bodyRoot.s;
        if (!state) return "";
        const nickname = String(state.stdNickname || "");
        const id = String(state.stdUserId || "");
        if (nickname) return id ? nickname + " (" + id + ")" : nickname;
        if (bodyRoot.stdLoggedIn && id) return "标准版账号 (" + id + ")";
        return "";
    }

    /** 概念版账号展示串：「昵称 (酷狗id)」，宿主登录态 */
    readonly property string conceptAccountLabel: {
        const state = bodyRoot.s;
        if (!state) return "";
        const nickname = String(state.conceptNickname || "");
        const id = String(state.conceptUserId || "");
        if (nickname) return id ? nickname + " (" + id + ")" : nickname;
        if (bodyRoot.conceptLoggedIn && id) return "酷狗账号 (" + id + ")";
        return "";
    }

    /**
     * 身份行的账号展示串：优先标准版（插件自有会话），未登录时退回概念版（宿主账号）。
     * 只取当前生效的那个账号，不把两边混在一起。
     */
    readonly property string accountLabel: stdAccountLabel || conceptAccountLabel

    /**
     * 板块标题 tooltip：优先显示该板块自己使用的账号（概念版用宿主账号、
     * 标准版用插件会话），未登录时给出引导文案。
     */
    readonly property string conceptTitleTip: conceptAccountLabel
                                             || (bodyRoot.conceptLoggedIn
                                                 ? "概念版已登录"
                                                 : "概念版未登录，请先在宿主中登录酷狗账号")
    readonly property string stdTitleTip: stdAccountLabel
                                          || (bodyRoot.stdLoggedIn
                                              ? "标准版已登录"
                                              : "标准版未登录，点击「立即登录」扫码")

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

    // 进度条分段：段数与主题样式在两个板块间完全一致，只有总步数不同
    component StepBars: RowLayout {
        id: bars
        required property int total
        required property int filled
        Layout.fillWidth: true
        spacing: 6
        Repeater {
            model: Math.max(1, bars.total)
            delegate: Rectangle {
                id: stepBar
                required property int index
                Layout.fillWidth: true
                Layout.preferredHeight: 6
                radius: 3
                readonly property bool reached: stepBar.index < bars.filled
                color: stepBar.reached ? bodyRoot.colors.accent : bodyRoot.colors.mutedSurface
            }
        }
    }

    // 板块右上角的刷新按钮：宿主插件管理页同款（36×36 图标 + 悬浮提示）。
    // 刷新中时让出图标、改显「spinner + 刷新中」，按钮宽度随之向左延伸，
    // 避免 spinner 和刷新图标挤在同一个 36px 方块里。
    component RefreshAction: EchoSoftButton {
        id: refresh
        required property string tooltip
        colors: bodyRoot.colors
        readonly property string busyLabel: "刷新中"
        implicitWidth: refresh.loading
                       ? Math.max(84, Math.ceil(contentItem.implicitWidth + leftPadding + rightPadding))
                       : 36
        implicitHeight: 36
        leftPadding: refresh.loading ? 12 : 0
        rightPadding: refresh.loading ? 12 : 0
        glyphSize: 14
        glyph: refresh.loading ? "" : "refresh"
        text: refresh.loading ? refresh.busyLabel : ""
        display: refresh.loading ? AbstractButton.TextBesideIcon : AbstractButton.IconOnly
        // 基类会按 enabled 压到 0.6：刷新中虽然不可点，但状态文案要保持清晰可读
        opacity: refresh.loading ? 1 : (refresh.enabled ? 1 : 0.6)
        Accessible.name: refresh.loading ? refresh.busyLabel : refresh.tooltip
        EchoToolTip {
            parent: refresh
            text: refresh.tooltip
            requestedVisible: refresh.hovered && refresh.enabled
        }
    }

    // 板块标题：hover 时文字染成强调色，并弹出「昵称 (酷狗id)」提示。
    // Label 本身没有 hover 能力，用 HoverHandler 挂在标题 Item 上驱动两处状态。
    component SectionTitle: Item {
        id: sectionTitle
        required property string title
        required property string tooltip
        implicitWidth: titleLabel.implicitWidth
        implicitHeight: titleLabel.implicitHeight
        readonly property bool hovered: titleHover.hovered && tooltip.length > 0
        HoverHandler {
            id: titleHover
            enabled: sectionTitle.tooltip.length > 0
        }
        Label {
            id: titleLabel
            anchors.fill: parent
            text: sectionTitle.title
            font: Theme.font(13, Theme.semiboldWeight)
            // hover 时用强调色，给出「这里有提示」的可见反馈
            color: sectionTitle.hovered ? bodyRoot.colors.accent : bodyRoot.colors.text
            Behavior on color {
                ColorAnimation { duration: Theme.fastDuration }
            }
        }
        EchoToolTip {
            parent: sectionTitle
            text: sectionTitle.tooltip
            requestedVisible: sectionTitle.hovered
        }
    }

    // ---------- 头部 ----------

    // 只有页面形态显示标题；不展示「领取中」等任何状态标签（进度行已表达运行态）
    Label {
        Layout.fillWidth: true
        visible: bodyRoot.showTitle
        text: "自动领取VIP"
        font: Theme.font(17, Theme.boldWeight)
        color: bodyRoot.colors.text
        elide: Text.ElideRight
    }

    // ---------- 身份信息：概念版 / 标准版 ----------

    Rectangle {
        Layout.fillWidth: true
        implicitHeight: identityBox.implicitHeight + 20
        radius: Theme.cardRadius
        color: bodyRoot.colors.card
        border.color: bodyRoot.colors.subtleBorder

        RowLayout {
            id: identityBox
            anchors.fill: parent
            anchors.margins: 10
            spacing: 10
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 4
                Label {
                    Layout.fillWidth: true
                    // 与板块标题 tooltip 同源，避免两处逻辑漂移
                    text: bodyRoot.accountLabel ? bodyRoot.accountLabel : "未登录"
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: bodyRoot.colors.text
                    elide: Text.ElideRight
                }
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 6
                    // 概念版：宿主登录态，插件直接复用，不需要额外登录
                    EchoTag {
                        colors: bodyRoot.colors
                        text: bodyRoot.conceptLoggedIn ? "概念版 · 已登录" : "概念版 · 未登录"
                        tone: bodyRoot.conceptLoggedIn ? EchoTag.Accent : EchoTag.Muted
                    }
                    // 标准版：插件自带的独立会话
                    EchoTag {
                        colors: bodyRoot.colors
                        text: bodyRoot.stdLoggedIn ? "标准版 · 已登录" : "标准版 · 未登录"
                        tone: bodyRoot.stdLoggedIn ? EchoTag.Accent : EchoTag.Muted
                    }
                    Item { Layout.fillWidth: true }
                }
            }
            EchoButton {
                colors: bodyRoot.colors
                visible: !bodyRoot.stdLoggedIn
                text: "立即登录"
                accent: true
                onClicked: bodyRoot.run("login-show", {})
            }
            EchoButton {
                colors: bodyRoot.colors
                visible: bodyRoot.stdLoggedIn
                text: "退出登录"
                accent: false
                onClicked: bodyRoot.run("sign-out", {})
            }
        }
    }

    // ---------- 概念VIP领取进度：1 次听歌 + 8 次广告 = 9 步 ----------

    Rectangle {
        Layout.fillWidth: true
        implicitHeight: conceptBox.implicitHeight + 24
        radius: Theme.cardRadius
        color: bodyRoot.colors.card
        border.color: bodyRoot.colors.subtleBorder
        // 概念版未登录（宿主未登录或未授权）时整体置灰，与豪华板块同口径
        opacity: bodyRoot.conceptLoggedIn ? 1 : 0.55

        ColumnLayout {
            id: conceptBox
            anchors.fill: parent
            anchors.margins: 12
            spacing: 10

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                SectionTitle {
                    title: "概念VIP领取进度"
                    tooltip: bodyRoot.conceptTitleTip
                }
                // 进度标签紧跟标题，右侧只留刷新按钮
                EchoTag {
                    colors: bodyRoot.colors
                    Layout.minimumWidth: implicitWidth
                    text: {
                        if (!bodyRoot.s) return "";
                        const total = Number(bodyRoot.s.conceptTotalSteps || 9);
                        const steps = Math.min(total, Number(bodyRoot.s.conceptSteps || 0));
                        return steps + " / " + total;
                    }
                    tone: EchoTag.Muted
                }
                Item { Layout.fillWidth: true }
                RefreshAction {
                    tooltip: "刷新领取"
                    loading: bodyRoot.conceptRunning
                    enabled: !loading && bodyRoot.conceptLoggedIn
                    onClicked: bodyRoot.run("concept-claim", {})
                }
            }

            // 九段进度条：1 次听歌领取 + 8 次看广告领取
            StepBars {
                total: Math.max(1, Number(bodyRoot.s && bodyRoot.s.conceptTotalSteps
                                          ? bodyRoot.s.conceptTotalSteps : 9))
                filled: Number(bodyRoot.s ? bodyRoot.s.conceptSteps || 0 : 0)
            }

            Label {
                Layout.fillWidth: true
                text: {
                    if (!bodyRoot.conceptLoggedIn) return "概念版未登录，请先在宿主中登录酷狗账号";
                    const label = bodyRoot.s && bodyRoot.s.conceptPhaseLabel
                                  ? String(bodyRoot.s.conceptPhaseLabel)
                                  : "待运行";
                    const detail = bodyRoot.s ? String(bodyRoot.s.conceptMessage || "") : "";
                    return detail ? label + "：" + detail : label;
                }
                font: Theme.font(12, Theme.regularWeight)
                color: bodyRoot.conceptPhase === "failed" ? bodyRoot.colors.warning : bodyRoot.colors.secondaryText
                wrapMode: Text.Wrap
            }
        }
    }

    // ---------- 豪华VIP领取进度：5 档里程碑 + 兑换天卡 = 6 步 ----------

    Rectangle {
        Layout.fillWidth: true
        implicitHeight: stdBox.implicitHeight + 24
        radius: Theme.cardRadius
        color: bodyRoot.colors.card
        border.color: bodyRoot.colors.subtleBorder
        // 标准版未登录：整体置灰（二维码与刷新按钮都在板块内）
        opacity: bodyRoot.stdLoggedIn || bodyRoot.stdLoginVisible ? 1 : 0.55

        ColumnLayout {
            id: stdBox
            anchors.fill: parent
            anchors.margins: 12
            spacing: 10

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                SectionTitle {
                    title: "豪华VIP领取进度"
                    tooltip: bodyRoot.stdTitleTip
                }
                // 进度标签紧跟标题，右侧只留刷新按钮
                EchoTag {
                    colors: bodyRoot.colors
                    Layout.minimumWidth: implicitWidth
                    text: {
                        if (!bodyRoot.s) return "";
                        const total = Number(bodyRoot.s.stdTotalSteps || 6);
                        const steps = Math.min(total, Number(bodyRoot.s.stdSteps || 0));
                        return steps + " / " + total;
                    }
                    tone: EchoTag.Muted
                }
                Item { Layout.fillWidth: true }
                RefreshAction {
                    tooltip: "刷新领取"
                    loading: bodyRoot.stdRunning
                    enabled: !loading && bodyRoot.stdLoggedIn
                    onClicked: bodyRoot.run("claim-now", {})
                }
            }

            // 未登录：点击「立即登录」后才在板块内出码
            ColumnLayout {
                Layout.fillWidth: true
                visible: !bodyRoot.stdLoggedIn && bodyRoot.stdLoginVisible
                spacing: 10

                Label {
                    Layout.fillWidth: true
                    text: bodyRoot.stdLoginPhase === "waiting"
                          ? "请用酷狗 APP 扫描二维码"
                          : bodyRoot.stdLoginPhase === "scanned"
                            ? "已扫码，请在手机上确认登录"
                            : bodyRoot.stdLoginPhase === "expired"
                              ? "二维码已过期"
                              : bodyRoot.stdLoginPhase === "failed"
                                ? "二维码加载失败"
                                : "正在生成登录二维码…"
                    font: Theme.font(12, Theme.semiboldWeight)
                    color: bodyRoot.colors.text
                    horizontalAlignment: Text.AlignHCenter
                    wrapMode: Text.Wrap
                }

                // 二维码：服务端直接下发的 387×387 PNG（data URL）
                Item {
                    Layout.alignment: Qt.AlignHCenter
                    Layout.preferredWidth: 176
                    Layout.preferredHeight: 176
                    visible: bodyRoot.stdQrVisible

                    Rectangle {
                        anchors.fill: parent
                        anchors.margins: -8
                        radius: Theme.controlRadius
                        color: "#ffffff"
                    }
                    Image {
                        anchors.fill: parent
                        source: bodyRoot.s ? String(bodyRoot.s.stdLoginImage || "") : ""
                        fillMode: Image.PreserveAspectFit
                        smooth: false
                        asynchronous: true
                        cache: false
                    }
                    // 过期/失败时压一层遮罩，提示刷新
                    Rectangle {
                        anchors.fill: parent
                        visible: bodyRoot.stdLoginPhase === "expired"
                                 || bodyRoot.stdLoginPhase === "failed"
                        radius: Theme.controlRadius
                        color: Theme.withAlpha("#000000", 0.55)
                        Label {
                            anchors.centerIn: parent
                            text: bodyRoot.stdLoginPhase === "expired" ? "已过期" : "加载失败"
                            font: Theme.font(13, Theme.semiboldWeight)
                            color: "#ffffff"
                        }
                    }
                    // 已扫码待确认：边框脉冲，表明轮询仍在进行
                    Rectangle {
                        anchors.fill: parent
                        radius: Theme.controlRadius
                        color: "transparent"
                        border.color: bodyRoot.colors.accent
                        border.width: 2
                        visible: bodyRoot.stdLoginPhase === "scanned"
                        SequentialAnimation on opacity {
                            running: bodyRoot.stdLoginPhase === "scanned"
                            loops: Animation.Infinite
                            NumberAnimation { from: 0.75; to: 0.15; duration: 700; easing.type: Easing.InOutQuad }
                            NumberAnimation { from: 0.15; to: 0.75; duration: 700; easing.type: Easing.InOutQuad }
                        }
                    }
                }

                // 无图时（注册/出码阶段）用 spinner 占位
                RowLayout {
                    Layout.fillWidth: true
                    visible: !bodyRoot.stdQrVisible
                    spacing: 8
                    EchoSpinner {
                        visible: bodyRoot.stdLoginBusy
                        Layout.preferredWidth: 14
                        Layout.preferredHeight: 14
                        color: bodyRoot.colors.secondaryText
                    }
                    Label {
                        Layout.fillWidth: true
                        text: bodyRoot.s && bodyRoot.s.stdLoginMessage
                              ? String(bodyRoot.s.stdLoginMessage)
                              : "标准版需要单独登录：插件使用独立会话，与宿主账号互不影响"
                        font: Theme.font(11, Theme.regularWeight)
                        color: bodyRoot.colors.secondaryText
                        wrapMode: Text.Wrap
                        horizontalAlignment: Text.AlignHCenter
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Item { Layout.fillWidth: true }
                    EchoButton {
                        colors: bodyRoot.colors
                        text: bodyRoot.stdLoginPhase === "expired" || bodyRoot.stdLoginPhase === "failed"
                              ? "重新获取"
                              : "刷新二维码"
                        accent: bodyRoot.stdLoginPhase === "expired" || bodyRoot.stdLoginPhase === "failed"
                        loading: bodyRoot.stdLoginBusy
                        onClicked: bodyRoot.run("qr-start", {})
                    }
                    EchoButton {
                        colors: bodyRoot.colors
                        visible: bodyRoot.stdQrVisible
                        text: "复制链接"
                        accent: false
                        onClicked: bodyRoot.run("qr-url", {})
                    }
                    Item { Layout.fillWidth: true }
                }
            }

            // 已登录：进度条 + 状态行
            StepBars {
                visible: bodyRoot.stdLoggedIn
                total: Math.max(1, Number(bodyRoot.s && bodyRoot.s.stdTotalSteps
                                          ? bodyRoot.s.stdTotalSteps : 6))
                filled: Number(bodyRoot.s ? bodyRoot.s.stdSteps || 0 : 0)
            }

            Label {
                Layout.fillWidth: true
                text: {
                    if (!bodyRoot.stdLoggedIn) {
                        return bodyRoot.stdLoginVisible
                               ? "扫码登录后自动领取"
                               : "标准版未登录，点击「立即登录」扫码领取";
                    }
                    const label = bodyRoot.s && bodyRoot.s.stdPhaseLabel
                                  ? String(bodyRoot.s.stdPhaseLabel)
                                  : "待运行";
                    const detail = bodyRoot.s ? String(bodyRoot.s.stdMessage || "") : "";
                    return detail ? label + "：" + detail : label;
                }
                font: Theme.font(12, Theme.regularWeight)
                color: bodyRoot.stdPhase === "failed" ? bodyRoot.colors.warning : bodyRoot.colors.secondaryText
                wrapMode: Text.Wrap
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
