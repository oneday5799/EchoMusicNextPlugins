pragma ComponentBehavior: Bound
import QtQuick
import "../shared"

// 酷狗「相机」（模板 id=4）：拍立得出纸窗口叠封面，720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#141210'
    }
    KugouBackdrop {
        source: '../assets/kugou/camera.webp'
    }
    // .album：出纸窗口里的 296×296 封面
    CardCover {
        x: 212
        y: 403
        width: 296
        height: 296
        source: card.coverUrl
    }

    KugouText {
        posX: 50
        posY: 787
        textWidth: 580
        pixelSize: 50
        text: card.name
    }
    KugouText {
        posX: 50
        posY: 872
        textWidth: 580
        pixelSize: 32
        weight: 400
        alpha: 0.8
        text: card.artist
    }
    KugouQr {
        posX: 590
        posY: 989
        side: 86
        qrUrl: card.qrUrl
        compact: card.thumbnail
    }
}
