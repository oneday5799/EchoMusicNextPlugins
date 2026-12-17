pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme

// 快捷开关弹窗正文：标题、遮罩与关闭（Esc/✕）由宿主弹层提供，这里只承载目录列表。
// 数据一律来自 plugin.ui.state（入口订阅宿主插件目录后发布），正文不直接调管理 API。
Item {
    id: quickRoot

    required property EchoPluginContext plugin
    required property EchoPluginDialog dialog

    // 首帧 plugin.ui.state 可能还没发布；集中兜底一次，避免每个取值点重复判空。
    // 刻意不叫 state：Item 自带 state 字符串属性，同名会覆盖宿主的状态机入口。
    readonly property var published: quickRoot.plugin.ui.state || ({})
    readonly property var rows: quickRoot.listOf(quickRoot.published.quickSwitchRows)
    readonly property string pending: typeof quickRoot.published.quickSwitchPending === "string"
        ? quickRoot.published.quickSwitchPending
        : ""

    // ui.state 是整包发布：任何一次 setState 都会换掉数组对象，而 Repeater 对纯数组
    // 模型没有 key 比对，身份一变就销毁重建全部委托（面板整体闪一下、滚动位置丢失）。
    // 所以模型固定为 ListModel，发布只驱动下面的就地同步。
    ListModel {
        id: rowsModel
    }

    implicitWidth: 420
    implicitHeight: Math.min(bodyColumn.implicitHeight + 24, 560)

    // ui.state 里的目录既可能是真数组，也可能是宿主序列对象。
    // 以下三个函数只依赖入参、不碰 quickRoot / rowsModel：测试会把它们抽出来在 Node 里
    // 用假 ListModel 真跑一遍（见 tests/miaomiao-tools.test.mjs），签名也刻意不带类型标注。
    function listOf(value) {
        if (!value)
            return [];
        const length = Number(value.length);
        if (!Number.isFinite(length) || length <= 0)
            return [];
        const result = [];
        for (let index = 0; index < length; index += 1)
            result.push(value[index]);
        return result;
    }

    // 角色集合必须固定，否则 ListModel 的列对不上；缺 installationId 的行不可寻址，丢掉。
    function rowItem(value) {
        if (!value)
            return null;
        const installId = String(value.installationId ?? "");
        if (!installId)
            return null;
        return {
            installId: installId,
            rowName: String(value.name ?? ""),
            rowVersion: String(value.version ?? ""),
            rowEnabled: value.enabled === true,
            rowToggleable: value.toggleable === true,
            rowHint: String(value.hint ?? "")
        };
    }

    // 就地同步：逐位对齐发布顺序，值真的变了才写回角色，顺序变化才定位插入 / 尾部删除。
    function applyRows(model, values) {
        const incoming = [];
        const published = listOf(values);
        for (let index = 0; index < published.length; index += 1) {
            const item = rowItem(published[index]);
            if (item)
                incoming.push(item);
        }
        for (let index = 0; index < incoming.length; index += 1) {
            const next = incoming[index];
            if (index < model.count && model.get(index).installId === next.installId) {
                for (const key in next) {
                    if (model.get(index)[key] !== next[key])
                        model.setProperty(index, key, next[key]);
                }
                continue;
            }
            model.insert(index, next);
        }
        while (model.count > incoming.length)
            model.remove(model.count - 1);
    }

    onRowsChanged: quickRoot.applyRows(rowsModel, quickRoot.rows)

    Component.onCompleted: quickRoot.applyRows(rowsModel, quickRoot.rows)

    Flickable {
        id: quickScroll
        anchors.fill: parent
        anchors.margins: 12
        contentWidth: width
        contentHeight: bodyColumn.implicitHeight
        boundsBehavior: Flickable.StopAtBounds
        clip: true
        ScrollBar.vertical: EchoScrollBar {
            resourceActive: quickScroll.visible
        }

        ColumnLayout {
            id: bodyColumn
            width: quickScroll.width
            spacing: 8

            Repeater {
                model: rowsModel
                delegate: RowLayout {
                    id: entryRow

                    required property string installId
                    required property string rowName
                    required property string rowVersion
                    required property bool rowEnabled
                    required property bool rowToggleable
                    required property string rowHint

                    readonly property string subtitle: {
                        const parts = [];
                        if (entryRow.rowVersion)
                            parts.push("v" + entryRow.rowVersion);
                        if (entryRow.rowHint)
                            parts.push(entryRow.rowHint);
                        return parts.join(" · ");
                    }

                    Layout.fillWidth: true
                    spacing: 12

                    ColumnLayout {
                        Layout.fillWidth: true
                        Layout.minimumWidth: 0
                        spacing: 2
                        Label {
                            Layout.fillWidth: true
                            text: entryRow.rowName
                            font: Theme.font(13, Theme.semiboldWeight)
                            color: Theme.floating.text
                            elide: Text.ElideMiddle
                        }
                        Label {
                            Layout.fillWidth: true
                            text: entryRow.subtitle
                            visible: entryRow.subtitle !== ""
                            font: Theme.font(11, Theme.regularWeight)
                            color: Theme.floating.secondaryText
                            wrapMode: Text.Wrap
                        }
                    }

                    EchoSwitch {
                        objectName: "miaomiaoQuickSwitchRow"
                        // 弹窗正文属于浮层：共享控件默认用页面配色，必须逐个改成浮层配色。
                        colors: Theme.floating
                        checked: entryRow.rowEnabled
                        // 宿主判定不可切换、或已有写入在途时整表禁用，避免重复提交。
                        enabled: entryRow.rowToggleable && quickRoot.pending === ""
                        opacity: enabled ? 1 : .5
                        Accessible.name: entryRow.rowName
                        onToggled: quickRoot.plugin.executeCommand("miaomiao.quickToggle", {
                            installationId: entryRow.installId
                        })
                    }
                }
            }

            Label {
                Layout.fillWidth: true
                visible: rowsModel.count === 0
                text: quickRoot.dialog.loading
                    ? qsTr("正在读取插件目录…")
                    : qsTr("没有已安装的插件。")
                font: Theme.font(12, Theme.regularWeight)
                color: Theme.floating.secondaryText
                horizontalAlignment: Text.AlignHCenter
                topPadding: 12
                bottomPadding: 12
            }

            EchoDivider {
                Layout.fillWidth: true
                visible: rowsModel.count > 0
                lineColor: Theme.withAlpha(Theme.floating.text, 0.12)
            }

            Label {
                Layout.fillWidth: true
                visible: rowsModel.count > 0
                text: qsTr("开关写入宿主保存的启用设置，重启后保留；「运行中」才表示本次已加载。")
                font: Theme.font(11, Theme.regularWeight)
                color: Theme.floating.secondaryText
                wrapMode: Text.Wrap
            }
        }
    }
}
