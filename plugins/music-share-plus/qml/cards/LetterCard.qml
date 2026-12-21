pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Shapes
import "../shared"
import "../shared/Theme.mjs" as Theme

// 信笺：米白双线框 + 衬线排版 + 日期（参考酷狗歌词海报信笺款），720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    // 全卡衬线字体（'Noto Serif SC','Songti SC',SimSun,serif）
    readonly property string serif: Theme.pickFamily(Theme.SERIF, Qt.fontFamilies())

    // 版心：左右各留 92px（原 750 宽的 56px 外边距 + 36px 内边距），内容宽随画布派生。
    // 纵向比 750×1000 多出的 146px 分三处消化：正文起始位下移 52px、装饰段落上下留白 +92px、
    // 底部自然空白保持原量；字号与行高一律不动。
    readonly property real sidePad: 92
    readonly property real contentWidth: width - 2 * sidePad
    readonly property real columnY: Math.round(height * 0.133) // ≈152（原 100）
    readonly property real blockGapTop: Math.round(height * 0.066) // ≈76（原 52）
    readonly property real blockGapBottom: Math.round(height * 0.054) // ≈62（原 44）

    // 装饰音符「♪」：宋体没有这个字形，原版靠系统字体回退。Windows 上浏览器取到的是
    // Segoe UI Emoji 里的大音符（全角宽 26、26px 时行高 37、墨迹 14×24 立在基线上），
    // Qt 对同一个字体取到的却是半个字宽的小音符，所以这里按原版的像素图用矢量路径照着画。
    component Note: Shape {
        width: 26
        height: 37
        // 导出时图元会被放大 2 倍以上：把图层纹理预先开大，边缘才不会发虚
        layer.enabled: true
        layer.textureSize: Qt.size(78, 111)

        ShapePath {
            strokeWidth: -1
            fillColor: '#c9a86a'
            PathSvg {
                // 符头（斜椭圆）→ 符干 → 符尾，坐标取自原版渲染结果的逐行覆盖率
                path: 'M14.1 26.6C13 26 10 26.5 8.2 27.6C6.8 28.5 6.2 29.8 6.8 30.7C7.4 31.6 9.4 31.6 11.3 30.6'
                    + 'C13.1 29.6 14.3 28.4 14.1 26.6ZM12.25 8H13.6V27.5H12.25Z'
                    + 'M13.6 8C14.2 12 17.2 12.2 18.4 15.4C19.4 18 19 21.5 18 25H17C17.3 21.5 17.4 19 16.6 16.6'
                    + 'C15.9 14.4 14.6 13.4 13.6 13Z'
            }
        }
    }

    Rectangle {
        anchors.fill: parent
        color: '#f8f5ee'
    }
    // .frame：inset:34px；2px 边框，外侧隔 5px 再描 1px（outline-offset:5px）
    // 框线都要开抗锯齿：导出倍率不是整数（720×1146 → 约 1287×2048），不开的话 Qt 会把线
    // 取整成整数设备像素，边缘的覆盖率与浏览器对不上
    Rectangle {
        x: 28
        y: 28
        width: parent.width - 56
        height: parent.height - 56
        color: 'transparent'
        border.width: 1
        border.color: '#cfc7b4'
        antialiasing: true
    }
    Rectangle {
        x: 34
        y: 34
        width: parent.width - 68
        height: parent.height - 68
        color: 'transparent'
        border.width: 2
        border.color: '#cfc7b4'
        antialiasing: true
    }

    // 版面上半部分：内边距 92px → 内容区起点 (92, card.columnY)，宽 card.contentWidth。
    // 版心内水平居中的两行（NOW PLAYING、日期）宽度带半个像素，居中结果也带小数（186.75、214.5）；
    // 居中锚定会被 Qt 取整到整数像素，所以用显式坐标
    Column {
        id: layout

        x: card.sidePad
        y: card.columnY
        width: card.contentWidth

        CardText {
            x: (parent.width - width) / 2
            text: 'NOW PLAYING'
            families: Theme.SERIF
            pixelSize: 19
            letterSpacing: 8
            color: '#b3ab92'
        }
        CardText {
            x: (parent.width - width) / 2
            // margin-top: 12px
            topPadding: 12
            text: card.dateText
            families: Theme.SERIF
            pixelSize: 18
            letterSpacing: 2
            color: '#c1b9a3'
        }
        // .orn：原版 margin: 52px 0 44px，随画布拉长到 blockGapTop/blockGapBottom；
        // font-size:26px；letter-spacing:14px；文本「♪ ♪ ♪」。
        // 每个字符后跟 14px 字距，空格宽 13：音符中心相距 67，末尾还多出 14px 字距，整行内容宽 174
        Item {
            anchors.horizontalCenter: parent.horizontalCenter
            width: 174
            height: card.blockGapTop + 37 + card.blockGapBottom

            Note { x: 0; y: card.blockGapTop }
            Note { x: 67; y: card.blockGapTop }
            Note { x: 134; y: card.blockGapTop }
        }
        CardText {
            anchors.horizontalCenter: parent.horizontalCenter
            width: parent.width
            text: card.name
            families: Theme.SERIF
            pixelSize: 52
            weight: 700
            color: '#3b372e'
            alignment: Qt.AlignHCenter
        }
        CardText {
            anchors.horizontalCenter: parent.horizontalCenter
            // margin-top: 26px，随画布派生
            topPadding: Math.round(card.height * 0.03)
            width: parent.width
            text: card.artist
            families: Theme.SERIF
            pixelSize: 25
            letterSpacing: 3
            color: '#8d8571'
            alignment: Qt.AlignHCenter
        }
        // .divider：64×2 的细线，正中压一枚「◆」；上下留白同 .orn，随画布拉长
        Item {
            anchors.horizontalCenter: parent.horizontalCenter
            width: 64
            height: card.blockGapTop + 2 + card.blockGapBottom

            Rectangle {
                anchors.horizontalCenter: parent.horizontalCenter
                y: card.blockGapTop
                width: 64
                height: 2
                color: '#d8d1bf'
                antialiasing: true
            }
            Rectangle {
                // 「◆」两侧各留 10px 空白，用底色把细线断开
                anchors.horizontalCenter: parent.horizontalCenter
                y: card.blockGapTop + 1 - height / 2
                width: diamond.implicitWidth + 20
                height: diamond.rowHeight
                color: '#f8f5ee'
                antialiasing: true

                CardText {
                    id: diamond

                    anchors.centerIn: parent
                    text: '◆'
                    families: Theme.SERIF
                    pixelSize: 12
                    color: '#cfc7b4'
                }
            }
        }
        // .snippet：歌词片段（原版为空），两倍行高的斜体居中段落；flex: 0 1 auto，
        // 空间不够时被压缩（overflow:hidden），最多长到小封面的上边距为止
        Item {
            id: snippet

            anchors.horizontalCenter: parent.horizontalCenter
            width: parent.width
            height: Math.max(0, Math.min(lyric.contentHeight, coverMini.y - layout.y - snippet.y))
            // 平时不裁剪：裁剪会打断场景图的批处理
            clip: lyric.contentHeight > height

            Text {
                id: lyric

                // Qt 的 lineHeight 把多出的行高全加在行下方（文字贴着行顶），CSS 则是在行框里垂直居中：
                // half-leading = floor((行框 − (round(ascent) + round(descent))) / 2)，基线再往下 round(ascent)。
                // 把整段挪到同样的基线上即可，后面每行的行距两边都是行框高
                y: Math.floor((lyric.lineHeight - Math.round(metrics.ascent) - Math.round(metrics.descent)) / 2)
                    + Math.round(metrics.ascent) - metrics.ascent
                width: parent.width
                text: Theme.DEFAULT_SNIPPET
                font.family: card.serif
                font.pixelSize: 23
                font.italic: true
                lineHeight: 46
                lineHeightMode: Text.FixedHeight
                color: '#a89f89'
                horizontalAlignment: Text.AlignHCenter
                wrapMode: Text.WordWrap
                // 曲线渲染才是灰度抗锯齿，导出图不带彩色边缘
                renderType: Text.CurveRendering
            }
            FontMetrics {
                id: metrics

                font: lyric.font
            }
        }
    }

    // 版面下半部分从底部定位：内边距 40px → 品牌行底边距卡片底 76px
    Item {
        // .cover-mini：150px 圆形封面；margin-top:auto 把自己推到片段下方
        id: coverMini

        anchors.horizontalCenter: parent.horizontalCenter
        anchors.bottom: brand.top
        anchors.bottomMargin: 44
        width: 150
        height: 150

        // box-shadow: 0 14px 36px rgba(90,80,55,.28)
        CardShadow {
            cornerRadius: 75
            offset: Qt.vector2d(0, 14)
            blur: 36
            color: '#475a5037'
        }
        CardCover {
            anchors.fill: parent
            radius: 75
            source: card.coverUrl
        }
    }
    // .brand：不带底栏，内嵌在版面里；margin-top: 44px
    BrandRow {
        id: brand

        anchors.horizontalCenter: parent.horizontalCenter
        anchors.bottom: parent.bottom
        anchors.bottomMargin: 76
        width: card.contentWidth
        qrUrl: card.qrUrl
        compact: card.thumbnail
        families: Theme.SERIF
        qrSize: 62
        qrPadding: 4
        qrRadius: 8
        qrBorder: '#e2dccd'
        nameColor: '#5c574a'
        tipColor: '#a49b85'
        nameSize: 24
        tipSize: 19
        gap: 18
    }
}
