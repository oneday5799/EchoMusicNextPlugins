pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import EchoMusic.PluginSdk
import EchoMusic.Theme

// AMLL 歌词渲染视图（对应 dom/lyric-player.ts 的渲染端）。
// 帧循环：FrameAnimation 每帧以 frameTime×1000（秒→毫秒）推进编排核心
// LyricPlayerCore（滚动引擎 tick/间奏演出/行弹簧），随后逐组提交视觉状态。
// 输入：滚轮与触摸/拖拽喂入 ScrollInteractionEngine（意图阈值 10px、惯性
// 0.95^(dt/16.67)、滚轮 150ms 空闲、自动回归 500ms 均在引擎内闭环，无需
// QML 计时器）。
// 布局：无 ListView——与 AMLL 相同的绝对定位 + 视口剔除，组视图 y 由
// posY 弹簧逐帧落盘，测量结果反向上报布局计算器。
// 未同步歌词（scrollable === false）：静态列全亮 SOLID 展示，无排版/滚动
// /交互（旧实现的未同步行为即全亮静态列）。
Item {
    id: lyricView

    property var flow
    // 插件上下文（LyricFlow 注入，GPU 渲染器取 plugin.graphics）
    property EchoPluginContext plugin: null
    // 编排核心（LyricPlayerCore，由 LyricFlow 创建赋值；纯 JS 对象，
    // 属性变化无通知——组内一律命令式读取）
    property var core: null
    // 组数量（onGroupsChanged 钩子同步；Repeater 以此重建 delegate）
    property int groupCount: 0
    // ---- 重建后的入场落位 ----
    // 行视图在 notifyGroupsChanged 内同步创建并上报测量，正常当场齐备、
    // 直接落位（core.settleEntrance）。测量未齐备时先扣住整页不提交视觉
    //（各组保持创建期的不可见），齐备或超时后一次性落位——否则整页行从
    // 初始位置（视口下方两倍高度）弹簧飞入，主线程一忙就只在底部露出两行
    // entrancePending：等待测量齐备；entranceDeadline：强制落位的截止墙钟
    // revealStarted > 0：落位时刻，首个 commitFrame 结束后打一条耗时日志
    property bool entrancePending: false
    property real entranceDeadline: 0
    property real revealStarted: 0
    // 等待测量齐备的上限（毫秒）：行高通常同步可得，超时只兜底异步晚到
    readonly property int entranceWaitMs: 250

    // ---- 原生字形烘焙只为「看得见的墨」付钱 ----
    // 每行首次完整栅格化实测 14–98ms，落位首帧一次性放行视口内 5–10 行就是
    // 113–297ms 的主线程独占（切歌与大幅跳转掉帧的大头）。而 GPU 通路实测
    // 137–408ms 内接管这些行，接管后原生墨根本不显示——那笔烘焙是白付的。
    // 于是：正在唱的行当帧必烘；GPU 在画的行不烘；GPU 没覆盖到的按宽限 +
    // 每帧一行的预算补齐，软件渲染 / GPU 失败 / 交还原生都走补齐，不留空白。
    readonly property int bakeGraceMs: 700
    readonly property int bakePerFrame: 1
    property int bakeBudget: 0
    function takeBakeSlot(): bool {
        if (bakeBudget <= 0)
            return false;
        bakeBudget--;
        return true;
    }

    // ---- GPU 主文本渲染（宿主 0.1.7 图形栈）----
    // 失败锁存（spectrum-visualizer Layer.qml 同模式）：任何 GPU 侧失败
    // （能力不可用/资源创建失败/租约错误/提交被拒）即整体卸载渲染器回
    // QML 切片路径——两路互斥，绝不双画。软件渲染宿主 capabilities.state
    // 恒 unavailable，直接走 QML 路径
    property bool gpuFailed: false
    readonly property bool gpuEnabled: !gpuFailed && flow && flow.scrollable && plugin
            && plugin.graphics && plugin.graphics.capabilities
            && plugin.graphics.capabilities.state !== "unavailable"
    // GPU 通路当下真的在画吗：加载器已实例化且能力可用。行视图据此决定要不要
    // 再付一次原生字形烘焙（见 AmlGroupView 的 revealed 条件）
    readonly property bool gpuLive: gpuRenderer.active && gpuEnabled
    function gpuFail(reason: string): void {
        if (!gpuFailed) {
            gpuFailed = true;
            console.warn('[apple-music-style] GPU path disabled:', reason);
        }
    }
    // 接管自检的记账（AmlGpuRenderer 经 view 引用读写）。渲染器随切歌重建，
    // 次数须在视图上跨实例计：回读是实打实的 GPU 回传，皮肤页面生命周期内
    // 只做有限几次；连续失败达到上限才锁存回退（自检通过即清零）
    property int gpuSelfChecks: 0
    property int gpuSelfCheckFailures: 0
    // 渲染器遍历入口（Repeater.itemAt 的转发，避免跨文件 id 引用）
    function groupAt(index: int): var {
        return groupsRepeater.itemAt(index);
    }

    clip: true
    readonly property bool interactive: flow.scrollable && core !== null && flow.live

    WheelHandler {
        id: wheelHandler
        enabled: lyricView.interactive
        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
        onWheel: event => {
            const c = lyricView.core;
            if (!c) {
                event.accepted = false;
                return;
            }
            // QML → AMLL 语义换算：向下滚动为正增量（AMLL DOM deltaY 方向）。
            // pixelDelta 直接为像素；angleDelta 每格 ±120，按 AMLL 行模式
            // 每格 ±3 行 ×50px 换算为 ±150px
            const pd = event.pixelDelta;
            if (pd && pd.y !== 0)
                c.scrollEngine.wheel(-pd.y, true);
            else if (event.angleDelta.y !== 0)
                c.scrollEngine.wheel(-event.angleDelta.y / 120 * 150, true);
            event.accepted = true;
        }
    }
    DragHandler {
        id: dragHandler
        enabled: lyricView.interactive
        onActiveChanged: {
            const c = lyricView.core;
            if (!c)
                return;
            const p = dragHandler.centroid.position;
            if (dragHandler.active)
                c.scrollEngine.beginTouch(p.x, p.y, Date.now());
            else
                c.scrollEngine.endTouch(Date.now());
        }
        onTranslationChanged: {
            const c = lyricView.core;
            if (!c || !dragHandler.active)
                return;
            const p = dragHandler.centroid.position;
            c.scrollEngine.moveTouch(p.x, p.y, Date.now());
        }
        onCanceled: {
            const c = lyricView.core;
            if (c)
                c.scrollEngine.cancelTouch();
        }
    }
    // AMLL :hover 语义（lyric-player.module.css:304）：鼠标悬停播放器容器
    // 时所有行 filter: unset !important——悬停歌词区期间暂时禁用远行模糊
    // 便于阅读，离开后经组级 blur Behavior 0.4s ease 平滑恢复（CSS wrapper
    // transition filter 0.4s 双向同值）。不门控 interactive：悬停与滚动输入
    // 无关，未同步静态列本就无模糊
    HoverHandler {
        id: viewHover
    }
    readonly property bool hoverBlurOff: viewHover.hovered
    // 视口上下缘淡出：消除歌词移出顶部/进入底部时被 clip 硬切的水平分界
    // 线。不用 MultiEffect.mask 整层遮罩——遮罩源 Item 必须可见且在视口内
    // 才能渲染出纹理内容（visible:false / opacity:0 / 摆出视口外经代理渲
    // 染均为全 0 alpha，整列歌词被遮没；可见时又把白色渐变自绘进场景，
    // 2026-11-15 五轮实测无解），改为逐组透明度淡出：组上/下缘进入边缘
    // 渐隐带（edgeBand，≈1 行行距）时整体线性降至 0，触及视口边界前已完
    // 全隐藏。作用于 item 透明度而非 glyph pose ρ（行链 ρ 不变，扫掠带亮
    // 度不泄漏），间奏点与未同步列同规则淡出。
    // 边缘渐隐带高度：视口的 10%（≈1 行行距），上下对称
    readonly property real edgeBand: height * 0.1
    // 组视图宿主（非滚动歌词时整体隐藏）
    Item {
        id: groupsHost
        visible: flow.scrollable
        width: parent.width
        height: parent.height
        Repeater {
            id: groupsRepeater
            model: lyricView.groupCount
            // 注意：delegate 内不得重复声明 required property int index——
            // AmlGroupView 根对象已声明，重复声明会使 Repeater 的模型角色
            // 注入失效（Required property index was not initialized）
            delegate: AmlGroupView {
                view: lyricView
            }
        }
    }
    // 间奏点
    AmlInterludeDots {
        id: dotsView
        view: lyricView
    }
    // 未同步歌词：静态列（全亮 SOLID），首行主文本中心对齐 focusPosition
    Column {
        id: staticColumn
        visible: !flow.scrollable && flow.live
        x: 0
        y: Math.max(0, lyricView.height * flow.focusPosition - flow.fontSize * 0.6)
        width: parent.width
        Repeater {
            // 数据源是 LyricFlow 重建时取出的行快照（flow.staticLines），不直接
            // 绑宿主歌词模型：宿主一次歌词激活会连续重置模型两三次，且首次
            // 重置时 lyricsInfo.scrollable 还是上一首的值——直接绑模型会把
            // 已同步歌词的全部行当静态行建一遍再销毁
            model: flow.staticLines.length
            delegate: Item {
                id: staticRow

                required property int index
                // 快照整体替换时同一 delegate 会被复用，按下标重新取行；
                // 越界（模型收缩的过渡帧）回落空对象，不让绑定抛 TypeError
                readonly property var row: flow.staticLines[index] ?? {}
                readonly property string lineText: String(row.lineText ?? "")
                readonly property string translation: String(row.translation ?? "")
                readonly property string romanization: String(row.romanization ?? "")
                readonly property bool filtered: row.filtered === true
                readonly property real em: flow.fontSize
                readonly property string secondaryText: [flow.wantRomanization ? romanization : "", flow.wantTranslation ? translation : ""].filter(value => value.length > 0).join("\n")
                readonly property real naturalHeight: filtered ? 0 : em * 0.8 + mainView.textHeight + (secondaryText.length > 0 ? flow.secondaryGap + secondaryView.implicitHeight : 0)
                width: staticColumn.width
                height: naturalHeight
                visible: !filtered
                // 视口边缘渐隐（同组视图规则）：未同步长列表底部溢出同样
                // 会被 clip 硬切，按行视口位置线性降透明
                opacity: {
                    const band = lyricView.edgeBand
                    const yv = staticColumn.y + staticRow.y
                    return band > 0 ? Math.min(1, Math.max(0, yv / band), Math.max(0, (lyricView.height - yv - naturalHeight) / band)) : 1
                }
                Rectangle {
                    anchors.fill: parent
                    radius: staticRow.em * 0.25
                    color: Theme.withAlpha(flow.textColor, hover.hovered ? 0.07 : 0)
                }
                Item {
                    x: staticRow.em
                    y: staticRow.em * 0.4
                    width: parent.width - staticRow.em * 2
                    height: staticRow.naturalHeight - staticRow.em * 0.8
                    AmlLineView {
                        id: mainView
                        // 静态列不做视口惰性栅格化：行不滚动，创建即出字
                        measureOnly: false
                        width: parent.width * flow.lineWidthAspect
                        height: implicitHeight
                        text: staticRow.lineText
                        // 静态全亮：无逐词时序（flat 路径）+ 高亮量 1 → 播放色全 alpha
                        words: []
                        timeMs: -1
                        current: false
                        highlightAmount: 1
                        nonDynamicLyric: false
                        font: flow.baseFont
                        playedColor: flow.textColor
                        unplayedColor: flow.unplayedColor
                        fadeWidth: flow.wordFade
                    }
                    Label {
                        id: secondaryView
                        y: mainView.textHeight + flow.secondaryGap
                        width: parent.width
                        visible: staticRow.secondaryText.length > 0
                        text: staticRow.secondaryText
                        textFormat: Text.PlainText
                        wrapMode: Text.Wrap
                        lineHeightMode: Text.FixedHeight
                        lineHeight: flow.secondaryFontSize * 1.5
                        font: flow.secondaryFont
                        color: flow.textColor
                        opacity: flow.sublineOpacity
                    }
                }
                HoverHandler {
                    id: hover
                }
            }
        }
    }
    // GPU 主文本渲染器（声明序在组视图/间奏点/静态列之上）。逐字形借租约
    // ink 页、逐像素带遮罩；失败即锁存卸载回 QML 路径
    Loader {
        id: gpuRenderer
        anchors.fill: parent
        // active 不得直接绑定 gpuEnabled：gpuEnabled 读宿主
        // plugin.graphics.capabilities（NOTIFY changed），而 Loader 会在该绑定
        // 的写回窗口内同步创建/销毁渲染器，AmlGpuRenderer.setup() 的 create*
        // 又让宿主发 changed——依赖守卫在窗口内重入即报 Binding loop（切歌
        // 歌词到位一次 6 条）。宿主把皮肤的任何 QML 警告判为加载失败并下线
        //（AppearanceHost），故翻转一律推迟到窗口之外，同一轮内合并为一次
        active: false
        Connections {
            target: lyricView

            function onGpuEnabledChanged(): void {
                gpuSync.restart();
            }
        }
        Timer {
            id: gpuSync
            interval: 0
            onTriggered: gpuRenderer.active = lyricView.gpuEnabled
        }
        // 首次装载仍在组件完成时同步进行（此时不在任何绑定写回窗口内）
        Component.onCompleted: gpuRenderer.active = lyricView.gpuEnabled
        sourceComponent: AmlGpuRenderer {
            plugin: lyricView.plugin
            view: lyricView
            flow: lyricView.flow
            onFailureChanged: if (failure)
                lyricView.gpuFail(failure)
        }
    }
    // 帧循环：推进核心并提交视觉。运行条件 = 页面活跃 + 已同步歌词
    //（静态路径无需帧循环）+ 不在拖窗（见 LyricFlow.resizing：宿主每个
    // WM_SIZE 都强制一次同步重绘，逐帧的 pose/弹簧落盘会让歌词子树在每次
    // 强制重绘里整片重新 sync，真机拖拽实测 100 步/秒、单步 200ms+）
    // 核心内部钳制单帧 delta（MAX_FRAME_DELTA）
    FrameAnimation {
        id: ticker
        running: flow.live && lyricView.core !== null && flow.scrollable && !flow.resizing
        onTriggered: {
            const c = core;
            if (!c)
                return;
            c.update(frameTime * 1000);
            lyricView.commitFrame();
            // GPU 行渲染在弹簧/透明度提交之后进行（读已提交状态）
            if (gpuRenderer.item)
                gpuRenderer.item.renderFrame();
        }
    }
    // onGroupsChanged 钩子入口（LyricFlow 创建核心时接线）。
    // 必须先清零再设值：核心每次重建（setLyricLines）都会整体替换
    // currentLyricGroups 的组对象，而 Repeater 在 model 数值不变时不会重建
    // delegate——切歌时连续两次 rebuild 且行数相同（如 64→64）会让旧
    // delegate 继续持有已被核心弃用的上一代组核心，弹簧/revision 全部冻结，
    // 歌词整页停摆（2026-11-13 实测）。清零强制 Repeater 销毁重建，delegate
    // 重新绑定到新组对象（对齐 AMLL DOM 每次重建全量重建行元素的行为）。
    function notifyGroupsChanged(): void {
        // 行视图即将整体销毁：GPU 渲染器先交还并清屏，其墨源随后自行跟随
        //（在清零 groupCount 之前调——墨源不随行视图同步销毁，见
        // AmlGpuRenderer.holdForRebuild）
        if (gpuRenderer.item)
            gpuRenderer.item.holdForRebuild();
        groupCount = 0;
        groupCount = core ? core.currentLyricGroups.length : 0;
        // 入场落位（见 entrancePending 注）：行视图已在上面同步建齐。未同步
        // 歌词走静态列、没有帧循环，不参与
        entrancePending = false;
        revealStarted = 0;
        if (groupCount === 0 || !flow || !flow.scrollable)
            return;
        if (!core.settleEntrance()) {
            entrancePending = true;
            entranceDeadline = Date.now() + entranceWaitMs;
        } else {
            revealStarted = Date.now();
        }
    }
    // 每帧提交：逐组落盘弹簧/离散目标，间奏点提交快照
    function commitFrame(): void {
        const c = core;
        if (!c)
            return;
        if (entrancePending) {
            // 等待测量齐备（或超时兜底）后一次性落位，等待期间不提交视觉
            if (!c.settleEntrance(Date.now() >= entranceDeadline))
                return;
            entrancePending = false;
            revealStarted = Date.now();
        }
        const started = Date.now();
        lyricView.bakeBudget = lyricView.bakePerFrame;
        for (let i = 0; i < groupsRepeater.count; ++i) {
            const g = groupsRepeater.itemAt(i);
            if (g)
                g.commitFrame();
        }
        dotsView.commitFrame();
        // 落位后的首帧提交含视口内各行的按需字形栅格化，这段就是「切歌到
        // 出字」的真实成本（重建本身的耗时见 LyricFlow.rebuild 的日志）
        if (revealStarted > 0) {
            console.log('[apple-music-style] lyric reveal: groups=' + groupsRepeater.count + ' commit=' + (Date.now() - started) + 'ms wait=' + (started - revealStarted) + 'ms');
            revealStarted = 0;
        }
    }
}
