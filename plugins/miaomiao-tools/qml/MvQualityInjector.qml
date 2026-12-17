pragma ComponentBehavior: Bound
import QtQuick
// 宿主只随包分发 QtQuick.Controls.Basic，基础 QtQuick.Controls 插件会加载失败；
// Basic 样式同样提供 Overlay 附着属性。
import QtQuick.Controls.Basic
import EchoMusic.PluginSdk

// 「MV音频」行注入器：宿主音质弹层（PlaybackOptionsPopup）没有插件 UI 扩展点，
// 这里在弹层出现时把 MvQualityRow 插到其内容布局的末尾。
// 弹层按需创建、关闭后销毁，所以用低速定时器按实例补挂；找不到弹层时立刻返回。
//
// 定位方式：Overlay 下挂的是 QQuickPopupItem，Popup 对象的 objectName 不会透传到
// 该 item；且 Flickable 中声明的内容会挂到 contentItem 下，不在其 children 里。
// 因此用最稳的锚点：任意音质行（playbackOptionRow-<音质键>）的父项就是内容
// ColumnLayout；音质行只在该弹层处于音质模式时存在。
Item {
    id: owner

    required property EchoPluginContext plugin
    required property EchoUiPartRef part

    // 首帧 plugin.ui.state 可能还没发布：集中兜底一次，不在每个取值点重复判空。
    // 刻意不叫 state：Item 自带 state 字符串属性，同名会覆盖宿主的状态机入口。
    readonly property var published: owner.plugin.ui.state || ({})
    readonly property bool featureOn: owner.published.mvAudio === true
    // Window / Overlay 附着属性只能在 Item 派生类型上求值；非 Item（Timer）与函数统一从这里取。
    readonly property bool windowAlive: Window.window !== null
    readonly property var overlayItem: Overlay.overlay

    width: 0
    height: 0

    property var rowComponent: null
    property string lastReport: ""

    Component.onCompleted: owner.rowComponent = Qt.createComponent("MvQualityRow.qml", Component.PreferSynchronous)

    Timer {
        interval: 250
        repeat: true
        running: owner.featureOn && owner.part.valid && owner.part.visible && owner.windowAlive
        onTriggered: owner.attach()
    }

    /** 排查上报：同一状态只记一条。 */
    function report(message, extra): void {
        const key = message + (extra === undefined ? "" : " " + JSON.stringify(extra));
        if (key === owner.lastReport)
            return;
        owner.lastReport = key;
        owner.plugin.executeCommand("miaomiao.diag", {
            where: "injector",
            message: message,
            extra: extra === undefined ? null : extra
        });
    }

    onFeatureOnChanged: {
        if (!owner.featureOn)
            owner.removeRow();
    }

    Component.onDestruction: {
        // 销毁期附着属性可能已不可用；尽力移除，失败不应产生告警。
        try {
            owner.removeRow();
        } catch (error) {
        }
    }

    /** 音质行 objectName 的后缀是音质键（播放模式行则是 0..3 的数字）。 */
    function isQualityRow(name): bool {
        if (name.indexOf("playbackOptionRow-") !== 0)
            return false;
        const value = name.substring(18);
        return ["standard", "higher", "flac", "hi_res", "viper_tape", "viper_clear", "viper_atmos", "cloud"].indexOf(value) >= 0;
    }

    function findQualityAnchor(root, depth): var {
        if (!root || depth > 6)
            return null;
        if (root.objectName && owner.isQualityRow(String(root.objectName)))
            return root;
        const kids = root.children;
        if (!kids)
            return null;
        for (let index = 0; index < kids.length; index += 1) {
            const found = owner.findQualityAnchor(kids[index], depth + 1);
            if (found)
                return found;
        }
        return null;
    }

    function findMvRow(root, depth): var {
        if (!root || depth > 6)
            return null;
        if (root.objectName === "miaomiaoMvQualityRow")
            return root;
        const kids = root.children;
        if (!kids)
            return null;
        for (let index = 0; index < kids.length; index += 1) {
            const found = owner.findMvRow(kids[index], depth + 1);
            if (found)
                return found;
        }
        return null;
    }

    function attach(): void {
        const component = owner.rowComponent;
        if (!component || component.status !== Component.Ready) {
            owner.report("component", component ? String(component.status) : "null");
            return;
        }
        const overlay = owner.overlayItem;
        if (!overlay) {
            owner.report("no-overlay");
            return;
        }
        const anchor = owner.findQualityAnchor(overlay, 0);
        const layout = anchor ? anchor.parent : null;
        if (!layout) {
            owner.report("no-anchor", {
                children: overlay.children.length
            });
            return;
        }
        if (owner.findMvRow(layout, 0)) {
            owner.report("row-exists");
            return;
        }
        const created = component.createObject(layout, {
            plugin: owner.plugin
        });
        owner.report("created", {
            ok: created !== null,
            children: layout.children.length
        });
    }

    function removeRow(): void {
        const overlay = owner.overlayItem;
        const row = overlay ? owner.findMvRow(overlay, 0) : null;
        if (row)
            row.destroy();
    }
}
