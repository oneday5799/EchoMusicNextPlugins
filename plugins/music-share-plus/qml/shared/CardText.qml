pragma ComponentBehavior: Bound
import QtQuick
import "Theme.mjs" as Theme

/**
 * 单行省略文本，对应原版 CSS 里反复出现的
 * `white-space:nowrap; overflow:hidden; text-overflow:ellipsis`。
 * 由调用方给出 width（或左右 anchors），超宽时末尾显示省略号。
 */
Text {
    id: root

    /** CSS font-family 字体栈；取本机第一个已安装的字体 */
    property var families: Theme.SANS
    property int pixelSize: 24
    /** CSS font-weight（100..900） */
    property int weight: 400
    /** 与原版 kugouTextHtml 的 alpha 同义：整体不透明度 */
    property real alpha: 1
    /** 字距（像素），对应 CSS letter-spacing */
    property real letterSpacing: 0
    property bool italic: false
    property int alignment: Qt.AlignLeft
    /** 行高倍数；原版普通文本为 normal（取字体默认值），酷狗同款为 1.3 */
    property real lineScale: 1

    // 行框高度，包含上下内边距；调用方需要「一行占多高」时用它，不要用 implicitHeight
    readonly property real rowHeight: height

    // CSS 的 line-height 是把字体的内容区在行框里上下居中。Qt 的 lineHeight 则把
    // ascent/descent 一起按比例放大，文字会整体下沉（1.3 倍时约下沉 0.28 个字号）。
    // 所以这里不用 lineHeight，而是把高度设为行框高度，让行在框内垂直居中。
    // line-height: normal 的高度，Chromium 取「ascent、descent、lineGap 各自四舍五入后相加」
    // （雅黑 lineGap 为 0；宋体为 0.14em），Qt 的文本块则不含 lineGap、且是其和向上取整；
    // 这里按 Chromium 的算法算行框。
    readonly property real fontHeight: Math.round(metrics.ascent) + Math.round(metrics.descent)
        + Math.round(metrics.leading)

    height: root.topPadding + root.bottomPadding
        + (root.lineScale === 1 ? root.fontHeight : root.pixelSize * root.lineScale)

    // 按曲线渲染：默认的位图字形带 LCD 子像素抗锯齿，导出图里文字边缘有一圈彩边，
    // 而原版导出（SVG 栅格化）是灰度抗锯齿；曲线渲染在屏幕上和导出图里都是灰度
    renderType: Text.CurveRendering

    FontMetrics {
        id: metrics

        font: root.font
    }

    font.family: Theme.pickFamily(root.families, Qt.fontFamilies())
    font.pixelSize: root.pixelSize
    font.weight: root.weight
    font.letterSpacing: root.letterSpacing
    font.italic: root.italic
    color: '#ffffff'
    opacity: root.alpha
    horizontalAlignment: root.alignment
    // 行框比 Qt 的文本块高：居中，即浏览器的 half-leading；行框反而矮 1px 时从顶部排，
    // 基线落在 top + round(ascent)，与浏览器一致
    verticalAlignment: root.lineScale !== 1
        || root.height - root.topPadding - root.bottomPadding >= root.contentHeight
        ? Qt.AlignVCenter : Qt.AlignTop
    elide: Text.ElideRight
    wrapMode: Text.NoWrap
    maximumLineCount: 1
}
