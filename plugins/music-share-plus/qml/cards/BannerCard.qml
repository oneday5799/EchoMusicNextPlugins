pragma ComponentBehavior: Bound
import QtQuick
import "../shared"
import "../shared/Theme.mjs" as Theme

// 横幅：上半封面大图 + 下半白色信息区 + 署名行，720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#ffffff'
    }
    // .cover：宽铺满，高 712 占住顶部主视觉
    CardCover {
        id: coverView

        x: 0
        y: 0
        width: parent.width
        height: 712
        source: card.coverUrl
    }
    // .fade：从透明渐入白色，盖住封面底边
    Rectangle {
        x: 0
        y: coverView.height - 120
        width: parent.width
        height: 172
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

    // .info：封面底边下 28px；左右内边距 60px
    Column {
        x: 60
        y: coverView.height + 28
        width: parent.width - 120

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
    }

    // .sign：锚在底栏上方 24px；padding-top:32px；顶部 1px 分隔线；两端对齐
    Item {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: 60
        anchors.rightMargin: 60
        anchors.bottom: brandRow.top
        anchors.bottomMargin: 24
        height: 1 + 32 + signRow.height

        Rectangle {
            anchors.left: parent.left
            anchors.right: parent.right
            y: 0
            height: 1
            color: '#ececf0'
            antialiasing: true
        }
        Item {
            id: signRow

            anchors.left: parent.left
            anchors.right: parent.right
            y: 1 + 32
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

    // .brand：贴底的浅色底栏，通栏铺满
    BrandRow {
        id: brandRow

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
