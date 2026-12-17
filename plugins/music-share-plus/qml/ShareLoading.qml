pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.PluginSdk
import EchoMusic.Theme

/**
 * 弹窗正文加载骨架。宿主在正文异步构造期间显示这个组件，
 * 形状按 ShareDialog 的宽/窄版面近似摆放，避免只显示转圈造成的空白等待感。
 * 不引用大量宿主控件，实例化本身要足够轻。
 */
Item {
    id: root

    required property EchoPluginContext plugin
    required property EchoPluginDialog dialog

    readonly property bool wide: width >= 570

    implicitHeight: 640

    // ---- 模板缩略图骨架的几何常量（宽窄两套版面共用，勿再写字面量） ----
    /** 占位卡片数量 = ShareDialog 模板网格最多展示的模板数 */
    readonly property int cardCount: 12
    /** 单张占位卡片的宽度；高度按 cardRatio 推出 */
    readonly property int cardWidth: 100
    /** 占位卡片的高宽比，与统一画布 720×1146 的模板缩略图精确一致 */
    readonly property real cardRatio: 1146 / 720
    /** 主预览占位块的宽高比，与统一画布 720×1146 一致 */
    readonly property real previewRatio: 720 / 1146
    /** 缩略图网格的列间距 */
    readonly property int cardGap: 12
    /** 一列占用的横向步长：卡片宽 + 间距，用于估算当前宽度能排几列 */
    readonly property int cardPitch: cardWidth + cardGap

    component Bone: Rectangle {
        property real boneRadius: 8

        color: Theme.withAlpha(Theme.floating.text, 0.08)
        radius: boneRadius
    }

    // ================= 宽版面 =================
    Item {
        anchors.fill: parent
        visible: root.wide

        Row {
            anchors.fill: parent
            anchors.topMargin: 16
            anchors.bottomMargin: 30
            anchors.leftMargin: 16
            anchors.rightMargin: 16
            spacing: 22

            Item {
                id: previewBone

                width: Math.max(160, Math.min(452, parent.width - 22 - 240))
                height: parent.height

                Bone {
                    anchors.centerIn: parent
                    width: Math.min(parent.width, Math.floor(parent.height * root.previewRatio))
                    height: Math.round(width / root.previewRatio)
                    boneRadius: 16
                }
            }

            Column {
                width: parent.width - previewBone.width - parent.spacing
                height: parent.height
                spacing: 12

                Bone {
                    width: Math.min(parent.width, 220)
                    height: 20
                    boneRadius: 10
                }

                Grid {
                    width: parent.width
                    columns: Math.max(1, Math.min(root.cardCount, Math.floor((width + root.cardGap) / root.cardPitch)))
                    spacing: root.cardGap

                    Repeater {
                        model: root.cardCount

                        Item {
                            width: root.cardWidth
                            height: Math.round(root.cardWidth * root.cardRatio)

                            Bone {
                                anchors.fill: parent
                                boneRadius: 10
                            }
                        }
                    }
                }

                Row {
                    width: parent.width
                    spacing: 12

                    Bone {
                        width: Math.floor((parent.width - 12) / 2)
                        height: 36
                        boneRadius: 8
                    }
                    Bone {
                        width: Math.floor((parent.width - 12) / 2)
                        height: 36
                        boneRadius: 8
                    }
                }
            }
        }
    }

    // ================= 窄版面 =================
    Column {
        anchors.fill: parent
        anchors.margins: 16
        spacing: 14
        visible: !root.wide

        Bone {
            width: Math.min(parent.width, 220)
            height: 18
            boneRadius: 9
        }
        Bone {
            width: Math.min(parent.width, 452)
            height: Math.round(width / root.previewRatio)
            boneRadius: 16
        }
        Row {
            width: parent.width
            spacing: 12

            Bone {
                width: Math.floor((parent.width - 12) / 2)
                height: 36
                boneRadius: 8
            }
            Bone {
                width: Math.floor((parent.width - 12) / 2)
                height: 36
                boneRadius: 8
            }
        }
        Grid {
            width: parent.width
            columns: Math.max(1, Math.min(root.cardCount, Math.floor((width + root.cardGap) / root.cardPitch)))
            spacing: root.cardGap

            Repeater {
                model: root.cardCount

                Item {
                    width: root.cardWidth
                    height: Math.round(root.cardWidth * root.cardRatio)

                    Bone {
                        anchors.fill: parent
                        boneRadius: 10
                    }
                }
            }
        }
    }
}
