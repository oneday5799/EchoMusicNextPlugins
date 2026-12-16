pragma ComponentBehavior: Bound
import QtQuick
import "../shared"

// 酷狗「液态玻璃」（musicphoto/v1/share/template id=6）：整幅预渲染玻璃面板 + 按坐标叠加的动态元素，720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#0e1216'
    }
    // 素材 783×1261，等比裁切铺满画布
    KugouBackdrop {
        source: '../assets/kugou/liquid.webp'
    }
    // .album：470×470 圆角封面
    Item {
        x: 125
        y: 130
        width: 470
        height: 470

        // box-shadow: 0 18px 50px rgba(0,0,0,.35)
        CardShadow {
            cornerRadius: 20
            offset: Qt.vector2d(0, 18)
            blur: 50
                        color: '#59000000'
        }
        CardCover {
            anchors.fill: parent
            radius: 20
            source: card.coverUrl
        }
    }

    KugouText {
        posX: 122
        posY: 620
        textWidth: 470
        pixelSize: 34
        text: card.name
    }
    KugouText {
        posX: 122
        posY: 674
        textWidth: 470
        pixelSize: 25
        weight: 400
        alpha: 0.62
        text: card.artist
    }
    KugouQr {
        posX: 572
        posY: 1007
        side: 86
        qrUrl: card.qrUrl
        compact: card.thumbnail
    }
}
