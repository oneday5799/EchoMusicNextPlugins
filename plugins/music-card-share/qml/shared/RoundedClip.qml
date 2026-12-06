pragma ComponentBehavior: Bound
import QtQuick

/**
 * 圆角裁切容器：把内容渲染成图层，再用圆角着色器逐像素抗锯齿地裁边。
 * 不用 Rectangle.clip（模板缓冲裁切，边缘是锯齿）；预览和模板缩略图共用。
 */
Item {
    id: clip

    /** 圆角半径，0 为直角（不开图层） */
    property real radius: 0

    layer.enabled: clip.radius > 0
    layer.effect: ShaderEffect {
        property size itemSize: Qt.size(clip.width, clip.height)
        property real cornerRadius: clip.radius
        property vector2d cropScale: Qt.vector2d(1, 1)
        fragmentShader: Qt.resolvedUrl('../shaders/rounded-cover.frag.qsb')
    }
}
