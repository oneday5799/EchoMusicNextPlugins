pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.Controls
import EchoMusic.PluginSdk
import EchoMusic.Theme

/**
 * 歌单 / 歌手 / 专辑分享面板。宿主「分享歌单」「分享歌手」「分享专辑」经 `kugou-resource-share`
 * handler 接管后弹出（专辑的短链走 generate/common，与歌曲/歌单的 sharesong.php 不同）。
 * 入口把资源会话发布到 ui.state，这里只读不写；交互全部走 executeCommand。
 * 四种链接格式（EchoMusicNext / EchoMusic / 酷狗标准版 / 酷狗概念版）。
 * 版面参考 auto-team-vip PanelDialog：内容自适应高度、超长整体滚动、
 * 滚动条仅可见时出现；预览文案随宽度换行，不再有内部滚动框。
 */
Item {
    id: root

    required property EchoPluginContext plugin
    required property EchoPluginDialog dialog

    readonly property var resource: (plugin.ui.state && plugin.ui.state.resource) || null
    /** 格式清单与当前选中都从 resource 会话里读（自包含，不依赖顶层键） */
    readonly property var linkStyles: resource ? (resource.styles || []) : []
    readonly property string linkStyle: resource ? String(resource.style || '') : ''
    readonly property ThemeColors colors: Theme.floating

    readonly property string title: resource ? String(resource.title || '') : ''
    /** 预览即复制内容：完整文案 + 链接（随宽度换行，高度自适应） */
    readonly property string bodyText: resource ? String(resource.text || '') : ''

    /** 最近一次命令与在途操作（按钮 loading 态） */
    property string lastCommand: ''
    property var pending: null

    implicitWidth: 400
    implicitHeight: Math.min(body.implicitHeight, 560) + 24

    Component.onCompleted: root.dialog.loading = false

    function run(command: string, args: var): void {
        root.lastCommand = command;
        root.pending = root.plugin.executeCommand(command, args);
    }

    Flickable {
        id: dialogScroll
        anchors.fill: parent
        anchors.margins: 12
        contentWidth: width
        contentHeight: body.implicitHeight
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        ScrollBar.vertical: EchoScrollBar {
            resourceActive: dialogScroll.visible
        }

        ColumnLayout {
            id: body
            width: dialogScroll.width
            spacing: 14

            // ---- 标题区 ----
            ColumnLayout {
                Layout.fillWidth: true
                spacing: 4

                Label {
                    Layout.fillWidth: true
                    text: root.title
                    font: Theme.font(18, Theme.semiboldWeight)
                    color: root.colors.text
                    wrapMode: Text.Wrap
                }
            }

            // ---- 链接格式选择（横向芯片；内容已换行，隐藏横向滚动条） ----
            ListView {
                Layout.fillWidth: true
                Layout.preferredHeight: 40
                clip: true
                interactive: false
                orientation: ListView.Horizontal
                spacing: 8
                model: root.linkStyles
                ScrollBar.horizontal: null

                delegate: Rectangle {
                    required property var modelData
                    width: labelText.implicitWidth + 24
                    height: 30
                    radius: 15
                    color: modelData.id === root.linkStyle
                           ? Theme.withAlpha(root.colors.accent, 0.16)
                           : Theme.withAlpha(root.colors.text, 0.08)
                    border.width: 1
                    border.color: modelData.id === root.linkStyle
                                  ? root.colors.accent
                                  : Theme.withAlpha(root.colors.text, 0.12)

                    Text {
                        id: labelText
                        anchors.centerIn: parent
                        text: String(modelData.name || '')
                        color: modelData.id === root.linkStyle
                                ? root.colors.accentText
                                : root.colors.text
                        font.pixelSize: 12
                        font.weight: modelData.id === root.linkStyle
                                     ? Theme.mediumWeight
                                     : Theme.regularWeight
                    }

                    MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.run('select-resource-style', { id: modelData.id })
                    }
                }
            }

            // ---- 复制内容预览：完整文案 + 链接；随宽度换行，最小 3 行、超出自适应增高 ----
            Rectangle {
                id: previewBox
                Layout.fillWidth: true
                // 12px 字号行高约 18：最小 3 行，超出按内容自适应增高
                property real previewLineHeight: 18
                implicitHeight: Math.max(3 * previewLineHeight, previewText.implicitHeight) + 16
                color: Theme.withAlpha(root.colors.text, 0.05)
                radius: 8
                border.width: 1
                border.color: Theme.withAlpha(root.colors.text, 0.08)

                Text {
                    id: previewText
                    anchors.left: parent.left
                    anchors.top: parent.top
                    anchors.margins: 8
                    width: previewBox.width - 16
                    text: root.bodyText || '（选择链接格式后显示）'
                    color: root.colors.secondaryText
                    font.pixelSize: 12
                    // 文案含无空格长链接：WrapAnywhere 在任意字符处断行，保证整段可见
                    wrapMode: Text.WrapAnywhere
                }
            }

            // ---- 复制按钮 ----
            EchoButton {
                Layout.fillWidth: true
                colors: root.colors
                text: '复制分享链接'
                accent: true
                // state 1 = 在途（0 未开始 / 2 已结束），与 ShareDialog.qml 同一判据
                loading: root.lastCommand === 'copy-resource-link'
                         && !!root.pending && root.pending.state === 1
                enabled: root.bodyText.length > 0
                onClicked: root.run('copy-resource-link', {})
            }
        }
    }
}
