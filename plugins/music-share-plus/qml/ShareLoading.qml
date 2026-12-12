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
                    width: Math.min(parent.width, Math.floor(parent.height * 0.75))
                    height: Math.round(width / 0.75)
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
                    columns: Math.max(1, Math.min(12, Math.floor((width + 12) / 112)))
                    spacing: 12

                    Repeater {
                        model: 12

                        Item {
                            width: 100
                            height: Math.round(100 * 1.4)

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
            height: Math.round(width / 0.75)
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
            columns: Math.max(1, Math.min(12, Math.floor((width + 12) / 112)))
            spacing: 12

            Repeater {
                model: 12

                Item {
                    width: 100
                    height: Math.round(100 * 1.4)

                    Bone {
                        anchors.fill: parent
                        boneRadius: 10
                    }
                }
            }
        }
    }
}
