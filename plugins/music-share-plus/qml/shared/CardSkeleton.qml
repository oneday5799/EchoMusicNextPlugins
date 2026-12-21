pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.Theme

/**
 * 卡片骨架：主预览的模板还在异步实例化时占位，避免弹窗正文出现空白。
 * 只用普通矩形，避免骨架本身引入着色器或复杂控件开销。
 */
Item {
    id: root

    property real cornerRadius: 0

    Rectangle {
        anchors.fill: parent
        radius: root.cornerRadius
        color: Theme.withAlpha(Theme.floating.text, 0.05)
        border.width: 1
        border.color: Theme.withAlpha(Theme.floating.text, 0.06)
    }

    Rectangle {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        anchors.margins: Math.round(parent.width * 0.07)
        height: Math.round(parent.height * 0.56)
        radius: Math.max(8, root.cornerRadius)
        color: Theme.withAlpha(Theme.floating.text, 0.09)
    }

    // 条高读 root.height 而不是 parent.height：parent 是这个 Column，它的高度又由子项
    // 撑出来（implicitHeight），写成 parent.height 就是绑定环。Qt 会收敛到不动点而不报错，
    // 结果是三条下限 12/8/7 永远生效，比例 0.045/0.025/0.02 形同被删。
    Column {
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.leftMargin: Math.round(parent.width * 0.08)
        anchors.rightMargin: Math.round(parent.width * 0.08)
        anchors.bottomMargin: Math.round(parent.height * 0.08)
        spacing: Math.max(6, Math.round(parent.height * 0.025))

        Rectangle {
            width: Math.round(parent.width * 0.66)
            height: Math.max(12, Math.round(root.height * 0.045))
            radius: Math.round(height / 2)
            color: Theme.withAlpha(Theme.floating.text, 0.09)
        }
        Rectangle {
            width: Math.round(parent.width * 0.42)
            height: Math.max(8, Math.round(root.height * 0.025))
            radius: Math.round(height / 2)
            color: Theme.withAlpha(Theme.floating.text, 0.09)
        }
        Rectangle {
            width: Math.round(parent.width * 0.52)
            height: Math.max(7, Math.round(root.height * 0.02))
            radius: Math.round(height / 2)
            color: Theme.withAlpha(Theme.floating.text, 0.09)
        }
    }
}
