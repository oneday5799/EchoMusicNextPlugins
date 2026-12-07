pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

// 直接插入宿主 PlaybackLyricTools，与「译」「音」等按钮共享父级显隐、透明度、
// 列布局、配色和 200ms 自动隐藏；不再在 playback.page 上单独定位。
EchoSoftButton {
    id: button

    required property EchoPluginContext plugin
    required property EchoUiPartRef part

    readonly property var settings: plugin.ui.state || ({})
    readonly property bool switchOn: settings.speedrun === true
    readonly property bool speedrunActive: settings.speedrunActive === true

    objectName: "miaomiaoSpeedRunButton"
    implicitWidth: 36
    implicitHeight: 36
    leftPadding: 8
    rightPadding: 8
    colors: EchoUiPartPalette {
        part: button.part
    }
    // 与宿主「译」「音」按钮同款：单字文本按钮，激活态用强调色。
    text: qsTr("刷")
    font: Theme.font(12, Theme.boldWeight)
    accent: button.speedrunActive
    visible: button.switchOn
    Accessible.name: button.speedrunActive ? qsTr("退出速刷模式") : qsTr("进入速刷模式")
    Accessible.checkable: true
    Accessible.checked: button.speedrunActive
    EchoToolTip {
        parent: button
        text: button.Accessible.name
        requestedVisible: button.hovered
    }
    onClicked: button.plugin.executeCommand("miaomiao.speedrun", {
        active: !button.speedrunActive
    })
}
