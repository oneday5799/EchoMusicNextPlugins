pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

// 直接插入宿主 PlaybackLyricTools：锚点是歌词偏移组里常驻占位的 lyricOffsetAction-* 按钮，
// 宿主把本项插成该按钮在同一组 Column 里的兄弟（EchoUiContribution.cpp:807-856），因此共享
// 的是「来源 / ±偏移 / 重置」这一组的列布局与 36px 列宽，以及整条工具栏的显隐、继承透明度
// 和 200ms 自动隐藏（PlaybackPage.qml:551-568）；「译」「音」在下一个 Column 组里，只是同款
// 外观而非本项的兄弟。不再在 playback.page 上单独定位。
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
