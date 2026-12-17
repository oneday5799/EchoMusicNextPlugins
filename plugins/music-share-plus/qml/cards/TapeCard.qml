pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Shapes
import "../shared"

// 磁带：复古磁带壳造型 + 封面标签 + 带轮窗口 + 螺丝装饰，720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    Rectangle {
        anchors.fill: parent
        gradient: Gradient {
            GradientStop {
                position: 0
                color: '#f0eadc'
            }
            GradientStop {
                position: 1
                color: '#e7dfcd'
            }
        }
    }

    // 带轮：同心圆环 + 小投影。
    // 原版是 radial-gradient(circle, #4a4d57 0 26%, #f2ede0 27% 40%, #4a4d57 41% 52%, #f2ede0 53% 62%, #3a3d46 63% 100%)，
    // 色阶之间只有 1% 的过渡，就是几圈纯色环：CSS 的 100% 是到最远角的距离（54×√2），
    // 过渡带 0.76px 宽，取它的中点为分界，换算成半径即 20.2 / 30.9 / 40.1 / 47.7px，
    // 由外向内叠圆即可，不需要渐变。
    component Reel: Item {
        width: 108
        height: 108

        // box-shadow: 0 2px 8px rgba(0,0,0,.5)
        CardShadow {
            cornerRadius: 54
            offset: Qt.vector2d(0, 2)
            blur: 8
            color: '#80000000'
        }
        Repeater {
            // [半径, 颜色]
            model: [[54, '#3a3d46'], [47.7, '#f2ede0'], [40.1, '#4a4d57'], [30.9, '#f2ede0'], [20.2, '#4a4d57']]

            delegate: Rectangle {
                required property var modelData

                // 居中锚定会被 Qt 取整到整数像素，显式坐标才能保留 6.6 这样的小数
                x: (parent.width - width) / 2
                y: (parent.height - height) / 2
                width: modelData[0] * 2
                height: modelData[0] * 2
                radius: modelData[0]
                color: modelData[1]
                antialiasing: true
            }
        }
    }

    // .shell：左右各留 56（= card.width - 112），顶边距 168；壳高 470 是实物比例，不动。
    // 画布从 750×1000 换成 720×1146 时横向 ×0.96、纵向不做等比拉伸，
    // 多出的 146px 全给三段留白：顶边距 110→168、壳→文字 56→130、文字→底栏 ≈156→≈170。
    Item {
        id: shell

        x: 56
        y: 168
        width: card.width - 112
        height: 470

        // box-shadow: 0 26px 70px rgba(70,60,35,.4)
        CardShadow {
            cornerRadius: 30
            offset: Qt.vector2d(0, 26)
            blur: 70
            color: '#66463c23'
        }
        Rectangle {
            anchors.fill: parent
            radius: 30
            gradient: Gradient {
                GradientStop {
                    position: 0
                    color: '#33363f'
                }
                GradientStop {
                    position: 1
                    color: '#23252c'
                }
            }
            antialiasing: true
        }
        // inset 0 1px 0 rgba(255,255,255,.14)
        InsetShadow {
            anchors.fill: parent
            cornerRadius: 30
            offset: Qt.vector2d(0, 1)
            color: '#24ffffff'
        }

        // .label：高 196，米白标签纸；padding:20px；间距 20px
        Item {
            id: labelPaper

            x: 26
            y: 26
            width: parent.width - 52
            height: 196

            Rectangle {
                anchors.fill: parent
                radius: 14
                color: '#f7f3e8'
                antialiasing: true
            }
            // inset 0 -2px 0 rgba(0,0,0,.08)：标签纸底边内侧的阴影线
            InsetShadow {
                anchors.fill: parent
                cornerRadius: 14
                offset: Qt.vector2d(0, -2)
                color: '#14000000'
            }
            Item {
                x: 20
                y: (parent.height - height) / 2
                width: 156
                height: 156

                // box-shadow: 0 4px 12px rgba(0,0,0,.18)
                CardShadow {
                    cornerRadius: 10
                    offset: Qt.vector2d(0, 4)
                    blur: 12
                    color: '#2e000000'
                }
                CardCover {
                    anchors.fill: parent
                    radius: 10
                    source: card.coverUrl
                }
            }
            // .label-info：垂直居中（156 高的内容区里 123 高的文字块落在 16.5），行距 12px。
            // 居中锚定会被 Qt 取整到整数像素，所以用显式坐标
            Column {
                y: (parent.height - height) / 2
                x: 20 + 156 + 20
                width: parent.width - 40 - 156 - 20
                spacing: 12

                CardText {
                    text: 'SIDE A'
                    pixelSize: 20
                    weight: 800
                    letterSpacing: 4
                    color: '#b2483d'
                }
                CardText {
                    width: parent.width
                    text: card.name
                    pixelSize: 33
                    weight: 800
                    color: '#2c2a24'
                }
                CardText {
                    width: parent.width
                    text: card.artist
                    pixelSize: 22
                    color: '#87816f'
                }
            }
        }

        // .window：margin-top:24px；高 150 的胶囊窗口；padding:0 46px；两端各一个带轮
        Item {
            x: 26
            y: labelPaper.y + labelPaper.height + 24
            width: parent.width - 52
            height: 150

            Rectangle {
                anchors.fill: parent
                radius: 75
                color: '#15161b'
                antialiasing: true
            }
            // inset 0 3px 10px rgba(0,0,0,.7)
            InsetShadow {
                anchors.fill: parent
                cornerRadius: 75
                offset: Qt.vector2d(0, 3)
                blur: 10
                color: '#b3000000'
            }
            Reel {
                x: 46
                anchors.verticalCenter: parent.verticalCenter
            }
            Reel {
                anchors.right: parent.right
                anchors.rightMargin: 46
                anchors.verticalCenter: parent.verticalCenter
            }
            // .tape-line：left:70 right:70；高 16。带轮是非定位的 flex 子项，
            // 绝对定位的磁带线在 CSS 里后绘制，所以盖在带轮上面。
            Rectangle {
                x: 70
                anchors.verticalCenter: parent.verticalCenter
                width: parent.width - 140
                height: 16
                color: '#2b2118'
                opacity: 0.85
                antialiasing: true
            }
        }

        // .screws：bottom:16px；左右内边距 26px；四颗螺丝两端对齐均分
        Repeater {
            model: 4

            delegate: Shape {
                required property int index

                // radial-gradient(circle at 35% 35%, #8b8f99, #4c4f58)：高光偏左上的小圆珠
                x: 26 + index * (parent.width - 52 - 12) / 3
                y: parent.height - 16 - 12
                width: 12
                height: 12
                preferredRendererType: Shape.CurveRenderer

                ShapePath {
                    strokeWidth: -1
                    startX: 6
                    startY: 0
                    PathArc {
                        x: 6
                        y: 12
                        radiusX: 6
                        radiusY: 6
                    }
                    PathArc {
                        x: 6
                        y: 0
                        radiusX: 6
                        radiusY: 6
                    }
                    fillGradient: RadialGradient {
                        centerX: 12 * 0.35
                        centerY: 12 * 0.35
                        // CSS 的 100% 是到最远角的距离
                        centerRadius: 12 * 0.65 * Math.SQRT2
                        GradientStop {
                            position: 0
                            color: '#8b8f99'
                        }
                        GradientStop {
                            position: 1
                            color: '#4c4f58'
                        }
                    }
                }
            }
        }
    }

    // .info：左右各留 56，顶边从壳底往下 130；文字居中。
    // 两行都以 nameLine.y 为基准，不再重复写死绝对坐标。
    CardText {
        id: nameLine

        x: 56
        y: shell.y + shell.height + 130
        width: card.width - 112
        text: card.name
        pixelSize: 40
        weight: 800
        color: '#33302a'
        alignment: Qt.AlignHCenter
    }
    CardText {
        x: 56
        y: nameLine.y + nameLine.height + 16
        width: card.width - 112
        text: card.artist
        pixelSize: 25
        color: '#8b8474'
        alignment: Qt.AlignHCenter
    }

    BrandRow {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        height: 104
        qrUrl: card.qrUrl
        compact: card.thumbnail
        background: '#faf6ec'
        topBorder: '#e4dcc8'
        qrBorder: '#e8e0cc'
        nameColor: '#43403a'
        tipColor: '#a29a86'
    }
}
