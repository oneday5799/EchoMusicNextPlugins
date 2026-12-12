pragma ComponentBehavior: Bound
import QtQuick
import "../shared"
import "../shared/Theme.mjs" as Theme

// 酷狗「播放器」（模板 id=3）：黑胶唱机 + 圆形封面嵌入，720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#494949'
    }
    // .album：356px 圆形封面嵌入唱机中心，唱机壳在上
    CardCover {
        x: 182
        y: 202
        width: 356
        height: 356
        radius: 178
        source: card.coverUrl
    }
    KugouBackdrop {
        source: '../assets/kugou/player.webp'
    }

    // 三行文字都是整宽居中
    KugouText {
        posY: 701
        pixelSize: 50
        text: card.name
    }
    KugouText {
        posY: 781
        pixelSize: 36
        weight: 400
        alpha: 0.85
        text: card.artist
    }
    KugouText {
        posY: 865
        pixelSize: 28
                alpha: 0.6
        text: Theme.SHARE_SOURCE
    }
    KugouQr {
        posX: 582
        posY: 993
        side: 88
        qrUrl: card.qrUrl
        compact: card.thumbnail
    }
}
