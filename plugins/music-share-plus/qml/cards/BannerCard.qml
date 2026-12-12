pragma ComponentBehavior: Bound
import QtQuick
import "../shared"
import "../shared/Theme.mjs" as Theme

// 横幅：上半封面大图 + 下半白色信息区 + 署名行，750×1000
CardBase {
    id: card

    width: 750
    height: 1000
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#ffffff'
    }
    // .cover：750×640 铺满顶部
    CardCover {
        x: 0
        y: 0
        width: 750
        height: 640
        source: card.coverUrl
    }
    // .fade：从透明渐入白色，盖住封面底边
    Rectangle {
        x: 0
        y: 540
        width: 750
        height: 110
        gradient: Gradient {
            GradientStop {
                position: 0
                color: '#00ffffff'
            }
            GradientStop {
                position: 0.92
                color: '#ffffffff'
            }
        }
    }

    // .info：top:628px；左右内边距 64px
    Column {
        x: 64
        y: 628
        width: 622

        CardText {
            width: parent.width
            text: card.name
            pixelSize: 44
            weight: 800
            color: '#17181c'
        }
        CardText {
            // margin-top: 20px
            topPadding: 20
            width: parent.width
            text: card.artist
            pixelSize: 27
            color: '#6f7280'
        }
        CardText {
            // 专辑行是可选的：没有专辑名时整行不占高度
            visible: card.album !== ''
            // margin-top: 14px
            topPadding: 14
            width: parent.width
            text: card.album
            pixelSize: 23
            color: '#a2a5b0'
        }
        // .sign：margin-top:52px；padding-top:32px；顶部 1px 分隔线；两端对齐
        Item {
            width: parent.width
            height: 52 + 1 + 32 + signRow.height

            Rectangle {
                anchors.left: parent.left
                anchors.right: parent.right
                y: 52
                height: 1
                color: '#ececf0'
                antialiasing: true
            }
            Item {
                id: signRow

                anchors.left: parent.left
                anchors.right: parent.right
                y: 52 + 1 + 32
                height: signText.rowHeight

                CardText {
                    id: signText

                    anchors.left: parent.left
                    text: Theme.SHARE_SOURCE
                    pixelSize: 20
                    color: '#b4b7c2'
                }
                // 三个子项 space-between：圆点落在两侧文字之间剩余空间的正中，而不是整行的正中
                Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    x: signText.width + (signRow.width - signText.width - signDate.width - width) / 2
                    width: 10
                    height: 10
                    radius: 5
                    color: '#4a8cff'
                    antialiasing: true
                }
                CardText {
                    id: signDate

                    anchors.right: parent.right
                    text: card.dateText
                    pixelSize: 20
                    color: '#b4b7c2'
                }
            }
        }
    }

    // .brand：贴底的浅色底栏
    BrandRow {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        height: 104
        qrUrl: card.qrUrl
        compact: card.thumbnail
        background: '#fafafc'
        topBorder: '#ececf0'
        qrBorder: '#e6e6ec'
        nameColor: '#26272e'
        tipColor: '#9a9daa'
    }
}
