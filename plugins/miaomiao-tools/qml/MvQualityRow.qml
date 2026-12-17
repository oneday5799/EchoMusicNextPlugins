pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

// 注入到宿主音质弹层里的「MV音频」行：结构与样式对齐宿主原生音质行
// （52px、EchoActionButton、标签 + 说明 + MV 标记 + 选中勾）。
// 状态直接读插件 API：选中态认插件会话绑定与宿主 effectiveQuality（mv），
// 可用态跟随插件快照的 hasTrack/loading，不依赖宿主弹层对象。
ColumnLayout {
    id: row

    objectName: "miaomiaoMvQualityRow"

    required property EchoPluginContext plugin

    readonly property var snap: row.plugin.player.snapshot
    // 首帧 plugin.ui.state 可能还没发布：集中兜底一次，不在每个取值点重复判空。
    readonly property var published: row.plugin.ui.state || ({})
    readonly property bool armed: row.published.mvActive === true
    readonly property bool playing: row.snap ? String(row.snap.effectiveQuality ?? "") === "mv" : false
    readonly property bool selected: row.armed || row.playing
    readonly property bool ready: row.snap ? row.snap.hasTrack === true && row.snap.loading !== true : false

    Layout.fillWidth: true
    spacing: 0

    EchoActionButton {
        id: button

        objectName: "miaomiaoMvQualityButton"
        Layout.fillWidth: true
        implicitHeight: 52
        padding: 0
        leftPadding: 10
        rightPadding: 10
        hoverEnabled: true
        enabled: row.ready
        opacity: enabled ? 1 : .5
        background: Rectangle {
            radius: Theme.controlRadius
            color: row.selected ? Theme.floating.mutedSurface : button.hovered ? Theme.floating.hover : "transparent"
        }
        contentItem: RowLayout {
            spacing: 8
            ColumnLayout {
                Layout.fillHeight: false
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                Layout.alignment: Qt.AlignVCenter
                spacing: 0
                EchoTextTagRow {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    text: qsTr("MV音频")
                    font: Theme.font(13, Theme.semiboldWeight)
                    lineHeight: 20
                    color: row.selected ? Theme.floating.accentText : Theme.floating.text
                }
                EchoTextTagRow {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    text: qsTr("播放歌曲 MV 的音轨")
                    font: Theme.font(11, Theme.regularWeight)
                    lineHeight: 16
                    color: Theme.floating.secondaryText
                }
            }
            EchoTag {
                Layout.fillWidth: false
                Layout.fillHeight: false
                Layout.minimumWidth: Math.ceil(implicitWidth)
                Layout.maximumWidth: Math.ceil(implicitWidth)
                Layout.alignment: Qt.AlignVCenter
                colors: Theme.floating
                text: "MV"
                tone: EchoTag.Custom
                customTone: Theme.accent
            }
            EchoIcon {
                Layout.fillWidth: false
                Layout.fillHeight: false
                name: "check"
                opacity: row.selected ? 1 : 0
                Layout.preferredWidth: 14
                Layout.minimumWidth: 14
                Layout.maximumWidth: 14
                Layout.preferredHeight: 14
                Layout.minimumHeight: 14
                Layout.maximumHeight: 14
                color: Theme.floating.accentText
            }
        }
        Accessible.name: qsTr("MV音频")
        // 与宿主音质选项一致：已选中时再点击无效果；退出 MV 请改选任一普通音质。
        onClicked: {
            if (row.selected)
                return;
            row.plugin.executeCommand("miaomiao.mvAudio", {
                active: true
            });
        }
    }
}
