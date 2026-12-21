pragma ComponentBehavior: Bound
import QtQuick

/**
 * 卡片槽位：按模板文件实例化一张卡片、绑好数据，再缩放到槽位尺寸。
 * 分享弹窗的预览、模板网格里的缩略图和导出舞台只有缩放方式和倍率不同，都复用它。
 *
 * 这里的 Loader 不设 width / height：Qt 的 Loader 一旦自己有尺寸，就会拆掉加载项的
 * width / height 绑定、把它改成与自己等大，而卡片根的尺寸就是画布的逻辑尺寸，不能被改写。
 * 让 Loader 的隐式尺寸跟随卡片，再用变换缩放。
 */
Item {
    id: slot

    /** 模板文件的 URL。卡片内部的相对导入按模板文件所在目录解析，所以要传绝对 URL */
    property url source
    /** 卡片渲染数据（入口发布到 ui.state 的 card） */
    property var card: null
    /** 缩略图模式：二维码等细节画示意图元；模板异步孵化，不卡弹窗首帧 */
    property bool thumbnail: false
    /** 主预览用：模板异步加载期间显示骨架 */
    property bool placeholder: false
    /** 非空时覆盖卡片数据里的二维码内容（导出用短链） */
    property string qrUrl: ''
    property real textureScale: 1
    /** true：等比缩放并在槽位内居中（可能留边）；false：撑满槽位（导出舞台，两个方向的比例只差不到一个像素） */
    property bool fit: true

    readonly property Item instance: slot.asItem(loader.item)
    /** 模板是否已经实例化；异步加载期间为 false */
    readonly property bool ready: loader.status === Loader.Ready && loader.item !== null
    /** 有模板源但还没就绪；占位骨架据此显隐 */
    readonly property bool loading: slot.source.toString().length > 0 && !slot.ready
    /** 卡片画布的逻辑尺寸；模板实例化之前按统一后的 720×1146 画布占位 */
    readonly property real cardWidth: instance ? instance.width : 720
    readonly property real cardHeight: instance ? instance.height : 1146
    readonly property real fitScale: Math.min(width / Math.max(1, cardWidth), height / Math.max(1, cardHeight))

    Loader {
        id: loader

        // 预览/缩略图异步孵化，不阻塞弹窗首帧；导出舞台沿用同步加载，导出流程已按旧行为等待。
        asynchronous: slot.thumbnail || slot.placeholder
        source: slot.source
        transformOrigin: Item.TopLeft
        transform: Scale {
            id: zoom

            xScale: slot.fit ? slot.fitScale : slot.width / Math.max(1, slot.cardWidth)
            yScale: slot.fit ? slot.fitScale : slot.height / Math.max(1, slot.cardHeight)
        }
        x: slot.fit ? (slot.width - slot.cardWidth * zoom.xScale) / 2 : 0
        y: slot.fit ? (slot.height - slot.cardHeight * zoom.yScale) / 2 : 0
    }

    // 主预览的异步加载占位：只在有 source 且未就绪时实例化，卡片就绪后销毁
    Loader {
        anchors.fill: parent
        asynchronous: true
        active: slot.placeholder && slot.loading
        sourceComponent: CardSkeleton {
            anchors.fill: parent
        }
    }

    // 数据逐项绑到卡片根（CardBase 的属性）上；模板实例化之前 instance 为空，Binding 空转
    Binding { target: slot.instance; property: "name"; value: slot.card ? String(slot.card.name || '') : '' }
    Binding { target: slot.instance; property: "artist"; value: slot.card ? String(slot.card.artist || '') : '' }
    Binding { target: slot.instance; property: "album"; value: slot.card ? String(slot.card.album || '') : '' }
    Binding { target: slot.instance; property: "coverUrl"; value: slot.card ? slot.card.coverUrl : '' }
    Binding { target: slot.instance; property: "duration"; value: slot.card ? Number(slot.card.duration) || 0 : 0 }
    Binding { target: slot.instance; property: "progress"; value: slot.card ? Number(slot.card.progress) || 0 : 0 }
    Binding { target: slot.instance; property: "playedText"; value: slot.card ? String(slot.card.playedText || '') : '' }
    Binding { target: slot.instance; property: "remainText"; value: slot.card ? String(slot.card.remainText || '') : '' }
    Binding { target: slot.instance; property: "dateText"; value: slot.card ? String(slot.card.dateText || '') : '' }
    Binding { target: slot.instance; property: "qrUrl"; value: slot.qrUrl || (slot.card ? String(slot.card.qrUrl || '') : '') }
    Binding { target: slot.instance; property: "thumbnail"; value: slot.thumbnail }
    Binding { target: slot.instance; property: "textureScale"; value: slot.textureScale }

    /** 还没落定的图片数量（封面、模糊背景源等）。导出前等它归零 */
    function pendingImages(): int {
        return slot.instance ? loadingImages(slot.instance) : 0
    }

    /**
     * Loader.item 在静态类型里是 QObject，直接绑给 Item 会触发 [incompatible-type]。
     * asItem 只做一次类型收窄——传进去什么就返回什么，不改取值也不改绑定的触发时机。
     */
    function asItem(node: Item): Item {
        return node
    }

    /**
     * 这张图还在「没落定」的状态吗？Loading 之外还算上 Null+已有 source：
     * source 赋好但事件循环还没轮到取图的那一拍，status 仍停在 Null，只认 Loading 会漏等，
     * 导出图于是缺封面。
     *
     * 不能反过来写成「既不是 Ready 也不是 Error」的取反：source 为空的图永远停在
     * Null（CardCover 实例化后的初始态就是这样），取反会让它恒被判成在途，settleStage
     * 每次导出都白等满 6 秒——用户直接看得到卡顿。
     */
    function imagePending(node: Image): bool {
        return node.status === Image.Loading || (node.status === Image.Null && node.source.toString().length > 0)
    }

    function loadingImages(node: Item): int {
        var count = node instanceof Image && slot.imagePending(node) ? 1 : 0
        for (var i = 0; i < node.children.length; i += 1)
            count += loadingImages(node.children[i])
        return count
    }
}
