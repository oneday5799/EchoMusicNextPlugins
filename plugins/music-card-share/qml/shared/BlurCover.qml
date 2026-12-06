pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Effects
import "Theme.mjs" as Theme

/**
 * 模糊封面背景，对应原版 CSS 的 `filter: blur(Rpx) brightness(b) saturate(s)`。
 *
 * 渲染分两级：
 *   1. 原图按 BLUR_DECODE 小尺寸解码（强模糊之后与原图没有可见差异），由 MultiEffect 模糊。
 *      MultiEffect 的 blurMax 与高斯 σ 不是线性关系，且单次模糊有上限，所以由
 *      Theme.blurSettings 按 σ 反算 blurMax，必要时把模糊场以更低的分辨率渲染再放大
 *      （resolution < 1）：既够得着原版 blur(95px) 这种大半径，缩略图也不必为 100px 的
 *      格子生成 950×1200 的大图层。
 *   2. 模糊结果交给 shaders/css-filter.frag 做 brightness / saturate，语义与浏览器一致。
 *      不用 MultiEffect 自带的同名参数：它是加法亮度 + Rec.609 权重，和 CSS 换算不出等价结果。
 *
 * 源图未就绪时什么都不画，由模板自己的底色兜底；没有封面（source 为空）时
 * 改用原版的占位渐变当模糊源。
 */
Item {
    id: root

    property url source
    /** CSS filter: blur() 的半径（像素）。这个半径就是高斯 σ */
    property real blurRadius: 0
    /** 渲染分辨率倍率（0..1）：1 = 按逻辑像素渲染；缩略图可降到 0.25 */
    property real detail: 1
    /** CSS filter: brightness() 的倍数，1 = 不变 */
    property real brightness: 1
    /** CSS filter: saturate() 的倍数，1 = 不变 */
    property real saturation: 1
    /** 没有封面：原版背景层的位置就是占位渐变（coverStyle 的 fallback），照样拿去模糊 */
    readonly property bool placeholder: root.source.toString() === ''
    readonly property bool ready: root.placeholder || src.status === Image.Ready
    readonly property var settings: Theme.blurSettings(root.blurRadius, root.detail)

    Item {
        id: field

        // 居中锚定会被 Qt 取整到整数像素，显式坐标才能保留小数
        x: (root.width - field.width) / 2
        y: (root.height - field.height) / 2
        width: root.width * root.settings.resolution
        height: root.height * root.settings.resolution
        scale: 1 / root.settings.resolution

        Item {
            id: blurred

            anchors.fill: parent
            visible: false
            layer.enabled: true

            LinearGradientRect {
                id: fallback

                anchors.fill: parent
                visible: false
                // 对应 CSS 的 linear-gradient(135deg,#3d4460,#232637)。组件是三点渐变，
                // 中点取两端色的平均值，两段拼起来仍是同一条直线
                angle: 135
                c0: '#3d4460'
                c1: '#30354b'
                c2: '#232637'
            }
            Image {
                id: src

                anchors.fill: parent
                source: root.source
                sourceSize: Qt.size(Theme.BLUR_DECODE, Theme.BLUR_DECODE)
                fillMode: Image.PreserveAspectCrop
                asynchronous: true
                cache: true
                visible: false
            }
            MultiEffect {
                anchors.fill: parent
                source: root.placeholder ? fallback : src
                blurEnabled: true
                blur: 1
                blurMax: Math.max(1, root.settings.blurMax)
            }
        }
        ShaderEffect {
            anchors.fill: parent
            visible: root.ready

            // 自定义属性即着色器 uniform，名称与 uniform 块成员一一对应（必须先声明再绑定）
            property var source: blurred
            property real brightness: root.brightness
            property real saturation: root.saturation
            fragmentShader: Qt.resolvedUrl('../shaders/css-filter.frag.qsb')
        }
    }
}
