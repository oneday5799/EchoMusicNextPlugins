pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

ColumnLayout {
    id: settingsRoot
    objectName: "miaomiaoToolsSettings"

    required property EchoPluginContext plugin

    // 首帧 plugin.ui.state 可能还没发布：集中兜底一次，不在每个取值点重复判空。
    readonly property var s: plugin.ui.state || ({})
    readonly property bool singleClick: settingsRoot.s.singleClick === true
    readonly property bool nextPreview: settingsRoot.s.nextPreview === true
    readonly property bool completionExp: settingsRoot.s.completionExp === true
    readonly property bool quickToBottom: settingsRoot.s.quickToBottom === true
    readonly property bool speedrun: settingsRoot.s.speedrun === true
    readonly property bool mvAudio: settingsRoot.s.mvAudio === true
    readonly property bool quickSwitch: settingsRoot.s.quickSwitch === true
    readonly property string vipTier: typeof settingsRoot.s.vipTier === "string" ? settingsRoot.s.vipTier : "auto"
    readonly property bool vipSpeedKnown: settingsRoot.s.vipSpeedKnown === true
    readonly property real vipSpeed: typeof settingsRoot.s.vipSpeed === "number" ? settingsRoot.s.vipSpeed : 1
    readonly property string vipTierResolved: typeof settingsRoot.s.vipTierResolved === "string" ? settingsRoot.s.vipTierResolved : "none"

    spacing: 14

    function run(command: string, args: var): void {
        plugin.executeCommand(command, args);
    }

    function tierLabel(tier: string): string {
        switch (tier) {
        case "monthly":
            return qsTr("月费会员");
        case "annual":
            return qsTr("年费会员 / 月费豪华·超级");
        case "annual-super":
            return qsTr("年费豪华·超级");
        default:
            return qsTr("非会员 / 免费试用");
        }
    }

    // ── 概览 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: overviewBody.implicitHeight + 28

        RowLayout {
            id: overviewBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 14

            Rectangle {
                Layout.preferredWidth: 52
                Layout.preferredHeight: 52
                radius: 16
                gradient: Gradient {
                    orientation: Gradient.Horizontal
                    GradientStop {
                        position: 0
                        color: "#7b5cff"
                    }
                    GradientStop {
                        position: 1
                        color: "#35c2ff"
                    }
                }
                Label {
                    anchors.centerIn: parent
                    text: "妙"
                    font: Theme.font(24, 700)
                    color: "#f7ffffff"
                }
            }
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 4
                Label {
                    Layout.fillWidth: true
                    text: qsTr("妙妙小工具")
                    font: Theme.font(13, 700)
                    color: Theme.floatingText
                }
                Label {
                    Layout.fillWidth: true
                    text: qsTr("七个独立开关，按需开启；关闭后不产生任何额外行为。")
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                    wrapMode: Text.Wrap
                }
            }
        }
    }

    // ── 开关：单击播放 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: singleClickBody.implicitHeight + 28

        RowLayout {
            id: singleClickBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 12

            ColumnLayout {
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                spacing: 3
                Label {
                    text: qsTr("单击播放")
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.floatingText
                }
                Label {
                    Layout.fillWidth: true
                    text: qsTr("歌曲列表里点一下就开始播放，不用再点播放按钮或双击。")
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                    wrapMode: Text.Wrap
                }
            }
            EchoSwitch {
                objectName: "miaomiaoSingleClickSwitch"
                // 设置面板渲染在浮层里：共享控件默认用页面配色，逐个改绑浮层配色。
                colors: Theme.floating
                checked: settingsRoot.singleClick
                Accessible.name: qsTr("单击播放")
                onToggled: settingsRoot.run("miaomiao.patch", { singleClick: checked })
            }
        }
    }

    // ── 开关：切歌预告 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: previewBody.implicitHeight + 28

        RowLayout {
            id: previewBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 12

            ColumnLayout {
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                spacing: 3
                Label {
                    text: qsTr("切歌预告")
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.floatingText
                }
                Label {
                    Layout.fillWidth: true
                    text: qsTr("结束前 5 秒提示下一首。随机播放无法预测，顺序播放到末尾不提示。")
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                    wrapMode: Text.Wrap
                }
            }
            EchoSwitch {
                objectName: "miaomiaoNextPreviewSwitch"
                // 设置面板渲染在浮层里：共享控件默认用页面配色，逐个改绑浮层配色。
                colors: Theme.floating
                checked: settingsRoot.nextPreview
                Accessible.name: qsTr("切歌预告")
                onToggled: settingsRoot.run("miaomiao.patch", { nextPreview: checked })
            }
        }
    }

    // ── 开关：完播经验 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: expBody.implicitHeight + 28

        ColumnLayout {
            id: expBody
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
                        text: qsTr("完播经验")
                        font: Theme.font(13, Theme.semiboldWeight)
                        color: Theme.floatingText
                    }
                    Label {
                        Layout.fillWidth: true
                        text: qsTr("一首歌正常播完时提示本次预计增加的经验值。")
                        font: Theme.font(12, Theme.regularWeight)
                        color: Theme.floatingSecondaryText
                        wrapMode: Text.Wrap
                    }
                }
                EchoSwitch {
                    objectName: "miaomiaoCompletionExpSwitch"
                    // 设置面板渲染在浮层里：共享控件默认用页面配色，逐个改绑浮层配色。
                    colors: Theme.floating
                    checked: settingsRoot.completionExp
                    Accessible.name: qsTr("完播经验")
                    onToggled: settingsRoot.run("miaomiao.patch", { completionExp: checked })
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
                        text: qsTr("会员档位")
                        font: Theme.font(13, Theme.semiboldWeight)
                        color: Theme.floatingText
                    }
                    Label {
                        Layout.fillWidth: true
                        text: settingsRoot.vipTier === "auto"
                            ? (settingsRoot.vipSpeedKnown
                                ? qsTr("已自动识别：%1（×%2）。").arg(settingsRoot.tierLabel(settingsRoot.vipTierResolved)).arg(settingsRoot.vipSpeed)
                                : qsTr("暂时无法确认会员倍率，按 ×1 估算；登录或切歌后会自动重试。"))
                            : qsTr("手动指定倍率，仅在自动识别不准时使用。")
                        font: Theme.font(12, Theme.regularWeight)
                        color: Theme.floatingSecondaryText
                        wrapMode: Text.Wrap
                    }
                }
                EchoSelect {
                    objectName: "miaomiaoVipTierSelect"
                    Layout.preferredWidth: Math.min(200, settingsRoot.width * 0.48)
                    Layout.minimumWidth: 0
                    colors: Theme.floating
                    value: settingsRoot.vipTier
                    options: [
                        { "label": qsTr("自动识别"), "value": "auto" },
                        { "label": qsTr("无 VIP / 畅听（×1）"), "value": "none" },
                        { "label": qsTr("月费会员（×1.5）"), "value": "monthly" },
                        { "label": qsTr("年费会员 / 月费豪华·超级（×2）"), "value": "annual" },
                        { "label": qsTr("年费豪华·超级（×2.5）"), "value": "annual-super" }
                    ]
                    onValueEdited: next => settingsRoot.run("miaomiao.patch", { vipTier: String(next) })
                }
            }

            Label {
                Layout.fillWidth: true
                text: qsTr("经验 = 播放分钟数 × 倍率：1× / 1.5× / 2× / 2.5× 四档；免费或试用概念版 VIP 不加速。")
                font: Theme.font(11, Theme.regularWeight)
                color: Theme.floatingSecondaryText
                wrapMode: Text.Wrap
            }
        }
    }

    // ── 开关：快速到底 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: bottomBody.implicitHeight + 28

        RowLayout {
            id: bottomBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 12

            ColumnLayout {
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                spacing: 3
                Label {
                    text: qsTr("快速到底")
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.floatingText
                }
                Label {
                    Layout.fillWidth: true
                    text: qsTr("在「回到顶部」上方加一个按钮，一键滚到页面底部。")
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                    wrapMode: Text.Wrap
                }
            }
            EchoSwitch {
                objectName: "miaomiaoQuickToBottomSwitch"
                // 设置面板渲染在浮层里：共享控件默认用页面配色，逐个改绑浮层配色。
                colors: Theme.floating
                checked: settingsRoot.quickToBottom
                Accessible.name: qsTr("快速到底")
                onToggled: settingsRoot.run("miaomiao.patch", { quickToBottom: checked })
            }
        }
    }

    // ── 开关：速刷模式 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: speedrunBody.implicitHeight + 28

        RowLayout {
            id: speedrunBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 12

            ColumnLayout {
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                spacing: 3
                Label {
                    text: qsTr("速刷模式")
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.floatingText
                }
                Label {
                    Layout.fillWidth: true
                    text: qsTr("开启后播放页右侧出现「速刷」按钮，点击后开启速刷模式。")
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                    wrapMode: Text.Wrap
                }
            }
            EchoSwitch {
                objectName: "miaomiaoSpeedrunSwitch"
                // 设置面板渲染在浮层里：共享控件默认用页面配色，逐个改绑浮层配色。
                colors: Theme.floating
                checked: settingsRoot.speedrun
                Accessible.name: qsTr("速刷模式")
                onToggled: settingsRoot.run("miaomiao.patch", { speedrun: checked })
            }
        }
    }

    // ── 开关：MV音频 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: mvAudioBody.implicitHeight + 28

        RowLayout {
            id: mvAudioBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 12

            ColumnLayout {
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                spacing: 3
                Label {
                    text: qsTr("MV音频")
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.floatingText
                }
                Label {
                    Layout.fillWidth: true
                    text: qsTr("开启后在播放页音质面板添加「MV音频」选项，点击后播放歌曲 MV 的音轨。")
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                    wrapMode: Text.Wrap
                }
            }
            EchoSwitch {
                objectName: "miaomiaoMvAudioSwitch"
                // 设置面板渲染在浮层里：共享控件默认用页面配色，逐个改绑浮层配色。
                colors: Theme.floating
                checked: settingsRoot.mvAudio
                Accessible.name: qsTr("MV音频")
                onToggled: settingsRoot.run("miaomiao.patch", { mvAudio: checked })
            }
        }
    }

    // ── 开关：快捷开关 ──
    Rectangle {
        Layout.fillWidth: true
        radius: 16
        color: Theme.floating.elevated
        border.color: Theme.floatingBorder
        implicitHeight: quickSwitchBody.implicitHeight + 28

        RowLayout {
            id: quickSwitchBody
            anchors.fill: parent
            anchors.margins: 14
            spacing: 12

            ColumnLayout {
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                spacing: 3
                Label {
                    text: qsTr("快捷开关")
                    font: Theme.font(13, Theme.semiboldWeight)
                    color: Theme.floatingText
                }
                Label {
                    Layout.fillWidth: true
                    text: qsTr("标题栏出现一个入口，点开即可启用或停用已安装的插件，不用再进插件管理页。")
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.floatingSecondaryText
                    wrapMode: Text.Wrap
                }
            }
            EchoSwitch {
                objectName: "miaomiaoQuickSwitchSwitch"
                // 设置面板渲染在浮层里：共享控件默认用页面配色，逐个改绑浮层配色。
                colors: Theme.floating
                checked: settingsRoot.quickSwitch
                Accessible.name: qsTr("快捷开关")
                onToggled: settingsRoot.run("miaomiao.patch", { quickSwitch: checked })
            }
        }
    }
}
