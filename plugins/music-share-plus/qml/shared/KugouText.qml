pragma ComponentBehavior: Bound
import QtQuick
import "Theme.mjs" as Theme

/**
 * 酷狗同款模板的文本元素，对应原版 kugouTextHtml：
 * Manrope 字体栈、行高 1.3、单行省略，字重默认 800（原版 bold 默认为 true）。
 * 坐标直接取自酷狗接口 json_str 的元素描述。
 * posX 为负表示整宽居中（原版 left 为 null 时 left:0;width:100%），
 * 此时宽度跟随父项，否则使用 textWidth。
 * （Item 已有 FINAL 属性 left/top，不能覆盖，所以坐标属性另起名字。）
 */
CardText {
    id: root

    /** 左上角坐标；posX < 0 表示整宽居中 */
    property real posX: -1
    property real posY: 0
    property real textWidth: 0

    families: Theme.MANROPE
    weight: 800
    lineScale: 1.3
    x: root.posX < 0 ? 0 : root.posX
    y: root.posY
    width: root.posX < 0 ? (parent ? parent.width : 0) : root.textWidth
    alignment: root.posX < 0 ? Qt.AlignHCenter : Qt.AlignLeft
}
