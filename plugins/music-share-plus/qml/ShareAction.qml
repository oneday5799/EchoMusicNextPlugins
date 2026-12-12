pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.Controls
import EchoMusic.PluginSdk

Item {
    id: root
    required property EchoPluginContext plugin
    required property EchoUiPartRef part
    readonly property bool toolbar: part.key === "playerbar-action-share"
    readonly property string label: part.visuals.text || qsTr("分享")
    property size sourceSize: Qt.size(0, 0)
    Component.onCompleted: updateSourceSize()

    function updateSourceSize(): void {
        // Keep dimensions stable while the host retires this presentation.
        if (!part.valid)
            return;
        const box = part.geometry;
        const start = part.mapPoint({x: box.x, y: box.y}, "local");
        const end = part.mapPoint({x: box.x + box.width, y: box.y + box.height}, "local");
        if (!start.valid || !end.valid)
            return;
        const width = Math.max(0, end.x - start.x);
        const height = Math.max(0, end.y - start.y);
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
        sourceComponent: root.toolbar ? iconAction : detailAction
        onLoaded: root.transferFocus()
    }

    function transferFocus(): void {
        // Invisible Qt controls can still own keyboard focus.
        if (visible && enabled && Window.window && action.item && part.state.activeFocus)
            action.item.forceActiveFocus(Qt.OtherFocusReason);
    }

    Connections {
        target: root.part
        function onChanged(): void {
            root.updateSourceSize();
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
        id: detailAction
        EchoSoftButton {
            objectName: "music-share-plus-action"
            text: root.label
            glyph: root.part.visuals.glyph || "share"
            colors: sourceColors
            onClicked: root.share()
        }
    }
}
