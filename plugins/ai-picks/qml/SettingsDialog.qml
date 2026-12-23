pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import EchoMusic.Controls
import EchoMusic.PluginSdk

// 由推歌页经 ui.showDialog 打开的设置弹层正文。宿主共享弹层的正文区不滚动，
// 而 Settings.qml 是按「registerSettings 面板自带滚动」写的裸 ColumnLayout，
// 所以滚动必须由这层壳提供 —— 形状同 plugins/local-music/SettingsDialog.qml。
// 标题在窗口创建时定格、dialog 这里不写它，正文也不读 dialog，两个 required 属性是宿主契约要求。
Item {
    id: dialogRoot
    objectName: "aiPicksSettingsDialog"

    required property EchoPluginContext plugin
    required property EchoPluginDialog dialog

    readonly property real maxBodyHeight: Window.window ? Math.max(320, Window.window.height - 160) : 680
    implicitHeight: Math.min(body.implicitHeight, maxBodyHeight)

    Flickable {
        id: viewport
        anchors.fill: parent
        contentWidth: width
        contentHeight: body.implicitHeight
        boundsBehavior: Flickable.StopAtBounds
        clip: true
        interactive: body.implicitHeight > height
        ScrollBar.vertical: EchoScrollBar {
        }

        Settings {
            id: body
            plugin: dialogRoot.plugin
            width: viewport.width
        }
    }
}
