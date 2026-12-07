pragma ComponentBehavior: Bound
import QtQuick
import "../shared"
import "../shared/Theme.mjs" as Theme

// 酷狗「实体专辑」（模板 id=2）：CD 盒半透明壳叠在封面上（above_album），720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#0b0d12'
    }
    // .album：封面在下，443×443
    CardCover {
        x: 104
        y: 300
        width: 443
        height: 443
        source: card.coverUrl
    }
    // .fg：CD 盒壳在上
    KugouBackdrop {
        source: '../assets/kugou/album.webp'
    }

    KugouText {
        posX: 51
        posY: 115
        textWidth: 600
        pixelSize: 50
        text: card.name
    }
    KugouText {
        posX: 51
        posY: 195
        textWidth: 600
        pixelSize: 36
        weight: 400
        alpha: 0.85
        text: card.artist
    }
    KugouText {
        posX: 50
        posY: 804
        textWidth: 500
        pixelSize: 28
        alpha: 0.8
        text: Theme.SHARE_SOURCE
    }
    KugouQr {
        posX: 590
        posY: 993
        side: 88
        qrUrl: card.qrUrl
        compact: card.thumbnail
    }
}
