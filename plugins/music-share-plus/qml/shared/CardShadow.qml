pragma ComponentBehavior: Bound
import QtQuick

/**
 * 圆角矩形的普通盒阴影（box-shadow: Xpx Ypx Bpx color）。放在目标元素里面，
 * 本项自动比目标大一圈，把模糊后的阴影也画出来；目标的形状就是本项去掉外圈。
 */
ShaderEffect {
    id: root

    /** 目标的圆角半径 */
    property real cornerRadius: 0
    /** 阴影偏移，对应 CSS 的 Xpx Ypx */
    property vector2d offset: Qt.vector2d(0, 0)
    /** CSS 模糊半径，0 为硬边 */
    property real blur: 0
    property color color: '#80000000'

    // 高斯模糊在 3σ 之外可视为 0，σ = blur / 2，所以外圈取 1.5 × blur
    readonly property real extent: Math.ceil(blur * 1.5 + Math.max(Math.abs(offset.x), Math.abs(offset.y)) + 2)

    x: -extent
    y: -extent
    width: (parent ? parent.width : 0) + extent * 2
    height: (parent ? parent.height : 0) + extent * 2

    // 自定义属性即着色器 uniform，名称与 uniform 块成员一一对应
    property size itemSize: Qt.size(width, height)
    property real shapeInset: extent
    property real inset: 0
    fragmentShader: Qt.resolvedUrl('../shaders/box-shadow.frag.qsb')
}
