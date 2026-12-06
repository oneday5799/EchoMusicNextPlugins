pragma ComponentBehavior: Bound
import QtQuick

/**
 * 酷狗同款模板的二维码元素，对应原版 kugouQrHtml：
 * 白底圆角块（内边距 5px）里嵌本地生成的二维码。
 */
Rectangle {
    id: root

    /** 左上角坐标（Item 的 left/top 是 FINAL 属性，不能覆盖） */
    property real posX: 0
    property real posY: 0
    /** 外框边长（正方形） */
    property real side: 88
    property string qrUrl: ''
    property bool compact: false

    x: root.posX
    y: root.posY
    width: root.side
    height: root.side
    color: '#ffffff'
    radius: 10
    antialiasing: true

    QrCode {
        anchors.fill: parent
        anchors.margins: 5
        text: root.qrUrl
        compact: root.compact
    }
}
