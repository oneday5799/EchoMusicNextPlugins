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

    // 工具栏三行的高度写成常量而非交给 ColumnLayout.implicitHeight：布局累计的是子项的
    // implicitHeight，row1 里主导那颗 EchoTextArea 的隐式高是 120（Controls/EchoTextArea.qml:19），
    // 而排出来的行只有 66，量出来会高一截，第二条吸顶头与列表 topMargin 跟着偏就压住首行。
    // 宿主 BrowserPage 用 implicitHeight 成立是因为它那行的子项自带正确隐式高
    // （EchoDetailTabs.qml:69 `implicitHeight: 56`），这里凑不出同样的前提。
    // 三个数的出处：56 与 44 照宿主页签行（Controls/EchoDetailTabs.qml:69 `implicitHeight: 56`）
    // 与排序表头行（Music/SongListHeader.qml:19 `implicitHeight: 44`），66 是本页自选 ——
    // 生成区是 EchoTextArea + 按钮，宿主没有对应行可抄，取的是输入行比页签行高一档的手感值。
    // 页头高度另有一处随宿主走：pageHeader.height 读 detailHeader.implicitHeight。宿主
    // SongDetailHeader.qml:63 的表达式确实带 wrapActions 分支
    // （implicitHeight = wrapActions ? max(sliverHeight, 56 + collapsed.implicitHeight) : sliverHeight），
    // 但 :62 的 wrapActions 定义要求 listTools !== null，而本页从不赋 listTools（宿主 :36 的那个槽位
    // 我们一次都没用）—— 那条分支在本页恒假，implicitHeight 恒等于 :59 的 sliverHeight。
    // 所以窄窗收起态即使动作行排不下，页头也不会变高，吸顶位移不跟着变大；
    // 折叠态那颗的槽位是 :33 collapsedActions，消费点 :380-381，不受 listTools 顶替。
    readonly property int promptRowHeight: 66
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
    // 搜索框文字由页面自持，绝不从 ui.state 回填（否则未提交的输入会被刷新吞掉）
    property string keyword: ""
    property string menuSongId: ""
    readonly property int contentInset: 24

    readonly property bool songsTab: !view || view.tab !== "artists"
    readonly property bool hasRows: rows.length > 0
    readonly property bool songHeaderShown: songsTab && hasRows
    readonly property string currentTrackId: stripNamespace(
        plugin.player.snapshot && plugin.player.snapshot.hasTrack ? plugin.player.snapshot.track.id : "")

    function stripNamespace(trackId) {
        const raw = typeof trackId === "string" ? trackId : "";
        // 宿主只对「hash 为空」的曲目加 plugin:<插件ID>: 前缀（EchoPluginPlaylist.cpp:122 判空，
        // :139-142 改写；全仓 grep '"plugin:"' 只此一处）。本插件入队的行 hash 恒为 32 位十六进制，
        // 走不到那条分支，id 本来就是裸的 kugou:<hash>；留这道剥壳纯是防御——宿主若把前缀推广到
        // 带 hash 的曲目，高亮与定位不会先坏在这里。
        return raw.replace(/^plugin:[^:]+:/, "");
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
        root.artists = Array.isArray(state.artists) ? state.artists : [];
        // 上面几项每帧都重取；下面这段只在「投影结果换了一批」时跑，避免刷新把滚动位置抖没
        if (state.rowsToken === root.rowsToken && Array.isArray(state.rows) && root.rows.length > 0)
            return;
        root.rowsToken = String(state.rowsToken || "");
        const next = Array.isArray(state.rows) ? state.rows : [];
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

    function showSongMenu(id, sceneX, sceneY) {
        root.menuSongId = id;
        songMenu.songId = id;
        // 弹窗不是页面的子项：把场景坐标换算到页面上再弹，宿主菜单都这么落点。
        const local = root.mapFromItem(null, sceneX, sceneY);
        songMenu.popup(local.x, local.y);
    }

    function sendQuery(value) {
        root.run("ai.view", { query: value });
    }

    function clearPicks() {
        // 「清空」复位的是整页，不只列表：模型侧 reset 连 view.query 一起回默认，搜索框里的字若留着，
        // 就成了「框里有词、列表却是无筛选结果」的假象。生成区那句说法相反要留着，那是下一轮的草稿。
        root.keyword = "";
        root.run("ai.reset", {});
    }

    /** 头部统计标签：`totals` 缺失时给空串，Flow 里的 Repeater 靠 filter 直接不渲染。 */
    readonly property string songCountLabel: (root.totals ? Number(root.totals.total) : root.rows.length) + " 首歌曲"
    readonly property string artistCountLabel: root.totals && Number(root.totals.artistCount) > 0
        ? "共 " + root.totals.artistCount + " 位歌手"
        : ""
    readonly property string durationLabel: root.totals && root.totals.durationText
        ? "总时长 " + root.totals.durationText
        : ""

    Component.onCompleted: syncState()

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
        scrollView: root.songsTab ? songList : artistList
        coordinatedViews: [songList, artistList]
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
                    // 无 key 时的「去设置」只说明位置，不做真跳转：宿主确有 settings 路由
                    // （EchoPluginNavigation.cpp:12-17），但要额外声明 navigation 能力并触发授权，
                    // 且落到的是宿主设置页、不保证停在本插件那一栏。为一颗按钮扩授权面不值。
                    EchoSoftButton {
                        Layout.alignment: Qt.AlignHCenter
                        visible: !root.canGenerate
                        text: "去设置"
                        glyph: "settings"
                        onClicked: root.plugin.toast.info("在「设置 → 插件 → AI 推歌」里填 API Key。")
                    }
                    // 失败一轮后列表是空的（generate 发请求前就清屏），这是唯一不用重打
                    // 说法就能重试的入口，所以 promptField 里的原文一并带回去。
                    EchoSoftButton {
                        Layout.alignment: Qt.AlignHCenter
                        visible: root.hasError
                        text: "重新生成"
                        accent: true
                        enabled: !root.thinking && root.canGenerate
                        onClicked: root.run("ai.generate", { prompt: promptField.text })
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
                // 本插件没有收藏账本，给颗点了没反应的爱心不如不留位。
                actionsAvailable: false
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
                onMoreRequested: (id, sceneX, sceneY) => root.showSongMenu(id, sceneX, sceneY)
                onCommentsRequested: id => root.plugin.toast.info("AI 推荐的歌不提供评论区。")
                onAlbumRequested: id => root.plugin.toast.info("AI 推歌不跳专辑页。")
                TapHandler {
                    acceptedButtons: Qt.RightButton
                    onTapped: eventPoint => {
                        const point = row.mapToItem(null, eventPoint.position.x, eventPoint.position.y);
                        root.showSongMenu(row.resourceId, point.x, point.y);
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

        ListView {
            id: artistList
            x: root.contentInset
            width: Math.max(0, parent.width - root.contentInset * 2)
            height: parent.height
            visible: !root.songsTab && !root.thinking
            topMargin: detailHeader.expandedHeight + toolbar.height + 8
            bottomMargin: 48
            boundsBehavior: Flickable.StopAtBounds
            cacheBuffer: 240
            // 歌手行只有三个标量字段，没有 artistLinks 那类嵌套值，因此不需要对象池。
            model: root.artists
            ScrollBar.vertical: EchoPageScrollBar {
                view: artistList
                container: viewport
                viewActive: artistList.visible && root.pageActive
            }
            footer: emptyFooter

            delegate: EchoSoftButton {
                required property var modelData
                width: artistList.width
                height: 44
                leftPadding: root.contentInset
                text: modelData.name + " · " + modelData.count + " 首 · " + modelData.sample
                // 点歌手就是把名字塞进搜索词并切回歌曲页签：走已验证的 ai.view 通路，不另开命令。
                onClicked: {
                    root.keyword = modelData.name;
                    root.run("ai.view", {
                        tab: "songs",
                        query: modelData.name
                    });
                }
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
                    // 一律重读活动态：root.s 那种缓存别名会把刷新吃掉。
                    const state = root.plugin.ui.state;
                    if (!state)
                        return "说一句想听什么，比如「加班时提神的美式老摇滚」。";
                    if (state.errorText)
                        return String(state.errorText);
                    if (state.statusText)
                        return String(state.statusText);
                    return root.hasRows
                        ? "想从中间某首开始就点它，想全听就按头部的播放整单。"
                        : "说一句想听什么，比如「加班时提神的美式老摇滚」。";
                }
                playable: root.hasRows && !root.thinking
                resourceActive: root.pageActive
                showBatchAction: false
                loading: root.thinking
                coverComponent: Component {
                    EchoCover {
                        source: root.rows.length > 0 ? root.rows[0].coverUrl : ""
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
                        Repeater {
                            model: [root.artistCountLabel, root.durationLabel].filter(value => value.length > 0)
                            delegate: EchoTextTagRow {
                                required property string modelData
                                objectName: "aiPicksMetadataField"
                                width: Math.min(parent.width, implicitWidth + 4)
                                height: implicitHeight
                                text: modelData
                                lineHeight: 16.5
                                font: Theme.font(11, Theme.semiboldWeight)
                                color: Theme.secondaryText
                            }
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
                            // compactExpandedActions 是宿主 :42 的纯 `width < 560` 判定，不像 :45 的
                            // tightActions 那样要求 listTools !== null —— 本插件从不赋 listTools，
                            // 读 tightActions 会恒假，读这个才跟得上宿主自己的退让。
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
            height: root.promptRowHeight + root.tabsRowHeight
                + (root.songHeaderShown ? root.sortRowHeight : 0)

            // 页签行与排序表头之间一道发丝线，压在页签行最后一行设备像素上，
            // 不占布局行 —— 纵向口径同宿主页 `toolbar` 里那条 `EchoDivider`
            // 用 `y: tabsRow.height - 1` 骑在页签行末行的写法，但式子不同：
            // 那边 tabsRow 是工具栏第一行（y 就是 0），所以 `tabsRow.height - 1` 成立；
            // 本页第一行是生成区（promptRow），照抄会把线画进输入行内部。
            // 坐标系是 header 自己的：EchoPageStickyHeader 是裸 Item，toolbarColumn 又
            // anchors.fill: parent 且无 margin，故 tabsRow.y 已相对 header 原点。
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
                    objectName: "aiPicksPromptRow"
                    Layout.fillWidth: true
                    Layout.preferredHeight: root.promptRowHeight
                    Layout.maximumWidth: 720
                    Layout.leftMargin: root.contentInset
                    Layout.rightMargin: root.contentInset
                    spacing: 10

                    // 宿主 EchoTextArea 而不是裸 TextArea：本页 import 的是 QtQuick.Controls.Basic，
                    // Qt 自带样式里 TextArea 的 background 是 `Rectangle { visible: … === Qt.HighContrast }`
                    // （Basic/TextArea.qml:32-33），普通主题下整层不画，:23-24 的 color 还取
                    // control.palette.text 而非 Theme.colors —— 真机上这一行就只剩「生成歌单」那颗按钮，
                    // 输入的地方看不见。宿主自己的多行输入一律走 EchoTextArea，
                    // 它 :53-55 挂 EchoInputBackground、:26-27 用 colors.text / colors.secondaryText。
                    EchoTextArea {
                        id: promptField
                        Layout.fillWidth: true
                        Layout.preferredHeight: 62
                        Layout.minimumWidth: 240
                        placeholderText: "比如：通勤路上提神的英文老歌"
                        wrapMode: TextEdit.Wrap
                        enabled: !root.thinking
                        font: Theme.font(13, Theme.regularWeight)
                    }

                    EchoSoftButton {
                        text: root.thinking ? "生成中…" : "生成歌单"
                        accent: true
                        enabled: !root.thinking && root.canGenerate
                        onClicked: root.run("ai.generate", { prompt: promptField.text })
                    }
                }

                RowLayout {
                    id: tabsRow
                    objectName: "aiPicksToolbarRow"
                    Layout.fillWidth: true
                    Layout.preferredHeight: root.tabsRowHeight
                    Layout.leftMargin: root.contentInset
                    Layout.rightMargin: root.contentInset
                    spacing: 8

                    EchoDetailTabs {
                        labels: ["歌曲", "歌手"]
                        counts: [root.totals ? Number(root.totals.shown) : 0, root.artists.length]
                        currentIndex: root.songsTab ? 0 : 1
                        onPicked: index => root.run("ai.view", { tab: index === 1 ? "artists" : "songs" })
                    }
                    Item {
                        Layout.fillWidth: true
                    }
                    EchoTextField {
                        Layout.preferredWidth: 160
                        Layout.minimumWidth: 80
                        placeholderText: "搜索歌名、歌手或专辑"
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
                        visible: root.songsTab && root.hasRows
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
        onClosed: root.menuSongId = ""
    }

    Timer {
        id: searchDebounce
        interval: 300
        onTriggered: root.sendQuery(root.keyword)
    }
}
