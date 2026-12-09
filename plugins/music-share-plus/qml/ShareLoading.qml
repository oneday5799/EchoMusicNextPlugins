pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import EchoMusic.Controls
import EchoMusic.PluginSdk
import EchoMusic.Theme

Item {
    id: root

    required property EchoPluginContext plugin
    required property EchoPluginDialog dialog

    implicitHeight: 96

    ColumnLayout {
        anchors.centerIn: parent
        width: Math.max(0, parent.width - 32)
        spacing: 12

        EchoSpinner {
            Layout.alignment: Qt.AlignHCenter
            width: 24
            height: 24
            color: Theme.floating.accentText
            resourceActive: true
        }

        Label {
            Layout.fillWidth: true
            horizontalAlignment: Text.AlignHCenter
            text: root.dialog.loadingText
            color: Theme.floating.secondaryText
            font: Theme.font(12, Theme.regularWeight)
            wrapMode: Text.Wrap
        }
    }
}
