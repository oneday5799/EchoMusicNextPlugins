pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.PluginSdk
import "base/mask-animator.mjs" as MaskAnimator

// AMLL 风格逐词歌词行（参照 AMLL 完全重构后的渲染层，由 AmllLine.qml 演化）。
// 扫掠时间线对齐 AMLL WebMaskAnimator（base/mask-animator.mjs 纯数据移植）：
// 每词一条钳制关键帧时间线（游标按词序推进、间隙停驻、越界折点），QML 逐帧
// 求值各词带心；软边宽度 = 行盒高度 × fadeWidth（AMLL word.height ×
// wordFadeWidth，无上下钳制，下限 0.0001；实测换行时按检测行数折算单行高）；
// 行程首词 +1.5×fade、末词 +0.5×fade（与 AMLL 关键帧一致）。
// 渲染对照宿主的单层逐像素渐变：pose 颜色整簇均匀，改用 1px 互斥
// 亮度切片（pose.clip 以 run 局部坐标裁剪，右缘外伸 1.5 footprint 压住
// 宿主 clip 软边窗，窗内 = 满覆盖左色 × 递减右色的精确线性插值）铺满
// 软边段；暗墨基底只从带右缘起罩、不进带内 —— 任何叠层都会复利字形
// 抗锯齿边缘（变粗、偏亮），带内每像素至多一次满覆盖字形 + 一次递减形。
// 亮暗色模型源自 AMLL 亮度层（亮 1，随高亮量交叉淡化 300ms 入 / 450ms 出，
// 由 AmlGroupView 的 Behavior 驱动）：未唱样（暗：未唱色 alpha ×（1 + 2×高亮量），
// 当前行 0.15 → 0.45 提亮——AMLL 原式 ×(1+高亮量) 的暗端与平台差 91 级
// 亮度，在慢音节尾字上驻留十几秒读作一条灰带，故系数 2 收窄可见过渡（τ
// smoothstep 压边，2026-11-16 对照宿主同构渲染链确认——宿主主题已唱/未唱
// 墨的亮度差仅 15 级故无此观感）；未唱墨本体同日按观感自 20% 白调暗到
// 15%，非播放行与当前行未唱部分同步变暗）与已唱样（亮：未唱色 lerp 播放
// 色，随高亮量渐入）。
// 全局逐行歌词（isNonDynamic）对齐 AMLL 无遮罩形态：
// 整行全 alpha，0.2/0.85 由组透明度承担。
// 播放中的词上浮 em × 10%（2026-11-16 按观感翻倍；宿主/AMLL 默认 5%）；
// 未逐词的行激活时整行点亮。
// 强调词（时长 ≥1s 且全 CJK 或 2–7 字符）按宿主 LyricLine::pose：
// 逐字交错 rise(.2,.4,.58,1)/fall(.3,0,.58,1) 包络，缩放 1+.1×amount、
// 推移 −em×.03×amount×(字数/2−序)×scale；强调位 = 持久上浮位（clusterLift）
// 叠加 −em×(.05×sin(floatPhase×π) + .025×amount×scale)（floatPhase 带 400ms
// 提前量，AMLL emphasize-word-float composite:add 语义，见下方实现注）；
// 白色辉光 halo（半径 em×strength×.15，透明度 strength×包络×亮色α，高亮量
// 经亮色 alpha 间接进入）；
// 缩放围绕簇盒中心（锚点在基线上，需 (1−scale)×中心距补偿）。
// 不做亮/暗双层叠放：双层在词上浮时错位会露出下层形成重影。
// 活动行经 layer 离屏合成（见 layer.enabled 注释）：Qt 对非分层子树的
// item opacity 逐 draw 相乘，切片「前片外伸 + 本片」叠画在 ρ<1 时底层
// 亮墨以 (1−ρ) 泄漏（带比平台亮 +20~28、亮端窗口 +17 斑，实测 dpr1.25）；
// 抵消用的 pose.opacity=1/ρ 又被宿主 finiteRange(opacity,0,1) 拒收。
// layer 内满 α 合成、ρ 在合成出口只乘一次，切片恢复单层逐像素语义。
// 实测 GlyphRun 自定义节点经 layer 抓取内容完好（旧注释「会丢内容」已过时）。
Item {
    id: line

    property string text: ""
    // [{text, t0, t1}]，原始歌词时间（未含歌词偏移）
    property var words: []
    property real timeMs: -1
    // 常走媒体时钟（随播放推进、暂停冻结，不随行失活冻结）：强调包络与
    // 上浮倒放用它——AMLL 的字符动画独立于遮罩（disable 只暂停 maskAnimator，
    // 字符动画继续自然播完/倒放）
    property real animTimeMs: -1
    // 行失活媒体时刻（sweepTime 时钟；<0 = 行在唱）。失活后持久上浮按
    // AMLL disable 语义以 playbackRate=-1 倒放，按词时长缓慢落回基线
    property real disabledAt: -1
    // 行首次启用的媒体时刻（<0 = 尚未启用）。AMLL 字符动画 enable 时才
    // setCurrentTime 起跑——未启用的 upcoming 行无任何浮起
    property real enabledAt: -1
    property bool current: false
    property real highlightAmount: 1
    // 全局逐行歌词（宿主编排核心 isNonDynamic）：对齐 AMLL 无遮罩形态，
    // 静息/过渡态使用全 alpha 播放色，明暗交给组透明度（0.2/0.85）
    property bool nonDynamicLyric: false
    property font font
    property color playedColor: "#ffffff"
    // 兜底值与配置默认同步（LyricFlow/Skin 均 0.15，fadeWidth 同款惯例）
    property color unplayedColor: Qt.rgba(1, 1, 1, 0.15)
    // 背景均色估计（Skin 复刻宿主模糊封面合成链算出）。扫掠切片是不透明
    // 外观层，颜色须含背景贡献才与半透明未唱字无缝衔接（否则带尾暗端
    // 相对未唱字有 −bg(1−dimA) 的明暗边界）。
    property color backdropColor: "#000000"
    // 0..1，软边宽度系数（AMLL wordFadeWidth，无钳制，下限 0.0001）。
    // 本皮肤默认 0.3：AMLL 默认 0.5 的 0.6 字宽线性软边在慢音节尾字上
    // 形成宽灰带（2026-11-16 实机逐点测量确认渲染=设计=AMLL，属形态
    // 调校），用户确认收窄——调用方未绑定时兜底值与配置默认同步
    property real fadeWidth: 0.3
    // 活动行离屏合成：Qt 对非分层子树的 item opacity 逐 draw 相乘，扫掠带
    // 「前片外伸 + 本片」叠画在 ρ<1 时底层亮墨以 (1−ρ) 泄漏（带比平台亮
    // +20~28、亮端窗口 +17 斑）；抵消用的 pose.opacity=1/ρ 被宿主
    // finiteRange(opacity,0,1) 拒收（整行 poses 丢弃 → 高亮消失，已实测）。
    // layer 让整个字形子树在层内满 α 精确合成（切片窗口恢复线性插值、halo
    // 不再抬亮已唱墨），ρ 在合成出口只乘一次——带与平台同基准。非活动行
    // 不开层：单 pose 绘制无叠画问题，且避免缩放动画时纹理重采样发虚。
    // 实测 GlyphRun 自定义节点经 layer 抓取内容完好（旧结论「会丢内容」
    // 已过时）。注意不可外扩层源矩形垫越界绘制：外扩区域会被缩放映射回
    // item 矩形（行被压扁、右移，2026-11-12 实测），lift/halo 的越界裁剪
    // 由字体行盒的 ascent/descent 余量吸收。
    layer.enabled: current && hasWordTiming
    // 采样滤波随运动状态切换（lineSmooth 由组视图按弹簧运动逐帧驱动）。
    // 层显示四边形落在亚像素设备原点（弹簧 y 分数 + em=30 在 dpr1.25 下
    // x=37.5）时，静止态双线性会把 1:1 纹理按半纹素混合——当前行整体发糊，
    // 悬停禁模糊后与非当前行直绘对比尤其明显（2026-11-15 实测）→ 静止用
    // 最近邻。但 nearest 的运动是 1 设备像素步进：换行后 posY 弹簧欠阻尼
    // 振荡 ~1-2s，步进的当前行与直绘邻行的亚像素平滑形成相对抖动（同日
    // 实测）→ 运动中回双线性。静止判定带 200ms 迟滞 + 12 帧位移窗
    // （<0.3 逻辑 px 才算静止）。宿主 EchoFloatingSurface 对亚像素 origin
    // 的既有结论：「layer.textureSize alone cannot preserve the subpixel
    // origin of Qt's layer display quad」
    property bool lineSmooth: false
    layer.smooth: lineSmooth
    // 纹理必须按设备像素建：Qt 默认按 item 逻辑尺寸建层 FBO，dpr1.25 下
    // 显示时放大 1.25×，即使 nearest 也有周期性像素重复（当前行残余发糊，
    // 2026-11-15 实测）。宿主所有 layer（EchoCover/EchoFloatingSurface）
    // 均显式设置 textureSize 同因。尺寸取 ceil：FBO 比显示矩形最多大 1
    // 纹素，整幅亚纹素拉伸仅在最右/底缘产生 1 列重复，不可见
    layer.textureSize: Qt.size(
        Math.ceil(width * Screen.devicePixelRatio),
        Math.ceil(height * Screen.devicePixelRatio))
    property bool animateWords: true

    readonly property real em: font.pixelSize
    // AMLL WebMaskAnimator：fadeWidth = word.height × wordFadeWidth。
    // word.height ≈ 单行行盒高度；换行时按检测行数折算（metrics.height 为
    // 总高），未测量前回退 em × 1.2
    readonly property real fade: Math.max(0.0001, rowHeight * Math.max(0.0001, fadeWidth))
    // 单行行盒高度（__refreshGeometry 时随行数折算更新）
    property real rowHeight: em * 1.2
    // 绑定内箭头在此安全：求值期同步消费、箭头只引用自身参数（V4 对绑定内
    // 箭头不做组件作用域捕获，只有引用组件属性/外部作用域才会踩坑）
    readonly property bool hasWordTiming: words.some(w => Number(w.t1) !== Number(w.t0))
    // 宿主 LyricLine 的颜色模型：亮色随高亮量从未唱色渐入，
    // 暗色随高亮量提亮。系数 2 为对比度校准（AMLL 原式 ×(1+高亮量) 的暗端
    // 与平台差 91 级亮度，慢音节尾字上驻留读作灰带，2026-11-16 对照宿主
    // 主题等亮度边带后收窄）：当前行未唱部分 0.15 → 0.45（未唱墨本体
    // 同日自 20% 白调暗到 15%），静止行保持未唱色
    readonly property color dimColor: Qt.rgba(unplayedColor.r, unplayedColor.g, unplayedColor.b, Math.min(1, unplayedColor.a * (1 + 2 * highlightAmount)))
    readonly property color brightColor: Qt.rgba(
        unplayedColor.r + (playedColor.r - unplayedColor.r) * highlightAmount,
        unplayedColor.g + (playedColor.g - unplayedColor.g) * highlightAmount,
        unplayedColor.b + (playedColor.b - unplayedColor.b) * highlightAmount,
        unplayedColor.a + (playedColor.a - unplayedColor.a) * highlightAmount)
    // 逐行歌词的全 alpha 形态：AMLL 无 mask 文本（wrapper 0.2/0.85 承担明暗）
    readonly property color solidDimColor: nonDynamicLyric ? Qt.rgba(playedColor.r, playedColor.g, playedColor.b, 1) : dimColor
    readonly property color solidBrightColor: nonDynamicLyric ? Qt.rgba(playedColor.r, playedColor.g, playedColor.b, 1) : brightColor
    readonly property real textHeight: height
    // 整行塑形指标同步可用；空行没有 run
    readonly property var runMetrics: run.metrics.length > 0 ? run.metrics[0] : null
    implicitHeight: runMetrics ? runMetrics.height : 0
    // 每个词的上浮位移，随播放逐帧更新
    property var lifts: []
    // [{t0, t1, x0, x1, u0, u1, poseStart, idx, blank, maskFrames}]，x 为连续
    // 文本坐标（跨行累计前缀），u 为 utf16 区间；maskFrames = 该词的钳制
    // 关键帧时间线（mask-animator.mjs 生成，空白词为空）
    property var wordSpans: []
    // 每个词元簇的连续 x（与 wordSpans 同源）
    property var clusterBases: []
    // 塑形指标缓存（__refreshGeometry 时与 clusterBases 同步更新）：
    // __sweepPoses 经它取 graphemes/height/baseline，避免 poses 绑定直接依赖
    // run.metrics——metrics 随 pose 应用重建并再通知，会让 poses 绑定成环
    property var __metricsCache: null
    // 逐词遮罩关键帧的行时间窗（__refreshGeometry 时随词时序更新；
    // 窗外分数钳制，词间停顿由游标停驻帧承担）
    property real maskLineStart: 0
    property real maskLineEnd: 0

    readonly property var runDefinition: text.length > 0 ? [{
                "key": "line",
                "text": text,
                "maxWidth": Math.min(4096, Math.max(1, width)),
                // 辉光贴图预算（合法档位 40/80/160/512/1024）：
                // 强调词 halo 半径 em×strength×.15（strength≤.8 → ≤.12em），
                // em ≤333px 时 ≤40
                "maxHaloRadius": 40,
                // 身体模糊预算（合法档位 0/8/16/32）：AMLL 上限 5px 折算 pose
                // 值 2.5，档位 8 足够；显式声明同时把 effects 图集 tile 的
                // padding 从默认 32 档的 98px 收到 26px（省 ~4 倍显存）。
                // 注意 haloSampling=canvas 模式拒收身体模糊，本皮肤用默认 static。
                "maxBlur": 8
            }] : []
    // GPU 路径开关（AmlLyricView.gpuEnabled → flow.gpuActive → 各行）：true
    // 时行可交 GPU；是否真正接管由 gpuDrawn 决定
    property bool gpuActive: false
    // 渲染器租约握手（命令式逐帧回写，禁入绑定）：本属性只门控 GlyphRun 的
    // opacity 与 poses，不触碰任何塑形/栅格状态。__sweepCapable 源自
    // runMetrics（GlyphRun 下游数据），就绪信号若经绑定回到 runDefinition
    // 一类的输入会构成 mode↔layout 振荡环（实机 209 次 Binding loop 的根因）
    // ——只能由渲染器写，绑定图不许有回到 metrics 的边。
    // 显示用的 GlyphRun 恒为 static 模式：GPU 接管期间它只是 opacity 0，
    // 交还原生（把本属性翻回 false）的那一帧 pose 立即合法、无需重备。早先
    // 让显示行自身切 canvas 模式（atlasOnly 隐身），一帧出错后交还时 pose
    // 被 canvas 模式拒收、metrics 已被 releaseResources 清空，原生再也画不
    // 出来——「切歌后只剩底部一行」的根因。GPU 的墨改由渲染器集中持有的
    // 不出画墨源提供（AmlGpuRenderer 文件头）
    property bool gpuLeaseReady: false
    // 惰性栅格化开关（本移植新增）：true 时 GlyphRun 只塑形不烘焙
    //（measurementOnly——行高/基线/簇边界等指标照常同步可用，位图不生成），
    // 翻回 false 的那一刻宿主才做完整烘焙。从未显示过的行用它省掉构建：
    // 全量静态构建每行数毫秒，切歌时几百行同时构建会卡死主线程。视口外的
    // 行无法提前烘焙——宿主只栅格化可见的 GlyphRun（GlyphRun.cpp:995），
    // 这一份只能在首次入屏时付，之后的重建由宿主静态布局缓存兜底。
    // 初值必须是 true：调用方把 false 绑进来之前，本组件内的 GlyphRun 已
    // 建好并送入了 runs——初值 false 的话那一次 rebuild 就是非测量态的全量
    // 构建（即使行尚不可见也绕不开创建顺序）。需要出字的调用方显式绑 false
    property bool measureOnly: true
    // 视口剔除标记（本移植新增，纯数据、不改 Item.visible）：true = 所在组已被
    // 视口剔除、本帧不画。poses 绑定据此对视口外的行返回空——否则滚动时整页
    // 行跟着滚动重算 pose，而它们根本不画。不必再给行视图绑
    // visible：组的可见性变化本来就经 Qt 递归传到每行 GlyphRun 的
    // itemChange(ItemVisibleHasChanged)——隐藏即 releaseResources、再显示即
    // 重建（GlyphRun.cpp:2509）；行自身再翻一次只会多出一对释放/重建。
    // GPU 的墨不随剔除作废：墨源由渲染器集中持有，不在组的可见性链上
    //（AmlGpuRenderer 文件头）
    property bool culled: false
    // GPU 实际接管条件 = 开关开且租约就绪。塑形一致性（__sweepCapable）由
    // 渲染器在借租约前把关：不一致的行不借租约、永不接管，保持原生绘制
    readonly property bool gpuDrawn: gpuActive && gpuLeaseReady
    // 扫掠不变量（= __sweepPosesCore 头部守卫的声明式版本）：渲染器借租约前
    // 命令式读取；不满足的过态行永不借出，保持原生绘制——避免「原生已隐
    // 身 + 渲染器跳过 = 整行消失」。只许 JS 读取
    readonly property bool __sweepCapable: {
        if (text.length === 0 || !hasWordTiming)
            return false;
        const m = __metricsCache;
        const graphemes = m ? m.graphemes : [];
        const bases = clusterBases;
        if (wordSpans.length === 0 || graphemes.length === 0 || bases.length === 0)
            return false;
        const lastG = graphemes[graphemes.length - 1];
        if ((Number(lastG.start) || 0) + (Number(lastG.length) || 0) !== text.length)
            return false;
        return bases.length === graphemes.length;
    }

    function __bez(p: real, x1: real, y1: real, x2: real): real {
        // 三次贝塞尔 (0,0)(x1,y1)(x2,1)(1,1) 的 y(x) 牛顿求解，
        // 三条曲线（ease-out、强调升/落包络）终点纵坐标均为 1
        if (p <= 0)
            return 0
        if (p >= 1)
            return 1
        let u = p
        for (let i = 0; i < 8; ++i) {
            const o = 1 - u
            const cx = 3 * o * o * u * x1 + 3 * o * u * u * x2 + u * u * u - p
            if (Math.abs(cx) < 1e-5)
                break
            const dx = 3 * o * o * x1 + 6 * o * u * (x2 - x1) + 3 * u * u * (1 - x2)
            if (Math.abs(dx) < 1e-6)
                break
            u = Math.min(1, Math.max(0, u - cx / dx))
        }
        const o = 1 - u
        return 3 * o * o * u * y1 + 3 * o * u * u + u * u * u
    }
    function __ease(p: real): real {
        // 贝塞尔 (0,0)(0,0)(0.58,1)(1,1)，与宿主逐词上浮一致
        return __bez(p, 0, 0, 0.58)
    }
    function __intensity(x: real): real {
        // AMLL/宿主强度曲线：不足 1 呈三次方，之后开方
        return x < 1 ? x * x * x : Math.sqrt(x)
    }
    function __emphasized(content: string, duration: real): bool {
        // 宿主 LyricLine 强调判定（AMLL shouldEmphasize）：时长 ≥1s 且（全 CJK（≥0x2e80）或去空白 2–7 字符）
        // V4 引擎没有 codePointAt：手写代理对展开
        if (duration < 1000)
            return false
        const s = String(content).trim()
        if (!s)
            return false
        let cjk = true, units = 0
        for (let i = 0; i < s.length; ) {
            const hi = s.charCodeAt(i)
            let code = hi, width = 1
            if (hi >= 0xD800 && hi <= 0xDBFF && i + 1 < s.length) {
                const lo = s.charCodeAt(i + 1)
                if (lo >= 0xDC00 && lo <= 0xDFFF) {
                    code = 0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00)
                    width = 2
                }
            }
            if (code < 0x2e80)
                cjk = false
            units += 1
            i += width
        }
        return cjk || (units >= 2 && units <= 7)
    }
    function refreshLifts(): void {
        const count = line.wordSpans.length;
        const list = new Array(count).fill(0);
        // AMLL float 语义：词级 fill:both 持久上浮；行失活（disable）时 float
        // 动画以 playbackRate=-1 倒放——已唱字从各自失活时的进度出发、按词
        // 时长（≥1s）缓慢落回基线，而非随 450ms 亮度衰减塌落（2026-11-15
        // 实测「唱完回落」根因：旧实现 lift 乘 highlightAmount，行尾随高亮量
        // 一起归零）。倒放进度冻结于暂停（animTimeMs 随播放推进）
        if (animateWords && animTimeMs >= 0 && hasWordTiming && count > 0) {
            // 未唱行（未失活且尚未到首词）：上浮恒 0，跳过逐词计算
            if (disabledAt >= 0 || animTimeMs > line.wordSpans[0].t0) {
                for (let i = 0; i < count; ++i) {
                    const word = line.wordSpans[i];
                    const duration = Math.max(1000, word.t1 - word.t0);
                    let p;
                    if (disabledAt < 0) {
                        p = (animTimeMs - word.t0) / duration;
                    } else {
                        p = Math.min(1, Math.max(0, (disabledAt - word.t0) / duration)) -
                                (animTimeMs - disabledAt) / duration;
                    }
                    list[i] = -em * 0.10 * __ease(Math.min(1, Math.max(0, p)));
                }
            }
        }
        // 仅在变化时写回：未唱行/倒放已走完的长眠行每帧重算结果恒定，
        // 跳过赋值避免 lifts 通知触发 poses 绑定逐帧重算
        const old = lifts;
        let same = old.length === count;
        if (same) {
            for (let i = 0; i < count; ++i) {
                if (old[i] !== list[i]) {
                    same = false;
                    break;
                }
            }
        }
        if (!same)
            lifts = list;
    }
    function __graphemeAt(graphemes, position: int): int {
        // 覆盖 utf16 位置的首个词元簇；位置落在簇中间时返回该簇
        for (let i = 0; i < graphemes.length; ++i) {
            const g = graphemes[i];
            if ((Number(g.start) || 0) + (Number(g.length) || 0) > position)
                return i;
        }
        return -1;
    }
    function __refreshGeometry(): void {
        // 由整行塑形结果重建词的连续坐标跨度；同一行内词元共享基线 y，
        // 行前缀 = 之前各行横向步进之和
        // 取宿主当前布局，不取 line.runMetrics：本函数由 run.onLayoutChanged 触发，
        // 宿主在 rebuild() 里先写 metrics 再发信号（GlyphRun.cpp:2018-2044），直读
        // 必是新一代；而 runMetrics 绑定是同一信号的另一个接收者，与处理器的先后
        // 无保证。滞后一代时词跨度/簇基/遮罩关键帧全建在旧像素坐标上，而宿主按新
        // 布局出画——缩窗后旧带心越过新字形右缘，整行读作已唱（实机 2026-12-20
        // 23:00:44.290 探针 boundAdv 24 / directAdv 46）
        const m = run.metrics.length > 0 ? run.metrics[0] : null;
        __metricsCache = m;
        const graphemes = m ? m.graphemes : [];
        const rows = [];
        const bases = [];
        let prefix = 0, rowEnd = 0, rowY = null, rowBaseline = 0;
        for (let i = 0; i < graphemes.length; ++i) {
            const g = graphemes[i];
            const y = Math.round(Number(g.y) || 0);
            if (rowY === null || y !== rowY) {
                if (rowY !== null) {
                    rows.push({
                            "baseline": rowBaseline,
                            "end": prefix + rowEnd
                        });
                    prefix += rowEnd;
                }
                rowY = y;
                rowEnd = 0;
                rowBaseline = (Number(m.baseline) || 0) + (Number(g.y) || 0);
            }
            rowEnd = Math.max(rowEnd, (Number(g.x) || 0) + (Number(g.advance) || 0));
            bases[i] = prefix + (Number(g.x) || 0);
        }
        if (rowY !== null)
            rows.push({
                    "baseline": rowBaseline,
                    "end": prefix + rowEnd
                });
        // AMLL fadeWidth 基准 = 单行行盒高度：换行时用相邻行基线距，否则用
        // 整个 run 的高度（单行时两者一致）
        if (rows.length >= 2)
            rowHeight = Math.max(1, rows[1].baseline - rows[0].baseline);
        else if (m && m.height > 0)
            rowHeight = m.height;
        const spans = [];
        const list = line.words;
        let offset = 0;
        let lastContent = -1;
        for (let i = 0; i < list.length; ++i) {
            const word = list[i];
            const content = String(word.text ?? "");
            if (!content)
                continue;
            const start = offset;
            offset += content.length;
            const first = __graphemeAt(graphemes, start);
            if (first < 0)
                continue;
            // 强调元数据：去空白区间的词元簇序号与总数（AMLL 逐字交错用）。
            // V4 引擎没有 trimStart/trimEnd：trim 串在原串中必起于首个非空白位置
            // （其前皆为空白且 trim 串首字符非空白），indexOf 即首空白段长度
            const trimmed = content.trim();
            const lead = content.indexOf(trimmed);
            const trail = content.length - lead - trimmed.length;
            const trimEnd = start + content.length - trail;
            let ec = 0, eg = -1;
            for (let gi = first; gi < graphemes.length; ++gi) {
                const gs = Number(graphemes[gi].start) || 0;
                if (gs >= trimEnd)
                    break;
                if (gs + (Number(graphemes[gi].length) || 0) <= start + lead)
                    continue;
                if (eg < 0)
                    eg = gi;
                ++ec;
            }
            if (content.trim().length > 0)
                lastContent = spans.length;
            spans.push({
                    "t0": Number(word.t0) || 0,
                    "t1": Number(word.t1) || 0,
                    "x0": bases[first],
                    "u0": start,
                    "u1": start + content.length,
                    // 词首所在词元簇的起点是 pose 的合法锚点（跨词连字时共享簇）
                    "poseStart": Number(graphemes[first].clusterStart) || 0,
                    // 带心数组下标（__sweepPosesCore 逐帧求值用）
                    "idx": spans.length,
                    // 纯空白词：无墨迹，不参与遮罩游标（mask-animator.mjs）
                    "blank": trimmed.length === 0,
                    "em": __emphasized(content, (Number(word.t1) || 0) - (Number(word.t0) || 0)),
                    "eg": eg,
                    "ec": ec,
                    "last": false
                });
        }
        // 句尾词（AMLL lastWord：末词时值 ×1.2、强调量 ×1.6）
        if (lastContent >= 0)
            spans[lastContent].last = true;
        for (let i = 0; i < spans.length; ++i)
            spans[i].x1 = i + 1 < spans.length ? spans[i + 1].x0 : (rows.length > 0 ? rows[rows.length - 1].end : 0);
        // AMLL WebMaskAnimator：逐词钳制关键帧时间线（纯空白词不入游标）。
        // 行时间窗取词时序包络——分数在窗外钳制，行首前/行尾后的驻停由
        // 钳制端点承担，词间停顿由游标停驻帧承担。fadeWidth/换行数变化
        // 都会走到本函数（onFadeWidthChanged 显式触发）
        let maskStart = -1, maskEnd = -1;
        for (let i = 0; i < spans.length; ++i) {
            if (maskStart < 0 || spans[i].t0 < maskStart)
                maskStart = spans[i].t0;
            if (maskEnd < 0 || spans[i].t1 > maskEnd)
                maskEnd = spans[i].t1;
        }
        maskLineStart = maskStart < 0 ? 0 : maskStart;
        maskLineEnd = maskEnd < maskLineStart ? maskLineStart + 1 : maskEnd;
        const keyframes = MaskAnimator.generateWordKeyframes(
            spans.map(s => ({
                    "width": Math.max(0, s.x1 - s.x0),
                    "t0": s.t0,
                    "t1": s.t1,
                    "blank": s.blank
                })),
            maskLineStart,
            maskLineEnd,
            fade);
        for (let i = 0; i < spans.length; ++i)
            spans[i].maskFrames = keyframes[i].frames;
        wordSpans = spans;
        clusterBases = bases;
        refreshLifts();
    }
    function __clusterSpan(start: int): var {
        const spans = line.wordSpans;
        for (let w = 0; w < spans.length; ++w) {
            if (start >= spans[w].u0 && start < spans[w].u1)
                return spans[w];
        }
        return null;
    }
    // span.idx 建 spans 时即写入且从不重排（与 lifts 同源同序），无需再 indexOf 反查
    function __spanLift(span: var): real {
        return span ? (line.lifts[span.idx] ?? 0) : 0;
    }
    function __flatPoses(): var {
        if (line.text.length === 0)
            return [];
        // 未逐词的行整行同色：激活行点亮，静止行未唱色；
        // 全局逐行歌词用全 alpha 播放色（明暗由组透明度承担）。
        // opacity 必须留 1：宿主 glyph-run.frag 末尾是
        // fragColor = result × (opacity × clipCoverage × pose.opacity)，而 result 的
        // alpha 已含 pose.color.alpha —— 这里再写颜色 alpha 就是乘两次（未唱色
        // 0.15 变 0.0225，署名行比同屏其他行暗一个量级，2026-12-20 实机）
        return [{
                "key": "line",
                "opacity": 1,
                "color": line.solidBrightColor
            }];
    }
    function __transitionalPoses(): var {
        // 换行复用/首帧时塑形指标还是旧文本：整行单 pose（无 start，任意布局合法）。
        // 若仍按旧簇序号逐簇发 pose，会被提供方整体拒收并回退默认全亮一帧。
        // opacity 同样留 1，理由见 __flatPoses
        return [{
                "key": "line",
                "opacity": 1,
                "color": line.solidDimColor
            }];
    }
    // 逐簇 pose 复现宿主/AMLL 的逐像素渐变前沿：o(x) = 0.5 + (前沿 − x)/软边宽。
    // GlyphRun 的 pose 颜色整簇均匀，无法在簇内取样渐变；按前沿把簇切成
    // 亮核 + n 段含背景项的不透明外观切片 + 半透明暗基底（clip 为 run 局部坐标）。
    // 关键：上层切片的左过渡带（fwidth 抗锯齿斜坡）必须整体落在下层切片的
    // 不透明全覆盖区内，下层残尾由上层不透明内部盖住——若相邻两层在边界
    // 同时部分覆盖，premultiplied over 会损失 T_A·T_B·c·(1−c)（亮端 0.25，
    // 与切片数无关；亚像素切片间距还会与像素网格混叠成宽条纹）。
    // 切片 rgb 取基底渲染值↔亮预乘的外观插值、a=1：与半透明渲染逐像素同值
    // （背景项由 Skin 的 backdropColor 估计）。强调变换所有层共享。
    // 强调辉光独立层（形体透明只留 halo），垫在所有字迹层之下——canvas
    // shadowBlur 语义（辉光在字后）。挂在不透明字迹之上会把 228 墨色抬向
    // 255，形成渐变带亮端比已唱平台亮 +18 的竖向亮带。
    function __haloPose(halos, start, y, ex, ey, escale): var {
        const pose = {
                "key": "line",
                "start": start,
                "instance": "h",
                "y": y,
                "opacity": 1,
                "color": Qt.rgba(1, 1, 1, 0),
                "halos": halos
            };
        if (ex !== 0 || ey !== 0 || escale !== 1) {
            pose.x = ex;
            pose.y = y + ey;
            pose.scale = escale;
        }
        return pose;
    }
    // 强调词逐字动画（宿主 LyricLine::pose 同式，包络 rise/fall 分段）。
    // 切片路径（__sweepPosesCore）与 GPU 路径（gpuFrameData）共用的唯一实现；
    // 返回 null = 本簇无强调。
    // - ex/ey：pose 偏移（宿主语义 = 簇锚点的相对位移，GlyphRun.cpp
    //   transform.translate(anchor + pose.x/y) 后 scale——切片/GPU 均按此合成）
    // - escale：围绕簇锚点的缩放
    // - haloRadius：辉光真实意图半径 = max(1, ceil(em×blurBase×0.15))。切片
    //   路径在调用侧仍钳到 ≤2：SDK 的 halo tile 按 16px 模糊档采样
    //   （glyph-run.frag mix(墨, blur16, r/16)），密集 CJK 笔画间覆盖到外扩
    //   边界仍不衰减，而 pose 四边形按 radius×3+2 外扩（GlyphRun.cpp:2247）
    //   ——大半径时整个外扩矩形发雾、出现贯穿直边的「背景」（2026-11-15
    //   行末强调字实测：续 右缘外扩 21px 处亮 +15 后直落背景）。钳小后覆盖
    //   贴字形、外扩仅 8 逻辑 px、雾尾 ≤+2 亮度不可见，且更贴 AMLL
    //   text-shadow .1em 的紧贴观感；宿主把 glow 烘进紧贴 rect 的 packed
    //   纹理（LyricLine.cpp:443，无外扩）同此观感。GPU 路径同样钳到 ≤2：
    //   环采没有 tile 雾尾，但大半径会把最外环画在字形轮廓外，读作比字大一
    //   圈的描边（见 gpuFrameData 的 haloRadius 注）。
    // - haloOpacity：宿主 shader 合成把 halo 乘 bright.a：辉光随亮色 alpha
    //   渐入渐出（blurBase×env×brightColor.a）
    function __glyphEmphasis(span, i): var {
        if (!animateWords || enabledAt < 0 || !span.em || span.ec <= 0)
            return null;
        const charIndex = i - span.eg;
        if (charIndex < 0 || charIndex >= span.ec)
            return null;
        const m = __metricsCache;
        const rawDu = span.t1 - span.t0;
        const length = Math.max(1000, rawDu) * (span.last ? 1.2 : 1);
        const t = animTimeMs - span.t0;
        const stagger = length / 2.5 / span.ec * charIndex;
        const phase = Math.min(1, Math.max(0, (t - stagger) / length));
        const env = phase < 0.5 ? __bez(phase * 2, 0.2, 0.4, 0.58)
                                : 1 - __bez((phase - 0.5) * 2, 0.3, 0, 0.58);
        const amount = Math.min(
                    1.2, __intensity(rawDu / 2000) * 0.6 * (span.last ? 1.6 : 1)) *
                env;
        const escale = 1 + 0.1 * amount;
        // 强调字浮动 = 持久上浮 + 正弦弹跳（AMLL 语义：词级
        // createFloatAnimation fill:both 持久保持，字符级
        // emphasize-word-float composite:add 叠加其上，弹跳落点 =
        // 持久上浮位而非基线——覆盖式写法会让弹跳结束后停留在
        // 基线，已唱强调字「上浮后回落」）。正弦随字交错时刻起
        // 浮、带 400ms 提前量（(t−stagger+400)/(length×1.4)），
        // 另加 .025×amount×scale 的包络推抬（glow offsetY 同式）。
        // GlyphRun 缩放围绕簇锚点（中点 x、基线 y），AMLL 围绕字盒中心：
        // 需 (1−scale)×(盒中心−基线) 补偿
        const centerDy = m
                ? ((Number(m.height) || 0) / 2 - (Number(m.baseline) || 0))
                : 0;
        const floatPhase = Math.min(1, Math.max(0, (t - stagger + 400) / (length * 1.4)));
        const blurBase = Math.min(
                    0.8, __intensity(rawDu / 3000) * 0.5 * (span.last ? 1.5 : 1));
        return {
            "ex": -em * 0.03 * amount * (span.ec / 2 - charIndex) * escale,
            "ey": -em * (0.05 * Math.sin(floatPhase * Math.PI)
                        + 0.025 * amount * escale)
                    + (1 - escale) * centerDy,
            "escale": escale,
            "haloRadius": Math.max(1, Math.ceil(em * blurBase * 0.15)),
            "haloOpacity": blurBase * env * brightColor.a
        };
    }
    // 覆盖 utf16 位置的租约 fragment（连字/共享范围整体给出：起点对齐或
    // 区间覆盖均可；无墨迹簇——空白——无 fragment，返回 null 由调用方跳过）
    function __fragmentFor(fragments, position: int): var {
        for (let i = 0; i < fragments.length; ++i) {
            const f = fragments[i];
            const fs = Number(f.start) || 0;
            const fl = Number(f.length) || 0;
            if (fs <= position && position < fs + fl)
                return f;
        }
        return null;
    }

    function __sweepPosesCore(): var {
        if (line.text.length === 0)
            return [];
        if (!line.hasWordTiming)
            return line.__flatPoses();
        const m = line.__metricsCache;
        const graphemes = m ? m.graphemes : [];
        const bases = line.clusterBases;
        if (line.wordSpans.length === 0 || graphemes.length === 0 || bases.length === 0)
            return line.__transitionalPoses();
        // 塑形覆盖长度必须与当前文本一致，否则簇序号是旧文本的，
        // 发出去会被整体拒收（未知簇）→ 默认全亮闪帧
        const lastG = graphemes[graphemes.length - 1];
        if ((Number(lastG.start) || 0) + (Number(lastG.length) || 0) !== line.text.length)
            return line.__transitionalPoses();
        // 簇基与词元必须同长：塑形晚于 words 到达时（delegate 复用/宽度变化），
        // bases 可能仍是旧文本的——偏短则尾簇 x 取 0 被判全亮，一行出现两处高亮
        if (bases.length !== graphemes.length)
            return line.__transitionalPoses();
        const list = [];
        const seen = new Set();
        const fade = line.fade;
        // 每帧按词求值一次带心（AMLL setCurrentTime 逐词求值 maskPosition 的
        // 等价）：带心 = x0 + 词局部 X + 词宽 + fade/2；timeMs < 0 时分数钳 0，
        // 各词带心停在 x0 - fade/2（带右缘恰在文本起点，整行全暗）
        const spans = line.wordSpans;
        // 行静息态（高亮量归零）整行走半透明暗墨：不透明外观切片的背景项
        // 不随高亮量收敛——静息态 bg 权重 = 1−dimA → 0.8，估计器残差或回退
        // 常量（封面均色）会整片烘进字迹（2026-11-15 实测：上一行行尾词的
        // 冻结带把封面暖色留在字上，用户报「行末字变成主题色」）。AMLL 的
        // SOLID 静息态 = 亮度层整体归 0.2 均色、遮罩位置无关（setRenderMode
        // (SOLID)），带心统一取「未入场」位即等价：o ≤ 0 全簇走 dimColor
        // 半透明路径，真实背景透出，与旧前沿公式的 highlightAmount≤0 守卫
        // （edge = −2f）同语义。行尾词时值越过下一行开始（转写接缝）时
        // sweepTime 冻结在词中，静止行若继续走切片路径就会永久带色
        const rest = line.highlightAmount <= 0;
        const centers = [];
        for (let i = 0; i < spans.length; ++i) {
            const s = spans[i];
            centers.push(rest
                ? s.x0 - fade * 0.5
                : MaskAnimator.maskBandCenter(
                    s.x0, s.x1 - s.x0,
                    MaskAnimator.evaluateMaskPosition(
                        s.maskFrames, line.timeMs, line.maskLineStart, line.maskLineEnd),
                    fade));
        }
        // 强调数学（含 empActive/centerDy）已提取至 __glyphEmphasis，与 GPU
        // 路径共用；此处只保留切片分区几何
        // 渐变分区几何：不透明外观切片（色含背景项、a=1）+ 带右暗基底。
        // 宿主 clip 软边 = 以裁剪边为中心、宽 1 footprint（fp = 1/dpr 逻辑px，
        // glyph-run.frag 的 fwidth 渐变）的线性渐变。相邻切片共享边界 b 时，
        // 窗口 [b−fp/2, b+fp/2] 内要得到精确线性插值（满覆盖左色 × 递减右色），
        // 左片必须以满覆盖压住整个窗口 ⟹ 右缘外伸 X ≥ fp，取 1.5fp 容差。
        // X 不足：左片在窗口内已递减，底层从二次混合项泄漏 α(1−α)(C−底层)，
        // 带内出现暗釉/接缝（F=1、pitch≈fp 时实测核心 −10~−17）；X 过大：两片
        // 同时满覆盖的区域变宽，同形字形边缘 coverage 复利 1−(1−g)^N，扫掠字
        // 变粗（F=4 时带内每像素 ~5 层叠画）。暗基底只从带右缘 g1 起罩：带内
        // 若垫暗墨底层，字形边缘像素额外叠 dimA·g 的墨（≈+13/255），整条带
        // 像浮在歌词上的一层——底层一律不进带；带左半由 slice 1 向左无限延伸
        // 兜底，带右半由末片外伸 + 暗基底衔接。
        // 切片色 = 暗端与亮端两个背景合成值的插值（暗端 dimPr+bg(1−dimA)、
        // 亮端 brightPr+bg(1−brightA)，bg 逐片取样）：宿主像素 = mix(dim,bright,p)
        // 以逐像素 alpha 合成到真实背景，两端锚定后带内与宿主逐像素同值
        // （unplayed/played 同 rgb 时精确相等）；bg 估计残差只表现为中心段
        // ≤ ±8/255 的平滑倾斜（无周期结构）。dpr 与行层 textureSize（见
        // layer.textureSize 注释）同用 Screen.devicePixelRatio 口径
        const dpr = Screen.devicePixelRatio || 1;
        const PITCH = 1.0;
        const F = 1.5 / dpr;
        const K = Math.max(1, Math.ceil(fade / PITCH));
        const pitch = fade / K;
        const dimA = line.dimColor.a, brightA = line.brightColor.a;
        const dc = line.dimColor, bc = line.brightColor;
        const dimPr = [dc.r * dimA, dc.g * dimA, dc.b * dimA];
        const brightPr = [bc.r * brightA, bc.g * brightA, bc.b * brightA];
        // 切片背景项：v10 有逐位置估计器时切片各自取样（背景空间变化大，均色
        // 锚不住带端），此均色仅作估计器未就绪时的回退。
        const bgc = line.backdropColor;
        for (let i = 0; i < graphemes.length; ++i) {
            const g = graphemes[i];
            const start = Number(g.clusterStart) || 0;
            if (seen.has(start))
                continue;
            seen.add(start);
            const gx = Number(g.x) || 0;
            const advance = Number(g.advance) || 0;
            const x = bases[i] ?? 0;              // 连续文本坐标簇左缘
            const rowPrefix = x - gx;             // 所在行的行前缀（clip 用行内局部坐标）
            const span = line.__clusterSpan(start);
            // 纯空白词的簇无墨迹且无遮罩时间线：不发 pose（宿主按空墨渲染）
            if (!span || span.blank)
                continue;
            const y = line.__spanLift(span);
            // 本词的渐变带（AMLL 逐词遮罩）：带心 = 词带位置，带宽 = fade
            const center = centers[span.idx];
            const g0 = center - fade * 0.5, g1 = center + fade * 0.5;
            // 强调词逐字动画（宿主 LyricLine::pose 同式，包络 rise/fall 分段）。
            // 数学提取到 __glyphEmphasis 与 GPU 路径共用；halo 半径两条路径都钳到
            // ≤2（见 __glyphEmphasis 注）。
            const emp = line.__glyphEmphasis(span, i);
            const ex = emp ? emp.ex : 0;
            const ey = emp ? emp.ey : 0;
            const escale = emp ? emp.escale : 1;
            const halos = emp && emp.haloOpacity > 0.01
                              ? [{
                                    "radius": Math.min(2, emp.haloRadius),
                                    "opacity": emp.haloOpacity,
                                    "color": Qt.rgba(1, 1, 1, 1)
                                }]
                              : null;
            // 簇两端亮度：oL（左缘）≥ oR（右缘，亮度沿 x 递减）
            const oL = 0.5 + (center - x) / fade;
            const oR = 0.5 + (center - x - advance) / fade;
            // 全亮判定必须复用与下方切片 break 完全相同的表达式（g0 ≥
            // x+advance）。三条数学上恒等的判据——oR ≥ 1（除法路径）、
            // center−x−advance ≥ fade×0.5（减法路径）、g0 ≥ x+advance
            // （break 路径）——在扫掠终点恰停在 x+advance+fade/2 边界（词
            // 停驻 X=0 的精确位置）时经各自浮点舍入可能得出不同结果
            // （2026-11-16 实机插桩捕获：oR=0.9999999999999984、减法比较
            // false、break 比较 true）。守卫取 false 而 break 取 true 时，
            // cross 分支 s1 立即 break、暗基底又只从带右缘 g1（已越过簇右
            // 缘）起罩——整簇无任何 pose 覆盖墨迹，已唱字消失直到换行（间歇
            // 性：边界位型随词宽/布局的浮点表示而异）。守卫直接复用 g0（与
            // break 同一变量、同一表达式），跨路径舍入分歧从结构上排除；
            // oR ≥ 1 保留：除法舍入偏上时先行判全亮，渲染同样正确。
            if (oR >= 1 || g0 >= x + advance) {
                // 整簇全亮（右缘未进过渡带）：halo 垫底 + 单层 pose
                if (halos)
                    list.push(line.__haloPose(halos, start, y, ex, ey, escale));
                const pose = {
                        "key": "line",
                        "start": start,
                        "y": y,
                        "opacity": 1,
                        "color": line.brightColor
                    };
                if (ex !== 0 || ey !== 0 || escale !== 1) {
                    pose.x = ex;
                    pose.y = y + ey;
                    pose.scale = escale;
                }
                list.push(pose);
                continue;
            }
            if (oL <= 0) {
                // 整簇全暗：halo 垫底 + 单层 pose
                if (halos)
                    list.push(line.__haloPose(halos, start, y, ex, ey, escale));
                const pose = {
                        "key": "line",
                        "start": start,
                        "y": y,
                        "opacity": 1,
                        "color": line.dimColor
                    };
                if (ex !== 0 || ey !== 0 || escale !== 1) {
                    pose.x = ex;
                    pose.y = y + ey;
                    pose.scale = escale;
                }
                list.push(pose);
                continue;
            }
            // 跨越簇：halo 垫底 → 不透明外观切片（先铺暗基底：其 ramp-up 窗整个
            // 落在切片 1 的不透明内部之下，被遮住）。切片 1 强制 τ=1 并向左无限
            // 延伸（兼作旧亮核，满亮区无台阶）；同簇多层 pose 需互异 instance。
            if (halos)
                list.push(line.__haloPose(halos, start, y, ex, ey, escale));
            const bandL = g0;
            {
                const pose = {
                        "key": "line",
                        "start": start,
                        "instance": "d",
                        "y": y,
                        "opacity": 1,
                        "color": line.dimColor,
                        "clip": {
                            // 只从带右缘 g1 起罩：带内不能垫暗墨底层（字形边缘
                            // 会复利一层 dimA·g 的墨 ≈ +13/255，形成浮层）。
                            // 带左半由 slice 1 向左无限延伸兜底；末片外伸越过
                            // g1 后由本基底衔接，浮点边界态不再有裸露区
                            "x": g1 - rowPrefix,
                            "y": -100000,
                            "width": 900000,
                            "height": 200000
                        }
                    };
                if (ex !== 0 || ey !== 0 || escale !== 1) {
                    pose.x = ex;
                    pose.y = y + ey;
                    pose.scale = escale;
                }
                list.push(pose);
            }
            for (let s = 1; s <= K; ++s) {
                const li = bandL + pitch * (s - 1);     // 切片左缘（= 台阶边界）
                if (li >= x + advance)
                    break;      // 切片已越到簇右侧
                const ri = li + pitch + F;              // 右缘多伸 F：残尾没入下级内部
                if (s > 1 && ri <= x)
                    continue;   // 切片整体在簇左侧（切片 1 向左无限延伸，不受此限）
                // 线性 τ 过 smoothstep：可见过渡压成窄边（两缘斜率归零，中段
                // 最陡），带不再是一片线性灰面——线性 ramp 在 61 级对比下仍会
                // 在慢音节上形成可辨的灰带（2026-11-16 实测）；两端值不变，
                // 平台/未唱墨衔接不受影响
                const tauLin = s === 1
                        ? 1
                        : Math.min(1, Math.max(0, 0.5 + (center - (li + pitch * 0.5)) / fade));
                const tau = tauLin * tauLin * (3 - 2 * tauLin);
                if (tau <= 0.005)
                    break;      // 余下切片与暗基底同观感
                // 背景项 = 整行均色 backdropColor（切片不再逐位置取样：背景
                // 估计器随宿主内部渲染器依赖一并移除，见 Skin.backdropColor）
                let bgR = bgc.r, bgG = bgc.g, bgB = bgc.b;
                // 不透明外观：两端都锚定背景合成值——暗端 = 暗墨叠背景，亮端 =
                // 亮墨叠背景（含 bg(1−brightA) 项）。宿主像素 = mix(dim,bright,p)
                // 以逐像素 alpha 合成到真实背景；亮端缺背景项时高亮渐入/渐出
                // （brightA<1）期间已唱平台偏暗。unplayed/played 同 rgb 时与宿主
                // 逐像素同值，异色时差异为二阶小量
                const d0 = dimPr[0] + bgR * (1 - dimA),
                      d1 = dimPr[1] + bgG * (1 - dimA),
                      d2 = dimPr[2] + bgB * (1 - dimA);
                const e0 = brightPr[0] + bgR * (1 - brightA),
                      e1 = brightPr[1] + bgG * (1 - brightA),
                      e2 = brightPr[2] + bgB * (1 - brightA);
                const pose = {
                        "key": "line",
                        "start": start,
                        "instance": "s" + s,
                        "y": y,
                        // 宿主校验 opacity ∈ [0,1]（GlyphRun.cpp finiteRange），
                        // >1 整体拒收 → 行渲染退化为无 poses——不得在此抵消 ρ
                        "opacity": 1,
                        "color": Qt.rgba(d0 + (e0 - d0) * tau,
                                         d1 + (e1 - d1) * tau,
                                         d2 + (e2 - d2) * tau, 1),
                        "clip": {
                            "x": s === 1 ? -100000 : li - rowPrefix,
                            "y": -100000,
                            // 切片 1 的 width 以连续坐标 ri 表达右缘：clip 矩形
                            // 是行局部空间，右缘 = −100000 + width 必须落在
                            // ri − rowPrefix。行 1（rowPrefix=0）下二者相等故
                            // 旧写法侥幸正确；换行后连续 ri（≈带心，数百 px）
                            // 恒大于行 2 局部任意 x → τ=1 亮片罩满整个跨越簇
                            // 的字形四边形，带右侧出现全亮墨——渐变观感反向
                            // （2026-11-15 换行第二行渐变反向根因，冻结态实测）
                            "width": (s === 1 ? ri - rowPrefix + 100000 : ri - li),
                            "height": 200000
                        }
                    };
                if (ex !== 0 || ey !== 0 || escale !== 1) {
                    pose.x = ex;
                    pose.y = y + ey;
                    pose.scale = escale;
                }
                list.push(pose);
            }
        }
        return list;
    }
    // 远行模糊不在此注入 GlyphPose.blur：宿主 pose quad = inkBounds ±
    // (blur×3+2)（GlyphRun.cpp:2247），而模糊档位的实际烘焙支撑 ≈
    // 3×qRound(8×density)/density ≈ blur×3.6（dpr1.25 时 28.8px vs 22.6px）
    // ——mask 尾部在 quad 边缘仍非零，被 quad 几何硬切成贯穿行宽的直边亮带
    // （2026-11-15 实测「已播放行辉光有明显边界」根因，钳小 blur 只能缩带
    // 不能消边）。模糊改由 AmlGroupView 的组级 layer.effect（MultiEffect）
    // 承担，等价 AMLL 的 CSS filter blur；本行保持锐利位图交组层统一模糊。
    // 曾在此按标定曲线（pose ≈ 6.35+0.1×B，标定数据随历史提交可考）注入
    // blur，并对模糊行做「暗墨叠背景」不透明重映射（glowGain .45，抑制
    // 半透明墨令同 pose 溶解显著加重的实测现象）——二者均为 pose.blur 路径
    // 的补偿，随该路径一并移除。
    function __sweepPoses(): var {
        return __sweepPosesCore();
    }
    // GPU 路径的每帧行数据（AmlGpuRenderer 在 ticker 提交后收集）。与
    // __sweepPosesCore 共享头部守卫与带心求值；字形墨盒/uv 来自 lease 形参
    //（渲染器集中持有的墨源的租约，与本行同文本/字体/换行宽度，canvas 塑形
    // 与显示行的 static 塑形逐簇同位）的 fragment（rect 定位、anchor = 簇盒
    // 中点 x/行基线 y，见 GlyphRun.cpp fragment 构造），强调变换复用
    // __glyphEmphasis。切片分区、暗基底、
    // halo 16px 档钳制、逐片背景采样全部不需要——遮罩与辉光在
    // shaders/glyph.frag 逐像素完成，墨色直通 alpha（无叠画 ⇒ 无不透明
    // 外观，背景估计器不再参与 GPU 行）。行原点/透明度/颜色由渲染器注入
    //（origin = mapToItem，alpha = 组 opacity×edgeFade，dim/played =
    // dimColor/brightColor）。返回 null = 行处于过态/塑形未就绪，渲染器
    // 跳过（此时该行 gpuDrawn 未成立，原生过态绘制照常可见）。
    function gpuFrameData(lease: var, levelIdx: int): var {
        if (text.length === 0 || !hasWordTiming)
            return null;
        const m = line.__metricsCache;
        const graphemes = m ? m.graphemes : [];
        const bases = line.clusterBases;
        const spans = line.wordSpans;
        if (spans.length === 0 || graphemes.length === 0 || bases.length === 0)
            return null;
        const lastG = graphemes[graphemes.length - 1];
        if ((Number(lastG.start) || 0) + (Number(lastG.length) || 0) !== line.text.length)
            return null;
        if (bases.length !== graphemes.length)
            return null;
        const fragments = lease.fragments;
        if (!fragments || fragments.length === 0)
            return null;
        const fade = line.fade;
        const rest = line.highlightAmount <= 0;
        const centers = [];
        for (let i = 0; i < spans.length; ++i) {
            const s = spans[i];
            centers.push(rest
                ? s.x0 - fade * 0.5
                : MaskAnimator.maskBandCenter(
                    s.x0, s.x1 - s.x0,
                    MaskAnimator.evaluateMaskPosition(
                        s.maskFrames, line.timeMs, line.maskLineStart, line.maskLineEnd),
                    fade));
        }
        const glyphs = [];
        const seen = new Set();
        for (let i = 0; i < graphemes.length; ++i) {
            const g = graphemes[i];
            const start = Number(g.clusterStart) || 0;
            if (seen.has(start))
                continue;
            seen.add(start);
            const span = line.__clusterSpan(start);
            // 纯空白词的簇无墨迹且无遮罩时间线：不发实例
            if (!span || span.blank)
                continue;
            const fragment = line.__fragmentFor(fragments, start);
            // 空白簇等无 ink fragment：无墨可画
            if (!fragment)
                continue;
            const center = centers[span.idx];
            const emp = line.__glyphEmphasis(span, i);
            const escale = emp ? emp.escale : 1;
            const levels = fragment.levels;
            const levelIndex = Math.min(levelIdx, levels.length - 1);
            const level = levels[levelIndex];
            const rect = level.rect;
            const anchor = fragment.anchor;
            // 宿主同式合成：translate(anchor + pose.x/y) · scale(escale) ·
            // translate(−anchor) ⇒ quad' = anchor + offset + escale×(rect − anchor)
            const lift = line.__spanLift(span);
            const offX = emp ? emp.ex : 0;
            const offY = lift + (emp ? emp.ey : 0);
            const rect0 = Number(rect[0]) || 0;
            const rect1 = Number(rect[1]) || 0;
            const rect2 = Number(rect[2]) || 0;
            const rect3 = Number(rect[3]) || 0;
            const anchorX = Number(anchor[0]) || 0;
            const anchorY = Number(anchor[1]) || 0;
            glyphs.push({
                    "quad": [
                        anchorX + offX + escale * (rect0 - anchorX),
                        anchorY + offY + escale * (rect1 - anchorY),
                        escale * rect2,
                        escale * rect3
                    ],
                    // 遮罩按未缩放文本坐标求值（CSS 先遮后变换语义）
                    "text": [rect0, rect0 + rect2, rect1, rect1 + rect3],
                    "uv": level.uv,
                    // 带心换到行内局部坐标（行前缀 = 连续 x − 行内 x）
                    "bandCenter": center - (bases[i] - (Number(g.x) || 0)),
                    "fade": fade,
                    "alpha": 1,
                    // 半径与切片路径同钳（见 __glyphEmphasis 注）：GPU 逐像素环采
                    // 虽无宿主 tile 的整矩形发雾，但意图半径（em×0.12，40px 字号
                    // ≈5px）仍会把 3 环采的最外环画在字形轮廓之外，读作「比字大一
                    // 圈的高亮描边」（2026-12-20 用户实测行末强调字）。
                    "haloRadius": emp ? Math.min(2, emp.haloRadius) : 0,
                    "haloOpacity": emp && emp.haloOpacity > 0.01 ? emp.haloOpacity : 0,
                    // 所选 mip 级的图集页下标（渲染器结合租约 token 解析资源
                    // 并分组 pass）
                    "page": Number(level.page) || 0
                });
        }
        return {
            "glyphs": glyphs,
            // 渲染器在提交成功后回写 gpuLeaseReady 用（见 AmlGpuRenderer 注）
            "line": line
        };
    }

    onWordsChanged: __refreshGeometry()
    // 软边宽进入遮罩关键帧（+1.5f/+0.5f 行程补偿与 minOffset 都含 f）：
    // 设置变更时随几何一并重建
    onFadeWidthChanged: __refreshGeometry()
    // metrics 的宿主 NOTIFY 就是 layoutChanged（GlyphRun.h:23），不存在独立的
    // metricsChanged；几何重建统一挂在下方 run 的 onLayoutChanged 一处。
    // 早先这里另有 onRunMetricsChanged，与它同源同事件，会让 __refreshGeometry
    // （行内最重的 JS，实测 21–41ms）在每次重排上跑两遍。
    onAnimTimeMsChanged: refreshLifts()
    onDisabledAtChanged: refreshLifts()
    onAnimateWordsChanged: refreshLifts()
    Component.onCompleted: __refreshGeometry()

    GlyphRun {
        id: run
        font: line.font
        // 惰性栅格化（见 measureOnly 注）。声明在 runs 之前：首次送入 runs
        // 时宿主即按测量态塑形，创建期不烘焙
        measurementOnly: line.measureOnly
        runs: line.runDefinition
        // 显示行恒为 static 模式（haloSampling/maximumRasterScale 保持默认），
        // GPU 接管期间只是不画（opacity 0）：opacity 不触碰任何准备状态
        //（GlyphRun 无 opacity 变更钩子），metrics/boundaries/静态图集全程
        // 存活，随时可交还原生。GPU 的墨来自渲染器集中持有的 canvas 墨源，
        // 不在此切换模式——canvas 模式的 releaseResources 会清空 metrics，
        // 且测量态拒收 pose（实机 18:30 振荡、切歌后只剩底行两次事故）
        opacity: line.gpuDrawn ? 0 : 1
        // 禁止用 run.ready 门控 poses：ready 随准备周期翻转会让 pose 值在
        // 扫掠/过态间来回切换 → metrics 重通知 → poses 再求值 = 绑定环
        //（瞬态校验拒绝由渲染器的连续错误阈值吸收，见其注）。
        // measurementOnly 守卫必须读宿主属性 run.measurementOnly 而不是
        // line.measureOnly：测量态下宿主拒收任何 pose（GlyphRun.cpp:2054），
        // 而本绑定与宿主的 measurementOnly 绑定对同一变化的求值先后并无保证
        //——先算出 pose 再翻测量态就会被拒。宿主先置标志再发 layoutChanged，
        // 经此读取即保证两者同序（该标志不随准备周期翻转，不成环）
        poses: !line.culled && !line.gpuDrawn && !run.measurementOnly ? line.__sweepPoses() : []
        width: line.width
        height: line.textHeight
        onLayoutChanged: line.__refreshGeometry()
        onErrorChanged: if (errorString)
            console.warn('[apple-music-style] GlyphRun:', errorString)
    }
}
