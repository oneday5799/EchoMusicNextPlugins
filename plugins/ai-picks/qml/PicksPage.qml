pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.Controls
import EchoMusic.PluginSdk
import EchoMusic.Theme

EchoPluginPage {
    id: root

    readonly property var s: plugin.ui.state

    property int generation: -1
    property bool thinking: false
    property bool canGenerate: false
    property bool hasError: false

    ListModel {
        id: songModel
    }

    // ui.state 是整包发布，Qt 对纯 JS 数组不做 key 比对；只在 generation 变化时按位置同步
    function syncSongs() {
        // 读活属性：绑定缓存与 Connections 槽的先后顺序在 Qt 侧无文档承诺，读到旧包就会把新版本号永久吃掉。
        var state = root.plugin.ui.state;
        if (!state || state.generation === root.generation)
            return;
        root.generation = state.generation;
        var rows = state.songs;
        var want = Array.isArray(rows) ? rows.length : 0;
        var i = 0;
        while (i < want) {
            var row = rows[i];
            if (i < songModel.count)
                songModel.set(i, { index: row.index, title: row.title, artist: row.artist });
            else
                songModel.append({ index: row.index, title: row.title, artist: row.artist });
            i += 1;
        }
        while (songModel.count > want)
            songModel.remove(songModel.count - 1);
    }

    function refreshFlags() {
        var state = root.plugin.ui.state;
        root.thinking = Boolean(state && state.loading);
        root.canGenerate = Boolean(state && state.hasKey);
        root.hasError = Boolean(state && state.errorText);
    }

    function run(command, args) {
        root.plugin.executeCommand(command, args || {});
    }

    Component.onCompleted: {
        refreshFlags();
        syncSongs();
    }

    Connections {
        target: root.plugin.ui
        function onStateChanged() {
            root.refreshFlags();
            root.syncSongs();
        }
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.leftMargin: 28
        anchors.rightMargin: 28
        anchors.topMargin: 24
        anchors.bottomMargin: 20
        spacing: 12

        // 页眉：宿主不提供，页面自绘
        ColumnLayout {
            Layout.fillWidth: true
            spacing: 4

            Text {
                text: "AI 推歌"
                font: Theme.font(20, Theme.semiboldWeight)
            }

            Text {
                Layout.fillWidth: true
                Layout.maximumWidth: 560
                elide: Text.ElideRight
                opacity: 0.66
                font: Theme.font(12, Theme.regularWeight)
                color: root.s && root.s.errorText ? Theme.colors.danger : Theme.colors.text
                text: {
                    var state = root.plugin.ui.state;
                    if (!state)
                        return "说一句你想要什么，AI 挑歌手，再从酷狗取热门歌。";
                    if (state.errorText)
                        return state.errorText;
                    if (state.statusText)
                        return state.statusText;
                    if (!state.hasKey)
                        return "API Key 还是空的，去插件设置页里填一个 OpenAI 兼容接口的密钥。";
                    return songModel.count > 0
                        ? "想从中间某首开始就点它，想全听就按底部的整单连播。"
                        : "说一句想听什么，比如「加班时提神的美式老摇滚」。";
                }
            }
        }

        RowLayout {
            Layout.fillWidth: true
            Layout.maximumWidth: 720
            spacing: 10

            TextArea {
                id: promptField
                Layout.fillWidth: true
                Layout.preferredHeight: 62
                Layout.minimumWidth: 240
                placeholderText: "比如：通勤路上提神的英文老歌"
                wrapMode: TextArea.Wrap
                enabled: !root.thinking
                font: Theme.font(13, Theme.regularWeight)
            }

            EchoSoftButton {
                text: root.thinking ? "生成中…" : "生成歌单"
                accent: true
                enabled: !root.thinking && root.canGenerate
                onClicked: root.run("ai.generate", { prompt: promptField.text })
            }

            EchoSoftButton {
                text: "清空"
                // 思考态要留着逃生门：一轮最长 45 s，其间输入框与「生成」都已禁用，再禁掉「清空」就等于
                // 把整页锁死。作废在途轮的机器现成且有用例（`reset()` 里 epoch += 1 + busy = false）。
                // 失败一轮之后同样要留门：列表在发请求前就被清空（`entry.ts:151`），此时既不在思考态也没有
                // 行可清，若只看前两个条件，那条错误横幅就成了关不掉的常驻物 —— 只能靠下一次生成覆盖。
                enabled: root.thinking || songModel.count > 0 || root.hasError
                onClicked: root.run("ai.reset", {})
            }
        }

        Item {
            Layout.fillWidth: true
            Layout.preferredHeight: 4
        }

        ListView {
            id: songList
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.maximumWidth: 720
            visible: songModel.count > 0
            clip: true
            boundsBehavior: Flickable.StopAtBounds
            model: songModel
            cacheBuffer: 320
            ScrollBar.vertical: EchoScrollBar {
                resourceActive: songList.visible
            }

            delegate: ItemDelegate {
                width: songList.width
                height: 40
                padding: 8
                hoverEnabled: true
                // ai.playOne 不进装配层的 busy 门，轮内必须自己点不动，别依赖「行已被清空」
                enabled: !root.thinking
                contentItem: RowLayout {
                    spacing: 10

                    Text {
                        Layout.preferredWidth: 24
                        text: String(model.index + 1)
                        opacity: 0.5
                        font: Theme.font(12, Theme.regularWeight)
                    }

                    Text {
                        Layout.fillWidth: true
                        text: model.title
                        elide: Text.ElideRight
                        font: Theme.font(13, Theme.mediumWeight)
                    }

                    Text {
                        Layout.maximumWidth: 180
                        text: model.artist
                        elide: Text.ElideRight
                        opacity: 0.62
                        font: Theme.font(12, Theme.regularWeight)
                    }
                }
                onClicked: root.run("ai.playOne", { index: model.index })
            }
        }

        Text {
            Layout.fillWidth: true
            visible: songModel.count === 0 && !root.thinking
            opacity: 0.42
            font: Theme.font(12, Theme.regularWeight)
            text: "还没有歌单。"
        }

        EchoSoftButton {
            Layout.alignment: Qt.AlignLeft
            text: "整单连播"
            visible: songModel.count > 0
            enabled: !root.thinking
            onClicked: root.run("ai.playAll", {})
        }
    }
}
