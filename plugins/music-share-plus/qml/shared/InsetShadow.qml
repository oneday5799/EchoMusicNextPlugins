pragma ComponentBehavior: Bound
import QtQuick

/**
 * 圆角矩形的内阴影（box-shadow: inset Xpx Ypx Bpx color）。铺在目标元素上使用：
 * 目标有边框时，浏览器把内阴影裁剪到边框内侧，所以要先按边框宽度内缩。
 */
ShaderEffect {
    id: root

    /** 目标的圆角半径 */
    property real cornerRadius: 0
    /** 阴影偏移，对应 CSS 的 Xpx Ypx */
    property vector2d offset: Qt.vector2d(0, 0)
    /** CSS 模糊半径，0 为硬边 */
    property real blur: 0
    property color color: '#000000'

    // 自定义属性即着色器 uniform，名称与 uniform 块成员一一对应
    property size itemSize: Qt.size(width, height)
    property real shapeInset: 0
    property real inset: 1
    fragmentShader: Qt.resolvedUrl('../shaders/box-shadow.frag.qsb')
}
