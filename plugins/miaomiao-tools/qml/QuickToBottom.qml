pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

// 挂在 scroll.container 上的前景装饰层：与宿主「回到顶部」同一套视觉与生命周期，
// 位置在它正上方（right 12 / bottom 60，不与其重叠）。宿主在玻璃态下把「回到顶部」放大到
// 44（EchoBackToTop.qml:52-60），本层跟着放大并把下边距抬到 68，两种形态都留 8px 间隙。
Item {
    id: owner

    required property EchoPluginContext plugin
    required property EchoUiPartRef part

    // 首帧 plugin.ui.state 可能还没发布：集中兜底一次，不在每个取值点重复判空。
    readonly property var settings: plugin.ui.state || ({})
    readonly property bool switchOn: settings.quickToBottom === true
    // 走宿主 0.1.16 的直读属性：part.state 每次求值都把整包状态表重编成 JSON，
    // 而宿主的滚动容器在每个滚动帧都发 stateChanged。
    readonly property real position: part.scrollPosition
    readonly property bool atBottom: part.scrollAtBottom
    // 与宿主 EchoBackToTop 一致的滚动阈值。
    readonly property real threshold: 300
    readonly property bool resourceActive: part.valid && part.visible && width > 0 && height > 0 && Window.window !== null && Window.window.visible && Window.window.visibility !== Window.Minimized
    readonly property bool wanted: switchOn && resourceActive && position > threshold && !atBottom
    readonly property bool animate: resourceActive && Theme.store.motionEnabled
    readonly property Surface surface: body.item as Surface

    function scrollToBottom(): void {
        if (!part.valid)
            return;
        const op = part.invoke("bottom");
        // invoke 只在宿主作用域已销毁时给 null（EchoUiPartRef.cpp:394-395），其余分支返回的操作
        // 必已终态（同文件 :402-409），所以当场读 state 就够——挂 completed 只会多留一个
        // 跨对象闭包，换不来任何信息。滚动是主功能，报错只是附加反馈。
        if (!op || op.state !== 3)
            return;
        const detail = op.errorMessage || op.errorCode;
        owner.plugin.toast.warning(detail ? "快速到底失败：" + detail : "快速到底失败");
    }

    function retire(): void {
        if (!wanted)
            body.active = false;
    }

    function sync(): void {
        if (wanted && !body.active)
            body.active = true;
        else if (surface)
            surface.sync();
    }

    onWantedChanged: sync()
    onAnimateChanged: sync()
    Component.onCompleted: sync()

    // 未越过阈值时不创建按钮，避免每个滚动容器常驻一个隐藏控件。
    Loader {
        id: body

        active: false
        width: Theme.store.liquidGlass ? 44 : 36
        height: width
        anchors.right: parent.right
        anchors.rightMargin: 12
        anchors.bottom: parent.bottom
        anchors.bottomMargin: Theme.store.liquidGlass ? 68 : 60
        onLoaded: if (owner.surface)
            owner.surface.sync()
        sourceComponent: Surface {}
    }

    component Surface: Item {
        id: surface

        opacity: 0
        enabled: owner.wanted

        function sync(): void {
            fade.stop();
            if (owner.animate) {
                fade.to = owner.wanted ? 1 : 0;
                fade.start();
            } else {
                opacity = owner.wanted ? 1 : 0;
                owner.retire();
            }
        }

        NumberAnimation {
            id: fade

            target: surface
            property: "opacity"
            duration: Theme.fastDuration
            easing.type: Easing.BezierSpline
            easing.bezierCurve: owner.wanted ? Theme.easeEnter : Theme.easeExit
            onFinished: owner.retire()
        }

        EchoIconButton {
            id: button

            objectName: "quickToBottomButton"
            anchors.fill: parent
            glyph: "arrow-bar-to-down"
            text: qsTr("快速到底")
            tooltipText: qsTr("快速到底")
            padding: 10
            foreground: hovered || visualFocus ? colors.text : colors.iconMain
            Keys.onPressed: event => {
                if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
                    if (!event.isAutoRepeat)
                        button.clicked();
                    event.accepted = true;
                }
            }
            scale: down && owner.animate ? 0.96 : 1
            Behavior on scale {
                enabled: owner.animate
                NumberAnimation {
                    duration: Theme.fastDuration
                    easing.type: Easing.BezierSpline
                    easing.bezierCurve: Theme.easeStandard
                }
            }
            transform: Translate {
                y: owner.animate && (button.hovered || button.visualFocus) ? 1 : 0
                Behavior on y {
                    enabled: owner.animate
                    NumberAnimation {
                        duration: Theme.fastDuration
                        easing.type: Easing.BezierSpline
                        easing.bezierCurve: Theme.easeStandard
                    }
                }
            }
            contentItem: EchoIcon {
                name: button.glyph
                color: button.foreground
                transform: Translate {
                    y: owner.animate && button.hovered ? 2 : 0
                    Behavior on y {
                        enabled: owner.animate
                        NumberAnimation {
                            duration: Theme.fastDuration
                            easing.type: Easing.BezierSpline
                            easing.bezierCurve: Theme.easeStandard
                        }
                    }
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
            onClicked: owner.scrollToBottom()
        }
    }
}
