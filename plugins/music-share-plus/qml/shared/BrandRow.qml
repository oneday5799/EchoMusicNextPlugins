pragma ComponentBehavior: Bound
import QtQuick
import "Theme.mjs" as Theme

/**
 * 品牌行：二维码白底块 +「EchoMusic」+ 引导文案，对应原版的 brandHtml。
 * 各模板的底栏外观（配色、描边、留白）差异很大，全部开放为属性，由模板决定摆放；
 * qrUrl 为空时不画二维码，文案自然居中（与原版一致）。
 */
Item {
    id: root

    property string qrUrl: ''
    property bool compact: false
    /** 底栏底色；透明则不画（信笺模板把品牌行内嵌在版面里，不带底栏） */
    property color background: '#00000000'
    /** 顶部 1px 分隔线颜色，透明则不画 */
    property color topBorder: '#00000000'
    /** 二维码白底块的外框尺寸（含内边距） */
    property real qrSize: 66
    property real qrPadding: 5
    property real qrRadius: 10
    property color qrBorder: '#00000000'
    /** 文案的 CSS font-family 字体栈 */
    property var families: Theme.SANS
    property color nameColor: '#ffffff'
    property color tipColor: '#b3ffffff'
    property real nameSize: 26
    property real tipSize: 20
    property real gap: 22

    implicitHeight: Math.max(root.qrSize, brandName.rowHeight + 4 + brandTip.rowHeight)
    /** 顶部分隔线是盒子的边框（box-sizing:border-box），内容区从线的下面开始 */
    readonly property real contentY: root.topBorder.a > 0 ? 1 : 0
    readonly property real contentHeight: root.height - root.contentY

    Rectangle {
        anchors.fill: parent
        visible: root.background.a > 0
        color: root.background
    }
    Rectangle {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        height: 1
        visible: root.topBorder.a > 0
        color: root.topBorder
        // 导出倍率不是整数，不开抗锯齿这条线会被取整成整数设备像素
        antialiasing: true
    }

    Row {
        id: row

        // 不用居中锚定：Qt 的 anchors 会把位置取整到整数像素，而原版的居中结果可以带半个像素
        // （例如 104 高的底栏里 65 高的文案块落在 19.5），显式坐标才能保留小数
        x: (root.width - row.width) / 2
        y: root.contentY + (root.contentHeight - row.height) / 2
        spacing: root.gap

        Rectangle {
            id: qrBox

            y: (row.height - qrBox.height) / 2
            width: root.qrSize
            height: root.qrSize
            visible: root.qrUrl !== ''
            color: '#ffffff'
            radius: root.qrRadius
            border.width: root.qrBorder.a > 0 ? 1 : 0
            border.color: root.qrBorder
            antialiasing: true

            QrCode {
                anchors.fill: parent
                anchors.margins: root.qrPadding
                text: root.qrUrl
                compact: root.compact
            }
        }
        Column {
            id: brandText

            y: (row.height - brandText.height) / 2

            CardText {
                id: brandName

                text: Theme.BRAND_NAME
                families: root.families
                pixelSize: root.nameSize
                weight: 700
                letterSpacing: 2
                color: root.nameColor
            }
            CardText {
                id: brandTip

                // margin-top: 4px
                topPadding: 4
                text: Theme.BRAND_TIP
                families: root.families
                pixelSize: root.tipSize
                color: root.tipColor
            }
        }
    }
}
