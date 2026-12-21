pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import EchoMusic.Controls
import EchoMusic.PluginSdk

Item {
    id: root
    required property EchoPluginContext plugin
    required property EchoUiPartRef part
    readonly property bool toolbar: part.key === "playerbar-action-share" || part.key === "songShareCollapsed"
    readonly property bool side: part.owner === "apple-music-style" && part.surface === "playback"
    readonly property string label: part.visuals.text || qsTr("分享")
    property size sourceSize: Qt.size(0, 0)
    Component.onCompleted: updateSourceSize()

    function updateSourceSize(): void {
        // Keep dimensions stable while the host retires this presentation.
        if (!part.valid)
            return;
        const box = part.localSize;
        const width = Math.max(0, box.width);
        const height = Math.max(0, box.height);
        if (isFinite(width) && isFinite(height))
            sourceSize = Qt.size(width, height);
    }
    implicitWidth: sourceSize.width
    implicitHeight: sourceSize.height
    enabled: part.valid && part.state.enabled
    onVisibleChanged: transferFocus()

    Loader {
        id: action
        anchors.fill: parent
        sourceComponent: root.toolbar ? iconAction : root.side ? sideAction : detailAction
        onLoaded: root.transferFocus()
    }

    /**
     * Loader.item 在静态类型里是 QObject，直接取 .forceActiveFocus() 会被判为未知成员。
     * asItem 只做一次类型收窄——传进去什么就返回什么，不改变取值。
     */
    function asItem(node: Item): Item {
        return node;
    }

    function transferFocus(): void {
        // Invisible Qt controls can still own keyboard focus.
        const target = asItem(action.item);
        if (visible && enabled && Window.window && target && part.state.activeFocus)
            target.forceActiveFocus(Qt.OtherFocusReason);
    }

    Connections {
        target: root.part
        function onLocalSizeChanged(): void {
            root.updateSourceSize();
        }
        function onStateChanged(): void {
            root.transferFocus();
        }
    }

    function share(): void {
        plugin.executeCommand("share-entry", {partId: part.id});
    }

    EchoUiPartPalette {
        id: sourceColors
        part: root.part
    }
    Component {
        id: iconAction
        EchoIconButton {
            objectName: "music-share-plus-action"
            text: root.label
            glyph: root.part.visuals.glyph || "share"
            colors: sourceColors
            hoverBackground: false
            scaleFeedback: true
            padding: width <= 28 ? 4 : 8
            foreground: hovered || visualFocus ? colors.accentText : colors.iconMain
            onClicked: root.share()
        }
    }
    Component {
        id: sideAction
        EchoSoftButton {
            objectName: "music-share-plus-action"
            text: root.label
            glyph: root.part.visuals.glyph || "share"
            glyphSize: 14
            colors: sourceColors
            display: AbstractButton.IconOnly
            leftPadding: 8
            rightPadding: 8
            onClicked: root.share()
        }
    }
    Component {
        id: detailAction
        EchoSoftButton {
            id: soft
            objectName: "music-share-plus-action"
            text: root.label
            glyph: root.part.visuals.glyph || "share"
            colors: sourceColors
            // 宿主在窄窗口把原生分享按钮收成纯图标，而本项宽度钉在原生几何上；按同样的几何判断
            // 退让文案（8 是 EchoButtonContent 的图文间距，末尾 8 是舍入余量），否则文案被挤裁。
            readonly property real labelExtent: labelMetrics.implicitWidth + glyphSize + 8 + leftPadding + rightPadding
            display: width + 8 >= labelExtent ? AbstractButton.TextBesideIcon : AbstractButton.IconOnly
            onClicked: root.share()

            Text {
                id: labelMetrics
                visible: false
                text: soft.text
                font: soft.font
            }
        }
    }
}
