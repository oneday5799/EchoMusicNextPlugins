pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Effects
import QtQuick.Shapes
import "../shared"
import "../shared/Theme.mjs" as Theme

// 毛玻璃播放器：封面模糊背景 + 玻璃面板 + 进度条 + 播放控制，720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    // 版面常量（750×1000 → 720×1146 重排）：横向按 ×0.96 换算，原 58px 外边距取整为 56，
    // 面板宽 634→608。纵向不做等比拉伸，多出的 146px 分给面板高度（606→700，封面 384→440）、
    // 面板下方两处间距（28/25→34/34）以及「控制行 → 底栏」净空（原本只剩 18px）。
    // 字号（40/25/22）、图标尺寸（54/76/54）、控制间距 92、轨道 6、圆点 20、
    // 模糊半径 70、描边 1.5 一律保持原值。
    readonly property real sideMargin: 56
    readonly property real panelY: 92
    readonly property real panelHeight: 700
    /** 面板圆角：CardShadow 与玻璃着色器必须共用，否则投影与面板轮廓错开 */
    readonly property real panelRadius: 46
    /** 封面圆角：同样被投影与裁圆两处共用 */
    readonly property real coverRadius: 30
    readonly property real sectionGap: 34

    // 播放控制图标：24×24 视窗里的 SVG 路径，白色填充并带投影
    // （原版是内联 SVG + filter: drop-shadow(0 3px 8px rgba(0,0,0,.35))）。
    // 投影 = 同一路径的黑色副本下移 3px，再按 σ=4px 模糊（blurMax 由标定表换算）。
    component Glyph: Item {
        id: glyph

        property string paths: ''

        Shape {
            id: glyphShadow

            anchors.fill: parent
            anchors.topMargin: 3
            visible: false

            ShapePath {
                strokeWidth: -1
                fillColor: '#59000000'
                // 路径按 24×24 的视窗书写，放大到图元尺寸
                scale: Qt.size(glyph.width / 24, glyph.height / 24)
                PathSvg {
                    path: glyph.paths
                }
            }
        }
        MultiEffect {
            anchors.fill: glyphShadow
            source: glyphShadow
            blurEnabled: true
            blur: 1
            blurMax: 14
        }
        Shape {
            anchors.fill: parent
            // 导出时图元会被放大 2 倍以上：把图层纹理预先开大，边缘才不会发虚
            layer.enabled: true
            layer.textureSize: Qt.size(Math.ceil(glyph.width * 3), Math.ceil(glyph.height * 3))

            ShapePath {
                strokeWidth: -1
                fillColor: '#ffffff'
                scale: Qt.size(glyph.width / 24, glyph.height / 24)
                PathSvg {
                    path: glyph.paths
                }
            }
        }
    }

    // 面板背后的内容（底色 + .bg + .shade）：包在一起，作为毛玻璃的取样源。
    Item {
        id: backdrop

        anchors.fill: parent

        Rectangle {
            anchors.fill: parent
            color: '#0f1218'
        }
        // .bg：inset:-80px，封面模糊压暗。四周各多铺 80px 是 70px 模糊的边缘补偿，
        // 尺寸从画布派生，不再写死 910×1160
        BlurCover {
            x: -80
            y: -80
            width: parent.width + 160
            height: parent.height + 160
            source: card.coverUrl
            blurRadius: 70
            detail: card.thumbnail ? 0.25 : 1
            brightness: 0.5
            saturation: 1.4
        }
        // .shade：linear-gradient(180deg, rgba(8,10,16,.05) 0%, rgba(8,10,16,.5) 100%)
        Rectangle {
            anchors.fill: parent
            gradient: Gradient {
                GradientStop {
                    position: 0
                    color: '#0d080a10'
                }
                GradientStop {
                    position: 1
                    color: '#80080a10'
                }
            }
        }
    }

    // .panel 的 backdrop-filter: blur(26px) brightness(1.12)：先把整张背景再模糊一次，
    // 再由面板上的 shaders/glass-panel.frag 取出面板那块，裁形、提亮、着色、描边。
    // 原版插件预览时有这层毛玻璃，但它导出图片走 foreignObject 栅格化，backdrop-filter 在那条路径上
    // 不生效；这里导出与预览是同一套渲染，图片里同样带毛玻璃。
    // MultiEffect 会把 source 整幅铺满自身，所以模糊项必须与取样源同尺寸同位置；
    // visible: false 的 MultiEffect 不能直接当取样源（取到的是空纹理），要包在启用 layer 的 Item 里。
    Item {
        id: backdropBlur

        x: backdrop.x
        y: backdrop.y
        width: backdrop.width
        height: backdrop.height
        visible: false
        layer.enabled: true

        MultiEffect {
            anchors.fill: parent
            source: backdrop
            blurEnabled: true
            blur: 1
            blurMax: Theme.blurSettings(26, card.thumbnail ? 0.25 : 1).blurMax
        }
    }

    // .panel：左右各 card.sideMargin，顶部 card.panelY，高 card.panelHeight
    Item {
        id: panel

        x: card.sideMargin
        y: card.panelY
        width: parent.width - 2 * card.sideMargin
        height: card.panelHeight

        // box-shadow: 0 34px 90px rgba(0,0,0,.4)
        CardShadow {
            cornerRadius: card.panelRadius
            offset: Qt.vector2d(0, 34)
            blur: 90
            color: '#66000000'
        }
        // 自定义属性即着色器 uniform，名称与 uniform 块成员一一对应
        ShaderEffect {
            anchors.fill: parent

            property var source: backdropBlur
            property vector2d sourceOffset: Qt.vector2d(panel.x / backdrop.width, panel.y / backdrop.height)
            property vector2d sourceScale: Qt.vector2d(panel.width / backdrop.width, panel.height / backdrop.height)
            property size itemSize: Qt.size(width, height)
            property real cornerRadius: card.panelRadius
            property real borderWidth: 1.5
            property color borderColor: '#47ffffff'
            property color tintColor: '#21ffffff'
            property real brightness: 1.12
            property vector2d insetOffset: Qt.vector2d(0, 1)
            property color insetColor: '#40ffffff'
            fragmentShader: Qt.resolvedUrl('../shaders/glass-panel.frag.qsb')
        }

        // 内容：padding:44px（顶部随画布拉长到 56px），垂直排列并水平居中
        Column {
            anchors.top: parent.top
            anchors.topMargin: 56
            anchors.horizontalCenter: parent.horizontalCenter

            Item {
                anchors.horizontalCenter: parent.horizontalCenter
                width: 440
                height: 440

                // box-shadow: 0 20px 55px rgba(0,0,0,.45)
                CardShadow {
                    cornerRadius: card.coverRadius
                    offset: Qt.vector2d(0, 20)
                    blur: 55
                    color: '#73000000'
                }
                CardCover {
                    anchors.fill: parent
                    radius: card.coverRadius
                    source: card.coverUrl
                }
            }
            CardText {
                anchors.horizontalCenter: parent.horizontalCenter
                // margin-top: 36px
                topPadding: 36
                // 版心宽 = 面板宽减去左右各 44px 内边距（不用 parent.width，
                // Column 的隐式宽度由子项宽度推出，会成绑定环）
                width: panel.width - 88
                text: card.name
                pixelSize: 40
                weight: 700
                letterSpacing: 1
                alignment: Qt.AlignHCenter
            }
            CardText {
                anchors.horizontalCenter: parent.horizontalCenter
                // margin-top: 12px
                topPadding: 12
                width: panel.width - 88
                text: card.artist
                pixelSize: 25
                color: '#a8ffffff'
                alignment: Qt.AlignHCenter
            }
        }
    }

    // .progress：与面板同宽同左边，贴在面板底边下方 card.sectionGap
    Item {
        id: progressBlock

        x: panel.x
        y: panel.y + panel.height + card.sectionGap
        width: panel.width
        height: 6 + 18 + timeRow.height

        Rectangle {
            id: track

            width: parent.width
            height: 6
            radius: 3
            color: '#42ffffff'
            antialiasing: true
        }
        Rectangle {
            width: track.width * card.progress
            height: 6
            radius: 3
            color: '#ffffff'
            antialiasing: true
        }
        // 进度圆点：left:42%，居中于进度条，带小投影
        Item {
            x: track.width * card.progress - 10
            y: 3 - 10
            width: 20
            height: 20

            CardShadow {
                cornerRadius: 10
                offset: Qt.vector2d(0, 2)
                blur: 10
                color: '#59000000'
            }
            Rectangle {
                anchors.fill: parent
                radius: 10
                color: '#ffffff'
                antialiasing: true
            }
        }
        // .times：两端对齐；margin-top:18px
        Item {
            id: timeRow

            anchors.left: parent.left
            anchors.right: parent.right
            y: 6 + 18
            height: playedText.rowHeight

            CardText {
                id: playedText

                anchors.left: parent.left
                text: card.playedText
                pixelSize: 22
                color: '#b8ffffff'
            }
            CardText {
                anchors.right: parent.right
                text: card.remainText
                pixelSize: 22
                color: '#b8ffffff'
            }
        }
    }

    // .controls：进度块下方 card.sectionGap，三个图标水平居中，间距 92px
    Row {
        anchors.horizontalCenter: parent.horizontalCenter
        y: progressBlock.y + progressBlock.height + card.sectionGap
        spacing: 92

        Glyph {
            anchors.verticalCenter: parent.verticalCenter
            width: 54
            height: 54
            paths: 'M6 5h2.6v14H6zM20 5v14L9.6 12z'
        }
        Glyph {
            anchors.verticalCenter: parent.verticalCenter
            width: 76
            height: 76
            // 两个 4.8×16、圆角 2.2 的竖条
            paths: 'M7.8 4h0.4a2.2 2.2 0 0 1 2.2 2.2v11.6a2.2 2.2 0 0 1-2.2 2.2h-0.4a2.2 2.2 0 0 1-2.2-2.2v-11.6a2.2 2.2 0 0 1 2.2-2.2z'
            + 'M15.8 4h0.4a2.2 2.2 0 0 1 2.2 2.2v11.6a2.2 2.2 0 0 1-2.2 2.2h-0.4a2.2 2.2 0 0 1-2.2-2.2v-11.6a2.2 2.2 0 0 1 2.2-2.2z'
        }
        Glyph {
            anchors.verticalCenter: parent.verticalCenter
            width: 54
            height: 54
            paths: 'M4 5v14l10.4-7zM15.4 5H18v14h-2.6z'
        }
    }

    BrandRow {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        height: 104
        qrUrl: card.qrUrl
        compact: card.thumbnail
        background: '#5706080c'
        tipColor: '#a8ffffff'
    }
}
