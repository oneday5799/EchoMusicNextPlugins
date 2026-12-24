pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.Controls
import EchoMusic.PluginSdk
import EchoMusic.Theme

// 宿主把本页装进 PluginSettingsDialog：弹窗 preferredWidth 640（PluginSettingsDialog.qml:16）、
// flushBody（:19），`EchoDialog` 那边左内边距 24 且右内边距 0（EchoDialog.qml:96/:97），
// 正文 Loader 再减 24（PluginSettingsDialog.qml:49）→ 可用宽度约 592。窄宿主窗口时还要再收：
// 弹窗宽度受 `placementItem.width / uiScale - 32` 限（EchoDialog.qml:73）。Loader 显式设了 width，
// 按 Qt 的 Loader 定尺规则本页会被拉成那个宽度，所以正文一律 Layout.fillWidth 吃满，
// 不再给 maximumWidth 上限 —— 早先那两处 460 的上限就是右侧大片空白的成因。
// 配色走弹窗那套（Theme.floating*）：宿主这个弹窗的底是 Theme.floating.elevated，
// 裸 Text 的默认色是纯黑，深色主题下会几乎看不见。
ColumnLayout {
    id: settingsRoot

    required property EchoPluginContext plugin

    spacing: 14

    readonly property var s: plugin.ui.state

    function seed() {
        var state = settingsRoot.plugin.ui.state;
        if (!state)
            return;
        if (baseField.text.length === 0)
            baseField.text = state.apiBase || "";
        if (modelField.text.length === 0)
            modelField.text = state.model || "";
        if (countField.text.length === 0)
            countField.text = String(state.size || 30);
    }

    function save() {
        var args = {
            apiBase: baseField.text,
            model: modelField.text,
            size: Number(countField.text)
        };
        // 已存的 key 不回显，留空或只打空格都不改 —— 界面上**没有**清除入口（trim 门不发空串）。
        // 真要清掉：卸载插件时勾「同时删除插件私有数据」；命令层的口径见 config.ts 的 rawInputProblem 头注。
        if (keyField.text.trim().length > 0)
            args.apiKey = keyField.text;
        settingsRoot.plugin.executeCommand("ai.config.save", args);
        keyField.text = "";
    }

    Component.onCompleted: settingsRoot.seed()

    Connections {
        target: settingsRoot.plugin.ui
        function onStateChanged() {
            settingsRoot.seed();
        }
    }

    Text {
        Layout.fillWidth: true
        wrapMode: Text.WordWrap
        color: Theme.floatingSecondaryText
        font: Theme.font(12, Theme.regularWeight)
        text: "需要一个 OpenAI 兼容的对话接口。Key 只存在本插件的私有数据里，不进界面状态，也不随生成结果外泄。"
    }

    ColumnLayout {
        Layout.fillWidth: true
        spacing: 12

        ColumnLayout {
            Layout.fillWidth: true
            spacing: 3

            Text {
                text: "API Base"
                color: Theme.floatingText
                font: Theme.font(11, Theme.semiboldWeight)
            }
            EchoTextField {
                id: baseField
                Layout.fillWidth: true
                colors: Theme.floating
                placeholderText: "https://api.openai.com/v1"
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 12

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 3

                Text {
                    text: "Model"
                    color: Theme.floatingText
                    font: Theme.font(11, Theme.semiboldWeight)
                }
                EchoTextField {
                    id: modelField
                    Layout.fillWidth: true
                    colors: Theme.floating
                    placeholderText: "gpt-4o-mini"
                }
            }

            ColumnLayout {
                Layout.preferredWidth: 96
                spacing: 3

                Text {
                    text: "取歌数量"
                    color: Theme.floatingText
                    font: Theme.font(11, Theme.semiboldWeight)
                }
                EchoTextField {
                    id: countField
                    Layout.fillWidth: true
                    colors: Theme.floating
                    validator: IntValidator { bottom: 1; top: 100 }
                }
            }
        }

        ColumnLayout {
            Layout.fillWidth: true
            spacing: 3

            Text {
                text: "API Key"
                color: Theme.floatingText
                font: Theme.font(11, Theme.semiboldWeight)
            }
            EchoTextField {
                id: keyField
                Layout.fillWidth: true
                colors: Theme.floating
                echoMode: TextInput.Password
                placeholderText: settingsRoot.s && settingsRoot.s.hasKey
                                 ? "已保存，留空即不修改" : "sk-..."
            }
        }
    }

    RowLayout {
        Layout.fillWidth: true
        Layout.topMargin: 2
        spacing: 12

        Text {
            Layout.fillWidth: true
            Layout.alignment: Qt.AlignTop
            wrapMode: Text.WordWrap
            color: settingsRoot.s && settingsRoot.s.errorText
                   ? Theme.floating.dangerText : Theme.floatingSecondaryText
            font: Theme.font(12, Theme.regularWeight)
            text: settingsRoot.plugin.ui.state && settingsRoot.plugin.ui.state.errorText
                  ? settingsRoot.plugin.ui.state.errorText : "留空 API Key 即不修改已存密钥"
        }

        EchoSoftButton {
            Layout.alignment: Qt.AlignTop
            text: "保存设置"
            accent: true
            colors: Theme.floating
            onClicked: settingsRoot.save()
        }
    }
}
