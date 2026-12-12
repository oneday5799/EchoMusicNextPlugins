pragma ComponentBehavior: Bound
import QtQuick
import "Theme.mjs" as Theme

/**
 * 封面：等比裁切填充，可选圆角。无封面或加载失败时显示原版的深色渐变占位
 * （linear-gradient(135deg,#3d4460,#232637)）。
 * 解码尺寸固定是 COVER_DECODE，保证同一首歌在预览、缩略图和导出舞台之间命中同一份纹理缓存；
 * 开 mipmap 是因为缩略图把它缩到 100px 宽，逐级 mip 才不会出摩尔纹。
 *
 * 圆角由 shaders/rounded-cover.frag 按圆角矩形距离逐像素抗锯齿：不走 layer 遮罩，
 * 也不用 Rectangle.clip（那是模板缓冲裁剪，边缘是锯齿），导出放大后边缘依然干净。
 */
Item {
    id: root

    property url source
    property real radius: 0
    readonly property bool ready: cover.status === Image.Ready

    LinearGradientRect {
        anchors.fill: parent
        visible: !root.ready
        radius: root.radius
        // 对应 CSS 的 linear-gradient(135deg,#3d4460,#232637)。组件是三点渐变，
        // 中点取两端色的平均值，两段拼起来仍是同一条直线
        angle: 135
        c0: '#3d4460'
        c1: '#30354b'
        c2: '#232637'
    }
    Image {
        id: cover

        anchors.fill: parent
        source: root.source
        sourceSize: Qt.size(Theme.COVER_DECODE, Theme.COVER_DECODE)
        asynchronous: true
        cache: true
        mipmap: true
        visible: false
    }
    ShaderEffect {
        id: effect

        anchors.fill: parent
        visible: root.ready

        // 自定义属性即着色器 uniform，名称与 uniform 块成员一一对应（必须先声明再绑定）
        property var source: cover
        property size itemSize
        property real cornerRadius: root.radius
        property vector2d cropScale
        // 等比裁切：按封面与视图的宽高比决定保留哪一部分纹理
        cropScale: {
            const imageAspect = cover.implicitWidth / Math.max(1, cover.implicitHeight);
            const viewAspect = root.width / Math.max(1, root.height);
            if (imageAspect > viewAspect)
                return Qt.vector2d(viewAspect / imageAspect, 1);
            return Qt.vector2d(1, imageAspect / viewAspect);
        }
        itemSize: Qt.size(root.width, root.height)
        fragmentShader: Qt.resolvedUrl('../shaders/rounded-cover.frag.qsb')
    }
}
