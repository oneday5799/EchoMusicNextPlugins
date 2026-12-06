pragma ComponentBehavior: Bound
import QtQuick
import "../shared"

// 氛围：封面强模糊渐变背景 + 圆形大封面光晕 + 居中文字（Apple Music 风格），750×1000
CardBase {
    id: card

    width: 750
    height: 1000
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#171322'
    }
    // .bg：inset:-100px，铺满后强模糊、压暗、提饱和
    BlurCover {
        x: -100
        y: -100
        width: 950
        height: 1200
        source: card.coverUrl
        blurRadius: 95
        detail: card.thumbnail ? 0.25 : 1
        brightness: 0.62
        saturation: 1.9
    }
    // .tint：linear-gradient(200deg, …)
    LinearGradientRect {
        anchors.fill: parent
        angle: 200
        c0: '#47583ca0'
        c1: '#1a0a0814'
        c2: '#8c05060e'
        p1: 0.45
    }

    // .stage：top:150px，垂直排列并水平居中
    Column {
        y: 150
        anchors.horizontalCenter: parent.horizontalCenter

        Item {
            anchors.horizontalCenter: parent.horizontalCenter
            width: 400
            height: 400

            // box-shadow: 0 30px 90px rgba(0,0,0,.55)
            CardShadow {
                cornerRadius: 200
                offset: Qt.vector2d(0, 30)
                blur: 90
                                color: '#8c000000'
            }
            // box-shadow: 0 0 0 30px rgba(255,255,255,.045), 0 0 0 8px rgba(255,255,255,.14)
            Rectangle {
                anchors.centerIn: parent
                width: 460
                height: 460
                radius: 230
                color: 'transparent'
                border.width: 30
                border.color: '#0bffffff'
                antialiasing: true
            }
            Rectangle {
                anchors.centerIn: parent
                width: 416
                height: 416
                radius: 208
                color: 'transparent'
                border.width: 8
                border.color: '#24ffffff'
                antialiasing: true
            }
            CardCover {
                anchors.fill: parent
                radius: 200
                source: card.coverUrl
            }
        }
        CardText {
            anchors.horizontalCenter: parent.horizontalCenter
            // margin-top: 96px；max-width: 76%
            topPadding: 96
            width: 570
            text: card.name
            pixelSize: 44
            weight: 800
            alignment: Qt.AlignHCenter
        }
        CardText {
            anchors.horizontalCenter: parent.horizontalCenter
            // margin-top: 22px；max-width: 64%
            topPadding: 22
            width: 480
            text: card.artist
            pixelSize: 26
            color: '#9effffff'
            alignment: Qt.AlignHCenter
        }
    }

    // .brand：贴底的半透明底栏
    BrandRow {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        height: 104
        qrUrl: card.qrUrl
        compact: card.thumbnail
        background: '#6604050a'
    }
}
