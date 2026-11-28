pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

// 挂在 scroll.container 上的前景装饰层：与宿主「回到顶部」同一套视觉，
// 位置在它正上方（right 12 / bottom 60），不与其重叠。
Item {
    id: layer

    required property EchoPluginContext plugin
    required property EchoUiPartRef part

    readonly property var settings: plugin.ui.state
    readonly property bool enabled: settings.quickToBottom === true
    readonly property real position: Number(part.state.position ?? 0)
    readonly property bool atBottom: part.state.atBottom === true
    readonly property bool wanted: enabled && part.valid && part.visible && position > 300 && !atBottom
    readonly property bool animate: Theme.store.motionEnabled && Window.window !== null && Window.window.visible && Window.window.visibility !== Window.Minimized

    function scrollToBottom(): void {
        if (part.valid)
            part.invoke("bottom");
    }

    Item {
        id: surface

        width: 36
        height: 36
        anchors.right: parent.right
        anchors.rightMargin: 12
        anchors.bottom: parent.bottom
        anchors.bottomMargin: 60
        opacity: 0
        visible: opacity > 0
        enabled: layer.wanted

        function sync(): void {
            fade.stop();
            if (layer.animate) {
                fade.to = layer.wanted ? 1 : 0;
                fade.start();
            } else {
                opacity = layer.wanted ? 1 : 0;
            }
        }

        NumberAnimation {
            id: fade
            target: surface
            property: "opacity"
            duration: Theme.fastDuration
            easing.type: Easing.BezierSpline
            easing.bezierCurve: layer.wanted ? Theme.easeEnter : Theme.easeExit
        }

        EchoIconButton {
            id: button
            objectName: "quickToBottomButton"
            anchors.fill: parent
            glyph: "arrow-bar-to-down"
            text: qsTr("快速到底")
            tooltipText: qsTr("快速到底")
            padding: 10
            scale: down && layer.animate ? 0.96 : 1
            Keys.onPressed: event => {
                if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
                    if (!event.isAutoRepeat)
                        button.clicked();
                    event.accepted = true;
                }
            }
            Behavior on scale {
                enabled: layer.animate
                NumberAnimation {
                    duration: Theme.fastDuration
                    easing.type: Easing.BezierSpline
                    easing.bezierCurve: Theme.easeStandard
                }
            }
            background: EchoActionBackground {
                EchoDashedFrame {
                    anchors.fill: parent
                    solid: true
                    strokeColor: button.visualFocus ? Theme.accent : Theme.withAlpha(button.colors.text, button.hovered ? 0.36 : 0.22)
                    radius: Theme.controlRadius
                    thickness: button.visualFocus ? 2 : 1
                }
                colors: button.colors
                pressed: button.down
                highlighted: button.hovered || button.visualFocus
            }
            onClicked: layer.scrollToBottom()
        }
    }

    Connections {
        target: layer
        function onWantedChanged(): void {
            surface.sync();
        }
        function onAnimateChanged(): void {
            surface.sync();
        }
    }

    Component.onCompleted: surface.sync()
}
