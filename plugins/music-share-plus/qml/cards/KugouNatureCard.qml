pragma ComponentBehavior: Bound
import QtQuick
import "../shared"

// 酷狗「自然」（模板 id=5）：蓝叶卡纸 + 黑胶露出，封面叠在卡纸白窗上，720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#dce8f2'
    }
    KugouBackdrop {
        source: '../assets/kugou/nature.webp'
    }
    // .album：白窗里的 338×338 封面（直角）
    CardCover {
        x: 136
        y: 346
        width: 338
        height: 338
        source: card.coverUrl
    }

    KugouText {
        posX: 126
        posY: 180
        textWidth: 480
        pixelSize: 48
        color: '#1a1c22'
        text: card.name
    }
    KugouText {
        posX: 126
        posY: 255
        textWidth: 420
        pixelSize: 26
        weight: 400
        color: '#1a1c22'
        alpha: 0.72
        text: card.artist
    }
    KugouQr {
        posX: 515
        posY: 839
        side: 80
        qrUrl: card.qrUrl
        compact: card.thumbnail
    }
}
