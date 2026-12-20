pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.Controls
import EchoMusic.Playback
import EchoMusic.Theme
import EchoMusic.PluginSdk
import "playback-status.mjs" as PlaybackStatus

// Apple Music 风格完整播放页皮肤。
// 左栏：封面、歌曲信息、进度与播放控制；右栏：宿主原生逐字歌词。
Item {
    id: root

    required property EchoPluginContext plugin
    required property EchoPluginViewContext page
    required property AppearanceConfiguration configuration

    readonly property var player: page.player
    readonly property bool motion: Theme.store.motionEnabled
    readonly property string coverUrl: player.coverUrl.toString()
    readonly property bool wide: width > 800
    // PlaybackService::PlayMode：ListLoop=0、SingleLoop=1、Shuffle=2、Sequential=3
    readonly property int playMode: player.snapshot.playMode
    readonly property bool cloudSource: player.snapshot.sourceKind === "cloud"
    readonly property string quality: player.snapshot.effectiveQuality || player.snapshot.quality

    // 与宿主 PlaybackService::qualities 徽标一致
    readonly property var qualityTags: ({
            "standard": "SD",
            "higher": "HQ",
            "flac": "SQ",
            "hi_res": "HR",
            "viper_tape": "VPT",
            "viper_clear": "VPC",
            "viper_atmos": "VPA"
        })
    readonly property string qualityTag: root.cloudSource ? "CLD" : (root.qualityTags[root.quality] ?? "")
    // 音质候选（顺序与键/标签/色值逐项对照宿主 PlaybackService::qualities 常量，
    // 云盘项同宿主置顶）。宿主未向插件公开逐曲可用性（enabled/reason/文件大小）
    // 与云盘命中信息，因此弹层无禁用态、CLD 恒显示（无云盘文件时宿主 setQuality
    // 静默忽略）。viper 三档随宿主「蝰蛇音质」开关过滤（playback 域
    // viperQualityEnabled，白名单键；settings.host 授权，无新增授权流程；
    // 授权被拒时不过滤）。切换走 page.command('quality')
    // ——宿主白名单命令，无需 capability
    // 弹层 viper 档过滤开关（Component.onCompleted 经 settings.read('playback')
    // 与 observe 写入，默认开启兜底）
    property bool viperEnabled: true
    readonly property var qualityCatalog: [{
            "value": "cloud",
            "label": qsTr("云盘文件"),
            "tag": "CLD",
            "color": "#0EA5E9"
        }, {
            "value": "standard",
            "label": qsTr("标准"),
            "tag": "SD",
            "color": "#64748B"
        }, {
            "value": "higher",
            "label": qsTr("高品质"),
            "tag": "HQ",
            "color": "#8B5CF6"
        }, {
            "value": "flac",
            "label": qsTr("无损"),
            "tag": "SQ",
            "color": "#2563EB"
        }, {
            "value": "hi_res",
            "label": "Hi-Res",
            "tag": "HR",
            "color": "#F59E0B"
        }, {
            "value": "viper_tape",
            "label": qsTr("蝰蛇母带"),
            "tag": "VPT",
            "color": "#E11D48"
        }, {
            "value": "viper_clear",
            "label": qsTr("蝰蛇超清"),
            "tag": "VPC",
            "color": "#0891B2"
        }, {
            "value": "viper_atmos",
            "label": qsTr("蝰蛇全景声"),
            "tag": "VPA",
            "color": "#7C3AED"
        }]
    // 绑定内箭头在此安全：filter 在求值期同步执行完，箭头不外逃成延迟回调
    //（V4 对绑定内箭头不做组件作用域捕获，只有引用组件属性/外部作用域才会踩坑）
    readonly property var qualityModel: root.qualityCatalog.filter(entry => root.viperEnabled || !entry.value.startsWith("viper_"))

    // ===== 宿主快照派生状态（推导在 playback-status.mjs，Node 可单测）=====
    // 直播流（timelineKind = live）：没有可拖动的时间轴，进度区改显示 LIVE 徽标
    readonly property bool liveStream: root.player.snapshot.live === true
    // 收藏按钮：对照宿主 PlaybackLibraryActions::favoriteEnabled/favoriteText——
    // 曲目不支持收藏、读取/保存进行中一律禁用，文案随状态变化。favoriteKnown
    // 为 false 是「尚未得知」而非确认未收藏，不能读作未收藏态
    readonly property var favorite: PlaybackStatus.favoriteState(root.player.snapshot)
    readonly property string favoriteLabel: {
        switch (root.favorite.kind) {
        case "unavailable":
            return qsTr("此曲目不支持收藏");
        case "loading":
            return qsTr("正在读取收藏状态");
        case "saving":
            return qsTr("正在保存收藏状态");
        case "error":
            return root.player.snapshot.favoriteError;
        default:
            return root.favorite.known ? (root.player.snapshot.favorite ? qsTr("取消收藏") : qsTr("收藏")) : qsTr("收藏状态未知");
        }
    }
    // 专辑标题的可跳转 id：宿主快照无条件 QString::number(quint64)，无专辑的曲目
    // 就是 "0"，按「非空即可点」会留一个点不动的死链接。口径同宿主路由用的
    // positiveNavigationId（推导见 playback-status.navigationId）
    readonly property string albumNavId: PlaybackStatus.navigationId(root.player.snapshot.track.albumId)
    // 高潮标记（SDK player.climax，与宿主进度条同源）：行含 start/end 0..1
    // 比例。climax 在宿主侧是 CONSTANT 属性（EchoPluginPlayer.h 的
    // Q_PROPERTY(... CONSTANT)），模型对象恒同一个、只以 changed 信号通知（同
    // 数量也刷新），所以刷新入口只有下面的 Connections 与 onCompleted，不要写
    // climaxModel 的 changed 处理器——它永不触发。读出后交纯函数规整
    readonly property var climaxModel: root.player.climax
    property var climaxTicks: []
    function syncClimaxTicks(): void {
        const model = root.climaxModel;
        const rows = [];
        if (model) {
            for (let i = 0; i < model.count; ++i)
                rows.push(model.row(i));
        }
        root.climaxTicks = PlaybackStatus.climaxTicks(rows);
    }
    // 歌手「+N」溢出菜单：宿主 EchoArtistLinks 在 artists 变更信号上直接 close()
    // 菜单（菜单项是上一份数据的快照，留着会点进错人），而 player.snapshot 每次读取
    // 都是宿主现造的新映射、播放时每个 clock tick 重发一次 —— 直接把
    // snapshot.track.artistLinks 交给宿主，弹窗就会在播放时按 tick 一闪即收（暂停
    // 不 tick 才正常）。这里按内容判等：歌手序列没变就保住旧引用。宿主自己的调用点
    // 拿的是模型里的稳定引用，不会命中这条。
    // 同步只在 snapshotChanged 里做：写成绑定会在属性求值中改别的属性，宿主判为
    // Binding loop 并整份皮肤降级（2026-12-20 真机日志 Skin.qml:138）。
    property var artistRefs: []
    function syncArtistRefs(): void {
        const track = root.player.snapshot.track;
        const next = track ? track.artistLinks : null;
        if (!PlaybackStatus.sameArtistRefs(root.artistRefs, next))
            root.artistRefs = next ? next : [];
    }

    function num(value: var, fallback: real, min: real, max: real): real {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
    }
    function formatTime(ms: real): string {
        const total = Math.max(0, Math.floor(ms / 1000));
        const minutes = Math.floor(total / 60);
        const seconds = total % 60;
        return minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
    }
    // 收起播放页走 playback.page 部件的 close action：宿主 onActionRequested →
    // PlaybackPage.close()，与收起按钮同路径共享 Popup 退出过渡（Qt 退出过渡期
    // 间 visible 保持 true，弹层在过渡结束后才释放）。淡出与封面飞行来自下方
    // hostOpacity 绑定与 findPageMotion 的 targetCover 接管；命令通道
    // closePlayback 同样落到 playbackPageLoader.close()，仅作部件兜底。
    function closePlayback(): void {
        const part = root.plugin.ui.parts.queryUnique({
            "role": "playback.page",
            "key": "player",
            "surface": "playback"
        });
        if (part && part.valid && part.actions.includes("close")) {
            const op = part.invoke("close");
            // finished 只存在于 C++ 侧（EchoPluginOperation 未把它做成 Q_PROPERTY，
            // SDK 声明里也没有）：读它恒为 undefined，兜底分支会被整体跳过。
            // EchoUiPartRef::invoke 是同步结算的，判 state 即可
            if (op && op.state !== EchoPluginOperation.Failed)
                return;
        }
        root.page.command("closePlayback");
    }
    function openDetail(name: string, resourceId: string): void {
        if (!name || !resourceId)
            return;
        // 详情页在播放页之下：open-detail（entry 注册，经 ctx.ui.navigation 落地
        // 宿主路由）成功后再关播放页——对齐旧 web 版先 push 后关歌词层的顺序，
        // 避免遮罩后旧页面闪现；导航失败则保留播放页现状。
        const op = root.plugin.executeCommand("open-detail", {
            "name": name,
            "resourceId": String(resourceId)
        });
        if (!op)
            return;
        // 同上：判 state。invokeRegistered 是 start + QTimer(0) 异步结算，
        // 同步返回的终态只有 Failed（命令未注册/作用域已关），两条分支都不关播放页
        if (op.state >= EchoPluginOperation.Succeeded) {
            if (op.state === EchoPluginOperation.Succeeded)
                closePlayback();
            return;
        }
        op.completed.connect(() => {
            if (op.state === EchoPluginOperation.Succeeded)
                closePlayback();
        });
    }

    // 皮肤设置与换肤抽屉的设置组件共享同一 configuration 句柄
    readonly property var s: ({
            "fontScale": root.num(root.configuration.values.fontScale, 100, 50, 200),
            "fontWeight": root.num(root.configuration.values.fontWeight, 850, 300, 900),
            "enableBlur": root.configuration.values.enableBlur !== false,
            "enableScale": root.configuration.values.enableScale !== false,
            "enableSpring": root.configuration.values.enableSpring !== false,
            // 默认 30：AMLL wordFadeWidth 0.5 收窄至 0.3（慢音节尾字宽灰带，
            // 2026-11-16 用户确认；与 src/config.ts DEFAULT_SETTINGS 同步）
            "fadeWidth": root.num(root.configuration.values.fadeWidth, 30, 0, 100),
            "alignPosition": root.num(root.configuration.values.alignPosition, 35, 0, 100),
            // 开启后皮肤不画自己的底色，露出宿主在播放页下方绘制的背景
            // （需宿主支持 ui.lyricsPage.hostBackground，旧宿主该注册参数被忽略，观感不变）。
            // 2026-12-20 用户要求默认开启：缺键按开启解读，与 config.ts DEFAULT_SETTINGS 同步
            "followHostBackground": root.configuration.values.followHostBackground !== false
        })

    // Apple Music 观感固定为深色封面背景上的白色文字，不随主题翻转
    readonly property ThemeColors am: ThemeColors {
        text: "#ffffff"
        tone: "#ffffff"
        secondaryText: "#ccffffff"
        elevated: "#26ffffff"
        card: "#1fffffff"
        border: "#33ffffff"
        accent: root.plugin.accent
        accentText: "#ffffff"
    }

    // 旧版 AMLL 字号：clamp(24px, 4.2vh × 缩放, 52px)，vh 取整个页面高度。
    // 拖窗期间冻结（见 LyricFlow.resizing）：字号随高度逐帧变会让宿主整行重排
    // 并重烘焙字形，真机拖拽实测 200–500ms/步；松手 150ms 后一次性跟上
    property real lyricFontSize: 30
    Binding {
        target: root
        property: "lyricFontSize"
        value: Math.min(52, Math.max(24, root.height * 0.042 * root.s.fontScale / 100))
        when: !lyrics.resizing
        restoreMode: Binding.RestoreNone
    }
    // 字体必须经宿主 styledFont 构建：宿主引擎里对 QFont 属性读取的副本
    // 直接赋 pixelSize/weight 不生效，会静默回落到 13px/400 的宿主默认字号
    readonly property font lyricFont: Theme.store.styledFont(Theme.store.lyricBaseFont, Math.round(root.lyricFontSize), Math.round(root.s.fontWeight), 0, false, false)
    // 副歌词字号为最大(10, 字号×0.5)，粗细上限 650，与旧版一致
    readonly property font secondaryLyricFont: Theme.store.styledFont(Theme.store.lyricBaseFont, Math.max(10, root.lyricFontSize * 0.5), Math.min(650, Math.round(root.s.fontWeight)), 0, false, false)

    implicitWidth: 960
    implicitHeight: 640

    // ===== 背景：单层材质底色四边形（对照宿主 PlaybackBackground 的无场景态）=====
    // 宿主的模糊封面场景由它自己的 PlaybackService 驱动，插件侧拿不到该类型
    // （page.player 是 EchoPluginPlayer 包装），因此不复用其渲染器，只对照
    // 包裹逻辑：底色 lyricBackground(封面主色) 500ms 渐变、磨砂/透明度材质。
    readonly property bool hostFrosted: Theme.store.windowFrosted
    readonly property real hostMaterialOpacity: 1 - Theme.store.transparency / 100
    readonly property color hostCoverColor: root.player.snapshot.coverColor ?? "#20242c"
    readonly property color hostBaseColor: Theme.store.lyricBackground(root.hostCoverColor)
    property color hostDisplayedBaseColor: root.hostBaseColor
    Behavior on hostDisplayedBaseColor {
        ColorAnimation {
            duration: Theme.store.motionEnabled ? 500 : 0
        }
    }
    readonly property bool hostBlurActive: root.visible && root.coverUrl.toString().length > 0 && !root.hostFrosted && root.hostMaterialOpacity > 0
    // ===== 背景均色估计（渐变带切片色的背景项注入，见 AmlLineView.__sweepPoses）=====
    // 不透明外观切片要与半透明未唱字无缝衔接，切片色须含背景贡献。复刻宿主
    // 合成链的均值：封面 → background-preprocess（对比 .4 → 饱和 ×3 →
    // 对比 1.7 → 亮度 .75，8bit 钳制）→ 8 次盒模糊（均值保持）→ lyric-fluid
    // （×0.5 压暗，backgroundOpacity 权重叠在底色渐变 #20242c→#12151b 上）。
    // 封面均值经 Canvas 32×32 采样；模糊不可用时与宿主一致只显示底色四边形
    // （磨砂时 55% 黑）。采样前退化为底色估计，不劣于旧黑底烘焙。
    property bool coverSampled: false
    property color coverAvgColor: "#000000"
    readonly property color lyricGradMid: Qt.rgba(25 / 255, 28.5 / 255, 35.5 / 255, 1)
    readonly property color backdropColor: {
        const g = root.lyricGradMid, bo = root.hostMaterialOpacity;
        if (root.hostBlurActive && root.coverSampled)
            return Qt.rgba(root.coverAvgColor.r * 0.5 * bo + g.r * (1 - bo),
                           root.coverAvgColor.g * 0.5 * bo + g.g * (1 - bo),
                           root.coverAvgColor.b * 0.5 * bo + g.b * (1 - bo), 1);
        if (root.hostFrosted)
            return Qt.rgba(g.r * 0.45, g.g * 0.45, g.b * 0.45, 1);
        return Qt.rgba(root.hostDisplayedBaseColor.r * bo + g.r * (1 - bo),
                       root.hostDisplayedBaseColor.g * bo + g.g * (1 - bo),
                       root.hostDisplayedBaseColor.b * bo + g.b * (1 - bo), 1);
    }
    // background-preprocess 全链：grade（一次 8bit 钳制）+ 8 道盒模糊。
    // 纹理只在 onPaint 里取均值（渐变带切片色的背景项，见 backdropColor），
    // 就地返回、不存 root 属性：常驻 12KB 的公开可写属性没有消费者
    function __buildBlurChain(d) {
        const piv = 128 / 255;
        let tex = new Float32Array(32 * 32 * 3);
        for (let i = 0, o = 0; i < d.length; i += 4, o += 3) {
            let r = (d[i] / 255 - piv) * 0.4 + piv, g = (d[i + 1] / 255 - piv) * 0.4 + piv, b = (d[i + 2] / 255 - piv) * 0.4 + piv;
            const gray = 0.3 * r + 0.59 * g + 0.11 * b;
            r = ((3 * r - 2 * gray - piv) * 1.7 + piv) * 0.75;
            g = ((3 * g - 2 * gray - piv) * 1.7 + piv) * 0.75;
            b = ((3 * b - 2 * gray - piv) * 1.7 + piv) * 0.75;
            tex[o] = Math.round(Math.min(1, Math.max(0, r)) * 255) / 255;
            tex[o + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255) / 255;
            tex[o + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255) / 255;
        }
        // 偶道水平/奇道垂直；偶道后 RGBA16F（无量化）、奇道后 RGBA8（量化）
        for (let p = 0; p < 8; ++p) {
            const horiz = p % 2 === 0, quant = !horiz;
            const dst = new Float32Array(32 * 32 * 3);
            for (let y = 0; y < 32; ++y)
                for (let x = 0; x < 32; ++x) {
                    let r = 0, g = 0, b = 0;
                    for (let i = -2; i <= 2; ++i) {
                        const sx = horiz ? Math.min(31, Math.max(0, x + i)) : x;
                        const sy = horiz ? y : Math.min(31, Math.max(0, y + i));
                        const oo = (sy * 32 + sx) * 3;
                        r += tex[oo];
                        g += tex[oo + 1];
                        b += tex[oo + 2];
                    }
                    const o = (y * 32 + x) * 3;
                    if (quant) {
                        dst[o] = Math.round(r / 5 * 255) / 255;
                        dst[o + 1] = Math.round(g / 5 * 255) / 255;
                        dst[o + 2] = Math.round(b / 5 * 255) / 255;
                    } else {
                        dst[o] = r / 5;
                        dst[o + 1] = g / 5;
                        dst[o + 2] = b / 5;
                    }
                }
            tex = dst;
        }
        return tex;
    }
    // 宿主播放页开合动效源：PlaybackPageMotion.hostOpacity 与宿主 chrome 同曲线。
    // 皮肤全幅不透明，不跟随则退出过渡期间画面静止到弹层销毁，观感为无动画。
    // 经 objectName 在场景树定位宿主 motion（backdropScene → playbackPageMotion）；
    // 定位失败时保持不透明，仅丢失同步淡入淡出。定位成功后仅接管出场封面飞行
    // （关闭时封面飞回播放条，见 findPageMotion）；入场方向不飞行——prepare(true)
    // 起跑的飞行一律同步掐灭退回普通 400ms 淡入（见下方 Connections）。
    property PlaybackPageMotion pageMotion: null
    opacity: pageMotion ? pageMotion.hostOpacity : 1
    function findByName(item, name) {
        for (const child of item.children) {
            if (child.objectName === name)
                return child;
            const found = root.findByName(child, name);
            if (found)
                return found;
        }
        return null;
    }
    function findPageMotion(): void {
        let p = root.parent;
        while (p && p.objectName !== "playbackBackdropScene")
            p = p.parent;
        if (!p)
            return;
        // motion 声明在 nativePlaybackContents 之下（皮肤加载时该项不可见但存活），
        // 不能只扫 backdropScene 的直接子项
        root.pageMotion = root.findByName(p, "playbackPageMotion");
        if (!root.pageMotion)
            return;
        // 封面飞行复用宿主动效：exit 过渡的 ScriptAction 调 motion.prepare(false)
        // 并用 closingMotion 驱动 progress（360ms 贝塞尔），插件不自绘任何东西。
        // 皮肤封面本就是 EchoCover（与播放条 coverItem 同类型，transitionArtwork/
        // 圆角占位均适用），直接作为 targetCover。motion 藏在皮肤加载时不可见的
        // nativePlaybackContents 里，重挂到 backdropScene 才能画在皮肤之上
        // （anchors.fill 与原几何一致）；赋值断开宿主对 coverBody 的绑定，弹层
        // 释放销毁后随下次加载重建。入场方向不接管：若入场飞行已在旧目标上起跑
        // （皮肤晚于 ScriptAction 加载的竞速），直接掐灭退回普通淡入。
        const m = root.pageMotion;
        if (m.parent !== p)
            m.parent = p;
        m.targetCover = coverItem;
        if (m.coverFlight && m.entering)
            m.finish();
    }
    // 入场不飞行：enter 过渡的 prepare(true) 置 entering 后起跑 coverFlight，
    // 此处同步掐灭——openingMotion 各时长绑定在 start() 时读到 coverFlight=false，
    // 自动落回 400ms 普通淡入档；关闭中途重开被 prepare(true) 改成入场方向时
    // （coverFlight 已 true，靠 enteringChanged 捕获）同样掐灭。出场飞行
    // （prepare(false) 先置 entering=false）不命中条件，360ms 飞回原样保留。
    Connections {
        target: root.pageMotion
        function onCoverFlightChanged(): void {
            if (root.pageMotion.coverFlight && root.pageMotion.entering)
                root.pageMotion.finish();
        }
        function onEnteringChanged(): void {
            if (root.pageMotion.coverFlight && root.pageMotion.entering)
                root.pageMotion.finish();
        }
    }
    Connections {
        target: root.climaxModel
        function onChanged(): void {
            root.syncClimaxTicks();
        }
    }
    Connections {
        target: root.player
        function onSnapshotChanged(): void {
            root.syncArtistRefs();
        }
    }
    Component.onCompleted: {
        root.findPageMotion();
        root.syncClimaxTicks();
        root.syncArtistRefs();
        // 弹层 viper 档过滤开关（宿主 playback.viperQualityEnabled；关闭时宿主
        // 弹层直接隐藏三档，此处同语义——隐藏而非禁用）
        const viperRead = root.plugin.settings.read('playback');
        const applyViperRead = () => {
            if (viperRead.state === EchoPluginOperation.Succeeded)
                root.viperEnabled = viperRead.result.viperQualityEnabled !== false;
        };
        viperRead.completed.connect(applyViperRead);
        applyViperRead();
        root.plugin.settings.observe('apple-music-style-viper-quality', 'playback', values => {
            root.viperEnabled = values.viperQualityEnabled !== false;
        });
        if (root.coverUrl.length > 0)
            coverSampler.loadImage(root.coverUrl);
    }

    // 音质弹层开关（见下方 qualityOwner 注）：优先走宿主共享 owner 的
    // toggle——同目标再次触发即关闭、切换目标保持打开；已发布的 0.1.12 没有
    // 该方法，回退为同义实现。回退分支必须看 visible 而不是 opened：弹层开着
    // 时按下徽标属于弹层外按压，Qt 先据此收起（opened 随即变 false、退出过渡
    // 期间 visible 仍为 true），随后的 clicked 若读 opened 会把弹层重新打开
    function toggleQualityPopup(): void {
        const properties = {
            "anchorItem": qualityBadge
        };
        if (typeof qualityOwner.toggle === "function") {
            qualityOwner.toggle(properties);
            return;
        }
        const surface = qualityOwner.item;
        if (surface && surface.visible)
            qualityOwner.close();
        else
            qualityOwner.open(properties);
    }

    // 无封面时的基础底色，与宿主封面占位观感一致
    Rectangle {
        anchors.fill: parent
        visible: !root.s.followHostBackground
        gradient: Gradient {
            GradientStop {
                position: 0
                color: "#20242c"
            }
            GradientStop {
                position: 1
                color: "#12151b"
            }
        }
    }
    // 与宿主一致：只显示一个最终背景四边形，避免叠加 alpha 累积
    Rectangle {
        anchors.fill: parent
        visible: !root.s.followHostBackground
        color: root.hostFrosted ? Qt.rgba(0, 0, 0, 0.55) : Theme.withAlpha(root.hostDisplayedBaseColor, root.hostMaterialOpacity)
    }
    // 封面采样：32×32 降采样 ≡ 宿主 Image sourceSize(32,32)，onPaint 里构建
    // grade+盒模糊纹理（回退均色 backdropColor 的输入）
    Canvas {
        id: coverSampler
        // 不可见不影响取样：Qt 6.12.1 实测 Canvas 的 onPaint 由 GUI 线程的图像
        // 队列驱动，不经场景图可见性裁剪（loadImage→onImageLoaded→requestPaint
        // →getImageData 在 visible:false 下照常拿到像素）
        visible: false
        width: 32
        height: 32
        property string sampleUrl: root.coverUrl
        onSampleUrlChanged: {
            root.coverSampled = false;
            if (sampleUrl.length > 0)
                loadImage(sampleUrl);
        }
        onImageLoaded: requestPaint()
        onPaint: {
            const ctx = coverSampler.getContext('2d');
            ctx.clearRect(0, 0, 32, 32);
            if (coverSampler.sampleUrl.length === 0)
                return;
            ctx.drawImage(coverSampler.sampleUrl, 0, 0, 32, 32);
            const d = ctx.getImageData(0, 0, 32, 32).data;
            // 回退用全局均色：模糊纹理均值（已含 grade+模糊，语义同宿主合成）
            let r = 0, g = 0, b = 0;
            const tex = root.__buildBlurChain(d);
            for (let i = 0; i < tex.length; i += 3) {
                r += tex[i];
                g += tex[i + 1];
                b += tex[i + 2];
            }
            const n = tex.length / 3;
            root.coverAvgColor = Qt.rgba(r / n, g / n, b / n, 1);
            root.coverSampled = true;
        }
    }
    // ===== 左栏 =====
    Item {
        id: leftPanel
        anchors.left: parent.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: root.wide ? Math.max(320, parent.width * 0.42) : parent.width

        Item {
            id: leftContent
            anchors.fill: parent
            anchors.leftMargin: root.wide ? 96 : 24
            anchors.rightMargin: root.wide ? 96 : 24
            anchors.topMargin: 24
            anchors.bottomMargin: 28

            // 旧版 CSS 为封面 100% 宽 + 96px 下边距；在矮窗口下按剩余高度收缩
            readonly property real coverSize: root.wide ? Math.min(width, Math.max(160, height * 0.46)) : Math.min(260, width * 0.7)
            readonly property real coverGap: root.wide ? Math.min(96, Math.max(16, height * 0.1)) : 16

            ColumnLayout {
                anchors.verticalCenter: parent.verticalCenter
                width: parent.width
                spacing: 0

                Item {
                    id: coverWrap
                    Layout.alignment: Qt.AlignHCenter
                    Layout.preferredWidth: leftContent.coverSize
                    Layout.preferredHeight: leftContent.coverSize
                    Layout.bottomMargin: leftContent.coverGap

                    // 封面投影：对照旧插件 .amms-cover-img 双层 box-shadow
                    // （0 12px 40px rgba(0,0,0,.45) + 0 2px 8px rgba(0,0,0,.25)）。
                    // 用宿主 EchoSurfaceShadow（解析 SDF 环带、内部裁剪不画源矩形），
                    // 规避旧 MultiEffect 方案把不透明封面矩形一并画出、暂停缩小时
                    // 露出黑底圈的问题；阴影层与封面同 scale（CSS transform 缩放时
                    // 阴影随动），无封面占位时与旧插件一致不投影
                    Item {
                        id: coverShadow
                        anchors.fill: parent
                        scale: coverItem.scale
                        visible: coverItem.hasArtwork

                        EchoSurfaceShadow {
                            anchors.fill: parent
                            surface: parent
                            radius: 14
                            blur: 40
                            offset: Qt.vector2d(0, 12)
                            color: Qt.rgba(0, 0, 0, 0.45)
                        }
                        EchoSurfaceShadow {
                            anchors.fill: parent
                            surface: parent
                            radius: 14
                            blur: 8
                            offset: Qt.vector2d(0, 2)
                            color: Qt.rgba(0, 0, 0, 0.25)
                        }
                    }
                    EchoCover {
                        id: coverItem
                        anchors.fill: parent
                        source: root.player.coverUrl
                        cornerRadius: 14
                        colors: root.am
                        // 切歌换图期间保留旧图（同 PortraitBackdrop）：避免 Image 加载期
                        // hasArtwork 短暂失效使圆角遮罩 Loader 反复重建——封面闪烁与卡顿来源
                        retainWhileLoading: true
                        // 封面弹簧对照旧插件 coverAnim（500ms ease 关键帧）：
                        // 播放 0.75 → 1.1（60%） → 1；暂停 1 → 0.75；挂载时直接落位不动画
                        property bool lastPlaying: false
                        Component.onCompleted: {
                            scale = root.player.playing ? 1 : 0.75;
                            lastPlaying = root.player.playing;
                        }
                        SequentialAnimation {
                            id: coverSpring
                            NumberAnimation {
                                target: coverItem
                                property: "scale"
                                from: 0.75
                                to: 1.1
                                duration: 300
                                easing.type: Easing.BezierSpline
                                easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
                            }
                            NumberAnimation {
                                target: coverItem
                                property: "scale"
                                to: 1
                                duration: 200
                                easing.type: Easing.BezierSpline
                                easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
                            }
                        }
                        NumberAnimation {
                            id: coverShrink
                            target: coverItem
                            property: "scale"
                            from: 1
                            to: 0.75
                            duration: 500
                            easing.type: Easing.BezierSpline
                            easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
                        }
                        Connections {
                            target: root.player
                            // 按封面实际呈现收敛：只在该动的端点间驱动弹簧，
                            // 切歌后自动起播时封面已在满尺寸，不重复弹簧
                            function syncCoverAnimated(): void {
                                if (root.player.playing) {
                                    if (coverItem.scale < 0.9)
                                        coverSpring.restart();
                                } else {
                                    if (coverItem.scale > 0.9)
                                        coverShrink.restart();
                                }
                            }
                            function onPlayingChanged(): void {
                                // 播放态 NOTIFY 与曲名/封面等共用 changed 信号，按真实变化去重；
                                // 切歌加载期 playing 会 False→True 抖动，只记账不驱动封面
                                if (root.player.loading) {
                                    coverItem.lastPlaying = root.player.playing;
                                    return;
                                }
                                if (coverItem.lastPlaying === root.player.playing)
                                    return;
                                coverItem.lastPlaying = root.player.playing;
                                syncCoverAnimated();
                            }
                            function onLoadingChanged(): void {
                                // 加载完成后收敛到最终播放态（加载期被跳过的状态在此落位；
                                // 连续播放跨曲时封面已在满尺寸，弹簧不触发）
                                if (root.player.loading)
                                    return;
                                if (coverItem.lastPlaying !== root.player.playing) {
                                    coverItem.lastPlaying = root.player.playing;
                                    syncCoverAnimated();
                                } else if (root.player.playing !== (coverItem.scale > 0.9)) {
                                    syncCoverAnimated();
                                }
                            }
                        }
                    }
                }

                // 歌曲信息 + 操作按钮
                Item {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 66
                    Layout.bottomMargin: 16

                    ColumnLayout {
                        id: infoText
                        anchors.left: parent.left
                        anchors.right: actions.left
                        anchors.rightMargin: 8
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 2

                        Label {
                            id: titleLabel
                            Layout.fillWidth: true
                            text: root.player.title.length > 0 ? root.player.title : qsTr("未知歌曲")
                            font: Theme.font(22, 700)
                            color: root.am.text
                            elide: Text.ElideRight
                            opacity: albumArea.enabled && albumArea.containsMouse ? 0.85 : 1
                            Behavior on opacity {
                                enabled: root.motion
                                NumberAnimation {
                                    duration: 150
                                }
                            }
                            // 专辑可跳转详情时整行可点
                            MouseArea {
                                id: albumArea
                                anchors.fill: parent
                                hoverEnabled: true
                                enabled: root.albumNavId.length > 0
                                cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                                onClicked: root.openDetail("album-detail", root.albumNavId)
                            }
                        }
                        EchoArtistLinks {
                            id: artistLinks
                            Layout.fillWidth: true
                            visible: root.artistRefs.length > 0
                            artists: root.artistRefs
                            font: Theme.font(22, 700)
                            color: "#ccffffff"
                            hoverColor: root.am.text
                            onArtistRequested: id => root.openDetail("artist-detail", id)
                        }
                        Label {
                            Layout.fillWidth: true
                            visible: !artistLinks.visible
                            text: root.player.artist.length > 0 ? root.player.artist : qsTr("未知歌手")
                            font: Theme.font(22, 700)
                            color: "#ccffffff"
                            elide: Text.ElideRight
                        }
                    }
                    Row {
                        id: actions
                        anchors.right: parent.right
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 8

                        AmActionButton {
                            // 图标逐字照抄宿主（MiniPlayerWindow.qml 的收藏 glyph 同样
                            // 只看 favorite，不看 known：状态未知时宿主也不改图标）。
                            // 「状态未知」只在 tooltip（favoriteLabel）里体现
                            glyph: root.player.snapshot.favorite ? "heart-filled" : "heart"
                            label: root.favoriteLabel
                            enabled: root.page.active && root.player.hasTrack && root.favorite.enabled
                            onClicked: root.page.command("favorite", {
                                "revision": root.player.revision
                            })
                        }
                        // 评论/分享已由 entry 经 parts.contribute 上移到宿主右缘
                        // 歌词工具列（qml/SideActions.qml），对齐旧 web 版布局
                        AmActionButton {
                            glyph: "dots"
                            label: qsTr("更多外观")
                            enabled: root.page.active
                            onClicked: root.plugin.ui.lyricsPage.openSkins()
                        }
                    }
                }

                // 进度条 + 时间 + 音质徽标：布局对照旧插件——轨道盒固定 12px（--bar-h），
                // 可见条在盒的竖直中线上放大（悬停/拖动 1.5 倍 = 18px），不推动下方时间行；
                // 高度过渡 0.5s ease；停留 ≥100ms 后离开播放 0.5s 弹簧回落
                // （旧 amms-progress-spring：18 → 6 → 12），悬停重新进入则冻结当前高度过渡放大
                Item {
                    id: progressSection
                    Layout.fillWidth: true
                    Layout.preferredHeight: 46
                    Layout.bottomMargin: 6

                    readonly property real durationMs: root.player.durationMs
                    readonly property real fraction: durationMs > 0 ? Math.min(1, Math.max(0, root.player.positionMs / durationMs)) : 0
                    property real dragFraction: 0
                    property bool dragging: false
                    // seek 异步：释放后闩住目标进度，等播放位置真正到达再交还（否则先闪回旧进度）
                    property bool seekPending: false
                    property real seekFraction: 0
                    readonly property real shownFraction: dragging ? dragFraction : (seekPending ? seekFraction : fraction)
                    property string dragRevision: ""
                    property real hoverStart: 0
                    onFractionChanged: {
                        // 到达判定：位置落在目标 ±600ms 内即解除闩锁；超时由 seekGuard 兜底
                        if (seekPending && Math.abs(fraction - seekFraction) * durationMs <= 600)
                            seekPending = false;
                    }
                    function beginSeek(target: real): void {
                        seekFraction = target;
                        seekPending = true;
                        seekGuard.restart();
                    }
                    Timer {
                        id: seekGuard
                        interval: 1500
                        onTriggered: progressSection.seekPending = false
                    }
                    // 可见条高度：悬停/拖动 18px，静息 12px；轨道盒高度不变
                    property real barHeight: progressArea.containsMouse || progressSection.dragging ? 18 : 12
                    Behavior on barHeight {
                        enabled: root.motion && !springSeq.running
                        NumberAnimation {
                            duration: 500
                            easing.type: Easing.BezierSpline
                            easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
                        }
                    }
                    function springSettle(): void {
                        // 旧 handleProgressMouseLeave：停留 ≥100ms 后离开才播放弹簧
                        if (!progressArea.containsMouse && !progressSection.dragging && Date.now() - hoverStart >= 100)
                            springSeq.restart();
                    }
                    SequentialAnimation {
                        id: springSeq
                        // 关键帧对照旧版：0% 18px → 60% 6px → 100% 12px（0.5s ease）
                        NumberAnimation {
                            target: progressSection
                            property: "barHeight"
                            from: 18
                            to: 6
                            duration: 300
                            easing.type: Easing.BezierSpline
                            easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
                        }
                        NumberAnimation {
                            target: progressSection
                            property: "barHeight"
                            to: 12
                            duration: 200
                            easing.type: Easing.BezierSpline
                            easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
                        }
                    }

                    Item {
                        id: track
                        // 轨道盒顶对齐（旧版流式布局：信息块 16px 间距后紧跟轨道），
                        // 12 + 14 + 时间行恰好占满 46px 段高，时间行不再侵入按钮悬停区
                        anchors.top: parent.top
                        anchors.left: parent.left
                        anchors.right: parent.right
                        height: 12
                        // 直播流没有可拖动时间轴（同宿主 PlaybackProgress）
                        visible: !root.liveStream

                        Rectangle {
                            id: bar
                            anchors.left: parent.left
                            anchors.right: parent.right
                            anchors.verticalCenter: parent.verticalCenter
                            height: progressSection.barHeight
                            radius: height / 2
                            color: "#33ffffff"
                        }
                        // 高潮标记：落在轨道底色之上、已播填充之下（同宿主
                        // EchoSlider——标记位于已播区间之下）；几何对照宿主，
                        // 起止各一枚 2×6px 圆角短竖线，强调色 65%（宿主深色档）
                        Repeater {
                            model: root.climaxTicks

                            delegate: Rectangle {
                                required property real modelData

                                x: modelData * track.width - 1
                                y: track.height / 2 - 3
                                width: 2
                                height: 6
                                radius: 1
                                color: Qt.alpha(root.am.accent, 0.65)
                            }
                        }
                        Rectangle {
                            id: fill
                            anchors.left: parent.left
                            anchors.verticalCenter: parent.verticalCenter
                            width: Math.max(progressSection.barHeight, track.width * progressSection.shownFraction)
                            height: progressSection.barHeight
                            radius: height / 2
                            color: "#ffffff"
                        }
                    }
                    MouseArea {
                        id: progressArea
                        anchors.fill: track
                        anchors.margins: -8
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        visible: !root.liveStream
                        // 不可定位的源（宿主 seekable 为 false）不提供拖动
                        enabled: !root.liveStream && root.page.active && root.player.hasTrack && progressSection.durationMs > 0 && root.player.snapshot.seekable !== false
                        onContainsMouseChanged: {
                            // 重新进入时打断弹簧：Behavior 从当前高度过渡到悬停态（旧版冻结 --fill-h）
                            if (containsMouse)
                                progressSection.hoverStart = Date.now();
                            else
                                progressSection.springSettle();
                        }

                        function fractionAt(x: real): real {
                            // MouseArea 以 anchors.margins: -8 外扩命中区（负 margin
                            // 把填充矩形向外扩），原点在轨道左缘外 8px：换算回轨道
                            // 坐标需先减掉外扩量，x + margins = x - 8
                            return Math.min(1, Math.max(0, (x + anchors.margins) / track.width));
                        }
                        onPressed: mouse => {
                            progressSection.dragging = true;
                            progressSection.seekPending = false;
                            progressSection.dragRevision = root.player.revision;
                            progressSection.dragFraction = fractionAt(mouse.x);
                        }
                        onPositionChanged: mouse => {
                            if (progressSection.dragging)
                                progressSection.dragFraction = fractionAt(mouse.x);
                        }
                        onReleased: mouse => {
                            const fraction = fractionAt(mouse.x);
                            progressSection.dragging = false;
                            progressSection.beginSeek(fraction);
                            root.page.command("seek", {
                                "value": Math.round(fraction * progressSection.durationMs),
                                "revision": progressSection.dragRevision
                            });
                            progressSection.springSettle();
                        }
                        onCanceled: {
                            progressSection.dragging = false;
                            progressSection.springSettle();
                        }
                    }
                    // 悬停/拖动预览（对照宿主 PlaybackProgress 的滑块提示）：
                    // 「目标时间 / 总时长」，该时间点有歌词时再追加一行歌词预览。
                    // 锚点沿轨道跟随指针，拖动时跟随拖动目标；预览不动播放时钟
                    EchoToolTip {
                        id: seekTip
                        parent: track
                        delay: 0
                        dismissOnPress: false
                        horizontalAlignment: Text.AlignHCenter
                        requestedVisible: (progressArea.containsMouse || progressSection.dragging) && progressArea.enabled
                        // 悬停坐标取自 MouseArea 自身（hoverEnabled）：拖动期间以闩住的
                        // 拖动目标为准，不读指针
                        readonly property real previewFraction: progressSection.dragging ? progressSection.dragFraction : progressArea.fractionAt(progressArea.mouseX)
                        readonly property real previewMs: previewFraction * progressSection.durationMs
                        property string lyricPreview: ""
                        function updateLyrics(): void {
                            lyricPreview = requestedVisible ? lyrics.previewTextAt(Math.round(previewMs)) : "";
                        }
                        onPreviewMsChanged: updateLyrics()
                        onRequestedVisibleChanged: updateLyrics()
                        text: root.formatTime(previewMs) + " / " + root.formatTime(progressSection.durationMs) + (lyricPreview.length ? "\n" + lyricPreview : "")
                        anchorPosition: previewFraction
                    }
                    // 歌词晚到/切换时仍在悬停，同步刷新预览片段。与宿主同构作
                    // 兄弟项：EchoToolTip 是 QtObject，没有可承载子对象的默认属性
                    Connections {
                        target: seekTip.requestedVisible ? lyrics : null

                        function onLyricsChanged(): void {
                            seekTip.updateLyrics();
                        }
                    }
                    RowLayout {
                        anchors.left: parent.left
                        anchors.right: parent.right
                        anchors.top: track.bottom
                        anchors.topMargin: 14
                        spacing: 8
                        // 直播流不显示位置/时长（同宿主：时间行与滑块一并让位给徽标）
                        visible: !root.liveStream

                        Label {
                            text: root.formatTime(progressSection.dragging || progressSection.seekPending ? progressSection.shownFraction * progressSection.durationMs : root.player.positionMs)
                            font: Theme.font(12, Theme.mediumWeight)
                            color: "#80ffffff"
                        }
                        Item {
                            Layout.fillWidth: true
                            Layout.alignment: Qt.AlignHCenter
                            implicitHeight: qualityBadge.height
                            Rectangle {
                                id: qualityBadge
                                anchors.centerIn: parent
                                visible: root.qualityTag.length > 0
                                radius: 4
                                color: qualityClick.containsMouse ? "#40ffffff" : "#26ffffff"
                                width: qualityText.implicitWidth + 16
                                height: 20
                                Label {
                                    id: qualityText
                                    anchors.centerIn: parent
                                    text: root.qualityTag
                                    font: Theme.font(11, 600)
                                    color: "#ccffffff"
                                }
                                MouseArea {
                                    id: qualityClick
                                    anchors.fill: parent
                                    hoverEnabled: true
                                    cursorShape: Qt.PointingHandCursor
                                    onClicked: root.toggleQualityPopup()
                                }
                            }
                            // 音质弹层：视觉与交互对照宿主 PlaybackOptionsPopup 的
                            // quality 行（EchoFloatingSurface 玻璃面板、mutedSurface
                            // 选中底、EchoTag 彩色徽标、check 勾选），锚定徽标上方
                            // 居中（旧插件 .amms-quality-popup 同方向）。选择即切换
                            // page.command('quality') 并收起（旧插件 selectQuality 语义）。
                            // 承载走宿主共享弹窗约定（docs/appearance.md「共享弹窗触发」）：
                            // EchoPopupLoader 只持有配方，首次打开才实例化，关闭过渡结束后
                            // 释放整棵 QObject 树；播放页收起或窗口隐藏时随 hostAlive 自动
                            // 关闭。开关入口见 root.toggleQualityPopup()
                            EchoPopupLoader {
                                id: qualityOwner
                                hostItem: root
                                sourceComponent: Component {
                                    EchoAnchoredPopup {
                                        id: qualityPopup
                                        anchorItem: qualityBadge
                                        preferredWidth: 208
                                        maximumHeight: 420
                                        preferAbove: true
                                        alignEnd: false
                                        showArrow: false
                                        sideOffset: 8
                                        padding: 6
                                        implicitHeight: qualityContents.implicitHeight + topPadding + bottomPadding
                                        onOpened: qualityScroll.contentY = 0
                                        // 徽标隐去（直播流、无音质标签）后弹层失去锚点，随之收起
                                        Connections {
                                            target: qualityBadge

                                            function onVisibleChanged(): void {
                                                if (!qualityBadge.visible)
                                                    qualityOwner.close();
                                            }
                                        }
                                        contentItem: Flickable {
                                            id: qualityScroll
                                            clip: true
                                            contentWidth: width
                                            contentHeight: qualityContents.implicitHeight
                                            boundsBehavior: Flickable.StopAtBounds
                                            flickableDirection: Flickable.VerticalFlick
                                            ScrollBar.vertical: EchoPopupScrollBar {
                                                surface: qualityPopup
                                                view: qualityScroll
                                                resourceActive: qualityPopup.visible
                                            }
                                            ColumnLayout {
                                                id: qualityContents
                                                width: qualityScroll.width
                                                spacing: 0
                                                Repeater {
                                                    model: root.qualityModel
                                                    delegate: EchoActionButton {
                                                        id: option
                                                        required property var modelData
                                                        // 选中态 = 生效音质（同宿主 effectiveQuality 比对；
                                                        // 播放云盘时 effectiveQuality='cloud'，目录档全不选）
                                                        readonly property bool selected: root.quality === option.modelData.value
                                                        Layout.fillWidth: true
                                                        implicitHeight: 36
                                                        padding: 0
                                                        leftPadding: 10
                                                        rightPadding: 10
                                                        hoverEnabled: true
                                                        background: Rectangle {
                                                            radius: Theme.controlRadius
                                                            color: option.selected ? Theme.floating.mutedSurface : option.hovered ? Theme.floating.hover : "transparent"
                                                        }
                                                        contentItem: RowLayout {
                                                            spacing: 8
                                                            EchoTextTagRow {
                                                                Layout.fillWidth: true
                                                                Layout.minimumWidth: 0
                                                                text: option.modelData.label
                                                                font: Theme.font(13, Theme.semiboldWeight)
                                                                lineHeight: 20
                                                                color: option.selected ? Theme.floating.accentText : Theme.floating.text
                                                            }
                                                            EchoTag {
                                                                Layout.fillWidth: false
                                                                Layout.fillHeight: false
                                                                Layout.minimumWidth: Math.ceil(implicitWidth)
                                                                Layout.maximumWidth: Math.ceil(implicitWidth)
                                                                Layout.alignment: Qt.AlignVCenter
                                                                colors: Theme.floating
                                                                text: option.modelData.tag
                                                                tone: EchoTag.Custom
                                                                customTone: option.modelData.color
                                                            }
                                                            EchoIcon {
                                                                Layout.fillWidth: false
                                                                Layout.fillHeight: false
                                                                name: "check"
                                                                opacity: option.selected ? 1 : 0
                                                                Layout.preferredWidth: 14
                                                                Layout.minimumWidth: 14
                                                                Layout.maximumWidth: 14
                                                                Layout.preferredHeight: 14
                                                                Layout.minimumHeight: 14
                                                                Layout.maximumHeight: 14
                                                                color: Theme.floating.accentText
                                                            }
                                                        }
                                                        onClicked: {
                                                            root.page.command("quality", {
                                                                "value": option.modelData.value
                                                            });
                                                            qualityPopup.close();
                                                        }
                                                        Accessible.name: option.modelData.label
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Label {
                            text: "-" + root.formatTime(Math.max(0, progressSection.durationMs - (progressSection.dragging || progressSection.seekPending ? progressSection.shownFraction * progressSection.durationMs : root.player.positionMs)))
                            font: Theme.font(12, Theme.mediumWeight)
                            color: "#80ffffff"
                        }
                    }
                    // 直播流：时间轴与时间行一并让位给 LIVE 徽标（同宿主
                    // PlaybackProgress 的 live 分支，徽标在原滑板位置居中）
                    AmLiveStatus {
                        anchors.centerIn: parent
                        visible: root.liveStream
                    }
                }

                // 播放控制：随机 | 上一首/播放/下一首 | 列表循环
                // 布局与尺寸逐项对照旧插件（.amms-playback-controls）：两侧 48px 模式钮
                // 外扩 13px（margin 0 -13px），中央 72px 钮组间距 16px
                Item {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 72

                    AmCtrlButton {
                        anchors.left: parent.left
                        anchors.leftMargin: -13
                        anchors.verticalCenter: parent.verticalCenter
                        box: 48
                        glyphSize: 22
                        alpha: root.playMode === 2 ? 1 : 0.5
                        asset: "icons/shuffle.svg"
                        label: qsTr("随机播放")
                        enabled: root.page.active && root.player.hasTrack
                        onClicked: root.page.command("mode", {
                            "value": 2
                        })
                    }
                    AmCtrlButton {
                        anchors.right: parent.right
                        anchors.rightMargin: -13
                        anchors.verticalCenter: parent.verticalCenter
                        box: 48
                        glyphSize: 22
                        alpha: root.playMode === 0 ? 1 : 0.5
                        asset: "icons/loop.svg"
                        label: qsTr("列表循环")
                        enabled: root.page.active && root.player.hasTrack
                        onClicked: root.page.command("mode", {
                            "value": 0
                        })
                    }
                    Row {
                        anchors.centerIn: parent
                        spacing: 16

                        AmCtrlButton {
                            box: 72
                            glyphSize: 42
                            alpha: 0.75
                            asset: "icons/skip.svg"
                            label: qsTr("上一首")
                            enabled: root.page.active && root.player.hasTrack
                            onClicked: root.page.command("previous")
                        }
                        AmCtrlButton {
                            box: 72
                            glyphSize: 36
                            alpha: 1
                            asset: root.player.playing ? "icons/pause.svg" : "icons/play.svg"
                            label: root.player.playing ? qsTr("暂停") : qsTr("播放")
                            enabled: root.page.active && root.player.hasTrack
                            onClicked: root.page.command("toggle")
                        }
                        AmCtrlButton {
                            box: 72
                            glyphSize: 42
                            alpha: 0.75
                            asset: "icons/skip.svg"
                            mirror: true
                            label: qsTr("下一首")
                            enabled: root.page.active && root.player.hasTrack
                            onClicked: root.page.command("next")
                        }
                    }
                }
            }
        }
    }

    // ===== 右栏歌词 =====
    Item {
        id: rightPanel
        anchors.left: leftPanel.right
        anchors.right: parent.right
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        anchors.rightMargin: 40
        anchors.topMargin: 24
        anchors.bottomMargin: 24
        visible: root.wide

        // AMLL 风格歌词流：时间轴/弹簧滚动/逐词扫掠与间奏点在插件侧实现
        LyricFlow {
            id: lyrics
            page: root.page
            plugin: root.plugin
            anchors.fill: parent
            fontSize: root.lyricFontSize
            baseFont: root.lyricFont
            secondaryFont: root.secondaryLyricFont
            // 演唱行 #fff；未唱部分 15% 白（宿主默认 20%，2026-11-16 按观感调暗，
            // AMLL 明暗比），扫掠前沿才有可感知的明暗对比
            textColor: "#ffffff"
            unplayedColor: Qt.rgba(1, 1, 1, 0.15)
            // 背景均色估计：渐变带切片色注入背景项（消除带端明暗边界）
            backdropColor: root.backdropColor
            focusPosition: root.s.alignPosition / 100
            wordFade: root.s.fadeWidth / 100
            blurEnabled: root.s.enableBlur
            scaleEnabled: root.s.enableScale
            springEnabled: root.s.enableSpring
            // 副歌词透明度：0.56（AMLL 基线）
            sublineOpacity: 0.56
            lineWidthAspect: 0.86
            pageHeight: root.height
        }

        // 上下边缘不做渐隐（AMLL 无边缘遮罩；远行由模糊 + 视口剔除自然消隐）
    }

    // 圆形操作按钮（收藏/更多外观），对应旧版 38px 圆形按钮。
    // 收藏态只切换爱心填充字形（heart → heart-filled），不点亮圆底与
    // 图标颜色——圆底仅跟随悬停（2026-11-15 用户要求）
    component AmActionButton: AbstractButton {
        id: actionButton
        property string glyph
        property string label

        implicitWidth: 38
        implicitHeight: 38
        hoverEnabled: true
        Accessible.name: label
        background: Rectangle {
            radius: width / 2
            color: actionButton.enabled && actionButton.hovered ? "#40ffffff" : "#26ffffff"
            Behavior on color {
                enabled: root.motion
                ColorAnimation {
                    duration: 150
                }
            }
        }
        contentItem: Item {
            EchoIcon {
                anchors.centerIn: parent
                width: 18
                height: 18
                name: actionButton.glyph
                color: "#ccffffff"
            }
        }
    }

    // 直播徽标（对照宿主 PlaybackLiveStatus；该组件需要 PlaybackService，插件
    // 拿不到，按同一视觉与状态口径自绘）：已播放时长 + LIVE + 状态点。
    // 状态色：异常红 / 缓冲黄 / 正常绿；暂停时 LIVE 与状态点压暗、脉冲停演
    component AmLiveStatus: Item {
        id: live

        readonly property string status: PlaybackStatus.liveStatus(root.player.snapshot)
        readonly property bool idle: status === "normal" && !root.player.playing
        readonly property color statusColor: status === "error" ? "#ef4444" : status === "buffering" ? "#eab308" : "#22c55e"
        readonly property string statusText: status === "error" ? qsTr("播放异常") : status === "buffering" ? qsTr("正在缓冲") : idle ? qsTr("已暂停") : qsTr("正常播放")
        // 状态点脉冲值：独立持有，不动状态点自身的 opacity 绑定
        property real pulseValue: 1

        implicitWidth: liveRow.implicitWidth
        implicitHeight: Math.max(16, liveRow.implicitHeight)
        Accessible.role: Accessible.StaticText
        Accessible.name: qsTr("直播状态：%1").arg(statusText)

        HoverHandler {
            id: liveHover
        }
        EchoToolTip {
            parent: live
            requestedVisible: liveHover.hovered
            text: qsTr("直播 · %1").arg(live.statusText)
        }
        RowLayout {
            id: liveRow
            anchors.centerIn: parent
            // 三格等高（同宿主），避免嵌套布局各自取整导致基线不齐
            height: parent.height
            spacing: 6

            Label {
                text: root.formatTime(root.player.positionMs)
                font: Theme.font(12, Theme.mediumWeight)
                lineHeightMode: Text.FixedHeight
                lineHeight: font.pixelSize * 1.5
                verticalAlignment: Text.AlignVCenter
                color: root.am.secondaryText
                Layout.fillHeight: true
                Layout.rightMargin: 2
            }
            Label {
                text: "LIVE"
                font: Theme.spacedFont(12, Theme.semiboldWeight, 0.6)
                lineHeightMode: Text.FixedHeight
                lineHeight: font.pixelSize * 1.5
                verticalAlignment: Text.AlignVCenter
                color: live.statusColor
                opacity: live.idle ? 0.45 : 1
                Layout.fillHeight: true
            }
            Item {
                implicitWidth: 6
                implicitHeight: 6
                Layout.fillHeight: true

                Rectangle {
                    anchors.centerIn: parent
                    width: 6
                    height: 6
                    radius: 3
                    color: live.statusColor
                    opacity: live.idle ? 0.35 : pulse.running ? live.pulseValue : 1
                }
            }
        }
        // 脉冲随宿主「减少动态效果」停演，异常态常亮（同宿主口径）；徽标隐去
        // 时不占动画节拍
        SequentialAnimation {
            id: pulse
            running: live.visible && !live.idle && live.status !== "error" && root.motion
            loops: Animation.Infinite

            NumberAnimation {
                target: live
                property: "pulseValue"
                from: 1
                to: live.status === "buffering" ? 0.3 : 0.45
                duration: live.status === "buffering" ? 500 : 1200
                easing.type: Easing.BezierSpline
                easing.bezierCurve: [0.42, 0, 0.58, 1, 1, 1]
            }
            NumberAnimation {
                target: live
                property: "pulseValue"
                to: 1
                duration: live.status === "buffering" ? 500 : 1200
                easing.type: Easing.BezierSpline
                easing.bezierCurve: [0.42, 0, 0.58, 1, 1, 1]
            }
        }
    }

    // 播放控制圆钮，样式逐项对照旧插件 .amms-ctrl-btn（style.css）：
    // 48/72px 圆钮；悬停 15% 白圆底（background 0.18s 过渡）；图标为旧版内联 SVG
    // 打包资产（白色，透明度着色：常态 0.75、随机/循环 0.5、激活与播放钮全白）；
    // 按压时序 = 旧版 pressing/holding/releasing 关键帧——压下 0.2s 缩至 0.8，
    // 长按 0.3s 回弹 0.9，释放 0.3s 弹至 1.1 再回 1（释放期间忽略新按压）。
    component AmCtrlButton: AbstractButton {
        id: ctrl
        property string label
        property string asset
        property real box: 72
        property real glyphSize: 36
        property real alpha: 0.75
        property bool mirror: false

        implicitWidth: box
        implicitHeight: box
        hoverEnabled: true
        Accessible.name: label
        transformOrigin: Item.Center
        function endPress(): void {
            holdTimer.stop();
            if (!pressAnim.running && scale > 0.999)
                return;
            pressAnim.stop();
            // 旧关键帧 releasing 0% 固定 scale(0.9)，快速点按时先落回 0.9 再弹出
            releaseStep1.from = 0.9;
            releaseSeq.start();
        }
        onPressed: {
            // 释放弹回期间忽略新按压（旧版 btnReleasing 守卫）
            if (releaseSeq.running)
                return;
            releaseSeq.stop();
            pressAnim.from = scale;
            pressAnim.to = 0.8;
            pressAnim.restart();
            holdTimer.restart();
        }
        onReleased: endPress()
        onCanceled: endPress()

        Timer {
            id: holdTimer
            interval: 200
            onTriggered: {
                pressAnim.stop();
                holdAnim.from = ctrl.scale;
                holdAnim.to = 0.9;
                holdAnim.restart();
            }
        }
        NumberAnimation {
            id: pressAnim
            target: ctrl
            property: "scale"
            duration: 200
            easing.type: Easing.BezierSpline
            easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
        }
        NumberAnimation {
            id: holdAnim
            target: ctrl
            property: "scale"
            duration: 300
            easing.type: Easing.BezierSpline
            easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
        }
        SequentialAnimation {
            id: releaseSeq
            NumberAnimation {
                id: releaseStep1
                target: ctrl
                property: "scale"
                to: 1.1
                duration: 200
                easing.type: Easing.BezierSpline
                easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
            }
            NumberAnimation {
                target: ctrl
                property: "scale"
                to: 1
                duration: 100
                easing.type: Easing.BezierSpline
                easing.bezierCurve: [0.25, 0.1, 0.25, 1, 1, 1]
            }
        }
        background: Rectangle {
            radius: width / 2
            color: ctrl.enabled && ctrl.hovered ? "#26ffffff" : "transparent"
            Behavior on color {
                ColorAnimation {
                    duration: 180
                }
            }
        }
        contentItem: Item {
            Image {
                anchors.centerIn: parent
                width: ctrl.glyphSize
                height: ctrl.glyphSize
                source: ctrl.asset
                sourceSize: Qt.size(ctrl.glyphSize, ctrl.glyphSize)
                fillMode: Image.PreserveAspectFit
                mirror: ctrl.mirror
                opacity: ctrl.enabled ? ctrl.alpha : ctrl.alpha * 0.6
                smooth: true
            }
        }
    }
}
