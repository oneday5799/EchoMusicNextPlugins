pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.PluginSdk
import EchoMusic.Controls
import EchoMusic.Theme
import EchoMusic.Music

// AI 推歌页：整页挂在宿主详情页那套组件树上（吸顶页头 + 第二条吸顶工具栏 + 四列歌曲列表），
// 结构逐块照 plugins/local-music/BrowserPage.qml，属性名以宿主模块源码为准。
EchoPluginPage {
    id: root

    // 工具栏两行的高度写成常量而非交给 ColumnLayout.implicitHeight：布局累计的是子项的
    // implicitHeight，而本页要拿这个数当第二条吸顶头的高度与列表 topMargin 的分量，量出来不一致
    // 就会让吸顶头与列表首行错位压住内容。宿主 BrowserPage 用 implicitHeight 成立是因为它那行的
    // 子项自带正确隐式高，这里凑不出同样的前提。
    // 两个数的出处：56 与 44 照宿主页签行（Controls/EchoDetailTabs.qml:69 `implicitHeight: 56`）
    // 与排序表头行（Music/SongListHeader.qml:19 `implicitHeight: 44`）。生成区那一行的 66 px 常量已随
    // 它搬进页头 listTools 槽一并退场。
    // pageHeader.height 读 detailHeader.implicitHeight，宿主 :63 的 wrapActions 分支因本页给了 :36 的
    // listTools 而不再恒假（窄窗滚过页头抬高一行，见 README 局限 9）；折叠态那颗「清空」走 :33。
    readonly property int tabsRowHeight: 56
    readonly property int sortRowHeight: 44

    property string rowsToken: ""
    property bool thinking: false
    property bool canGenerate: false
    property bool hasError: false
    property var rows: []
    property var artists: []
    property var totals: null
    property var view: null
    // 搜索框与生成说法都由页面自持，绝不从 ui.state 回填（否则未提交的输入会被刷新吞掉）。
    // promptDraft 为什么必须是页面属性而不是 promptField.text，见 root.generate() 上方那段。
    property string keyword: ""
    property string promptDraft: ""
    property string menuSongId: ""
    // 收藏标记走 `ui.state.favorites` 侧带，不占 rows 那 13 个键（宿主 SongRow 认的表列）；
    // 键是 resourceId、值 {on, shown}，每帧换新对象重评估 —— 不换 rowsToken 也能逐页亮心形。
    property var favoriteMap: ({})
    readonly property int contentInset: 24

    readonly property bool songsTab: !view || view.tab !== "artists"
    readonly property bool hasRows: rows.length > 0
    readonly property bool songHeaderShown: songsTab && hasRows
    // 恒为主题色封面，不跟首行走（照 local-music BrowserPage.qml:109/770）：宿主这类页头的封面是
    // 「集合身份」，绑 rows[0].coverUrl 会让它随筛选/排序换图。
    property string headerCoverUrl: ""
    readonly property string currentTrackId: rowKeyOf(
        plugin.player.snapshot && plugin.player.snapshot.hasTrack ? plugin.player.snapshot.track : null)

    // 行身份是 hash 键（view.ts:168 的 resourceId），入队 id 现在是歌曲号（queue.ts 的 queueTrackId，
    // 为宿主历史能合并，见 H9）—— 当前行键因此按 hash 反推，比 track.id 会全断。
    function rowKeyOf(track) {
        if (!track)
            return "";
        const hash = typeof track.hash === "string" ? track.hash.trim().toLowerCase() : "";
        if (hash.length > 0)
            return "kugou:" + hash;
        return stripNamespace(typeof track.id === "string" ? track.id : "");
    }

    function stripNamespace(trackId) {
        const raw = typeof trackId === "string" ? trackId : "";
        // 宿主只给「hash 为空」的曲目加 plugin:<插件ID>: 前缀（EchoPluginPlaylist.cpp:122 判空、:139-142 改写）。
        return raw.replace(/^plugin:[^:]+:/, "");
    }

    /** ui.state 里嵌套的数组到 QML 是宿主引擎的序列对象而非真数组：下标与 JSON.stringify 可用、
     *  Array.isArray 恒 false（echo-remote-win Settings.qml:21 实测），model 与 artistLinks 都要真数组。 */
    function toList(value) {
        if (Array.isArray(value))
            return value;
        if (typeof value === "string") {
            try {
                const parsed = JSON.parse(value);
                return Array.isArray(parsed) ? parsed : [];
            } catch (error) {
                return [];
            }
        }
        if (value === null || value === undefined || typeof value !== "object")
            return [];
        try {
            const copy = JSON.parse(JSON.stringify(value));
            return Array.isArray(copy) ? copy : [];
        } catch (error) {
            return [];
        }
    }

    function run(command, args) {
        plugin.executeCommand(command, args || {});
    }

    function syncState() {
        // 读活属性：绑定缓存与 Connections 槽的先后顺序在 Qt 侧无文档承诺
        const state = root.plugin.ui.state;
        if (!state)
            return;
        root.thinking = Boolean(state.loading);
        root.canGenerate = Boolean(state.hasKey);
        root.hasError = Boolean(state.errorText);
        root.totals = state.totals || null;
        root.view = state.view || null;
        // 侧带与上面几项每帧重取，且排在下面那道早返回之前：rowsToken 不换时心形也要能亮。
        root.favoriteMap = root.toFavoriteMap(state.favorites);
        // 下面这段只在「投影结果换了一批」时跑，避免刷新把滚动位置抖没
        if (state.rowsToken === root.rowsToken && root.rows.length > 0)
            return;
        root.rowsToken = String(state.rowsToken || "");
        const next = root.toList(state.rows);
        root.artists = root.toList(state.artists);
        // atYEnd 在「内容撑不满视口」时与 atYBeginning 同时为真（Flickable 语义），空列表恒真；
        // 不先看 count > 0 就等于把「一页都放不下」误判成「原本贴底」，换一批投影直接落在最后一行。
        const wasEnd = songList.count > 0 && songList.atYEnd;
        root.rows = next;
        // 换一批投影就回到顶部：只在「原本贴底且真有行」时保留贴底，避免翻页式丢位
        if (wasEnd && next.length > 0)
            Qt.callLater(function () {
                songList.positionViewAtEnd();
            });
        else
            songList.positionViewAtBeginning();
    }

    /** 取某一行在「生成时」的位次。rows 里的 index 字段是投影写死的原始序号，
     *  而 delegate 作用域里的 index 是 ListView 的可视下标 —— 筛选/排序后两者不等。
     *  所有回传给命令的序号一律从这里取，绝不在 delegate 里裸用 index。 */
    function sourceIndex(resourceId) {
        for (let i = 0; i < root.rows.length; i += 1) {
            if (root.rows[i].resourceId === resourceId)
                return Number(root.rows[i].index);
        }
        return -1;
    }

    function playRow(resourceId) {
        const at = root.sourceIndex(resourceId);
        if (at < 0) {
            plugin.toast.info("这一行不在当前歌单里。");
            return;
        }
        root.run("ai.playOne", { index: at });
    }

    function queueRow(resourceId, placement) {
        const at = root.sourceIndex(resourceId);
        if (at < 0) {
            plugin.toast.info("这一行不在当前歌单里。");
            return;
        }
        // 队列键的形状（短 id / 全键）与「追加还是整单起播」都归装配层，页面只报位次与意图。
        root.run("ai.queue.insert", { index: at, placement: placement });
    }

    /** 与 playRow 同一条换算路：行交上来的是 resourceId，命令要的是生成时的位次；
     *  换不到就别发命令 —— 装配层也会拒，但那时用户听到的是「歌单是空的」这种错话。 */
    function openComments(resourceId) {
        const at = root.sourceIndex(resourceId);
        if (at < 0) {
            plugin.toast.info("这一行不在当前歌单里。");
            return;
        }
        root.run("ai.openComments", { index: at });
    }

    /** 路由名白名单与 id 形状闸都在装配层（detail.ts），那里拒绝会落一句人话，页面只搬运。 */
    function openDetail(route, id) {
        root.run("ai.openDetail", { name: route, resourceId: id });
    }

    /** 只挑「点得动」的那颗芯片，判据照宿主 Controls/EchoArtistLinks.qml:39-41 的 navigable，
     *  否则菜单会摆出一条只会回「这首歌没有可用的歌手号」的项。 */
    function firstArtistId(links) {
        for (let i = 0; i < (links || []).length; i += 1) {
            const id = String(links[i] && links[i].id || "");
            if (Number(id) > 0)
                return id;
        }
        return "";
    }

    function locateCurrent() {
        if (!songList.visible || root.rows.length === 0)
            return;
        if (root.currentTrackId.length === 0) {
            plugin.toast.info("现在没有正在播放的歌。");
            return;
        }
        // positionIfNeeded 吃的是可视下标（循环计数），不是回传命令的原始序号
        for (let i = 0; i < root.rows.length; i += 1) {
            if (root.rows[i].resourceId === root.currentTrackId) {
                EchoListPositioning.positionIfNeeded(songList, i, ListView.Center, viewport);
                return;
            }
        }
        plugin.toast.info("当前播放的歌不在这个列表里。");
    }

    /** 交上来的是委托对象而不是行号：菜单挂在页面作用域读不到 delegate，得在这一刻把歌手号、
     *  专辑号与那颗心形的当前状态抄进 songMenu（与 songId 同一条道，值是同步读的，不留引用）。 */
    function showSongMenu(row, sceneX, sceneY) {
        const id = String(row.resourceId || "");
        root.menuSongId = id;
        songMenu.songId = id;
        songMenu.artistId = firstArtistId(row.artistLinks);
        songMenu.albumId = String(row.albumId || "");
        songMenu.favorite = row.favorite === true;
        // 弹窗不是页面的子项：把场景坐标换算到页面上再弹，宿主菜单都这么落点。
        const local = root.mapFromItem(null, sceneX, sceneY);
        songMenu.popup(local.x, local.y);
    }

    /** 收藏侧带折成映射。空/畸形的一律当「这一行没判定」，落到 favoriteShown 为假 ——
     *  宁可点不动，也不画一颗方向可能反的。 */
    function toFavoriteMap(value) {
        const list = root.toList(value);
        const map = ({});
        for (let i = 0; i < list.length; i += 1) {
            const hit = list[i] || ({});
            const id = String(hit.id || "");
            if (!id)
                continue;
            map[id] = { on: hit.on === true, shown: hit.shown === true };
        }
        return map;
    }

    /** 这一行该不该出现心形：装配层判定过它的收藏状态才画（未登录、表没读到底的行一律不画）。 */
    function favoriteShown(resourceId) {
        const hit = root.favoriteMap[resourceId];
        return !!hit && hit.shown === true;
    }

    /** 这一行在不在收藏夹里。`favoriteShown` 为假时这个值没有意义，心形本来就不画。 */
    function favoriteOn(resourceId) {
        const hit = root.favoriteMap[resourceId];
        return !!hit && hit.on === true;
    }

    /** 行内那颗心形与菜单那一条共用的入口，换算同 openComments。 */
    function toggleFavorite(resourceId) {
        const at = root.sourceIndex(resourceId);
        if (at < 0) {
            plugin.toast.info("这一行不在当前歌单里。");
            return;
        }
        root.run("ai.toggleFavorite", { index: at });
    }

    function sendQuery(value) {
        root.run("ai.view", { query: value });
    }

    /**
     * 跑一轮生成。页头那颗「生成歌单」与空态的「重新生成」共用这一个入口，草稿一律取自
     * root.promptDraft —— 输入框本体在页头 listTools 的内联 Component 里（宿主
     * SongDetailHeader.qml:64-68 那个 Loader 装载），文件头 pragma ComponentBehavior: Bound 之后
     * 那块里的 id 只在块内可见，页面别处引用 promptField 拿到的是 undefined。
     */
    function generate() {
        root.run("ai.generate", { prompt: root.promptDraft });
    }

    function clearPicks() {
        // 「清空」复位的是整页，不只列表：模型侧 reset 连 view.query 一起回默认，搜索框里的字若留着，
        // 就成了「框里有词、列表却是无筛选结果」的假象。页头那句说法相反要留着，那是下一轮的草稿。
        root.keyword = "";
        root.run("ai.reset", {});
    }

    function openSettings() {
        // component 是**相对插件包根**的路径，不是相对本页：宿主 PluginPackage::resolve
        // （services/plugins/PluginPackage.cpp:421-430）把它拼到包根之下，要求 canonical path 落在
        // 包根内且 isFile()，否则返回空串；EchoPluginUi.cpp:68-78 见空串直接 op->fail。
        // 包里的正文在 qml/SettingsDialog.qml，所以裸文件名 2026-12-23 在真机上等于点了没反应。
        const operation = plugin.ui.showDialog({
            component: "qml/SettingsDialog.qml",
            width: 640,
            title: "AI 推歌设置"
        });
        if (!operation)
            return;
        // 失败要回声，而宿主的两条失败路不同时：选项非法/包内解析不到/开满 8 个是在 showDialog
        // 返回**前**就 fail 完并 emit completed（EchoPluginUi.cpp:41/:76/:84 + EchoPluginOperation.cpp:30-41），
        // 「先拿返回值后 connect」永远接不到这一枪；正文构造失败才是异步的（EchoPluginDialog.cpp:137）。
        // 所以具名闭包 connect 之后再补判一次。双弹不可能：finish() 开头 `if (finished()) return;`，
        // completed 每轮最多一遍。反过来 handler 不许第一句就 disconnect —— 补判那次弹层还在 Running，
        // 先摘连接就把异步那条路的回声掐死了，故先按 state 早退（`finished()` 不是 Q_INVOKABLE，
        // EchoPluginOperation.h:55-58，QML 侧只能读 state）。
        const handler = function () {
            if (operation.state !== 3)
                return;
            operation.completed.disconnect(handler);
            plugin.toast.danger(operation.errorMessage || "无法打开插件设置");
        };
        operation.completed.connect(handler);
        handler();
    }

    /** 头部只报「N 首歌曲」这一枚统计：`totals` 缺失时退回 `rows.length`。
     *  页头不再报歌手数与总时长是 2026-12-23 用户定的观感。 */
    readonly property string songCountLabel: (root.totals ? Number(root.totals.total) : root.rows.length) + " 首歌曲"

    Component.onCompleted: {
        // 只在装载时铸一次。宿主 createThemedIconCoverUrl 不 authorize（EchoPluginCover.cpp:18-50），
        // 不声明 cover capability 也调得通；try/catch 是闸门——API 被宿主挪走时未捕获异常会让整页装载失败。
        if (plugin.cover) {
            try {
                root.headerCoverUrl = plugin.cover.createThemedIconCoverUrl({ icon: "sparkles" });
            } catch (error) {
                root.headerCoverUrl = "";
            }
        }
        syncState();
    }

    Connections {
        target: root.plugin.ui
        function onStateChanged() {
            root.syncState();
        }
    }

    EchoEnter {
        target: viewport
        active: root.pageActive
    }

    EchoPageScrollContainer {
        id: viewport
        anchors.fill: parent
        pageActive: root.pageActive
        scrollView: root.songsTab ? songList : artistGrid
        coordinatedViews: [songList, artistGrid]
        resetViews: coordinatedViews
        stickyHeaders: [pageHeader, toolbar]

        SongListGeometry {
            id: listGeometry
            rowCount: songList.count
        }

        // 空态页脚做成共用 Component：切到歌手页时歌曲列表整块隐藏，各自内联一份就把空态、
        // 错误横幅上的「重新生成」和「去设置」一起弄丢了（rows 为空时两个列表都没行）。
        Component {
            id: emptyFooter

            Item {
                id: listFooter
                readonly property bool empty: !root.thinking && root.rows.length === 0
                width: parent ? parent.width : 0
                visible: listFooter.empty
                height: listFooter.empty ? 156 : 0

                ColumnLayout {
                    anchors.centerIn: parent
                    visible: listFooter.empty
                    spacing: 8

                    EchoIcon {
                        Layout.alignment: Qt.AlignHCenter
                        Layout.preferredWidth: 34
                        Layout.preferredHeight: 34
                        name: root.hasError ? "alert-circle" : "sparkles"
                        color: Theme.iconSecondary
                    }
                    Label {
                        Layout.alignment: Qt.AlignHCenter
                        Layout.maximumWidth: 520
                        horizontalAlignment: Text.AlignHCenter
                        wrapMode: Text.WordWrap
                        font: Theme.font(12, Theme.regularWeight)
                        color: Theme.secondaryText
                        text: {
                            const state = root.plugin.ui.state;
                            if (!root.canGenerate)
                                return "还没有 API Key，去「设置 → 插件 → AI 推歌」填一个。";
                            if (root.hasError)
                                return state && state.errorText ? String(state.errorText) : "这一轮没成，再试一次。";
                            if (root.totals && root.totals.filtering && Number(root.totals.total) > 0)
                                return "没有匹配「" + root.keyword + "」的歌，换个词试试。";
                            return "说一句想听什么，比如「加班时提神的美式老摇滚」。";
                        }
                    }
                    // 无 key 时的「去设置」直接打开本插件的设置弹层：走 ui.showDialog 而不是宿主的
                    // navigation 路由 —— 弹层用主窗共享层（docs/sdk.md:191），不需要 windows/navigation
                    // 授权，也不离开当前页。路径口径与失败回声都只在 openSettings() 里写一份，那套宿主契约的完整出处见 README 局限 16。
                    // 两颗都按「隐藏即禁用」配对：Button 默认 activeFocusOnPress，而 visible: false 不交出 activeFocus（README 局限 27）。
                    EchoSoftButton {
                        Layout.alignment: Qt.AlignHCenter
                        visible: !root.canGenerate
                        enabled: !root.canGenerate
                        text: "去设置"
                        glyph: "settings"
                        onClicked: root.openSettings()
                    }
                    // 失败一轮后列表是空的（generate 发请求前就清屏），这是唯一不用重打
                    // 说法就能重试的入口，所以页头上那句草稿原样带回去（走 root.generate()，
                    // 草稿在页面属性上；本块看不到页头 listTools 里那个 promptField）。
                    EchoSoftButton {
                        Layout.alignment: Qt.AlignHCenter
                        visible: root.hasError
                        text: "重新生成"
                        accent: true
                        enabled: root.hasError && !root.thinking && root.canGenerate
                        onClicked: root.generate()
                    }
                }
            }
        }

        ListView {
            id: songList
            x: root.contentInset
            width: Math.max(0, parent.width - root.contentInset * 2)
            height: parent.height
            // 空列表也要留着：空态由共用的 footer 承载，藏掉列表就没地方放那两条提示。
            visible: root.songsTab && !root.thinking
            topMargin: detailHeader.expandedHeight + toolbar.height + 8
            bottomMargin: 48
            // JS 数组模型：SongRow 的 artistLinks 必须读回 JS 数组（ListModel 会把嵌套对象
            // 数组交回成嵌套模型，歌手那行直接空白），所以这里不得换成 ListModel，
            // 也不得套 EchoViewPoolGuard —— 它的延迟 detach/reattach 会把恢复后的位置弹回去。
            model: root.rows
            reuseItems: true
            cacheBuffer: 240
            boundsBehavior: Flickable.StopAtBounds
            ScrollBar.vertical: EchoPageScrollBar {
                view: songList
                container: viewport
                viewActive: songList.visible && root.pageActive
            }
            footer: emptyFooter

            delegate: SongRow {
                id: row
                required original
                required privilegeTags
                required qualityLabel
                required artistLinks
                width: songList.width
                geometry: listGeometry
                // 专辑列常驻：表头是四列，藏掉单元格就成了专辑表头下面一片空。
                showAlbum: true
                active: resourceId.length > 0 && resourceId === root.currentTrackId
                playing: root.plugin.player.playing
                playbackLoading: root.plugin.player.loading
                playbackAvailable: root.hasRows && !root.thinking
                // 这两把闸只管「点得动 / 点不动」：宿主 SongRow.qml:457-470 的收藏动作没有 visible 绑定
                // （同排 mvAction :439 才有），判不过的行经 :465 的 enabled 与 EchoIconButton.qml:85 的
                // disabledOpacity 落成**灰心占位**，不是心形消失，所以别把它读成「这行没收藏」。
                actionsAvailable: root.favoriteShown(resourceId)
                favorite: root.favoriteOn(resourceId)
                resourceActive: root.pageActive
                contextTarget: root.menuSongId.length > 0 && resourceId === root.menuSongId
                onPlayRequested: id => {
                    if (id === root.currentTrackId) {
                        root.plugin.player.toggle();
                        return;
                    }
                    root.playRow(id);
                }
                // 双击与键盘激活的唯一入口：SongRow.qml:161-162 的类型内部 onDoubleClicked 会发
                // activateRequested，Qt 对类型内与实例上的同名 handler 是链式都跑 —— 这里再挂一条
                // 实例 onDoubleClicked 就会把 playRow 发两遍（play() 是 async，两次整队 + 两条 toast 竞态），
                // 而 pendingPlay 只在「当前行 + loading」为真，拦不住非当前行。
                onActivateRequested: id => root.playRow(id)
                onMoreRequested: (id, sceneX, sceneY) => root.showSongMenu(row, sceneX, sceneY)
                onCommentsRequested: id => root.openComments(id)
                // MV 不属本插件能力（SDK 无 openMv 面），接住宿主那颗钮只为它哪天可见了不静默。
                onMvRequested: () => root.plugin.toast.info("这里只有推荐名单，没有 MV 入口。")
                onFavoriteRequested: id => root.toggleFavorite(id)
                onAlbumRequested: id => root.openDetail("album-detail", id)
                onArtistRequested: id => root.openDetail("artist-detail", id)
                TapHandler {
                    acceptedButtons: Qt.RightButton
                    onTapped: eventPoint => {
                        const point = row.mapToItem(null, eventPoint.position.x, eventPoint.position.y);
                        root.showSongMenu(row, point.x, point.y);
                    }
                }
            }
        }

        // 思考态骨架，照宿主首屏加载的样子。
        ListView {
            id: skeletonList
            x: root.contentInset
            width: Math.max(0, parent.width - root.contentInset * 2)
            height: parent.height
            visible: root.thinking
            interactive: false
            topMargin: detailHeader.expandedHeight + toolbar.height + 8
            reuseItems: true
            cacheBuffer: 0
            model: 8
            EchoViewPoolGuard {
                targetView: skeletonList
            }
            delegate: SongSkeletonRow {
                property bool pooled: false
                width: skeletonList.width
                geometry: listGeometry
                animate: root.pageActive && !pooled
                showAlbum: true
                ListView.onPooled: pooled = true
                ListView.onReused: pooled = false
            }
        }

        // 歌手页 = 卡片墙，形状照宿主 Discovery/ArtistRecommendationsPage.qml:80-93 那颗 ContentGrid
        //（artist: true 是圆头像 + 居中单行标题）。sourceModel 吃 root.artists —— 载荷已是 ContentCard
        // 的 6 个 required 字符串键（view.ts 的 aggregateArtists）；model / reuseItems / ScrollBar 等由它自管。
        ContentGrid {
            id: artistGrid
            x: root.contentInset
            width: Math.max(0, parent.width - root.contentInset * 2)
            height: parent.height
            visible: !root.songsTab && !root.thinking
            topMargin: detailHeader.expandedHeight + toolbar.height + 8
            bottomMargin: 48
            artist: true
            pageActive: root.pageActive
            pageContainer: viewport
            navigationAvailable: true
            sourceModel: root.artists
            footer: emptyFooter
            // 点歌手就是把名字塞进搜索词并切回歌曲页签：走已验证的 ai.view 通路，不另开命令。
            onOpenRequested: id => {
                root.keyword = id;
                root.run("ai.view", {
                    tab: "songs",
                    query: id
                });
            }
        }

        EchoPageStickyHeader {
            id: pageHeader
            container: viewport
            flowPosition: 0
            // 共享的 sliver 页头随滚动从 176 收到 56，工具栏骑在它的动画高度上。
            height: detailHeader.implicitHeight

            SongDetailHeader {
                id: detailHeader
                anchors.fill: parent
                scrollTop: viewport.scrollTop
                typeLabel: "AI"
                heading: "AI 推歌"
                subtitle: {
                    // 一律现读活动态：本页那些由 syncState() 拷出来的镜像只在换 rowsToken 时才重投，
                    // 这一行要的是此刻这两个字段的原值，读镜像会跟着那次取舍一起被吞掉一帧。
                    const state = root.plugin.ui.state;
                    if (state && state.errorText)
                        return String(state.errorText);
                    // 装配层只在「屏上有这一份」时写这一行（「为您推荐「…」N首。」），生成中写那句
                    // 忙态语，失败时它仍说屏上留着的那一份（entry.ts 的 fail 不清它）；于是落到下面
                    // 那句问候语的只剩「真的没有名单」这一种，页面不再自拼第三种说法。
                    if (state && state.statusText)
                        return String(state.statusText);
                    return "今天想听什么类型的歌曲呢？AI帮你推荐哦~";
                }
                playable: root.hasRows && !root.thinking
                resourceActive: root.pageActive
                showBatchAction: false
                loading: root.thinking
                coverComponent: Component {
                    EchoCover {
                        objectName: "aiPicksHeaderCover"
                        source: root.headerCoverUrl
                        resourceActive: root.pageActive
                        cornerRadius: Theme.mediaRadius / detailHeader.coverScale
                        placeholderGlyph: "sparkles"
                        placeholderGlyphSize: 32
                    }
                }
                // Flow 的子项必须自己给出宽高，否则在 Flow 里量不出行。
                secondaryDetailsComponent: Component {
                    Flow {
                        objectName: "aiPicksMetadata"
                        spacing: 12

                        EchoButtonContent {
                            objectName: "aiPicksSongCount"
                            width: Math.min(parent.width, implicitWidth + 4)
                            height: implicitHeight
                            horizontalAlignment: Qt.AlignLeft
                            glyph: "music"
                            glyphSize: 12
                            spacing: 6
                            lineHeight: 16.5
                            text: root.songCountLabel
                            font: Theme.font(11, Theme.semiboldWeight)
                            color: Theme.secondaryText
                        }
                    }
                }
                // 生成入口（提示词 +「生成歌单」）搬进页头动作行（用户 2026-12-23 第三项）：走宿主
                // SongDetailHeader.qml:36 的 listTools，:64-68 按 pinnedActions 在动作行与折叠行
                //（:353-386，右锚）间换挂载点；:70-74 的 ToolSlot 按内容尺寸定大小，所以根给 RowLayout。
                // 范式照 ArtistDetailHeader.qml:50-72、FavoritesPage.qml:83-100。
                listTools: Component {
                    RowLayout {
                        spacing: detailHeader.actionSpacing

                        // 必须是宿主 EchoTextField，不能是裸 TextField：本页 import QtQuick.Controls.Basic，
                        // Qt 自带样式不画背景、配色还走窗口 palette，真机就是「看不见能打字的地方」
                        //（上一轮 EchoTextArea 的同款坑）。宿主 Controls/EchoTextField.qml:63-70 挂
                        // EchoInputBackground、:24 用 colors.text、:36-38 的 placeholder 走 colors.secondaryText。
                        EchoTextField {
                            id: promptField
                            objectName: "aiPicksPromptField"
                            placeholderText: "比如：通勤路上提神的英文老歌"
                            enabled: !root.thinking
                            // 文字归页面自持（root.promptDraft），本块外的组件读不到这个 id，
                            // 送命令一律走 root.generate()。思考态锁定输入，与那颗按钮同一条件。
                            text: root.promptDraft
                            onTextEdited: root.promptDraft = text
                            onAccepted: root.generate()
                            // 宽度只读祖先量：宿主 SongDetailHeader.qml:219-221 写明「溢出预算只能取自已锚定的
                            // header 与内在内容，不得读同层被排布子项的宽度」，所以分档只按 header 宽度取。
                            // 折叠条那一档（:58）取 160 = 下面工具栏搜索框的 preferredWidth，两排右缘才对得齐。
                            implicitWidth: detailHeader.pinnedActions
                                ? 160
                                : detailHeader.width < 640 ? 150 : detailHeader.width < 900 ? 220 : 320
                        }
                        EchoSoftButton {
                            objectName: "aiPicksGenerateButton"
                            // IconOnly 时无障碍名靠 text 兜住（宿主 EchoIconButton.qml:70 与
                            // EchoSoftButton 都是 Accessible.name: text），text 必须有值。
                            text: root.thinking ? "生成中…" : "生成歌单"
                            accent: true
                            // glyph 只认宿主 Controls/icons/*.svg 里存在的名字：sparkles 有，
                            // wand 没有；不存在的图标宿主不报错，只画一片空白。
                            glyph: "sparkles"
                            enabled: !root.thinking && root.canGenerate
                            // 退让形状同 FavoritesPage.qml:94 那颗与宿主自家 :321/:332：折叠态与窄窗
                            // 都收成纯图标。tightActions（:45，要求 listTools !== null 且 width < 430）
                            // 今天对本页是**能命中**的，所以左内边距也照宿主收一寸。
                            display: detailHeader.pinnedActions || detailHeader.compactExpandedActions ? AbstractButton.IconOnly : AbstractButton.TextBesideIcon
                            // 图标态宽度 = glyph 槽 16（EchoButtonContent.qml:26）+ 左右内边距（右距镜像
                            // 左距，Controls/EchoSoftButton.qml:41），默认档 12 出 40，比「定位」的 36 宽 4 px。
                            leftPadding: detailHeader.tightActions
                                ? 5
                                : display === AbstractButton.IconOnly
                                  ? 10
                                  : EchoControlSize.buttonPaddingFor(size)
                            onClicked: root.generate()
                        }
                    }
                }
                additionalActions: Component {
                    RowLayout {
                        spacing: 8

                        EchoSoftButton {
                            text: "清空"
                            glyph: "trash"
                            // 思考态要留着逃生门：一轮最长 45 s，其间输入框与「生成」都已禁用，再禁掉
                            // 「清空」就等于把整页锁死。失败一轮之后同样要留门：列表在发请求前就被清空，
                            // 此时既不在思考态也没有行可清，少了 hasError 这条，错误横幅就成了常驻物。
                            // 筛到 0 行时也要留门：清空是退出这轮筛选最直白的动作，比让人去找搜索框的 × 好。
                            // 窄窗（<560）收成纯图标，形状同宿主 SongDetailHeader.qml:321/:332 那两颗。
                            // display 读 compactExpandedActions（宿主 :42 的纯 `width < 560`）；:45 的
                            // tightActions（`listTools !== null && width < 430`）本页窄窗会命中，但收文字
                            // 只认 :42 这个纯宽度判据，:44 的 actionSpacing 落到 4 是宿主自己的事。
                            display: detailHeader.compactExpandedActions ? AbstractButton.IconOnly : AbstractButton.TextBesideIcon
                            enabled: root.thinking || root.rows.length > 0 || root.hasError || root.keyword !== ""
                            onClicked: root.clearPicks()
                        }
                    }
                }
                // 折叠态那颗是逃生门的另一半：滚过页头后展开态整块不见，只补上面那颗等于没有。
                collapsedActions: Component {
                    RowLayout {
                        spacing: 8

                        EchoIconButton {
                            glyph: "trash"
                            // 宿主 EchoIconButton.qml:70 是 `Accessible.name: text`：只给 tooltipText
                            // 的话无障碍名仍是空的（:33 的默认值是 text，text 没赋值就是 ""），
                            // 屏幕阅读器读不到这颗按钮。tooltipText 继续留着做悬停提示。
                            text: "清空"
                            tooltipText: "清空"
                            // 折叠态与展开态同一套放行条件，包括「筛到 0 行也留门」：只给一颗留门
                            // 等于滚过页头之后又回到整页锁死。
                            enabled: root.thinking || root.rows.length > 0 || root.hasError || root.keyword !== ""
                            onClicked: root.clearPicks()
                        }
                    }
                }
                onPlayRequested: root.run("ai.playAll", {})
            }
        }

        EchoPageStickyHeader {
            id: toolbar
            container: viewport
            visible: true
            flowPosition: detailHeader.expandedHeight
            stickyTop: pageHeader.height
            height: root.tabsRowHeight
                + (root.songHeaderShown ? root.sortRowHeight : 0)

            // 页签行与排序表头之间一道发丝线，压在页签行最后一行设备像素上，不占布局行 ——
            // 纵向口径同宿主页 `toolbar` 里那条 `EchoDivider`：生成区搬进页头之后，本页工具栏的
            // 第一行就是页签行，宿主那句 `y: tabsRow.height - 1` 的前提在这里同样成立。
            // 式子仍带上 tabsRow.y 一项（今天恒为 0）是有意的：EchoPageStickyHeader 是裸 Item，
            // toolbarColumn anchors.fill: parent 且 spacing 0，首行的 y 就是 header 原点；
            // 留着这一项，将来谁再往上面插一行，线不会跟着画进行内部。
            EchoDivider {
                objectName: "aiPicksToolbarDivider"
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.leftMargin: root.contentInset
                anchors.rightMargin: root.contentInset
                y: tabsRow.y + tabsRow.height - 1
                height: 1
                lineColor: Theme.subtleBorder
            }

            ColumnLayout {
                id: toolbarColumn
                anchors.fill: parent
                spacing: 0

                RowLayout {
                    id: tabsRow
                    objectName: "aiPicksToolbarRow"
                    Layout.fillWidth: true
                    Layout.preferredHeight: root.tabsRowHeight
                    Layout.leftMargin: root.contentInset
                    Layout.rightMargin: root.contentInset
                    spacing: 8

                    EchoDetailTabs {
                        id: detailTabs
                        // 照宿主给页签条留被压的余地（ArtistDetailPage.qml:259-261），否则窄窗溢出时先被挤掉的是按钮。
                        Layout.minimumWidth: 0
                        labels: ["歌曲", "歌手"]
                        counts: [root.totals ? Number(root.totals.shown) : 0, root.artists.length]
                        currentIndex: root.songsTab ? 0 : 1
                        onPicked: index => root.run("ai.view", { tab: index === 1 ? "artists" : "songs" })
                    }
                    Item {
                        Layout.fillWidth: true
                    }
                    EchoTextField {
                        // 常量提示，不读在途几何：R53 那版让位公式回读 tabsRow.width 与兄弟 implicitWidth，
                        // 布局重排改几何、几何再改提示，真机宿主为此报「RowLayout: Detected recursive rearrange」。
                        Layout.preferredWidth: 160
                        Layout.minimumWidth: 80
                        placeholderText: width < 120 ? "搜索" : "搜索歌名、歌手或专辑"
                        clearable: true
                        text: root.keyword
                        onTextEdited: {
                            root.keyword = text;
                            searchDebounce.restart();
                        }
                        onAccepted: {
                            searchDebounce.stop();
                            root.sendQuery(text);
                        }
                        onCleared: {
                            searchDebounce.stop();
                            // 显式复位，不依赖宿主清除钮「先 clear() 再补发一次 textEdited」的副作用
                            // （Controls/EchoTextField.qml:53-59 那个 if 一旦收紧，框空了、keyword 还留着）。
                            root.keyword = "";
                            root.sendQuery("");
                        }
                    }
                    SongLocateButton {
                        id: locateButton
                        objectName: "aiPicksLocateButton"
                        Layout.minimumWidth: 36
                        // 分工照宿主：可见性只管页签（ArtistDetailPage.qml:289），置灰表「没得定位」（SearchSongToolbar.qml:111）；36 防行溢出时压扁。
                        visible: root.songsTab
                        enabled: root.hasRows && root.currentTrackId.length > 0
                        onClicked: root.locateCurrent()
                    }
                }

                SongListHeader {
                    visible: root.songHeaderShown
                    Layout.fillWidth: true
                    Layout.leftMargin: root.contentInset
                    Layout.rightMargin: root.contentInset
                    Layout.preferredHeight: root.sortRowHeight
                    geometry: listGeometry
                    sortField: root.view ? root.view.sortField : 1
                    sortDirection: root.view ? root.view.sortDirection : 1
                    // 同列再点才翻向，换列一律回落升序 —— 逐条照 BrowserPage.qml 的 changeSort。
                    onSortPicked: field => root.run("ai.view", {
                        sortField: field,
                        sortDirection: root.view && root.view.sortField === field && root.view.sortDirection === 1 ? 2 : 1
                    })
                }
            }
        }
    }

    // 菜单挂在页面作用域，行委托交上来的场景坐标才能干净地映射到它身上。
    EchoMenu {
        id: songMenu
        // 宿主 EchoMenu.qml:37 的 clampToWindow 默认 false，:79 才做夹取；不显式给 true，
        // 菜单贴屏幕右/下边缘时会画到窗口外。宿主自家 SongContextMenu 与 local-music 都显式给了 true。
        clampToWindow: true

        property string songId: ""
        property string artistId: ""
        property string albumId: ""
        // 弹出那一刻从委托抄走，与 songId 同一条道（见 showSongMenu 的头注）。
        property bool favorite: false

        EchoMenuEntry {
            text: "立即播放"
            onTriggered: root.playRow(songMenu.songId)
        }
        EchoMenuEntry {
            text: "下一首播放"
            onTriggered: root.queueRow(songMenu.songId, "next")
        }
        EchoMenuEntry {
            text: "添加到队列"
            onTriggered: root.queueRow(songMenu.songId, "last")
        }
        EchoMenuEntry {
            text: "查看评论"
            onTriggered: root.openComments(songMenu.songId)
        }
        // 收藏不像两条跳转那样按「有没有号」置灰：点下去装配层会先补读一次，真已在库里就拿 206 说明。
        EchoMenuEntry {
            text: songMenu.favorite ? "取消收藏" : "收藏到「我喜欢的音乐」"
            onTriggered: root.toggleFavorite(songMenu.songId)
        }
        // 两条跳转按「有没有号」置灰。歌手那颗取 Controls/EchoArtistLinks.qml:39-41 的 navigable 里的号判据，
        // 宿主那条还看歌手名——这一行没有行内名可判，补上只会把有号没名的路堵死；专辑只看有没有号，
        // 行内那颗还要求有专辑文案。共同点是菜单里不会出现点了只回一句拒绝的项。
        EchoMenuEntry {
            text: "打开歌手页"
            enabled: songMenu.artistId.length > 0
            onTriggered: root.openDetail("artist-detail", songMenu.artistId)
        }
        EchoMenuEntry {
            text: "打开专辑页"
            enabled: Number(songMenu.albumId) > 0
            onTriggered: root.openDetail("album-detail", songMenu.albumId)
        }
        onClosed: root.menuSongId = ""
    }

    Timer {
        id: searchDebounce
        interval: 300
        onTriggered: root.sendQuery(root.keyword)
    }
}
