pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.Controls
import EchoMusic.PluginSdk
import EchoMusic.Theme

ColumnLayout {
    id: settingsRoot

    required property EchoPluginContext plugin

    spacing: 12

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
        langSwitch.checked = state.filterLanguage !== false;
    }

    function save() {
        var args = {
            apiBase: baseField.text,
            model: modelField.text,
            size: Number(countField.text),
            filterLanguage: langSwitch.checked
        };
        // 已存的 key 不回显，留空或只打空格都不改；显式清除请走卸载。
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
        Layout.maximumWidth: 460
        wrapMode: Text.WordWrap
        opacity: 0.66
        font: Theme.font(12, Theme.regularWeight)
        text: "需要一个 OpenAI 兼容的对话接口。Key 只存在本插件的私有数据里，不进界面状态，也不随生成结果外泄。"
    }

    ColumnLayout {
        Layout.fillWidth: true
        Layout.maximumWidth: 460
        spacing: 8

        ColumnLayout {
            Layout.fillWidth: true
            spacing: 3
            Text {
                text: "API Base"
                font: Theme.font(11, Theme.semiboldWeight)
            }
            EchoTextField {
                id: baseField
                Layout.fillWidth: true
                placeholderText: "https://api.openai.com/v1"
            }
        }

        ColumnLayout {
            Layout.fillWidth: true
            spacing: 3
            Text {
                text: "Model"
                font: Theme.font(11, Theme.semiboldWeight)
            }
            EchoTextField {
                id: modelField
                Layout.fillWidth: true
                placeholderText: "gpt-4o-mini"
            }
        }

        ColumnLayout {
            Layout.fillWidth: true
            spacing: 3
            Text {
                text: "API Key"
                font: Theme.font(11, Theme.semiboldWeight)
            }
            EchoTextField {
                id: keyField
                Layout.fillWidth: true
                echoMode: TextInput.Password
                placeholderText: settingsRoot.s && settingsRoot.s.hasKey
                                 ? "已保存，留空即不修改" : "sk-..."
            }
        }

        RowLayout {
            Layout.topMargin: 4
            spacing: 16

            ColumnLayout {
                spacing: 3
                Text {
                    text: "取歌数量"
                    font: Theme.font(11, Theme.semiboldWeight)
                }
                EchoTextField {
                    id: countField
                    Layout.preferredWidth: 72
                    validator: IntValidator { bottom: 1; top: 100 }
                }
            }

            RowLayout {
                spacing: 8
                EchoSwitch {
                    id: langSwitch
                }
                Text {
                    text: "只保留指定语种"
                    font: Theme.font(12, Theme.regularWeight)
                }
            }
        }
    }

    RowLayout {
        Layout.topMargin: 4
        spacing: 10

        EchoSoftButton {
            text: "保存设置"
            accent: true
            onClicked: settingsRoot.save()
        }

        Text {
            Layout.fillWidth: true
            elide: Text.ElideRight
            opacity: 0.7
            font: Theme.font(12, Theme.regularWeight)
            color: settingsRoot.s && settingsRoot.s.errorText
                   ? Theme.colors.danger : Theme.colors.text
            text: settingsRoot.plugin.ui.state && settingsRoot.plugin.ui.state.errorText
                  ? settingsRoot.plugin.ui.state.errorText : "留空 API Key 即不修改已存密钥"
        }
    }
}
