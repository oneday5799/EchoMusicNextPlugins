pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

// 挂在 playback.page 上的前景按钮：速刷模式开关。
// 与宿主播放页右侧工具条同款（36×36 EchoSoftButton、白色调配色），并在同一列上
// 排到工具条内容的正下方（歌词工具在无歌词时可能整列隐藏，此时跟随其列位置）。
// 开启速刷后每首歌从高潮段起播，唱完高潮自动切下一首；激活态用对勾图标加强调色区分。
Item {
    id: owner

    required property EchoPluginContext plugin
    required property EchoUiPartRef part

    readonly property var settings: plugin.ui.state
    readonly property bool switchOn: settings.speedrun === true
    readonly property bool speedrunActive: settings.speedrunActive === true
    readonly property bool resourceActive: part.valid && part.visible && width > 0 && height > 0 && Window.window !== null && Window.window.visible && Window.window.visibility !== Window.Minimized
    readonly property bool wanted: switchOn && resourceActive
    // 宿主右侧工具条（与我们的挂载单元同在页面 contentItem 下）：
    // 用它的列位置与内容高度把自己排进同一列。
    readonly property var toolsItem: {
        let found = null;
        const kids = owner.parent ? owner.parent.children : null;
        const count = kids ? kids.length : 0;
        for (let i = 0; i < count; i += 1) {
            const child = kids[i];
            if (child && child.objectName === "playbackLyricTools") {
                found = child;
                break;
            }
        }
        return found;
    }

    function toggle(): void {
        plugin.executeCommand("miaomiao.speedrun", {
            active: !owner.speedrunActive
        });
    }

    Loader {
        id: body

        active: false
        width: 36
        height: 36
        // 同列对齐宿主工具条；内容底部之下留 108px 间距（累计下移 96px），
        // 最低压到进度条上方，不再下探。
        x: owner.toolsItem ? owner.toolsItem.x : parent.width - 52
        y: owner.toolsItem ? Math.max(owner.toolsItem.y, Math.min(owner.toolsItem.y + owner.toolsItem.contentHeight + 108, parent.height - 112 - height - 6)) : (parent.height - height) / 2 + 96
        sourceComponent: Surface {}
    }

    onWantedChanged: body.active = owner.wanted
    Component.onCompleted: body.active = owner.wanted

    component Surface: Item {
        EchoSoftButton {
            id: button

            objectName: "miaomiaoSpeedRunButton"
            anchors.fill: parent
            // 与宿主「译」「音」按钮同款：单字文本按钮，激活态用强调色。
            text: qsTr("刷")
            font: Theme.font(12, Theme.boldWeight)
            colors: pagePalette
            accent: owner.speedrunActive
            Accessible.name: owner.speedrunActive ? qsTr("退出速刷模式") : qsTr("进入速刷模式")
            Accessible.checkable: true
            Accessible.checked: owner.speedrunActive
            EchoToolTip {
                parent: button
                text: button.Accessible.name
                requestedVisible: button.hovered
            }
            onClicked: owner.toggle()
        }
    }

    // 播放页配色跟随封面（白色系）；贡献组件拿不到页面的封面派生色板，
    // 这里用固定白色调的等价配色，观感与宿主工具条一致。
    ThemeColors {
        id: pagePalette

        tone: "#ffffff"
        text: "#ffffff"
        secondaryText: Qt.rgba(1, 1, 1, 0.62)
        elevated: "#26ffffff"
        card: "#26ffffff"
        border: Qt.rgba(1, 1, 1, 0.2)
        accent: Theme.accent
        accentText: "#ffffff"
    }
}
