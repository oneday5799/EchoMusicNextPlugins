pragma ComponentBehavior: Bound
import QtQuick
import EchoMusic.PluginSdk
import "base/gpu-frame.mjs" as GpuFrame
import "base/gpu-leases.mjs" as GpuLeases

// AMLL 扫掠主文本的 GPU 渲染器（宿主 0.1.7 图形栈）。
//
// 数据流：AmlLyricView.ticker 的 commitFrame() 之后调 renderFrame()——
// 收集各已提交组的行状态（line.gpuFrameData 借墨源租约的 fragment 输出每
// 字形墨盒/uv/带心），GpuFrame.planFrame 打包实例，writeBuffer + submit 按
//（租约页）分 pass 绘制。逐像素带遮罩在 shaders/glyph.frag 内完成（CSS
// mask 精确语义），取代 QML 路径的切片渐变仿真。
//
// 墨源：渲染器集中持有，每个歌词行一个不出画的 GlyphRun（inkSources：
// atlasOnly + haloSampling canvas——宿主 updatePaintNode 对 atlasOnly 恒返回
// 空节点，只有借出租约时才在宿主全局队列里备墨）。墨源不挂在行视图下：
// 行视图随所在组被视口剔除而隐藏，宿主对隐藏的 GlyphRun 会同步作废其墨，
// 而渲染线程可能正在画引用它的上一帧（随机的「Shared GPU resource or
// lease retired」/整帧透明）。集中持有后，行进出行视图不再触碰墨；歌词
// 重建时墨源也不随行视图同步销毁，而是等旧租约落定再跟随行数
//（holdForRebuild / syncInkSources）。
//
// 接管纪律——宿主渲染线程的两条硬约束（GpuRhiRenderer.cpp /
// GpuGlyphAtlases.cpp）：
//   1. 任一租约绑定新一代墨（新借入/重备完成）的那一帧，宿主把整张 surface
//      清透明（pending 帧），墨就绪的通知在其之后才回到 GUI 线程；
//   2. 在途帧引用的租约被作废（dispose/隐藏释放）即整帧透明或报错。
// 所以租约变动只发生在「让位期」——全部行走原生、surface 已清空。三态：
//   idle       无租约（重建后）
//   preparing  让位期：延后释放窗口外/过期的租约 → 按配额借入 → 等墨就绪
//   live       稳态：零租约变动，逐帧提交
// 窗口内租约全部就绪才整体接管（行侧 gpuLeaseReady 置位）；live 期收到任何
// 未就绪报告即刻整体让位。窗口之外不借——宿主墨池只有 8 页 × 1024²，租约
// 存续期间墨被钉住；容量够则整曲全借（换行零切换），否则随可见范围滑动，
// 每滑出窗口才让位一次（base/gpu-leases.mjs）。
// 行侧显示用的 GlyphRun 恒为 static 模式（AmlLineView），让位/交还原生永远
// 合法：显示行自身不切 canvas 模式，一帧出错后交还时才有 pose 可收。
//
// 多 pass 的清屏/叠加：可见的每行各占一页图集、各成一个 pass，而宿主对清屏
// 的 surface pass 一律先清空工作纹理再画（GpuRhiTargets.cpp
// buildRenderTarget）。只有第一个 pass 清屏，其余 load 叠加。
//
// 回退：持续性失败（能力不可用、资源创建失败、租约持续报错、提交持续被
// 拒、surface 持久错误）经 fail() 锁存到 failure，AmlLyricView 卸载本渲染器
// 并整体回到 QML 切片路径——两路互斥，绝不双画（spectrum-visualizer
// Layer.qml 同模式）。瞬态失败（帧级 surface 错误、import 前置短暂不满足）
// 按次数/时间窗容忍，让位后重新接管。
//
// 接管自检——提交成功、接管/让位/租约状态全部正常，也证明不了 GPU 实际画
// 出了什么。实机教训：drawFrame 曾让每个 pass 都清屏，7 个 pass 只有最后一
// 个留在屏幕上（上方整片空白），而上述每一种检查都是「正常」。所以接管后
// 回读一次 surface（EchoGpuSurface.readback，取合成后的输出纹理），按
// GpuFrame.planFrame 给出的墨带核对接管行确实有墨：
//   通过     记一条日志，GPU 路径照常
//   对不上   GPU 说画了、surface 上却没有——整体交还原生并丢弃租约，本实例
//            不再接管；视图级连续失败达到上限才 fail() 锁存（通过即清零）
//   没结论   回读被拒/失败/超时/格式不符，或回读期间行在动——不影响 GPU 路径
// 回读是实打实的 GPU 回传：每个渲染器实例至多请求几次，墨带静止若干帧后才
// 发，皮肤页面生命周期内的总次数记在 AmlLyricView 上。自检自身的异常一律
// 就地吞掉——QML 警告即皮肤下线，护栏不得成为新的故障源。
Item {
    id: renderer

    required property EchoPluginContext plugin
    // 宿主 AmlLyricView（groupAt/groupCount 入口）与 LyricFlow（live 等）
    property var view: null
    property var flow: null
    // 失败锁存：非空 = GPU 路径已停用，等待宿主卸载
    property string failure: ""
    // 首帧正向日志（只打一次，避免逐帧刷日志）
    property bool frameLogged: false
    // 销毁标记：租约回调是延迟闭包，析构流程开始后不得再推进状态机
    property bool tornDown: false

    // 实例容量（字形实例数上限；超出直接失败回退，宁可回退不可静默截断）
    readonly property int instanceCapacity: 4096
    readonly property int instanceBytes: GpuFrame.INSTANCE_BYTES * instanceCapacity
    // 每帧新增租约上限：ink 页 canvas 准备走宿主全局队列（上限 32 个任务，
    // 超限即报错拒备），激活瞬间全量借出会撑爆队列（实机 16:19 教训）
    readonly property int leaseImportsPerFrame: 3
    // 同时在等墨就绪的行数上限。canvas 准备每行多个任务，一次全借会挤爆
    // 宿主 32 任务队列 → 准备被拒 → 无墨（18:18 事故）
    readonly property int candidateBudget: 4
    // 租约连续错误锁存阈值：准备窗口期的校验拒绝是瞬态的（一两个 changed
    // 内自愈），连续超过阈值才认定持久失败。
    // 10 是历史等效值：早先每份错误报告会在 changed 闭包与 leaseReported 里
    // 各推进一次计数，>20 实际约 11 份就锁存；计数合并为单点后阈值取 10
    readonly property int leaseErrorStreakLimit: 10
    // 提交连续失败阈值：切歌/页面重建的代际切换会让本帧租约页失效（暂态），
    // 连续超过阈值才认定持久失败。绝不因一次切歌就永久回退
    readonly property int submitStreakLimit: 30
    property int submitStreak: 0
    // import 拒绝重试窗口（毫秒墙钟）：宿主 importGlyphAtlas 的前置（活动
    // 插件/上下文/窗口）在 presentation 授权往返与孵化竞态中会短暂不满足
    //（实机 17:12-17:14 三次就绪后 ~600ms 必失败的观察）——暂态拒绝按帧重试，
    // 持续超过窗口才锁存回退。按时间而非次数计：每帧最多借 3 行，次数预算
    // 在高刷屏上几帧就耗尽
    readonly property int importRetryMs: 1500
    // 连续被拒的起点（0 = 未在拒绝中；任一次借出成功即清零）
    property real importFailingSince: 0
    // 累计被拒次数：只用于日志节流
    property int importFailures: 0
    // 帧级 surface 错误的容忍窗（见 EchoGpuSurface.onStatusChanged）：时间窗内
    // 收到超过上限份出错报告才认定持久故障。零星出错是瞬态
    readonly property int surfaceErrorReportLimit: 20
    readonly property int surfaceErrorWindowMs: 2000
    property int surfaceErrorReports: 0
    property real surfaceErrorSince: 0

    // ---- 接管纪律状态机（见文件头）----
    readonly property int phaseIdle: 0
    readonly property int phasePreparing: 1
    readonly property int phaseLive: 2
    property int phase: phaseIdle
    // 行下标 → 租约条目 {index, line, lease, token, ready, error, streak, text,
    // width, dead}。待释放的条目移入 releases 后即不在表中
    property var leases: new Map()
    // 延后释放队列 [{entry, due}]：让位清屏之后隔 releaseDelayTicks 个 tick
    // 才真正 dispose——同步顺序是 tick N → sync N（此时 render N−1 已完成）→
    // tick N+1，留 2 个 tick 保证引用旧租约的帧已经画完（硬约束 2）
    property var releases: []
    property int leaseToken: 0
    property int tickCount: 0
    // 让位期起点 / 最近一次「有租约就绪」的时刻（看门狗的基数）
    property real holdSince: 0
    property real progressAt: 0
    // 不早于此时刻接管（毫秒墙钟）：出错后等 surface 稳定
    property real liveNotBefore: 0
    // surface 上还有未清的旧内容
    property bool frameDirty: false
    // 最近一次成功提交的帧带实例：此后转为无实例时须清屏一次——且只清一次
    //（全部行滚出视口时不必每帧提交空帧）
    property bool frameHasInk: false
    // 本帧在屏且可交 GPU 的行下标（maintain 每帧重算，drawFrame 复用）
    property var visibleNow: []
    // 行下标 → 租约失败次数；达 brokenLimit 的行本次重建周期内不再借
    property var broken: new Map()
    // 墨池预算（纹素）：租约报预算超限时对半收缩
    property real texelBudget: GpuLeases.POOL_TEXELS * GpuLeases.BUDGET_FRACTION
    // 当前预算能容纳的行数（每批开始时按最宽的行重估）
    property int capacity: 1
    // 墨源数量：滞后于 groupCount，延后释放队列清空后才跟随（见
    // holdForRebuild / syncInkSources）
    property int inkCount: 0
    property int yieldLogged: 0
    // 让位期里墨迟迟不就绪：stall = 400ms 无进展即丢掉未就绪的租约重借并
    // 给该行计一次失败（页面恢复后宿主重备、偶发的准备卡顿）；hold = 整批
    // 超时，仍未就绪的行计一次失败，一个都没就绪过则整窗放弃
    readonly property int stallMs: 400
    readonly property int holdTimeoutMs: 2500
    readonly property int releaseDelayTicks: 2
    readonly property int brokenLimit: 3
    readonly property int settleMs: 120
    readonly property int yieldLogLimit: 20

    // ---- 接管自检（见文件头）----
    // 最近一帧实际画出的各行墨带（GpuFrame.planFrame.bands）
    property var bands: []
    // 墨带连续静止的帧数：回读的是其后一两帧的画面，行在动就对不上
    property int bandsStable: 0
    // 在途的回读请求 {op, bands, done}。done 由完成回调与 dispose 置位：渲染
    // 器销毁后回调只看它，不再触碰本对象
    property var checkOp: null
    // 本实例已发出的回读请求数 / 已有结论（其后不再请求）
    property int checkAttempts: 0
    property bool checkDone: false
    // 自检未通过：本实例不再接管（租约全部交还，行恒为原生）
    property bool mistrusted: false
    // 墨带静止这么多帧才回读
    readonly property int checkStableFrames: 6
    // 每个实例最多请求几次（行在动/回读失败会白花一次）
    readonly property int checkAttemptLimit: 3
    // 视图级（跨实例）回读总次数上限
    readonly property int checkLimit: 6
    // 视图级连续失败达到此数才锁存回退
    readonly property int checkFailLimit: 3
    // 请求与完成之间墨带允许的位移（逻辑 px）
    readonly property real checkSlopPx: 2
    // 单次回读的区域上限（字节）：宿主单次 ≤ 16 MiB、在途预算按 2 倍计
    readonly property int checkReadBudget: 12582912

    // 远行模糊 σ（逻辑 px）= AMLL 渲染端 min(5, blur)——CSS blur(B) 的
    // 高斯标准差即 B（lyric-group.ts:184）
    function blurSigma(blur: real): real {
        return Math.min(5, Math.max(0, blur));
    }
    // σ → 图集 mip 级（canvas 租约四级：DPR、/2、/4、/8）。级只是降采样源，
    // 模糊在 glyph.frag 里以 7×7 高斯完成；选最精细的、使 σ ≤ 2 纹素的级
    // （±3 tap 覆盖 ±1.5σ）。旧做法按档直接取 1/4、1/8 级单 tap 放大 = 马赛克
    function blurLevel(sigma: real, dpr: real): int {
        const physical = sigma * dpr;
        return physical <= 2 ? 0 : Math.min(3, Math.ceil(Math.log2(physical / 2)));
    }
    function fail(reason: string): void {
        if (failure.length === 0) {
            failure = reason;
            console.warn('[apple-music-style] GPU renderer disabled:', reason);
        }
    }
    function own(resource: EchoGpuResource): EchoGpuResource {
        if (resource)
            gpuResources.push(resource);
        return resource;
    }
    // —— 资源 ——（不得叫 resources：会覆盖基类 Item.resources）
    property var gpuResources: []
    property EchoGpuResource instanceBuffer: null
    property EchoGpuResource sampler: null
    property EchoGpuResource pipeline: null
    property EchoGpuResource clearPipeline: null
    // setup() 是否已完成。仅 dispose() 置回 false：宿主 graphics 作用域换掉时
    // 本渲染器不会自动重建资源，失败即按视图生命周期锁存（见 AmlLyricView.gpuFail）
    property bool setupDone: false
    function setup(): void {
        const gpu = plugin.graphics;
        if (!gpu) {
            fail("graphics unavailable");
            return;
        }
        if (gpu.capabilities.state === "unavailable") {
            fail(gpu.capabilities.reason || "backend unavailable");
            return;
        }
        if (gpu.capabilities.instancing === false) {
            fail("instancing unsupported");
            return;
        }
        instanceBuffer = own(gpu.createBuffer({
                size: instanceBytes,
                usage: ["vertex"],
                format: "float32"
            }));
        sampler = own(gpu.createSampler({
                minFilter: "linear",
                magFilter: "linear"
            }));
        const attributes = [];
        for (let i = 0; i < 8; ++i)
            attributes.push({
                    "location": i,
                    "offset": i * 16,
                    "format": "float4"
                });
        pipeline = own(gpu.createRenderPipeline({
                vertexShader: "shaders/glyph.vert.qsb",
                fragmentShader: "shaders/glyph.frag.qsb",
                blend: "alpha",
                topology: "triangle-strip",
                vertexLayout: {
                    "bindings": [{
                            "stride": GpuFrame.INSTANCE_BYTES,
                            "stepMode": "instance"
                        }],
                    "attributes": attributes
                }
            }));
        clearPipeline = own(gpu.createRenderPipeline({
                vertexShader: "shaders/clear.vert.qsb",
                fragmentShader: "shaders/clear.frag.qsb",
                blend: "none",
                topology: "triangle-strip"
            }));
        if (!instanceBuffer || !sampler || !pipeline || !clearPipeline) {
            fail(gpu.errorMessage || "resource creation failed");
            return;
        }
        setupDone = true;
        // 正向证据：日志里只有失败没有成功时，无法区分「在跑且视觉等价」与
        // 「静默没跑」——首次就绪打一条（backend 来自 RHI，如 d3d11）
        console.log('[apple-music-style] GPU renderer ready, backend='
                        + (gpu.capabilities.backend || '?') + ', surface=' + surface.status.state);
    }

    // —— 行/租约辅助 ——
    function lineAt(index: int): var {
        const group = view.groupAt(index);
        return group && group.gpuLine ? group.gpuLine : null;
    }
    // 行是否可交 GPU：在屏、开关开、塑形一致（__sweepCapable 是行侧的声明
    // 式不变量，只许命令式读取——见 AmlLineView.gpuLeaseReady 注）
    function eligible(line: var): bool {
        if (!line || line.culled || !line.gpuActive)
            return false;
        return line.__sweepCapable === true;
    }
    // 接管标记（行侧 GlyphRun 的 opacity/poses 由 gpuDrawn ← gpuLeaseReady
    // 门控）只能由本渲染器写；行视图可能已随重建销毁，写入包 try
    function setLeased(line: var, drawn: bool): void {
        if (!line)
            return;
        try {
            if (line.gpuLeaseReady !== drawn)
                line.gpuLeaseReady = drawn;
        } catch (error) {
            // 行已销毁
        }
    }
    // 备墨只取决于这些字体字段——宿主 styledUiFont 也是按它们重建 QTextLayout
    // （UiTypography.cpp:9）。QML 的 font 是值包装，没有可靠的相等比较，取签名。
    function fontSignature(f: var): string {
        if (!f)
            return "";
        return f.family + "|" + f.pixelSize + "|" + f.pointSize + "|" + f.weight + "|"
                + (f.bold ? 1 : 0) + "|" + (f.italic ? 1 : 0) + "|" + f.letterSpacing;
    }
    // 借出时的墨与显示行是否仍一致：文本/换行宽度/字体变了，墨就作废。
    // 字体必须参与比较：字重只改 QFont，CJK 下 advance 宽度几乎不变，早先只比
    // text/width 时「字体粗细」调完毫无反应——实机 2026-12-20 暂停态同一行
    // 849→900 逐像素相同（ink 5045/5045），而重借后 300→900 是 2939→6582。
    function entryStale(entry: var, line: var): bool {
        return !line || entry.text !== line.text || entry.width !== line.width
                || entry.font !== fontSignature(line.font);
    }
    function leaseErrorText(): string {
        // importGlyphAtlas null 无直接错误串：引用 graphics.errorMessage 兜底
        return plugin.graphics ? (plugin.graphics.errorMessage || "importGlyphAtlas failed")
                               : "importGlyphAtlas failed";
    }
    // 租约包装器是否仍可用。宿主在 presentation 重建 / 窗口切换 / GlyphRun
    // 销毁时自动 dispose 并 deleteLater 租约（EchoGpuGlyphAtlas.cpp:130），
    // JS 侧残留的包装器任何属性访问都会抛 TypeError——统一在此 try 兜住。
    function leaseAlive(entry: var): bool {
        if (!entry || !entry.lease)
            return false;
        try {
            return entry.lease.active === true;
        } catch (error) {
            return false;
        }
    }
    function markBroken(index: int): void {
        broken.set(index, (broken.get(index) || 0) + 1);
    }
    // 让位：已接管的行全部交还原生。不在此清屏——由调用方按 surface 是否
    // 在跑决定是否立即提交空帧
    function retract(): void {
        // 墨带作废：在途的回读对不上时不下结论（见 finishSelfCheck）
        bands = [];
        bandsStable = 0;
        for (const entry of leases.values())
            setLeased(entry.line, false);
        if (phase === phaseLive) {
            holdSince = Date.now();
            progressAt = holdSince;
            yieldLogged = yieldLogged + 1;
            if (yieldLogged <= yieldLogLimit)
                console.log('[apple-music-style] GPU yield: reason=yield, leased=' + leases.size);
        }
        if (phase === phaseIdle)
            return;
        phase = phasePreparing;
        frameDirty = true;
    }
    function clearSafely(): void {
        try {
            frameDirty = !clearFrame();
            if (!frameDirty)
                frameHasInk = false;
        } catch (error) {
            // surface 包装器已失效：由 !gpu.active / 销毁路径收口
            frameDirty = true;
        }
    }
    // 全部交还原生并丢弃租约引用——只清 JS 引用，不调宿主 dispose()。调用点
    // 都是作用域已退休/对象已失效的路径：租约是 surface 的子 QObject，宿主在
    // windowChanged/source destroyed/sessionInvalidated 上挂了自动回收，此时
    // 再调 dispose() 即对已删对象调方法 → TypeError → 皮肤加载失败（实机
    // 18:01:45 事故）。EchoGpuResource 同理由 graphics 作用域退休统一回收
    function releaseAll(): void {
        retract();
        leases.clear();
        releases = [];
        phase = phaseIdle;
    }
    function dispose(): void {
        // 析构：行视图可能已先销毁，交还经 setLeased 的 try 兜住；不提交空帧
        //（surface 随本组件一并销毁）。租约随 surface 销毁，由宿主自动回收
        tornDown = true;
        if (checkOp)
            checkOp.done = true;
        checkOp = null;
        for (const entry of leases.values())
            setLeased(entry.line, false);
        leases.clear();
        releases = [];
        phase = phaseIdle;
        // 宿主按 cost() 把 buffer/纹理/管线计在 graphics 作用域的对象与显存预算
        // 上，只在 context 退休/sessionInvalidated 统一回收。本渲染器随 Loader
        // 反复销毁重建（切到无词曲、最小化、离开歌词页都会翻 gpuEnabled），只清
        // 引用就是每轮泄 4 个对象，达 256 对象 / 64 MiB 后 create* 返回 null →
        // 本会话 GPU 通路永久下线。dispose() 在宿主侧幂等（EchoPluginGraphics
        // .cpp 的 if (m_active)）；作用域已退休时包装器可能已随对象删除，访问即
        // 抛，故逐条 try + active 守卫——对照 releaseAll 的 18:01:45 事故纪律
        const owned = gpuResources;
        gpuResources = [];
        setupDone = false;
        for (let i = 0; i < owned.length; ++i) {
            try {
                if (owned[i] && owned[i].active === true)
                    owned[i].dispose();
            } catch (error) {
                // 资源已随作用域销毁，宿主本就不再计费
            }
        }
    }
    // 重建入口（AmlLyricView.notifyGroupsChanged 在清零 groupCount 之前调）：
    // 行视图即将整体销毁。交还并清屏，租约走延后释放队列；墨源不跟随
    // groupCount 立即销毁——墨源销毁时宿主同步 dispose 其租约，而渲染线程
    // 可能正在画引用它们的上一帧（整帧报错）。inkCount 由 syncInkSources
    // 在租约落定之后才更新，重建后的前几帧由原生绘制
    function holdForRebuild(): void {
        if (tornDown)
            return;
        const hadContent = phase === phaseLive || frameDirty;
        const due = tickCount + releaseDelayTicks;
        // 行视图即将销毁：旧墨带与在途的回读随之作废
        bands = [];
        bandsStable = 0;
        if (checkOp)
            checkOp.done = true;
        checkOp = null;
        for (const entry of leases.values()) {
            setLeased(entry.line, false);
            // dead：其后的 changed（宿主重备/回收）不再推进状态机
            entry.dead = true;
            releases.push({
                "entry": entry,
                "due": due
            });
        }
        leases.clear();
        broken.clear();
        phase = phaseIdle;
        // surface 未在跑时不提交，记脏留待恢复后的首帧清屏
        if (hadContent && setupDone && surface.status.available)
            clearSafely();
        else if (hadContent)
            frameDirty = true;
    }
    // 墨源跟随行数——只在延后释放队列清空之后（理由同 holdForRebuild）。
    // 多出来的墨源此刻才销毁。未借出的墨源零成本：宿主对无消费者的
    // atlasOnly 只保留配置、不排队备墨（GlyphRun::prepareCanvas）
    function syncInkSources(): void {
        const count = view ? view.groupCount : 0;
        if (releases.length === 0 && inkCount !== count)
            inkCount = count;
    }
    // 租约状态报告（宿主 changed 信号的落账，闭包经此回到状态机）
    function leaseReported(entry: var): void {
        if (entry.dead || tornDown || failure.length > 0)
            return;
        if (entry.error.length > 0) {
            // 计数与锁存只在 changed 闭包一处做（早先这里也 +1 并判阈值，同一
            // 份报告推进 2，锁存提前一半）；此处只处理错误带来的预算收缩
            // 墨池超限：收缩窗口预算，本行重借时窗口随之收窄
            if (entry.error.indexOf("budget") >= 0)
                texelBudget = Math.max(GpuLeases.POOL_TEXELS * 0.05, texelBudget * 0.5);
        }
        if (entry.ready)
            progressAt = Date.now();
        // live 期出现任何未就绪的租约 = 宿主即将/已经把整张 surface 清透明：
        // 同一次同步内整体交还原生，否则那一帧 GPU 行整行空白
        if (phase === phaseLive && !entry.ready) {
            retract();
            if (setupDone)
                clearSafely();
        }
    }
    // 租约进入延后释放队列（即期停止使用；dispose 延后 releaseDelayTicks）
    function scheduleRelease(index: int): void {
        const entry = leases.get(index);
        if (!entry)
            return;
        leases.delete(index);
        if (entry.error.length > 0 && !entry.ready)
            markBroken(index);
        setLeased(entry.line, false);
        releases.push({
            "entry": entry,
            "due": tickCount + releaseDelayTicks
        });
    }
    // 自检未通过后的收尾：手里的租约全部进延后释放队列（distrust 已先交还并
    // 提交清屏帧，dispose 仍按让位期同一纪律延后），状态回 idle。maintain 见
    // mistrusted 即调用并返回——不再借墨、不再接管
    function retireLeases(): void {
        visibleNow = [];
        for (const index of Array.from(leases.keys()))
            scheduleRelease(index);
        phase = phaseIdle;
    }
    function disposeEntry(entry: var): void {
        // dead 先置位：dispose() 自身会同步发一次 changed
        entry.dead = true;
        entry.ready = false;
        // 宿主 dispose 即清空已存帧（invalidateGlyphFrame），本帧须补交清屏帧
        frameDirty = true;
        try {
            // 仅对仍存活的租约 dispose（守卫同 leaseAlive）：宿主已回收的
            // 包装器任何方法调用都是 TypeError
            if (entry.lease && entry.lease.active === true)
                entry.lease.dispose();
        } catch (error) {
            // 宿主已回收
        }
        entry.lease = null;
    }
    function runReleases(): void {
        if (releases.length === 0)
            return;
        const keep = [];
        for (let k = 0; k < releases.length; ++k) {
            const item = releases[k];
            if (item.due <= tickCount)
                disposeEntry(item.entry);
            else
                keep.push(item);
        }
        releases = keep;
    }
    // 墨池能容纳多少行：按最宽的行估算（base/gpu-leases.mjs inkEstimate）
    function measureCapacity(): int {
        let worst = 0;
        const dpr = Screen.devicePixelRatio || 1;
        for (let i = 0; i < view.groupCount; ++i) {
            const line = lineAt(i);
            if (line)
                worst = Math.max(worst, GpuLeases.inkEstimate(line.width, line.textHeight, dpr));
        }
        return worst > 0 ? Math.max(1, Math.floor(texelBudget / worst)) : 1;
    }
    // 进入让位期，开始一批租约变动
    function beginBatch(): void {
        retract();
        // idle 起步（重建后首批）没有可交还的行，retract 到 idle 即返回、不
        // 推进状态——必须在这里显式进入 preparing。否则首批只要没当场全部
        // 就绪（实际上总是如此），phase 一直停在 idle，下一帧又按 idle 重开
        // 批次，让位期起点被反复清零，看门狗与整批超时永不触发
        phase = phasePreparing;
        holdSince = Date.now();
        progressAt = holdSince;
        capacity = measureCapacity();
    }
    // 给行借墨源租约。墨源先武装（文本/字体/换行宽度与显示行一致）再借：
    // 租约首份快照即本行文本；返回 false = 本帧未借出（暂态，按帧重试）
    function importLine(index: int): bool {
        const line = lineAt(index);
        const source = inkSources.itemAt(index) as GlyphRun;
        if (!line || !source)
            return false;
        source.font = line.font;
        source.width = line.width;
        source.height = line.textHeight;
        // 零预算：辉光/遮罩全在 shader，ink 页只有纯 coverage 四级 mip；
        // canvas 模式本就拒收身体模糊
        source.runs = [{
                "key": "line",
                "text": line.text,
                "maxWidth": Math.min(4096, Math.max(1, line.width)),
                "maxHaloRadius": 0,
                "maxBlur": 0
            }];
        const lease = surface.importGlyphAtlas(source);
        if (!lease) {
            // 暂态拒绝：按帧重试（本行保持原生绘制），持续超过时间窗才锁存；
            // 首次与每逢 30 次打印各前置状态，定位具体失败条件。window 不是
            // Q_PROPERTY——QML 里读 item.window 恒为 undefined，须经 Window
            // 附加属性读
            const now = Date.now();
            ++importFailures;
            if (importFailingSince === 0)
                importFailingSince = now;
            if (now - importFailingSince > importRetryMs) {
                fail(leaseErrorText());
                return false;
            }
            if (importFailures === 1 || importFailures % 30 === 0) {
                const surfaceWindow = surface.Window.window;
                const sourceWindow = source.Window.window;
                console.warn('[apple-music-style] importGlyphAtlas retry ' + importFailures
                             + ' (' + Math.round(now - importFailingSince) + 'ms): surfaceWindow='
                             + (surfaceWindow !== null)
                             + ' sourceWindow=' + (sourceWindow !== null)
                             + ' sameWindow=' + (surfaceWindow !== null && sourceWindow !== null
                                                    ? surfaceWindow === sourceWindow
                                                    : '?')
                             + ' pluginActive=' + plugin.active + ' graphicsActive='
                             + (plugin.graphics ? plugin.graphics.active : '?')
                             + ' surface=' + surface.status.state);
            }
            return false;
        }
        importFailures = 0;
        importFailingSince = 0;
        const entry = {
            "index": index,
            // 反查行：交还时要撤该行的 gpuLeaseReady
            "line": line,
            "lease": lease,
            // 页键前缀：planFrame 按「租约 × 页」分 pass
            "token": String(++leaseToken),
            "ready": lease.ready === true,
            "error": "",
            // 连续错误计数：瞬态校验拒绝会自愈——只有连续多次仍错才锁存回退
            "streak": 0,
            "text": line.text,
            "width": line.width,
            // 武装墨源时用的字体签名（entryStale 的第三项）
            "font": fontSignature(line.font),
            "dead": false
        };
        const pending = entry;
        const handle = lease;
        // 闭包显式捕获：延迟回调里不依赖组件作用域解析（QML V4 对此不
        // 保证）；宿主对象只读属性，dispose 只经 disposeEntry 的守卫
        const self = renderer;
        const streakLimit = leaseErrorStreakLimit;
        handle.changed.connect(function() {
            try {
                if (pending.dead || self.tornDown)
                    return;
                pending.ready = handle.ready === true;
                pending.error = handle.errorString || "";
                if (pending.error.length > 0) {
                    pending.streak = pending.streak + 1;
                    if (pending.streak > streakLimit)
                        self.fail(pending.error);
                } else {
                    pending.streak = 0;
                }
                self.leaseReported(pending);
            } catch (error) {
                // 包装器已失效或渲染器已销毁：该租约不再可用
                pending.ready = false;
                pending.dead = true;
            }
        });
        leases.set(index, entry);
        return true;
    }
    // 滚动抑制窗：可见范围还在移动（在屏行首尾下标在变）或手势未落定时，
    // 不因「窗口滑出」开新批次。快滚与自动回位每滑过一次租约窗口都要交还全部
    // 租约再逐帧重借（每帧 3 行、在途 4 行上限，借入当帧宿主整张 surface 清
    // 透明），真机 2026-12-20 实测一次滑动 hold 最长 2308ms、单帧 gap 峰值
    // 1.6s——这就是用户报的「快滚与回位掉帧」。冻结期间新入屏的行按既有
    // mixed 规则走原生（drawFrame 对无租约行 setLeased(false)），静止满 quiet
    // 帧后一次性接管，落定帧全部行已就绪，观感与稳态一致。
    // 按帧计数而非墙钟：让位代价本身按帧推进，且宿主 60/180Hz 下都应等到
    // 画面真的停住。墨过期 / 未就绪（字体改重、窗口切换）不受本门影响——
    // 那种让位是正确性要求，必须照做。
    readonly property int churnQuietFrames: 120
    property int churnTick: 0
    property int churnMovedTick: 0
    property int churnFirst: -2
    property int churnLast: -2
    function churn(): bool {
        const first = visibleNow.length > 0 ? visibleNow[0] : -1;
        const last = visibleNow.length > 0 ? visibleNow[visibleNow.length - 1] : -1;
        if (first !== churnFirst || last !== churnLast) {
            churnFirst = first;
            churnLast = last;
            churnMovedTick = churnTick;
        }
        const c = view ? view.core : null;
        const eng = c ? c.scrollEngine : null;
        return (eng && eng.isInteracting) || churnTick - churnMovedTick < churnQuietFrames;
    }
    // 每帧状态机推进：回收失效租约 → 判定是否需要让位 → 让位期推进批次
    function maintain(): void {
        ++churnTick;
        // 租约回收：行/墨源销毁、窗口切换后宿主已自行 dispose——JS 侧只剔除
        // 引用。被回收的行若仍在屏，下面的 missing 判定会让位重借
        const held = Array.from(leases.keys());
        for (let k = 0; k < held.length; ++k) {
            if (!leaseAlive(leases.get(held[k])))
                leases.delete(held[k]);
        }
        if (mistrusted) {
            // 自检未通过（distrust 已交还并清屏）：本实例不再接管
            retireLeases();
            return;
        }
        visibleNow = [];
        let missing = false;
        // slidOnly：让位是否只由「可见范围滑出租约窗口」引起。墨过期或未就绪
        // （字体改重、窗口切换、宿主回收位图）是正确性让位，任何门都不能拦。
        let slidOnly = true;
        for (let i = 0; i < view.groupCount; ++i) {
            const line = lineAt(i);
            if (!eligible(line))
                continue;
            visibleNow.push(i);
            if (missing && !slidOnly)
                continue;
            const entry = leases.get(i);
            if (!entry)
                missing = (broken.get(i) || 0) < brokenLimit;
            else if (!entry.ready || entryStale(entry, line)) {
                missing = true;
                slidOnly = false;
            }
        }
        // 离开视口的行撤下接管标记：行已不画，标记与事实保持一致
        for (const entry of leases.values()) {
            if (visibleNow.indexOf(entry.index) < 0)
                setLeased(entry.line, false);
        }
        if (phase === phaseLive) {
            // 让位条件：在屏行没有可用租约（窗口滑出 / 墨过期）。未就绪的
            // 情形回调里已让位，这里只是兜底
            if (!missing)
                return;
            // 快滚与自动回位期间不做「仅因窗口滑出」的让位重借：一次滑动会连续
            // 滑过窗口，逐次交还 24 条租约再逐帧重借（每帧 3 行、在途 4 行，
            // 借入当帧宿主整张 surface 清透明），实测就是那记卡顿。冻结期间
            // 新入屏的行按既有 mixed 规则走原生，静止满 quiet 帧后一次性接管。
            // 在途批次（phasePreparing）不受此门影响，一定推进到完成。
            if (slidOnly && churn())
                return;
            beginBatch();
        } else if (phase === phaseIdle) {
            if (visibleNow.length === 0)
                return;
            beginBatch();
        }
        stepBatch();
    }
    // 让位期推进一批租约变动（先放后借 → 等就绪 → 接管）
    function stepBatch(): void {
        const now = Date.now();
        // 旧租约落定前不借新墨：墨池按租约钉住，先放后借（到期释放由
        // renderFrame 每帧开头的 runReleases 处理）
        if (releases.length > 0)
            return;
        // 没有在屏可交 GPU 的行：不动租约（已有的留着，滚回即用；不借新的）
        if (visibleNow.length === 0 && phase !== phaseLive)
            return;
        const first = visibleNow.length > 0 ? visibleNow[0] : -1;
        const last = visibleNow.length > 0 ? visibleNow[visibleNow.length - 1] : -1;
        const plan = GpuLeases.planWindow(view.groupCount, first, last, capacity);
        const held = Array.from(leases.keys());
        if (!plan) {
            // 没有可交 GPU 的行：清场回 idle
            for (let k = 0; k < held.length; ++k)
                scheduleRelease(held[k]);
            if (leases.size === 0 && releases.length === 0)
                phase = phaseIdle;
            return;
        }
        // 窗口外 / 墨过期 / 报错的租约 → 延后释放
        for (let k = 0; k < held.length; ++k) {
            const index = held[k];
            const entry = leases.get(index);
            if (index < plan.lo || index >= plan.hi || entry.error.length > 0 ||
                    entryStale(entry, lineAt(index)))
                scheduleRelease(index);
        }
        if (releases.length > 0)
            return;
        // 借入：窗口内尚无租约的行，离可见范围近的先借（可见行当帧就要）
        const wanted = [];
        let awaiting = 0;
        for (let i = plan.lo; i < plan.hi; ++i) {
            const entry = leases.get(i);
            if (!entry) {
                if ((broken.get(i) || 0) < brokenLimit)
                    wanted.push(i);
            } else if (!entry.ready) {
                ++awaiting;
            }
        }
        const order = GpuLeases.importOrder(wanted, first, last);
        let imports = 0;
        for (let k = 0; k < order.length; ++k) {
            if (imports >= leaseImportsPerFrame || awaiting >= candidateBudget)
                break;
            if (failure.length > 0)
                return;
            if (importLine(order[k])) {
                ++imports;
                ++awaiting;
            }
        }
        if (awaiting > 0 && now - progressAt > stallMs) {
            // 看门狗：墨迟迟不就绪（页面恢复后的重备卡住、偶发的准备卡顿）
            // ——丢掉未就绪的租约重借，并给该行计一次失败：备墨偏慢的机器上
            // 重借同样等不到，计失败让它在 brokenLimit 轮内退出，不无限空转
            progressAt = now;
            const waiting = Array.from(leases.keys());
            for (let k = 0; k < waiting.length; ++k) {
                const entry = leases.get(waiting[k]);
                if (!entry.ready) {
                    if (entry.error.length === 0)
                        markBroken(waiting[k]);
                    scheduleRelease(waiting[k]);
                }
            }
            return;
        }
        let done = awaiting === 0;
        for (let k = 0; done && k < wanted.length; ++k)
            done = leases.has(wanted[k]);
        if (!done) {
            // 整批超时。手里一个就绪的租约都没有 = 备墨通道根本没在交付：
            // 整窗计失败、放弃本批（本重建周期内全部原生），不逐行空转；否则
            // 只给仍未就绪的行计一次失败（未达上限的下一批重试）
            if (now - holdSince > holdTimeoutMs) {
                holdSince = now;
                progressAt = now;
                const waiting = [];
                let anyReady = false;
                for (const entry of leases.values()) {
                    if (entry.ready)
                        anyReady = true;
                    else
                        waiting.push(entry);
                }
                if (!anyReady) {
                    for (let i = plan.lo; i < plan.hi; ++i)
                        broken.set(i, brokenLimit);
                } else {
                    for (let k = 0; k < waiting.length; ++k) {
                        // 报错的由 scheduleRelease 计失败，不重复计
                        if (waiting[k].error.length === 0)
                            markBroken(waiting[k].index);
                    }
                }
                for (let k = 0; k < waiting.length; ++k)
                    scheduleRelease(waiting[k].index);
            }
            return;
        }
        // surface 刚出过错：稳一稳再接管
        if (now < liveNotBefore)
            return;
        if (leases.size === 0) {
            // 窗内已无一可借（全部达失败上限）：没有 GPU 可画的内容，回 idle
            phase = phaseIdle;
            return;
        }
        phase = phaseLive;
        console.log('[apple-music-style] GPU take-over: leased=' + leases.size + ' window='
                        + (plan.hi - plan.lo) + (plan.full ? ' (full)' : '') + ' hold='
                        + (now - holdSince) + 'ms');
    }
    // 每帧渲染：ticker 提交弹簧/透明度后调用。收集 → 打包 → 上传 → 提交。
    function renderFrame(): void {
        if (failure.length > 0 || !view || tornDown)
            return;
        ++tickCount;
        // graphics 作用域被重建（presentation 切换/账号变化）：buffer/sampler/
        // pipeline 全部随旧作用域退休，本实例不会复用它们，也不会在此重建——
        // setupDone 只由 dispose() 复位，复活后 surface.status.available 恒假，
        // 本渲染器停在下面的可用性早退上，直到 Loader 换新实例重走 setup()。
        // 旧包装器不 dispose（作用域自管回收），这里只丢弃引用
        const gpu = plugin.graphics;
        if (!gpu || !gpu.active) {
            releaseAll();
            return;
        }
        if (!setupDone) {
            setup();
            if (!setupDone) {
                releaseAll();
                return;
            }
        }
        const status = surface.status;
        // 终态才锁存：unavailable（软件渲染无 RHI），以及 error 且 available 已
        // 撤销（渲染目标超限/超预算，宿主 syncActivity 的持久拒绝）。
        // available 仍为 true 的 error 是帧级渲染错误，不计入锁存——由
        // onStatusChanged 按报告份数计数，持续出错才回退。waiting/suspended
        //（未激活/暂停）是暂态——等下帧，不锁存（实机 16:12 曾把暂停态误
        // 锁存成失败）
        if (status.state === "unavailable" || (status.state === "error" && !status.available)) {
            fail(status.reason || "surface " + status.state);
            releaseAll();
            return;
        }
        if (!status.available) {
            // 未激活（暂停/页面未呈现/首帧前）：租约留在手里，宿主恢复时经
            // activityChanged 自动重备；行先交还原生，不提交（surface 未在跑）
            retract();
            return;
        }
        runReleases();
        syncInkSources();
        maintain();
        if (failure.length > 0)
            return;
        if (phase === phaseLive)
            drawFrame();
        else if (frameDirty || phase === phasePreparing || releases.length > 0)
            // 租约变动期每帧重申清屏：宿主每逢租约 publish/refresh/dispose 都
            // 清空已存帧（invalidateGlyphFrame），空帧零 pass、工作纹理不清却
            // 照常合成——上一首画进去的歌词会重新露出来
            clearSafely();
    }
    function drawFrame(): void {
        const lines = [];
        for (let k = 0; k < visibleNow.length; ++k) {
            const index = visibleNow[k];
            const group = view.groupAt(index);
            const line = group ? group.gpuLine : null;
            const entry = leases.get(index);
            if (!entry) {
                // 报错弃借/已达失败上限的行：原生绘制
                setLeased(line, false);
                continue;
            }
            // 就绪且无错才接管。错误串/就绪读取包 try：包装器失效时该行留在
            // 原生路径。注意此处**只读不写** gpuLeaseReady——接管标记必须在
            // 本帧确实产出并提交了该行实例之后才置位（见下方收口），否则
            // 「租约 ready 但本帧没画出来」的窗口里 opacity 已归 0、原生已隐藏
            // = 该行整行空白（实机切歌后上半区空白事故）
            let usable = false;
            try {
                usable = entry.ready && entry.lease.ready && !entry.lease.errorString;
            } catch (error) {
                usable = false;
            }
            if (!usable) {
                // live 期出现未就绪/已失效的租约（回调尚未送达）：整体让位，
                // 本帧起全部原生
                retract();
                clearSafely();
                return;
            }
            const sigma = blurSigma(group.blur);
            const level = blurLevel(sigma, Screen.devicePixelRatio || 1);
            let frame = null;
            // 行原点 = 当前屏幕位置（mapToItem 含组弹簧位移与行缩放变换）；
            // 组缩放从 x/y 基向量量出（非活动行 97%，transformOrigin Left
            // ——原点已含纵向居中偏移，墨盒坐标乘以它即得 surface 坐标）
            let ox = 0, oy = 0, sx = 0, sy = 0, skew = 0;
            try {
                frame = line.gpuFrameData(entry.lease, level);
                const p0 = line.mapToItem(renderer, 0, 0);
                const px = line.mapToItem(renderer, 1, 0);
                const py = line.mapToItem(renderer, 0, 1);
                ox = p0.x;
                oy = p0.y;
                sx = px.x - ox;
                sy = py.y - oy;
                skew = Math.abs(px.y - oy) + Math.abs(py.x - ox);
            } catch (error) {
                frame = null;
            }
            // 本行本帧没有可画实例（过态/塑形未就绪/mip 级缺失）或变换不是
            // 纯均匀缩放（含斜切/旋转）：交回原生，绝不留下「已接管但没画」
            // 的空洞
            if (!frame || frame.glyphs.length === 0 ||
                    !(sx > 0.5 && sx < 1.5 && Math.abs(sx - sy) < 0.001 && skew < 0.001)) {
                setLeased(line, false);
                continue;
            }
            // 行透明度 = 组 opacity（Behavior 动画值）× edgeFade
            frame.origin = [ox, oy];
            frame.scale = sx;
            frame.alpha = group.opacity * group.edgeFade;
            frame.blur = sigma;
            frame.dim = [line.dimColor.r, line.dimColor.g, line.dimColor.b, line.dimColor.a];
            frame.played = [line.brightColor.r, line.brightColor.g, line.brightColor.b, line.brightColor.a];
            // 页键 = 租约 token + 页下标：planFrame 按键分组，绑定时解析资源
            for (const glyph of frame.glyphs)
                glyph.page = entry.token + "/" + glyph.page;
            lines.push(frame);
        }
        const plan = GpuFrame.planFrame(lines, width, height, 2);
        if (plan.count > instanceCapacity) {
            fail("instance capacity exceeded: " + plan.count);
            return;
        }
        if (plan.count === 0) {
            // 全空帧也要提交（清屏），否则上一帧墨迹滞留。被视口剔除的行
            // 立即交回原生，绝不留下空白。surface 上本就没有墨时不重复提交
            bands = [];
            bandsStable = 0;
            for (let k = 0; k < lines.length; ++k)
                setLeased(lines[k].line, false);
            if (frameHasInk || frameDirty)
                clearSafely();
            return;
        }
        if (!plugin.graphics.writeBuffer(instanceBuffer, plan.data.buffer)) {
            fail("instance buffer upload failed");
            return;
        }
        const passes = [];
        for (const pass of plan.passes) {
            const slash = pass.key.indexOf("/");
            const entry = leaseEntryByToken(pass.key.slice(0, slash));
            // 本帧已提交的页必须仍有效：包装器失效/代际切换一律让位（下批
            // changed 后恢复），绝不 fail 锁存——这是暂态
            let page = null;
            try {
                if (entry && entry.lease.ready)
                    page = entry.lease.pages[Number(pass.key.slice(slash + 1))];
            } catch (error) {
                page = null;
            }
            if (!page || !page.active) {
                retract();
                clearSafely();
                return;
            }
            // 只有第一个 pass 清屏，其余必须 load 叠加：可见的每行各占一页
            // 图集、各成一个 pass，而宿主对清屏的 surface pass 一律先清空
            // 工作纹理再画（GpuRhiTargets.cpp buildRenderTarget：非 load 的
            // surface pass 直接返回默认清屏的 output）。全部清屏时后一行抹掉
            // 前一行，整帧只剩最后一个 pass——实机「7 个 pass 只画出最下面
            // 一行、上方空白」，而接管/提交/状态全部正常
            passes.push({
                "type": "render",
                "pipeline": pipeline.id,
                "loadOp": passes.length === 0 ? "clear" : "load",
                "bindings": [{
                        "binding": 0,
                        "kind": "uniform",
                        "resource": "frame"
                    }, {
                        "binding": 1,
                        "kind": "texture",
                        "resource": page.id,
                        "sampler": sampler.id
                    }],
                "draws": [{
                        "count": 4,
                        "instances": pass.count,
                        "firstInstance": pass.first,
                        "vertexBuffer": instanceBuffer.id
                    }]
            });
        }
        // 提交被拒：切歌/页面重建时代际切换会让本帧引用的租约页失效
        //（宿主报 "Shared GPU resource or lease retired"，GpuRhiRenderer.cpp:
        // 197），这是暂态——按连续次数容忍，并立即整体让位，下批重新接管。
        // 绝不因一次代际切换就永久放弃 GPU 路径
        if (!surface.submit({
            "passes": passes
        })) {
            retract();
            clearSafely();
            submitStreak = submitStreak + 1;
            if (submitStreak > submitStreakLimit)
                fail("submit rejected repeatedly");
            return;
        }
        submitStreak = 0;
        frameHasInk = true;
        // 接管标记只在本帧实例真正提交成功后置位，且仅限 planFrame 实际产出
        // 了实例的行（drawnLines）：行 opacity 由 gpuDrawn 门控（0 = 隐藏
        // 原生），若提前置位而本帧又没画出来（视口剔除/空字形/塑形未就绪），
        // 该行就整行空白（实机切歌后上半区空白事故）。未画出的行交回原生
        for (let k = 0; k < lines.length; ++k) {
            const frame = lines[k];
            setLeased(frame.line, plan.drawnLines.has(frame));
        }
        // 墨带静止若干帧后请求一次回读自检（见文件头）
        if (bandsMatch(bands, plan.bands, 0.01))
            bandsStable = bandsStable + 1;
        else
            bandsStable = 1;
        bands = plan.bands;
        try {
            queueSelfCheck();
        } catch (error) {
            // 自检只是护栏：它自己的异常不得波及渲染（QML 警告即皮肤下线）
            checkDone = true;
            console.warn('[apple-music-style] GPU self-check unavailable: ' + error);
        }
        if (!frameLogged) {
            frameLogged = true;
            console.log('[apple-music-style] GPU frame: instances=' + plan.count + ', passes='
                            + passes.length);
        }
    }
    // ---- 接管自检 ----
    // 墨带逐条相同（同一行对象、上下缘在容差内）且条数一致
    function bandsMatch(a: var, b: var, slop: real): bool {
        if (!a || !b || a.length !== b.length)
            return false;
        for (let k = 0; k < a.length; ++k) {
            if (a[k].line !== b[k].line || Math.abs(a[k].top - b[k].top) > slop
                    || Math.abs(a[k].bottom - b[k].bottom) > slop)
                return false;
        }
        return true;
    }
    // wanted 的每条墨带都仍在 current 里且没动（current 可多不可少）
    function bandsHold(current: var, wanted: var, slop: real): bool {
        if (!current || !wanted)
            return false;
        for (let k = 0; k < wanted.length; ++k) {
            const band = wanted[k];
            let held = false;
            for (let j = 0; j < current.length && !held; ++j) {
                held = current[j].line === band.line
                        && Math.abs(current[j].top - band.top) <= slop
                        && Math.abs(current[j].bottom - band.bottom) <= slop;
            }
            if (!held)
                return false;
        }
        return true;
    }
    // 回读区域（物理 px）：宿主输出纹理 = surface 逻辑尺寸 × DPR，向下取整
    // 必在纹理内。整幅超过单次回读上限时只取靠上的一段（放不下的墨带不核对）
    function checkRegion(): var {
        const dpr = Screen.devicePixelRatio || 1;
        const w = Math.floor(width * dpr);
        const h = Math.floor(height * dpr);
        if (!(w > 0) || !(h > 0))
            return null;
        const rows = w * h * 4 <= checkReadBudget ? h : Math.floor(checkReadBudget / 4 / w);
        return rows > 0 ? { "x": 0, "y": 0, "width": w, "height": rows } : null;
    }
    // 接管后请求一次回读（drawFrame 每帧末尾调）：墨带已静止若干帧、本实例
    // 还没有结论、视图级次数未用完
    function queueSelfCheck(): void {
        if (checkOp || checkDone || mistrusted || failure.length > 0 || tornDown)
            return;
        if (bandsStable < checkStableFrames || checkAttempts >= checkAttemptLimit)
            return;
        // 次数记在视图上：渲染器随切歌重建，上限须跨实例计
        if (!((view.gpuSelfChecks || 0) < checkLimit))
            return;
        // 只核对确实该看得见的行：淡到本来就没几个字节的行、纯空白的行不作数
        const wanted = [];
        for (let k = 0; k < bands.length; ++k) {
            const band = bands[k];
            if (band.weight >= GpuFrame.INK_WEIGHT_MIN
                    && /\S/.test(String(band.line.text || "")))
                wanted.push({ "line": band.line, "top": band.top, "bottom": band.bottom });
        }
        if (wanted.length === 0)
            return;
        const region = checkRegion();
        if (!region) {
            checkDone = true;
            return;
        }
        view.gpuSelfChecks = (view.gpuSelfChecks || 0) + 1;
        ++checkAttempts;
        let op = null;
        try {
            op = surface.readback(null, region);
        } catch (error) {
            op = null;
        }
        if (!op) {
            selfCheckUnavailable("readback rejected");
            return;
        }
        const request = { "op": op, "bands": wanted, "done": false };
        const self = renderer;
        // 闭包显式捕获 + 全包 try：延迟回调里不依赖组件作用域解析；渲染器
        // 销毁后回调仍可能到达，不得抛未捕获异常（QML 警告即皮肤下线）
        try {
            op.completed.connect(function() {
                if (request.done)
                    return;
                request.done = true;
                try {
                    self.finishSelfCheck(request);
                } catch (error) {
                    // 渲染器已销毁或包装器已失效
                }
            });
        } catch (error) {
            selfCheckUnavailable("operation signal unavailable");
            return;
        }
        checkOp = request;
        // 宿主在 readback() 内同步拒绝（surface 未激活/区域超限）时操作已经
        // 终结、completed 早已发过：直接结账
        if (op.state >= 2)
            finishSelfCheck(request);
    }
    // 回读完成：逐墨带数着墨采样
    function finishSelfCheck(request: var): void {
        if (checkOp !== request || tornDown || failure.length > 0)
            return;
        checkOp = null;
        if (mistrusted)
            return;
        const op = request.op;
        try {
            // 2 = Succeeded（EchoPluginOperation）；失败/超时/取消没有结论
            if (op.state !== 2) {
                selfCheckUnavailable(String(op.errorCode || "failed") + " "
                                     + String(op.errorMessage || ""));
                return;
            }
            const result = op.result;
            // HDR 输出是浮点纹理，阈值不适用
            if (!result || result.format !== "rgba8") {
                selfCheckUnavailable("format " + (result ? result.format : "?"));
                return;
            }
            // 宿主把 QByteArray 交给 QML 时是 ArrayBuffer。拿到别的类型说明不是
            // 预期的像素数据（按下标转出来的都是垃圾），不下结论
            if (!(result.data instanceof ArrayBuffer)) {
                selfCheckUnavailable("data type");
                return;
            }
            // 回读期间让位/滚动：画面与墨带对不上，不下结论
            if (!bandsHold(bands, request.bands, checkSlopPx)) {
                if (checkAttempts >= checkAttemptLimit)
                    checkDone = true;
                return;
            }
            const image = {
                "bytes": new Uint8Array(result.data),
                "width": result.width,
                "height": result.height,
                "yUp": result.yUp === true,
                "scale": result.width / width
            };
            if (image.bytes.length < image.width * image.height * 4 || !(image.scale > 0)) {
                selfCheckUnavailable("unexpected readback " + image.bytes.length + "/"
                                     + image.width + "x" + image.height);
                return;
            }
            // 只核对完整落在回读区域内的墨带（大窗口只回读了靠上一段）
            const limit = image.height / image.scale;
            const checked = [];
            for (let k = 0; k < request.bands.length; ++k)
                if (request.bands[k].bottom <= limit)
                    checked.push(request.bands[k]);
            if (checked.length === 0) {
                selfCheckUnavailable("no band inside readback");
                return;
            }
            const verdict = GpuFrame.judgeInk(image, checked);
            checkDone = true;
            if (verdict.blank.length === 0) {
                view.gpuSelfCheckFailures = 0;
                console.log('[apple-music-style] GPU self-check ok: drawn=' + bands.length
                                + ' checked=' + checked.length + ' image=' + image.width + 'x'
                                + image.height);
                return;
            }
            const missing = [];
            for (const k of verdict.blank)
                missing.push(checked[k]);
            distrust(missing, checked, verdict.counts, image);
        } catch (error) {
            selfCheckUnavailable(String(error));
        }
    }
    // 没有结论（回读被拒/失败/超时/格式不符）：不影响 GPU 路径，只是这次
    // 没核对成
    function selfCheckUnavailable(reason: string): void {
        if (checkAttempts >= checkAttemptLimit)
            checkDone = true;
        console.log('[apple-music-style] GPU self-check unavailable: ' + reason);
    }
    function lineIndex(line: var): int {
        for (const entry of leases.values())
            if (entry.line === line)
                return entry.index;
        return -1;
    }
    // 自检未通过：整体交还原生并清屏，租约全部延后释放（见 retireLeases），本
    // 实例不再接管。视图级连续失败计数 +1（通过即清零），达到上限才锁存
    function distrust(missing: var, checked: var, counts: var, image: var): void {
        mistrusted = true;
        retract();
        if (setupDone && surface.status.available)
            clearSafely();
        view.gpuSelfCheckFailures = (view.gpuSelfCheckFailures || 0) + 1;
        // 诊断：没墨的行号、各墨带的纵坐标（逻辑 px）与着墨采样数、整幅行剖面
        const lost = [];
        const detail = [];
        for (let k = 0; k < checked.length; ++k) {
            detail.push(Math.round(checked[k].top) + '-' + Math.round(checked[k].bottom) + ':'
                        + counts[k]);
            if (counts[k] < GpuFrame.INK_SAMPLES_MIN)
                lost.push(lineIndex(checked[k].line));
        }
        console.warn('[apple-music-style] GPU self-check failed: missing=' + missing.length
                     + '/' + checked.length + ' lines=[' + lost.join(',') + '] bands(y:ink)='
                     + detail.join(' ') + ' image=' + image.width + 'x' + image.height
                     + ' profile=' + GpuFrame.inkProfile(image).join(','));
        if (view.gpuSelfCheckFailures >= checkFailLimit)
            fail("self-check mismatch x" + checkFailLimit);
    }
    function leaseEntryByToken(token: string): var {
        for (const entry of leases.values())
            if (entry.token === token)
                return entry;
        return null;
    }
    // 宿主拒绝零 draw；透明绘制的清屏管线不依赖字形租约。
    function clearFrame(): bool {
        return surface.submit({
            "passes": [{
                    "type": "render",
                    "pipeline": clearPipeline.id,
                    "loadOp": "clear",
                    "bindings": [],
                    "draws": [{ "count": 3 }]
                }]
        });
    }
    Component.onCompleted: setup()
    Component.onDestruction: dispose()
    // 集中墨源：与组视图一一对应、永不出画（atlasOnly）。可见性只取决于
    // 本渲染器所在链——组被视口剔除不影响它们，租约由 importLine 按需借出。
    // model 是 inkCount 而非 groupCount：重建时先让旧租约落定（见
    // holdForRebuild）。墨源必须 isVisible 才会备墨——宿主 refresh() 对不可见
    // 墨源不绑定墨也不发信号（EchoGpuGlyphAtlas.cpp:89），租约会一直不就绪，
    // 由看门狗/整批超时兜底
    Repeater {
        id: inkSources
        model: renderer.inkCount
        delegate: GlyphRun {
            // canvas 模式的栅格放大倍数：默认 32 会超出宿主四目标源容量
            //（准备直接失败 → 无墨，18:36 事故）；文档推荐值 1 恰好覆盖
            // DPR、/2、/4、/8 四级
            maximumRasterScale: 1
            haloSampling: "canvas"
            atlasOnly: true
            onErrorChanged: if (errorString)
                console.warn('[apple-music-style] GlyphRun ink:', errorString)
        }
    }
    EchoGpuSurface {
        id: surface
        anchors.fill: parent
        graphics: renderer.plugin.graphics
        // 只在接管期显示：宿主在租约变动时清空已存帧后会合成未清的工作纹理
        //（上一首的歌词），被挂起的墨帧还会吞掉清屏帧——非 live 期的内容一律
        // 不可信。不能取 0 或 visible:false：宿主按不透明度/可见性判定呈现，
        // 停呈现即回收墨、永远等不到接管。0.002 × 255 < 1 级，不可见
        opacity: renderer.phase === renderer.phaseLive ? 1 : 0.002
        // fps 0 = 跟随窗口帧；continuous false：帧节奏由 ticker 驱动
        // （Machi/Nebbia 同款参数），暂停/页面失活即停
        paused: !renderer.flow || !renderer.flow.live || !renderer.flow.scrollable
        fps: 0
        continuous: false
        dynamicRange: "sdr"
        // 帧级错误在这里计数，不在 renderFrame 里按帧数累加状态串：每次
        // changed 是渲染线程的一份状态报告，出错帧必发（GpuRhiRenderer.cpp:
        // 384-385），而成功帧只在首帧/每 30 帧/代际变化时报告——一次出错后
        // 状态串会在 error 上滞留约 30 帧。只锁存持久故障：时间窗内出错报告
        // 超过上限（每帧都错 ≈ 0.3 秒即达）才回退，零星出错只让位一次
        //（实机 17:57 一帧 "Shared GPU resource or lease retired" 即被旧逻辑
        // 永久锁存）
        Connections {
            target: surface

            function onStatusChanged(): void {
                if (renderer.failure.length > 0 || renderer.tornDown)
                    return;
                const status = surface.status;
                // available 已撤销的持久错误由 renderFrame 即时锁存，不在此计数
                if (status.state !== "error" || !status.available)
                    return;
                const now = Date.now();
                if (now - renderer.surfaceErrorSince > renderer.surfaceErrorWindowMs)
                    renderer.surfaceErrorReports = 0;
                if (renderer.surfaceErrorReports === 0)
                    renderer.surfaceErrorSince = now;
                renderer.surfaceErrorReports = renderer.surfaceErrorReports + 1;
                if (renderer.surfaceErrorReports > renderer.surfaceErrorReportLimit) {
                    renderer.fail(status.reason || "surface error");
                    return;
                }
                if (renderer.surfaceErrorReports === 1 || renderer.surfaceErrorReports % 10 === 0)
                    console.warn('[apple-music-style] GPU surface frame error ('
                                + renderer.surfaceErrorReports + '/'
                                + renderer.surfaceErrorReportLimit + '): '
                                + (status.reason || "unknown"));
                // 出错帧已被宿主清透明：整体交还原生，稳一稳再重新接管
                renderer.retract();
                renderer.liveNotBefore = now + renderer.settleMs;
            }
        }
    }
}
