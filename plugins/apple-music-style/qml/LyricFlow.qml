pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import EchoMusic.Theme
import EchoMusic.PluginSdk
import "amll"
import "amll/base/player.mjs" as AmlPlayer
import "playback-status.mjs" as PlaybackStatus

// AMLL 风格歌词页（宿主适配器）。参照 AMLL 完全重构后的形态：
// - 编排核心 LyricPlayerCore（qml/amll/base/*.mjs，纯 JS 移植自 AMLL
//   base/）在此创建并持有：时间线生命周期（唱完不熄灭）、排版布局
//   （对齐位置/滚动边界/视口剔除）、滚动交互引擎（触摸意图/惯性/滚轮
//   空闲/500ms 自动回归）、间奏点演出状态机、SeekDetector。
// - 渲染由 AmlLyricView（qml/amll/）消费核心指令：绝对定位 + posY/
//   scale 解析解弹簧 + AMLL 语义透明度/模糊/亮度层。
// - 本文件只做宿主桥接：时间源（samplePosition 单调投影）、歌词模型
//   （只读行模型 → LyricLineData 规范形状）、Skin 设置透传、点击跳转。
// 与 AMLL 的差异（宿主形态决定）：
// - 时间来自 SDK samplePosition() 的锚点节拍（暂停拖动/seek 完成也推送），
//   在此做平滑单调投影后喂给编排核心（见 mediaTime 属性注释），真实跳转
//   经 seek 事件/大步进透传，SeekDetector 语义与 AMLL 一致。
// - 歌词偏移（offsetMs）不进词时间（与旧实现一致）：行时间偏移进
//   startTime/endTime，扫掠时间 = 媒体时间 − 偏移（词时间保持原始值）。
// - 不做背景人声行/不雅词掩码/底部提示行（无输入源）。
Item {
    id: flow

    required property EchoPluginViewContext page
    // 插件上下文（Skin 注入）：GPU 渲染器取 plugin.graphics
    property EchoPluginContext plugin: null

    // ---- 观感输入（Skin 接线旧版设置，名称保持不变）----
    property real fontSize: 30
    property font baseFont: Theme.store.lyricBaseFont
    property font secondaryFont: Theme.store.lyricBaseFont
    property color textColor: "#ffffff"
    // 未唱色：宿主 LyricColors 默认 20% 白，2026-11-16 按观感调暗到 15%
    // （非播放行与当前行未唱部分同源此色，Skin 传入同值）
    property color unplayedColor: Qt.rgba(1, 1, 1, 0.15)
    // 背景均色估计（Skin 复刻宿主模糊封面合成链算出）：扫掠切片色注入背景项
    property color backdropColor: "#000000"
    // 0..1，歌词对齐高度比例（AMLL alignPosition，默认 0.35）
    property real focusPosition: 0.35
    // 0..1，软边宽度系数（AMLL wordFadeWidth 默认 0.5；本皮肤默认 0.3——
    // 0.6 字宽软边在慢音节尾字上形成宽灰带，2026-11-16 用户确认收窄，
    // 与 src/config.ts DEFAULT_SETTINGS 同步）
    property real wordFade: 0.3
    property bool blurEnabled: true
    property bool scaleEnabled: true
    property bool springEnabled: true
    property real sublineOpacity: 0.56
    property real lineWidthAspect: 0.86
    // 间奏点「页面高度 1vh」基准。默认绑定 = 歌词视口高，仅作兜底；Skin
    // 显式传 root.height（整页）——调用方不传时 1vh 会按视口高计算
    property real pageHeight: height

    readonly property real secondaryFontSize: Math.max(10, fontSize * .5)
    readonly property real secondaryGap: fontSize * .3
    readonly property bool motion: Theme.store.motionEnabled

    readonly property var player: page.player
    readonly property var info: page.player.lyricsInfo
    readonly property bool live: visible && page.active && Window.window !== null && Window.window.visible && Window.window.visibility !== Window.Minimized
    readonly property bool scrollable: live && info ? info.scrollable === true : false
    readonly property bool wantRomanization: live && info ? info.romanization === true : false
    readonly property bool wantTranslation: live && info ? info.translation === true : false
    readonly property real offsetMs: live && info ? Number(info.offsetMs) || 0 : 0
    readonly property bool playing: player.playing

    // 媒体时间（SDK samplePosition() 的平滑单调投影）。宿主锚点按音频
    // 后端节拍推送，值量化在 ~250ms 网格上且锚点之间读数不连续（外推被
    // 每次观测重置），逐拍直喂会让 SeekDetector 在节拍处看到远超 150ms
    // 抖动容差的假漂移/假回退 → calcLayout(Seek) → setInterlude(forceReset)
    // → 间奏点每拍重锚，「出现一帧即消失」（2026-11-15 实测根因）。
    // 此处从最近锚点做墙钟外推 + 限速追赶 + 单调钳制（SeekDetector 把任何
    // 回退都视为跳转）；真实跳转（seek 事件 / 大步进 / 暂停拖动）一步透传。
    property real mediaTime: 0
    onMediaTimeChanged: flow.pushTime()
    // ---- 投影状态（仅由 __ingestAnchor/__projectTick/__projResetToCurrent 维护）----
    property bool __projAnchored: false // 已有有效锚点
    property real __projAnchorMedia: 0 // 最近锚点媒体时间
    property real __projAnchorWall: 0 // 最近锚点墙钟（Date.now）
    property real __projPushed: 0 // 最近推送值（单调基准）
    property real __projPushedWall: 0 // 最近推送墙钟
    property bool __projSeekPending: false // 收到 seek 事件后的首拍透传标记
    // 外推上限（锚点后最多外推的媒体毫秒数）：缓冲停滞时不无限超前，
    // 同时限定锚点回跳的最大吸收幅度
    readonly property real __projMaxLeadMs: 500
    // 追赶限速：每墙钟毫秒最多推进的媒体毫秒。2 倍速消化量化台阶时单帧
    // 漂移 ≤ 帧间隔（~16ms），远低于 SeekDetector 的 150ms 抖动容差
    readonly property real __projCatchUpRate: 2
    // 透传阈值：推送值与锚点偏差超过此值视为真实跳转（seek 事件之外的兜底，
    // 如切歌/远端同步；阈值需大于外推上限 + 台阶宽度）
    readonly property real __projSeekToleranceMs: 600
    property int rawRowCount: 0
    // 空占位稳定宽限（ms）：宿主切歌先清空歌词模型（rawRowCount = 0），新
    // 歌词约 0.6s 后才到，这期间 lyricsInfo.state 还会经过 "empty"——立即
    // 判空会闪一次「暂无歌词」再出字。清空后持续满宽限仍为空才认作稳定空
    readonly property int emptyGraceMs: 1200
    property bool emptyStable: false
    onRawRowCountChanged: {
        if (rawRowCount > 0) {
            // 行数恢复即撤销；下次清空重新计时
            emptyStable = false;
            if (emptyTimer)
                emptyTimer.stop();
        } else if (emptyTimer) {
            emptyTimer.restart();
        }
    }
    // 未同步歌词的静态列行快照（[{lineText, translation, romanization, filtered}]，
    // rebuild() 按当时的 scrollable 定值）：AmlLyricView 的静态 Repeater 读它，
    // 不直接绑宿主歌词模型
    property var staticLines: []
    // 编排核心（LyricPlayerCore，纯 JS 对象）
    property var core: null

    onPlayingChanged: flow.applyPlaying()
    onLiveChanged: {
        if (!core)
            return;
        if (live) {
            // 页面挂起恢复：时钟重锚 + 丢弃跳转检测基线（挂起期间音频可能
            // 仍在播放，恢复首帧推送间隔远超信任跨度会被误判为跳转）
            core.setPageVisible(true);
            core.seekDetectorInvalidateBaseline();
            flow.__projResetToCurrent();
            rebuild();
        } else {
            core.setPageVisible(false);
        }
    }
    // 拖窗期间的排版冻结：宿主在行宽变化时整行重排并重烘焙字形，resize 每步
    // 都要付一次全量重排（实测 paint 峰值 285ms/步）。松手 150ms 后一次性
    // 补上最终尺寸，拖动期间排版保持不动
    property bool resizing: false
    // 冻结期内到达的重建请求（见 scheduleRebuild）
    property bool rebuildPending: false
    onWidthChanged: flow.deferSize()
    onHeightChanged: flow.deferSize()
    Timer {
        id: resizeSettle
        interval: 150
        onTriggered: {
            flow.resizing = false;
            if (flow.core)
                flow.core.setSize(flow.width, flow.height);
            if (flow.rebuildPending) {
                flow.rebuildPending = false;
                flow.scheduleRebuild();
            }
        }
    }
    function deferSize(): void {
        resizing = true;
        resizeSettle.restart();
    }
    onFontSizeChanged: flow.syncConfig()
    onFocusPositionChanged: flow.syncConfig()
    onWordFadeChanged: flow.syncConfig()
    onBlurEnabledChanged: flow.syncConfig()
    onScaleEnabledChanged: flow.syncConfig()
    onSpringEnabledChanged: flow.syncConfig()
    // 歌词偏移与同步形态变化走合并重建（见 scheduleRebuild）：scrollable 翻转
    // 也须重建——静态列快照与入场落位（AmlLyricView.notifyGroupsChanged）都按
    // 重建当时的形态定值
    onOffsetMsChanged: flow.scheduleRebuild()
    onScrollableChanged: flow.scheduleRebuild()

    Component.onCompleted: {
        createCore();
        watchSeek();
        flow.__projResetToCurrent();
        applyPlaying();
        rebuild();
    }
    Component.onDestruction: {
        // 租约由宿主随作用域回收，但皮肤 Loader 会在换肤/切布局时反复销毁本组件，
        // 早一步显式释放可避免订阅在下一轮激活前仍挂着
        if (flow.seekLease) {
            flow.seekLease.dispose();
            flow.seekLease = null;
        }
    }
    function createCore(): void {
        const c = new AmlPlayer.LyricPlayerCore({
                "onGroupsChanged": () => lyricView.notifyGroupsChanged()
            });
        c.setAlignPosition(focusPosition);
        c.setEnableBlur(blurEnabled);
        c.setEnableScale(scaleEnabled);
        c.setEnableSpring(springEnabled);
        c.setBaseFontSize(fontSize);
        c.setSize(width, height);
        // AMLL 默认弹簧参数：posY 质量 0.9（区间策略在此基础上调 k/c），
        // 行缩放 m2/d25/k100
        c.setLinePosYSpringParams({
                "mass": 0.9,
                "damping": 15,
                "stiffness": 90
            });
        c.setLineScaleSpringParams({
                "mass": 2,
                "damping": 25,
                "stiffness": 100
            });
        core = c;
        lyricView.core = c;
    }
    function syncConfig(): void {
        if (!core)
            return;
        core.setAlignPosition(focusPosition);
        core.setEnableBlur(blurEnabled);
        core.setEnableScale(scaleEnabled);
        core.setEnableSpring(springEnabled);
        core.setBaseFontSize(fontSize);
    }
    function applyPlaying(): void {
        if (!core)
            return;
        // 暂停停演（间奏点冻结、非活动行恢复原大）与恢复
        if (playing) {
            core.resume();
            // 恢复播放：投影重锚（暂停间隔不得计入外推与追赶预算，否则
            // 恢复首帧会把整段暂停时长外推成媒体时间）
            if (__projAnchored) {
                const now = Date.now();
                __projAnchorMedia = Math.max(page.player.samplePosition(), __projPushed);
                __projAnchorWall = now;
                __projPushedWall = now;
            }
        } else {
            core.pause();
        }
    }
    function pushTime(): void {
        if (core)
            core.setCurrentTime(Math.round(mediaTime));
    }
    // ---- 媒体时间投影（见 mediaTime 属性注释）----
    // 投影状态整体重置到当前锚点：页面恢复/初建时用，mediaTime 直接落值
    //（此时跳转检测基线已被丢弃或尚未建立，回退无副作用）
    function __projResetToCurrent(): void {
        const now = Date.now();
        const raw = page.player.samplePosition();
        __projAnchored = true;
        __projAnchorMedia = raw;
        __projAnchorWall = now;
        __projPushed = raw;
        __projPushedWall = now;
        __projSeekPending = false;
        if (mediaTime !== raw)
            mediaTime = raw;
    }
    // 锚点节拍入口（onPositionChanged）：平滑路径只重锚不推送——推进由
    // 帧循环限速追赶承担，节拍直推会把量化台阶原样喂给 SeekDetector
    function __ingestAnchor(): void {
        if (!core)
            return;
        const now = Date.now();
        const raw = page.player.samplePosition();
        if (!Number.isFinite(raw)) {
            // 异常读数：忽略本拍，保持既有锚点/推送状态
            return;
        }
        if (!playing) {
            // 暂停：拖动/seek 直通（回退即真实跳转，保持检测语义）
            __projSeekPending = false;
            __projPassThrough(raw, now);
            return;
        }
        const seekPass = __projSeekPending || !__projAnchored
            || raw - __projPushed > __projSeekToleranceMs
            || __projPushed - raw > __projSeekToleranceMs;
        __projSeekPending = false;
        if (seekPass) {
            // 真实跳转一步透传（SeekDetector 需要在单次推送里看到大步进）
            __projPassThrough(raw, now);
            return;
        }
        __projAnchorMedia = raw;
        __projAnchorWall = now;
        __projAnchored = true;
    }
    function __projPassThrough(raw, now): void {
        __projAnchorMedia = raw;
        __projAnchorWall = now;
        __projAnchored = true;
        __projPushed = raw;
        __projPushedWall = now;
        if (mediaTime !== raw)
            mediaTime = raw;
    }
    // 播放速率（speed ≤ 0 视为无效回退 1）
    function __projRate(): real {
        const s = Number(player.speed);
        return Number.isFinite(s) && s > 0 ? s : 1;
    }
    // 帧循环（FrameAnimation）：从最近锚点外推并限速追赶，永不回退
    function __projectTick(): void {
        if (!core || !playing || !__projAnchored)
            return;
        const now = Date.now();
        const gap = Math.max(0, now - __projPushedWall);
        __projPushedWall = now;
        const lead = Math.min((now - __projAnchorWall) * __projRate(), __projMaxLeadMs);
        let next = __projAnchorMedia + lead;
        const budget = __projPushed + gap * __projCatchUpRate;
        if (next > budget)
            next = budget;
        if (next <= __projPushed)
            return;
        __projPushed = next;
        mediaTime = next;
    }
    function rebuild(): void {
        // 同步重建吸收排队中的合并重建（页面恢复等路径直接调本函数）
        rebuildTimer.stop();
        const started = Date.now();
        // 静态列快照先行，按当下的 scrollable 定值：宿主一次歌词激活会连续
        // 重置模型两三次，且首次重置时 lyricsInfo.scrollable 还是上一首的值
        // ——静态列若直接绑模型，会把已同步歌词的全部行当静态行建一遍再销毁
        staticLines = scrollable ? [] : collectStaticLines();
        const lines = collectLines();
        rawRowCount = live && player.lyrics ? player.lyrics.rowCount() : 0;
        if (!core)
            return;
        core.setLyricLines(lines, Math.round(mediaTime));
        flow.lyricsChanged();
        // 耗时含整页行视图的同步创建（在 onGroupsChanged 钩子内），
        //「切歌到出字」另见 AmlLyricView 的 lyric reveal 日志
        if (live)
            console.log('[apple-music-style] lyric rebuild: lines=' + lines.length + ' static=' + staticLines.length + ' cost=' + (Date.now() - started) + 'ms');
    }
    // 合并重建：宿主一次歌词激活会连发多次模型重置/数据变更，逐个同步重建
    // 会让整页行视图（及其字形塑形）反复销毁重建。统一推迟到下一轮事件
    // 循环，同一轮内的多次信号合并为一次
    function scheduleRebuild(): void {
        // 拖窗期间不重建：宿主歌词模型在尺寸变化中会被重新激活并连续重置
        // （实测一次真机拖拽内两轮 static↔scrollable 翻转，每轮 50–86ms 外加
        // 入场 reveal），冻结期把请求记账，落定时一次性补做
        if (resizing) {
            rebuildPending = true;
            return;
        }
        rebuildTimer.restart();
    }
    // 未同步歌词的静态列快照。保留 filtered 行（占位：行高 0 且不可见），
    // 与旧实现直接绑模型时的行序一致
    function collectStaticLines(): var {
        const model = live ? player.lyrics : null;
        const out = [];
        if (!model)
            return out;
        const count = model.rowCount();
        for (let row = 0; row < count; ++row) {
            const line = model.row(row);
            if (!line)
                continue;
            out.push({
                "lineText": String(line.lineText ?? ""),
                "translation": String(line.translation ?? ""),
                "romanization": String(line.romanization ?? ""),
                "filtered": line.filtered === true
            });
        }
        return out;
    }
    // 行集合更新（Skin 的悬停预览据此刷新歌词片段）
    signal lyricsChanged()
    // 进度条悬停预览的歌词片段：行集合与视图的当前行判定同源（编排核心持有
    // 的行）；纯时间轴或无歌词时为空，取词规则见 playback-status.mjs
    function previewTextAt(positionMs: real): string {
        return PlaybackStatus.lyricPreviewText(scrollable && core ? core.getLyricLines() : null, positionMs, wantTranslation, wantRomanization);
    }
    // 只读歌词模型 → AMLL LyricLineData 规范形状。
    // - filtered 行跳过
    // - 逐词行：startTime/endTime = 首末词时间 + 偏移；words 保持原始
    //   时间（扫掠侧用媒体时间−偏移对齐，见文件头差异说明）
    // - 非逐词行：行时间原样（模型行时间含偏移），words 为空（整行
    //   SOLID 点亮路径）
    // - 单词零时值行回退行边界（转写占位词）
    // - seekTime：不含偏移的演唱时间戳（点击跳转用）
    // - 行/词时间统一钳到 ≥0 且 start ≤ end：offsetMs 为负可把行首时间推成
    //   负值，而核心 assertValidLyricTimestamps 对负时间戳/倒挂区间直接抛
    //   TypeError/RangeError，坏值必须在数据边界拦下
    // - 行尾与后行开始的短时值碰撞按转写接缝裁剪（见函数尾注）
    function collectLines(): var {
        const model = live ? player.lyrics : null;
        const out = [];
        if (!model)
            return out;
        const offset = offsetMs;
        const count = model.rowCount();
        for (let row = 0; row < count; ++row) {
            const line = model.row(row);
            if (line.filtered === true)
                continue;
            let start = Math.max(0, Number(line.startMs) || 0);
            let end = Math.max(start, start + (Number(line.durationMs) || 0));
            let seekTime = start - offset;
            const words = [];
            const rawWords = line.words || [];
            if (line.wordTimed === true && rawWords.length > 0) {
                const untimedSingle = rawWords.length === 1 && Number(rawWords[0].start_ms) === 0 && Number(rawWords[0].duration_ms) === 0;
                if (!untimedSingle) {
                    const first = rawWords[0], last = rawWords[rawWords.length - 1];
                    start = Math.max(0, Number(first.start_ms) + offset);
                    end = Math.max(start, Number(last.start_ms) + Number(last.duration_ms) + offset);
                    seekTime = Number(first.start_ms);
                }
                for (let i = 0; i < rawWords.length; ++i) {
                    const w = rawWords[i];
                    const wordStart = Math.max(0, Number(w.start_ms) || 0);
                    words.push({
                            "startTime": wordStart,
                            "endTime": Math.max(wordStart, wordStart + (Number(w.duration_ms) || 0)),
                            "word": String(w.text ?? "")
                        });
                }
            }
            out.push({
                    "startTime": start,
                    "endTime": end,
                    // 行文本（AMLL 由 words[].word 拼接，宿主模型直接提供；
                    // 非逐词行 words 为空，文本只能来自此处）
                    "text": String(line.lineText ?? ""),
                    "words": words,
                    "translation": String(line.translation ?? ""),
                    "romanization": String(line.romanization ?? ""),
                    "seekTime": Math.max(0, seekTime)
                });
        }
        // 短时值碰撞按转写接缝规整：源数据每行尾词的时长普遍越过下一行开始
        // 约 300ms（实测逐行一致），不裁会让「唱完不熄灭」的上一行在锚点重建
        // 与常规更替中都被判为仍在演唱，点击下一行后上一行持续保持高亮。
        // 规则对照宿主 LyricTimeline::rebuild：overlap < 500ms 且（≤100ms 或
        // ≤后行时长 10%）视为接缝而非对唱，仅把前行呈现区间裁到后行开始，
        // 词时间不动；超出阈值的重叠是真对唱/包裹行，原样保留
        out.sort(function (a, b) {
            return a.startTime - b.startTime;
        });
        for (let i = 0; i < out.length; ++i) {
            for (let j = i + 1; j < out.length && out[j].startTime < out[i].endTime; ++j) {
                const overlap = out[i].endTime - out[j].startTime;
                if (overlap < 500
                    && (overlap <= 100 || overlap <= (out[j].endTime - out[j].startTime) * 0.1)) {
                    out[i].endTime = Math.max(out[i].startTime, out[j].startTime);
                    break;
                }
            }
        }
        return out;
    }
    function seekToGroup(groupIndex: int): void {
        if (!live || !core)
            return;
        const data = core.getLyricLines()[groupIndex];
        if (!data || !Number.isFinite(data.seekTime))
            return;
        page.command("seek", {
                "value": Math.max(0, Math.round(data.seekTime)),
                "revision": page.player.revision
            });
        if (!page.player.playing)
            page.command("toggle");
    }

    Connections {
        target: flow.page.player
        // 锚点推进（播放节拍/暂停拖动）都到这里；clockChanged 不逐拍通知
        function onPositionChanged(): void {
            if (flow && flow.live)
                flow.__ingestAnchor();
        }
    }
    // 显式跳转完成先于对应 positionChanged 到达：置透传标记，让下一次锚点直通。
    // 宿主 0.1.16 移除 player.eventOccurred（残留声明会让 AppearanceHost 把皮肤判为
    // 加载失败，实机 2026-12-22 02:36:42 整款皮肤下线），按迁移指南改用事件订阅：
    // EchoPluginPlayer::on 的事件白名单含 "seek"，派发源是 PlaybackService::seekCompleted
    property var seekLease: null
    function watchSeek(): void {
        if (flow.seekLease)
            return;
        // 闭包显式捕获组件（QML V4 不保证延迟回调里的作用域解析，同 AmlGpuRenderer）
        const self = flow;
        flow.seekLease = flow.page.player.on('apple-music-style.seek', 'seek', function () {
            self.__projSeekPending = true;
        }, false);
    }
    FrameAnimation {
        // 播放时钟推进的媒体时间刷新（暂停时不推进；滚轮/拖拽滚动由
        // 编排核心的滚动引擎自闭环处理）
        running: flow.live && flow.page.player.clock.isAdvancing === true && flow.scrollable
        onTriggered: flow.__projectTick()
    }
    // 合并重建窗口（0 间隔定时器 = 下一轮事件循环，同轮多次信号合并为一次）。
    // 页面不活跃时不重建：此时销毁整页行视图会让淡出中的页面歌词骤然消失，
    // 恢复时 onLiveChanged 会同步重建
    Timer {
        id: rebuildTimer
        interval: 0
        onTriggered: if (flow.live)
            flow.rebuild()
    }
    // 空占位稳定宽限计时（见 emptyGraceMs）：清空后满宽限仍为空才置位
    Timer {
        id: emptyTimer
        interval: flow.emptyGraceMs
        onTriggered: if (flow.rawRowCount === 0)
            flow.emptyStable = true
    }
    Connections {
        target: flow.live ? flow.page.player.lyrics : null
        function onDataChanged(): void {
            flow.scheduleRebuild();
        }
        function onModelReset(): void {
            flow.scheduleRebuild();
        }
        function onRowsInserted(): void {
            flow.scheduleRebuild();
        }
        function onRowsRemoved(): void {
            flow.scheduleRebuild();
        }
    }
    // GPU 主文本渲染开关（AmlLyricView 失败锁存后自动回 false → 各行回到
    // QML 切片路径）
    readonly property bool gpuActive: lyricView.gpuEnabled
    AmlLyricView {
        id: lyricView
        x: 0
        y: 0
        flow: flow
        plugin: flow.plugin
    }
    // 拖窗期间冻结整块歌词视口：行宽随父变化会让宿主整行重排并重烘焙字形，
    // 每个 WM_SIZE 付一次就是拖动掉帧（实测 paint 峰值 ~300ms/步）。Binding
    // 停用期间尺寸保持不动，松手 150ms 后一次性跟上
    Binding {
        target: lyricView
        property: "width"
        value: flow.width
        when: !flow.resizing
        restoreMode: Binding.RestoreNone
    }
    Binding {
        target: lyricView
        property: "height"
        value: flow.height
        when: !flow.resizing
        restoreMode: Binding.RestoreNone
    }
    Label {
        anchors.centerIn: parent
        // 加载失败是明确终态，立即显示；其余文案须等稳定宽限（见
        // emptyGraceMs）——切歌的模型清空窗口不闪占位
        visible: flow.rawRowCount === 0 && (flow.emptyStable || (flow.info && flow.info.state === "error"))
        text: flow.info && flow.info.state === "loading" ? qsTr("正在加载歌词…") : flow.info && flow.info.state === "error" ? qsTr("歌词加载失败") : qsTr("暂无歌词")
        color: flow.unplayedColor
        font: flow.secondaryFont
    }
}
