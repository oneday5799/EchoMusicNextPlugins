pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Shapes
import "Theme.mjs" as Theme

/**
 * 按角度铺满矩形的线性渐变，对应 CSS `linear-gradient(<angle>, c0 p0, c1 p1, c2 p2)`。
 * QML 自带的 Gradient 只区分横竖方向，任意角度用 Shape 的 LinearGradient 来画；
 * 渐变线由 Theme.gradientLine 按矩形尺寸算出，缩放时不失真。
 */
Item {
    id: root

    /** CSS 角度：0deg 向上，90deg 向右，180deg 向下 */
    property real angle: 180
    /** 可选的圆角半径（CSS border-radius），0 为直角 */
    property real radius: 0
    property color c0: '#00000000'
    property real p0: 0
    property color c1: '#00000000'
    property real p1: 0.5
    property color c2: '#00000000'
    property real p2: 1

    readonly property var line: Theme.gradientLine(root.angle, root.width, root.height)

    Shape {
        anchors.fill: parent

        ShapePath {
            strokeWidth: -1

            fillGradient: LinearGradient {
                x1: root.line.x1
                y1: root.line.y1
                x2: root.line.x2
                y2: root.line.y2
                GradientStop {
                    position: root.p0
                    color: root.c0
                }
                GradientStop {
                    position: root.p1
                    color: root.c1
                }
                GradientStop {
                    position: root.p2
                    color: root.c2
                }
            }
            // radius 为 0 时就是直角矩形
            PathRectangle {
                x: 0
                y: 0
                width: root.width
                height: root.height
                radius: root.radius
            }
        }
    }
}
