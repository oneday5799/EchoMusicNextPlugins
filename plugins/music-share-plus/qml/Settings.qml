pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

ColumnLayout {
    id: settingsRoot
    objectName: "musicSharePlusSettings"

    required property EchoPluginContext plugin
    readonly property var s: plugin.ui.state

    spacing: 14

    RowLayout {
        Layout.fillWidth: true
        spacing: 12

        ColumnLayout {
            Layout.fillWidth: true
            Layout.minimumWidth: 0
            spacing: 3

            Label {
                Layout.fillWidth: true
                text: qsTr("分享用户名")
                font: Theme.font(13, Theme.semiboldWeight)
                color: Theme.floatingText
            }
            Label {
                Layout.fillWidth: true
                text: qsTr("开启后使用当前用户名；关闭后使用“EchoMusicNext用户”")
                font: Theme.font(12, Theme.regularWeight)
                color: Theme.floatingSecondaryText
                wrapMode: Text.Wrap
            }
        }

        EchoSwitch {
            objectName: "musicShareShareUsernameSwitch"
            checked: settingsRoot.s.shareUsername !== false
            Accessible.name: qsTr("分享用户名")
            onToggled: plugin.executeCommand("set-share-username", { enabled: checked })
        }
    }
}
