pragma ComponentBehavior: Bound
import QtQuick
import "../shared"
import "../shared/Theme.mjs" as Theme

// 酷狗「简洁卡片」（模板 id=1）：白底封面模糊 + 透明卡壳素材，720×1146
CardBase {
    id: card

    width: 720
    height: 1146
    clip: true

    Rectangle {
        anchors.fill: parent
        color: '#ffffff'
    }
    // .blur：inset:-70px；封面模糊 saturate(1.1)；opacity:.4
    Item {
        x: -70
        y: -70
        width: 860
        height: 1286
        opacity: 0.4

        BlurCover {
            anchors.fill: parent
            source: card.coverUrl
            blurRadius: 46
            detail: card.thumbnail ? 0.25 : 1
            saturation: 1.1
        }
    }
    // 卡壳前景在封面之下
    KugouBackdrop {
        source: '../assets/kugou/simple.webp'
    }
    // .album：470×470 圆角封面
    Item {
        x: 125
        y: 330
        width: 470
        height: 470

        // box-shadow: 0 18px 50px rgba(0,0,0,.18)
        CardShadow {
            cornerRadius: 26
            offset: Qt.vector2d(0, 18)
            blur: 50
                        color: '#2e000000'
        }
        CardCover {
            anchors.fill: parent
            radius: 26
            source: card.coverUrl
        }
    }

    KugouText {
        posY: 112
        pixelSize: 50
        color: '#141519'
        text: card.name
    }
    KugouText {
        posY: 192
        pixelSize: 36
        weight: 400
        color: '#141519'
        alpha: 0.85
        text: card.artist
    }
    KugouText {
        posY: 852
        pixelSize: 27
                color: '#141519'
        alpha: 0.6
        text: Theme.SHARE_SOURCE
    }
    KugouQr {
        posX: 582
        posY: 991
        side: 88
        qrUrl: card.qrUrl
        compact: card.thumbnail
    }
}
