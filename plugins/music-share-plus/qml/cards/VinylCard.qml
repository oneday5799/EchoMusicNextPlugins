pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Effects
import QtQuick.Shapes
import "../shared"

// 黑胶：封面矩形 + 右侧黑胶唱片露出 + 标题倒影（参考酷狗 ShareMusicCardAlbumView），750×1000
CardBase {
    id: card

    width: 750
    height: 1000
    clip: true

    // 背景：radial-gradient(120% 90% at 20% 0%, …)。
    // 横向半径 120%×750 与纵向半径 90%×1000 都是 900，所以就是圆心 (150, 0)、半径 900 的正圆。
    Shape {
        anchors.fill: parent
        preferredRendererType: Shape.CurveRenderer

        ShapePath {
            strokeWidth: -1
            startX: 0
            startY: 0
            PathLine {
                x: 750
                y: 0
            }
            PathLine {
                x: 750
                y: 1000
            }
            PathLine {
                x: 0
                y: 1000
            }
            PathLine {
                x: 0
                y: 0
            }
            fillGradient: RadialGradient {
                centerX: 150
                centerY: 0
                centerRadius: 900
                GradientStop {
                    position: 0
                    color: '#23252e'
                }
                GradientStop {
                    position: 0.55
                    color: '#121318'
                }
                GradientStop {
                    position: 1
                    color: '#0c0d11'
                }
            }
        }
    }

    // .disc-wrap：left:60 right:52 top:96 height:470
    Item {
        x: 60
        y: 96
        width: 638
        height: 470

        // .disc：right:0 top:16；440×440 的唱片
        Item {
            anchors.right: parent.right
            y: 16
            width: 440
            height: 440

            // box-shadow: 0 26px 70px rgba(0,0,0,.55)
            CardShadow {
                cornerRadius: 220
                offset: Qt.vector2d(0, 26)
                blur: 70
                                color: '#8c000000'
            }
            // repeating-radial-gradient(circle, #1d1f26 0 2.5px, #111218 2.5px 5.5px)：
            // 周期 5.5px 的同心纹路，用由外向内逐圈变小的圆叠加
            Repeater {
                model: 80

                delegate: Rectangle {
                    required property int index

                    readonly property real ringRadius: 220 - 5.5 * Math.floor(index / 2) - (index % 2) * 2.5

                    // 居中锚定会被 Qt 取整到整数像素，显式坐标才能保留 2.5 这样的半像素
                    x: (parent.width - width) / 2
                    y: (parent.height - height) / 2
                    width: ringRadius * 2
                    height: ringRadius * 2
                    radius: ringRadius
                    color: index % 2 === 0 ? '#111218' : '#1d1f26'
                    // inset 0 0 0 1px rgba(255,255,255,.06)：最外圈描一道细边
                    border.width: index === 0 ? 1 : 0
                    border.color: '#0fffffff'
                    antialiasing: true
                }
            }
            // disc::after：中心孔（12px）外扩 5px 白圈
            Rectangle {
                anchors.centerIn: parent
                width: 22
                height: 22
                radius: 11
                color: 'transparent'
                border.width: 5
                border.color: '#1affffff'
                antialiasing: true
            }
            Rectangle {
                anchors.centerIn: parent
                width: 12
                height: 12
                radius: 6
                color: '#0c0d11'
                antialiasing: true
            }
            // .disc-label：132px 圆形封面，外扩 6px 白圈
            Rectangle {
                anchors.centerIn: parent
                width: 144
                height: 144
                radius: 72
                color: 'transparent'
                border.width: 6
                border.color: '#14ffffff'
                antialiasing: true
            }
            CardCover {
                anchors.centerIn: parent
                width: 132
                height: 132
                radius: 66
                source: card.coverUrl
            }
        }
        // .cover：left:0 top:0；440×440 圆角封面，压在唱片之上
        Item {
            x: 0
            y: 0
            width: 440
            height: 440

            // box-shadow: 24px 0 70px rgba(0,0,0,.5)
            CardShadow {
                cornerRadius: 26
                offset: Qt.vector2d(24, 0)
                blur: 70
                                color: '#80000000'
            }
            CardCover {
                anchors.fill: parent
                radius: 26
                source: card.coverUrl
            }
        }
    }

    // .info：left:64 right:64 top:640
    Item {
        x: 64
        y: 640
        width: 622

        CardText {
            id: nameLine

            // 供倒影着色器采样。图层按导出倍率渲染，放大后文字边缘才不会发虚
            layer.enabled: true
            layer.textureSize: Qt.size(Math.ceil(width * card.textureScale), Math.ceil(height * card.textureScale))
            width: parent.width
            text: card.name
            pixelSize: 46
            weight: 800
            letterSpacing: 1
        }
        // 歌名倒影：-webkit-box-reflect: below 3px linear-gradient(transparent 62%, rgba(255,255,255,.22))。
        // 倒影不占排版高度，画在歌手行之下，遮罩是「靠上 62% 全透明、向下渐入到 22%」的渐变。
        // 翻转与渐隐都在 shaders/reflect.frag 里做：MultiEffect 的遮罩是阈值式的，
        // 0.22 的半透明会被拉成不透明。
        ShaderEffect {
            x: 0
            y: nameLine.height + 3
            width: parent.width
            height: nameLine.height

            // 自定义属性即着色器 uniform，名称与 uniform 块成员一一对应
            property var source: nameLine
            property real fadeEnd: 0.38
            property real fadeAlpha: 0.22
            fragmentShader: Qt.resolvedUrl('../shaders/reflect.frag.qsb')
        }
        CardText {
            id: artistLine

            // margin-top: 30px
            y: nameLine.height + 30
            width: parent.width
            text: card.artist
            pixelSize: 26
            color: '#99ffffff'
        }
        // .album（可选）：胶囊标签；margin-top:26px；padding:10px 22px；1px 描边
        Item {
            id: albumPill

            // inline-block 默认靠左，随行框排在歌手行下方
            visible: card.album !== ''
            x: 0
            y: artistLine.y + artistLine.height + 26
            width: albumText.width + 46
            height: albumText.rowHeight + 22

            Rectangle {
                anchors.fill: parent
                radius: height / 2
                color: 'transparent'
                border.width: 1
                border.color: '#38ffffff'
                antialiasing: true
            }
            CardText {
                id: albumText

                anchors.centerIn: parent
                // max-width: 100%，超出省略
                width: Math.min(implicitWidth, 622 - 46)
                text: '专辑 · ' + card.album
                pixelSize: 21
                color: '#b8ffffff'
            }
        }
    }

    BrandRow {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        height: 104
        qrUrl: card.qrUrl
        compact: card.thumbnail
        background: '#0dffffff'
        topBorder: '#14ffffff'
        tipColor: '#99ffffff'
    }
}
