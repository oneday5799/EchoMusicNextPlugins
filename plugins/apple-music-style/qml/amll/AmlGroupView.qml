pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import EchoMusic.Theme

// AMLL 歌词组视图（对应 dom/lyric-group.ts + lyric-line.ts 的变换接线）。
// 消费 base 的 LyricLineGroupCore 指令：每帧 commitFrame() 把纵向弹簧位置、
// 行缩放弹簧位置落到 item 上；离散目标（组透明度/模糊/高亮量）在 revision
// 变化时更新，由 Behavior 按 AMLL 的过渡时长动画（wrapper opacity 0.4s、
// filter blur 0.4s、亮层点亮 0.3s / 熄灭 0.45s ease-out）。
// 几何 = AMLL wrapper padding（0.4em 1em）+ 主行 + 副行（翻译/音译，
// 间距 0.3em，行高 1.5×副字号，透明度 sublineOpacity）。
// 测量结果经 core.setGroupMeasured 上报（与 AMLL DOM 的 ResizeObserver 等价）。
Item {
    id: group

    required property int index
    // 外层 AmlLyricView（property var 避免循环类型引用）
    property var view
    readonly property var flow: view.flow
    // 组核心状态（LyricLineGroupCore；组数组只在重建时整体替换，此绑定
    // 在 delegate 创建时求值一次即可）
    readonly property var groupCore: view.core && view.core.currentLyricGroups.length > index ? view.core.currentLyricGroups[index] : null
    readonly property real em: flow.fontSize

    // ---- 尺寸（自然内容高度，上报给布局计算器）----
    readonly property real mainHeight: mainView.textHeight
    // 首次入屏标记（粘滞，commitFrame 命令式写入）：false = 行从未显示过，
    // 只塑形不栅格化（见 AmlLineView.measureOnly）；首次入屏起置真并保持。
    // 之后视口外的行不再交还墨：剔除只走 culledNow 纯数据标记（见 commitFrame
    // 的视口剔除注）。无法提前烘焙：宿主只栅格化可见的行（GlyphRun.cpp:995），
    // 视口外的行没有不出画又能烘焙的状态
    property bool revealed: false
    readonly property string secondaryText: [flow.wantRomanization ? modelRomanization : "", flow.wantTranslation ? modelTranslation : ""].filter(value => value.length > 0).join("\n")
    readonly property bool secondaryVisible: secondaryText.length > 0
    readonly property real naturalHeight: em * 0.8 + mainHeight + (secondaryVisible ? flow.secondaryGap + secondaryView.implicitHeight : 0)
    // GPU 渲染器入口：主文本行视图（renderFrame 遍历组时取行数据/位置）
    readonly property alias gpuLine: mainView
    width: view.width
    height: naturalHeight
    // 创建即不可见，首个 commitFrame 落盘后才按视口结果显示。可见性只由
    // commitFrame 命令式单向打开（见下面的视口剔除注），但初值必须是 false：
    // 组一出生就可见的话，行视图会在创建期做完整的字形栅格化——切歌时全部行
    // 同时烘焙，是主线程卡死数秒的直接原因（视口外的行根本用不到）。初值写在
    // 子对象之前，保证子项创建时祖先已不可见
    visible: false

    // 副文本取自核心行数据（LyricLineData.translation/romanization）
    readonly property string modelRomanization: groupCore ? String(groupCore.mainLine.line.romanization ?? "") : ""
    readonly property string modelTranslation: groupCore ? String(groupCore.mainLine.line.translation ?? "") : ""

    // ---- 离散视觉目标（commitFrame 按revision 变化写入，Behavior 动画）----
    property real opacityTarget: 0
    property real blurTarget: 0
    property real highlightTarget: 0
    property int highlightDuration: 450
    // 首个 revision 落盘前为 false：重建出生的组直接落在目标态（演唱中的行
    // 一出现就是已播放色），不从初值 0 过渡
    property bool settled: false

    opacity: opacityTarget
    Behavior on opacity {
        enabled: group.settled
        // AMLL wrapper CSS transition opacity 0.4s
        NumberAnimation {
            duration: 400
            easing.type: Easing.OutQuad
        }
    }
    // 应用值 = AMLL :hover 门控（lyric-player.module.css:304 悬停容器 →
    // filter unset）：悬停歌词视口时归零，Behavior 0.4s 双向过渡恢复
    property real blur: view.hoverBlurOff ? 0 : blurTarget
    Behavior on blur {
        enabled: group.settled
        // AMLL wrapper CSS transition filter 0.4s
        NumberAnimation {
            duration: 400
            easing.type: Easing.OutQuad
        }
    }
    property real highlight: highlightTarget
    Behavior on highlight {
        enabled: group.settled
        // AMLL 亮度层：点亮 300ms / 熄灭 450ms ease-out（写入目标前先设时长）
        NumberAnimation {
            duration: group.highlightDuration
            easing.type: Easing.OutQuad
        }
    }

    // 远行模糊走组级 layer.effect，等价 AMLL 对整个行包装盒（含副行）施加
    // CSS filter blur 的语义。不走 GlyphPose.blur：宿主 pose quad = inkBounds
    // ± (blur×3+2)（GlyphRun.cpp:2247），烘焙支撑更宽，mask 尾部被 quad 几何
    // 硬切成贯穿行宽的直边亮带（2026-11-15 实测）。
    // 核与 GPU 路径同口径：可分离高斯（shaders/blur.frag 两遍），σ = AMLL
    // 渲染端钳制 min(5, blur) 逻辑 px（lyric-group.ts:184）——与 glyph.frag
    // 一致，GPU 接管前后观感不跳变。旧 MultiEffect（×2.5 增益）的溶解形状
    // 与高斯不同，切歌时先原生后 GPU 会看到模糊强度突变。
    // 不外扩 layer.sourceRect：Qt 把源矩形整体映射回 item 矩形，外扩就是各向
    // 异性缩放——45px 高的行外扩 15px 竖向只剩 0.6 倍，字被压扁。2026-11-12 在
    // AmlLineView 上记过同一条教训，这次是拖窗与大幅跳转后整行矮胖的根因（跳转
    // 时一批组同时重烘焙 + 模糊过渡翻 layer，源矩形重算、FBO 重建，旧纹理按新
    // 矩形映射即现形）。模糊尾部改由组自身的 em 内缩吸收：inner 已让出左右各
    // 1em、上下各 0.4em，σ≤5 的 3σ 尾量落在盒内
    readonly property real blurSigma: Math.min(5, Math.max(0, group.blur))
    layer.enabled: group.blur > 0.02
    layer.smooth: true
    layer.effect: ShaderEffect {
        property var source
        readonly property vector2d direction: Qt.vector2d(1, 0)
        readonly property vector2d logicalSize: Qt.vector2d(width, height)
        readonly property real sigma: group.blurSigma
        fragmentShader: Qt.resolvedUrl("../../shaders/blur.frag.qsb")
        layer.enabled: true
        layer.smooth: true
        layer.effect: ShaderEffect {
            property var source
            readonly property vector2d direction: Qt.vector2d(0, 1)
            readonly property vector2d logicalSize: Qt.vector2d(width, height)
            readonly property real sigma: group.blurSigma
            fragmentShader: Qt.resolvedUrl("../../shaders/blur.frag.qsb")
        }
    }
    Rectangle {
        anchors.fill: parent
        radius: group.em * 0.25
        opacity: group.edgeFade
        // 悬停提示底色。不取 tap.pressed 分支：DragThreshold 策略的 TapHandler
        // 经 passive grab 会让 pressed 长时间为真（2026-11-15 实测所有组同时
        // 显示 3% 底色面板、出现明显边界），且按压反馈本就难以察觉
        color: Theme.withAlpha(flow.textColor, hover.hovered ? 0.07 : 0)
    }
    Item {
        id: inner
        x: group.em
        y: group.em * 0.4
        // 视口边缘渐隐（commitFrame 逐帧落盘）：触及视口边界前先降为 0，
        // 消除 clip 硬切分界线
        opacity: group.edgeFade
        width: group.width - group.em * 2
        height: group.naturalHeight - group.em * 0.8
        // 行缩放弹簧（非活动行播放中 97%，AMLL .lyricLine transform 语义），
        // 每帧由 commitFrame 写入（声明式绑定会被首帧命令式写断开，不在此声明）
        transformOrigin: Item.Left
        AmlLineView {
            id: mainView
            // 随组剔除（纯数据标记，不用 visible，见 AmlLineView.culled 注与
            // commitFrame 的视口剔除注）
            culled: group.culledNow
            // 从未入屏的行只塑形不栅格化（惰性烘焙，见 AmlLineView.measureOnly）：
            // 组首次滚入视口那一刻才翻回完整烘焙，入屏当帧出字
            measureOnly: !group.revealed
            x: 0
            y: 0
            width: inner.width * flow.lineWidthAspect
            height: implicitHeight
            text: groupCore ? String(groupCore.mainLine.line.text ?? "") : ""
            words: groupCore && groupCore.mainLine.line.words ? groupCore.mainLine.line.words.map(word => ({
                        "text": String(word.word ?? word.text ?? ""),
                        "t0": Number(word.startTime) || 0,
                        "t1": Number(word.endTime) || 0
                    })) : []
            timeMs: group.sweepTime
            // 常走媒体时钟：强调包络与上浮倒放（不随行失活/暂停遮罩冻结）
            animTimeMs: flow.mediaTime - flow.offsetMs
            disabledAt: group.disabledAt
            enabledAt: group.enabledAt
            // isEnabled 是核心 JS 对象的无通知属性，绑定不随它重估——新鲜度
            // 靠 highlight 的 Behavior 逐帧动画触发重评时顺带读到新值
            //（isEnabled 翻转必伴随 revision → highlightTarget 变化）
            current: group.groupCore ? group.groupCore.mainLine.isEnabled || group.highlight > 0.001 : false
            highlightAmount: group.highlight
            lineSmooth: lineLayerSmooth
            // GPU 开关下放：flow.gpuActive = lyricView.gpuEnabled（能力检查 +
            // 失败锁存已在源头完成），行内再叠加 __sweepCapable 定夺
            gpuActive: flow.gpuActive
            nonDynamicLyric: view.core ? view.core.isNonDynamic : false
            font: flow.baseFont
            playedColor: flow.textColor
            unplayedColor: flow.unplayedColor
            backdropColor: flow.backdropColor
            fadeWidth: flow.wordFade
            animateWords: flow.scaleEnabled && flow.motion
        }
        Label {
            id: secondaryView
            y: group.mainHeight + flow.secondaryGap
            width: parent.width
            visible: group.secondaryVisible
            text: group.secondaryText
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
    TapHandler {
        id: tap
        enabled: flow.scrollable && group.opacityTarget > 0 && !group.culledNow
        acceptedButtons: Qt.LeftButton
        gesturePolicy: TapHandler.DragThreshold
        onTapped: flow.seekToGroup(group.index)
    }
    Accessible.role: flow.scrollable ? Accessible.Button : Accessible.StaticText
    Accessible.name: groupCore ? String(groupCore.mainLine.line.text ?? "") : ""
    // 剔除的组不再进无障碍树：以前靠 visible=false 天然退出，现在显式声明
    Accessible.ignored: group.culledNow
    Accessible.onPressAction: if (tap.enabled)
        flow.seekToGroup(group.index)

    onNaturalHeightChanged: reportMeasure()
    onWidthChanged: reportMeasure()
    Component.onCompleted: reportMeasure()
    function reportMeasure(): void {
        // 与 AMLL DOM 的 ResizeObserver 等价：测得自然高度即上报
        if (view.core && view.core.currentLyricGroups.length > index && naturalHeight > 0)
            view.core.setGroupMeasured(index, width, naturalHeight)
    }
    // 每帧提交：读弹簧当前值 + revision 变化检测（由 AmlLyricView 的帧循环驱动）
    function commitFrame(): void {
        const g = group.groupCore;
        if (!g)
            return;
        // 纵向位置与行缩放：弹簧当前值逐帧落盘。
        // 行层采样滤波随运动状态切换（AmlLineView layer.smooth 注释）：帧间
        // 位移 >0.05 逻辑 px 即回双线性（亚像素滑移平滑），连续 12 帧（~200ms）
        // 且窗口总位移 <0.3 逻辑 px 才回最近邻（静态锐利）。换行弹簧欠阻尼
        // 振荡 ~1-2s，恒 nearest 会使当前行 1 设备像素步进、与直绘邻行的
        // 亚像素平滑形成相对抖动（2026-11-15 实测），恒 bilinear 则静态发糊
        const ny = g.posY.getCurrentPosition();
        const dy = Math.abs(ny - lineLayerLastY);
        if (dy > 0.05) {
            lineLayerLastY = ny;
            lineStillFrames = 0;
            lineStillMin = ny;
            lineStillMax = ny;
            lineLayerSmooth = true;
        } else {
            lineStillFrames++;
            lineLayerLastY = ny;
            if (ny < lineStillMin)
                lineStillMin = ny;
            if (ny > lineStillMax)
                lineStillMax = ny;
            // 静置期重基线：min/max 只增不减，一次 ~0.65px 的排版重定位事件
            // （静置中队列目标到点重解算，逐帧 dy ≤0.05 不触发移动分支）会把
            // 窗口永久撑大，最近邻从此不再接合——当前行整行卡死双线性、恒发糊
            // （2026-11-16 实测 win=0.654、still=436 帧不接合）。每 30 帧重置
            // 窗口：只度量近 ~0.5s 位移——慢滑行（≥0.01px/帧）仍超窗保持双线
            // 性，微蠕动（~0.002px/帧，11s 才走 1 设备像素）正常接合
            if (lineStillFrames % 30 === 0) {
                lineStillMin = ny;
                lineStillMax = ny;
            }
            if (lineLayerSmooth && lineStillFrames > 12 && lineStillMax - lineStillMin < 0.3)
                lineLayerSmooth = false;
        }
        group.y = ny;
        inner.scale = g.mainLine.scaleSpring.getCurrentPosition() / 100;
        // 视口边缘渐隐：上侧以组顶缘为锚（最先被视口裁掉的部分），下侧以
        // 底缘对称——顶/底缘进入边缘带（edgeBand）时整体线性降至 0，触及
        // 视口边界前已完全隐藏，clip 硬切分界线不再出现
        const vh = view.height;
        const band = view.edgeBand;
        edgeFade = band > 0 ? Math.min(1,
            Math.max(0, group.y / band),
            Math.max(0, (vh - group.y - group.height) / band)) : 1;
        // 离散目标：revision 变化时应用
        if (g.revision !== lastRevision) {
            lastRevision = g.revision;
            group.opacityTarget = g.opacity;
            group.blurTarget = g.blur;
            const newHighlight = g.isActive ? 1 : 0;
            group.highlightDuration = newHighlight > group.highlightTarget ? 300 : 450;
            group.highlightTarget = newHighlight;
            group.settled = true;
        }
        // 扫掠时间：启用且播放中跟随媒体时间；暂停/停用冻结在当前值
        //（AMLL WAAPI 动画随媒体时钟推进、暂停即冻结；disable 后冻结边沿
        // 配合高亮量衰减回到 SOLID 静息态）。重新启用（revision 变化）时
        // 重锚到当前媒体时间
        const ml = g.mainLine;
        if (ml.revision !== lastLineRevision) {
            lastLineRevision = ml.revision;
            // 行重建：等待下一次启用沿再起跑字符动画（AMLL 重建后同样
            // 处于未启用态，enable 时才 setCurrentTime 起跑）
            enabledAt = -1;
            if (ml.isEnabled)
                sweepTime = flow.mediaTime - flow.offsetMs;
        }
        if (ml.isEnabled && flow.playing)
            sweepTime = flow.mediaTime - flow.offsetMs;
        // 启用沿捕获：强调包络仅在行启用后起跑（未启用的 upcoming 行不浮起）。
        // 失活不清除——失活后包络继续自然播完（AMLL disable 不动辉光动画）
        if (ml.isEnabled && enabledAt < 0)
            enabledAt = flow.mediaTime - flow.offsetMs;
        // 行失活捕获：冻结的 sweepTime 即失活媒体时刻，供 AmlLineView 倒放
        // 持久上浮（AMLL disable 的 float playbackRate=-1 语义）。建给已失活
        // 行的 delegate（sweepTime 尚未锚定）以 10s 前兜底——倒放视为已走完
        if (ml.isEnabled) {
            disabledAt = -1;
        } else if (disabledAt < 0) {
            disabledAt = sweepTime >= 0 ? sweepTime : flow.mediaTime - flow.offsetMs - 10000;
        }
        // 视口剔除：可见性只单向打开，绝不翻回 false。宿主对隐藏的 GlyphRun 在
        // itemChange 里同步 releaseResources()，重新显示即 rebuildForEnvironment()
        // 全量重栅格化（GlyphRun.cpp:2509）——逐帧来回翻就是每滚一轮视口一场重
        // 烘焙风暴（真机 2026-12-20 快滚一轮：commit 峰值 232ms、单帧 gap 1.17s、
        // 超 33ms 帧 0.62/样本）。不画由下面的 culledNow（纯数据标记）表达，
        // 淡出由 inner 的 opacity: group.edgeFade 表达，都不需要真的隐藏 Item。
        // 代价是入过屏的行不再交还字形纹理，单首歌内单调增长（切歌重建时释放）。
        const inView = (group.opacityTarget > 0.005 || group.opacity > 0.005) && edgeFade > 0.005;
        group.culledNow = !inView;
        if (inView && !group.visible)
            group.visible = true;
        // 首次入屏之后才解除塑形形态，宿主此时才做完整烘焙。顺序不能反：先解除
        // 的话，行还在剔除态（poses 为空），宿主仍不栅格化（GlyphRun.cpp:995），
        // 白做一次全量构建。
        // 每行首次烘焙实测 14–98ms，一次性放行视口内全部行就是切歌那 113–297ms
        // 的单帧独占，故只为「当帧真的需要原生墨」的行付这笔钱
        if (inView && !group.revealed && group.needsNativeInk())
            group.revealed = true;
    }
    // 剔除标记（纯数据）：见 commitFrame 的视口剔除注
    property bool culledNow: true
    property real bakeWaitSince: 0
    property bool wasGpuDrawn: false
    // 这一行现在需不需要原生字形墨。
    // 非纯函数：会推进 wasGpuDrawn / bakeWaitSince 并扣减视图侧的每帧烘焙预算，
    // 因此每帧至多调用一次、禁止移入绑定（多调一次就会凭空吃掉 bakePerFrame
    // 名额，或把宽限期重置成当帧使该行永不烘焙 → 空行）。唯一入口是
    // AmlLyricView.commitFrame 里 inView && !group.revealed 的短路调用。
    function needsNativeInk(): bool {
        const g = group.groupCore;
        if (!g)
            return false;
        // 正在唱的行必须当帧出字，不等 GPU
        if (g.mainLine.isEnabled)
            return true;
        // GPU 通路不在场（软件渲染 / 失败锁存 / 未启用），或这一行 GPU 永远不会
        // 接管（无逐词时序 → AmlLineView.__sweepCapable 假 → 从不借租约）：
        // 照常烘焙，按帧限流。后者若去等宽限期就是每行入屏先空 700ms
        if (!view.gpuLive || !mainView.hasWordTiming)
            return view.takeBakeSlot();
        if (mainView.gpuDrawn) {
            group.wasGpuDrawn = true;
            group.bakeWaitSince = 0;
            return false;
        }
        // GPU 把这行交还原生了：不立刻补墨就是整行空白
        if (group.wasGpuDrawn) {
            group.wasGpuDrawn = false;
            return true;
        }
        // 滚动期间 GPU 租约冻结，新入屏的行不能等待接管。
        if (view.core && view.core.scrollEngine.isInteracting)
            return view.takeBakeSlot();
        // 还没被 GPU 覆盖：先给宽限期，超时后按每帧一行的预算补齐
        if (group.bakeWaitSince <= 0) {
            group.bakeWaitSince = Date.now();
            return false;
        }
        if (Date.now() - group.bakeWaitSince < view.bakeGraceMs)
            return false;
        return view.takeBakeSlot();
    }
    // 视口边缘渐隐系数（0-1）；由 commitFrame 逐帧落盘
    property real edgeFade: 1
    property real sweepTime: -1
    // 行层采样滤波状态（commitFrame 逐帧驱动 mainView.lineSmooth，见
    // AmlLineView layer.smooth 注释）
    property bool lineLayerSmooth: false
    property real lineLayerLastY: 0
    property int lineStillFrames: 0
    property real lineStillMin: 0
    property real lineStillMax: 0
    // 行失活媒体时刻（<0 = 在唱）；由 commitFrame 沿检测捕获
    property real disabledAt: -1
    // 行首次启用媒体时刻（<0 = 尚未启用）；重建后复位，等待启用沿
    property real enabledAt: -1
    property int lastRevision: -1
    property int lastLineRevision: -1
}
