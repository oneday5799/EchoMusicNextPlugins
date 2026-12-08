pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import EchoMusic.Controls
import EchoMusic.PluginSdk
import EchoMusic.Theme
import "../entry.mjs" as Backend
import "shared"

/**
 * 分享弹窗正文。标题、遮罩与关闭由宿主弹层提供，这里只排三块内容：
 * 大图预览、模板网格、操作按钮；窗口放不下两列时改为上下堆叠、整体滚动。
 * 入口把会话数据发布到 ui.state，正文只读不写，交互全部走 executeCommand。
 *
 * 「复制图片」的导出管线也在本文件：把模板实例化到可视区外的舞台 → 等图片就绪 →
 * 宿主 ImageCapture 抓成 PNG 临时文件 → Canvas 加载后 toDataURL 取到字节 →
 * 交给 export-image 命令写剪贴板。QML 侧读不到文件内容，所以必须经画布回传。
 */
Item {
    id: root

    required property EchoPluginContext plugin
    required property EchoPluginDialog dialog

    readonly property var s: plugin.ui.state
    readonly property var templates: (s && s.templates) || []
    readonly property var card: (s && s.card) || null
    readonly property var share: (s && s.share) || null
    readonly property string stateTemplateId: (s && s.templateId) || ''
    /** 分享链接格式清单与当前选中（入口发布；链接输出由宿主识别的格式） */
    readonly property var linkStyles: (s && s.linkStyles) || []
    readonly property string linkStyle: (s && s.linkStyle) || ''
    /** 弹层属于浮层，用浮层配色 */
    readonly property ThemeColors colors: Theme.floating

    /** 当前模板 id */
    property string currentId: ''
    /** 主卡先 ready；缩略图下一拍再启动，不与主内容争首帧。 */
    property bool thumbsReady: false
    readonly property var template: templateOf(currentId)
    readonly property real cardAspect: template ? template.width / Math.max(1, template.height) : 0.75

    // ---- 导出状态 ----
    property bool busy: false
    property var exportCard: null
    /** 「复制图片」按钮上显示的阶段文案 */
    property string phase: ''
    /** 舞台尺寸方案（captureLayoutAt 的返回值） */
    property var plan: null
    /** 导出放大倍率；导出图超过剪贴板上限时逐次调小 */
    property real ratio: 1
    property int attempt: 0
    property string shortUrl: ''
    property var lease: null
    property var grabJob: null
    property var readbackJob: null
    /** 画布正在回传的抓图临时文件 */
    property string imageUrl: ''
    /** 弹窗销毁标记。Promise 链在销毁后仍可能继续，每一步先看它 */
    readonly property var life: ({ dead: false })

    // ---- 版面 ----
    // 宽窗口左右两列：预览列最宽 452、模板缩略图 100、间距 22 / 12，都与原版一致；
    // 窄窗口（缩放后不足 570）上下堆叠。四周留白比原版的 22 小一些，给预览的阴影留出淡出空间
    readonly property bool wide: width >= 570
    readonly property real wideHeight: 640
    readonly property real padTop: 16
    readonly property real padBottom: 30
    readonly property real padSide: 16
    readonly property real columnGap: 22
    readonly property real rowGap: 12
    readonly property real previewMaxWidth: 452
    readonly property real sideMinWidth: 240
    readonly property real tileSize: 100
    readonly property real tileGap: 12
    readonly property real tileBorder: 2

    // ---- 导出约束 ----
    /** 宿主剪贴板单张图片上限 */
    readonly property int maxImageBytes: 8 * 1024 * 1024
    /** 超限后最多降分辨率重试的次数 */
    readonly property int maxExportAttempts: 2

    /**
     * 宿主正文加载器按窗口高度裁剪正文。根的隐式高度只表达「想要多高」（参与宿主的高度计算），
     * 实际能用到的高度是父加载器分到的高度；两者取小作为版面高度，矮窗口里按钮才不会被裁掉。
     */
    readonly property real bodyHeight: parent && parent.parent ? parent.parent.height : implicitHeight

    readonly property real widePreviewHeight: Math.max(120, page.height - padTop - padBottom)
    readonly property real widePreviewWidth: Math.max(120, Math.min(previewMaxWidth, page.width - padSide - columnGap - sideMinWidth))

    implicitHeight: wide ? wideHeight : narrowContent.height + padTop + padBottom

    Component.onCompleted: {
        applyStateTemplate()
        Qt.callLater(root.enableThumbs)
    }
    // 入口为另一首歌重新发布会话时，模板选择跟着入口记下的值走
    onStateTemplateIdChanged: if (!busy && stateTemplateId && stateTemplateId !== currentId) applyStateTemplate()
    Component.onDestruction: {
        life.dead = true
        releaseLease()
    }

    Item {
        id: page

        width: root.width
        height: Math.min(root.implicitHeight, root.bodyHeight)
        clip: true

        // ================= 宽版面：左预览、右网格 =================
        Item {
            id: wideBody

            anchors.fill: parent
            visible: root.wide

            Item {
                id: preview

                x: root.padSide
                y: root.padTop
                width: root.widePreviewWidth
                height: root.widePreviewHeight

                Item {
                    anchors.centerIn: parent
                    width: Math.min(parent.width, Math.floor(parent.height * root.cardAspect))
                    height: Math.round(width / root.cardAspect)

                    CardShadow {
                        cornerRadius: 16
                        offset: Qt.vector2d(0, 10)
                        blur: 22
                        color: '#48000000'
                    }
                    RoundedClip {
                        anchors.fill: parent
                        radius: 16

                        CardSlot {
                            anchors.fill: parent
                            source: root.wide && root.card ? root.templateUrl(root.template) : ''
                            card: root.card
                        }
                    }
                }
            }

            Item {
                id: side

                x: preview.x + preview.width + root.columnGap
                y: root.padTop
                width: parent.width - x
                height: parent.height - root.padTop - root.padBottom

                SongLine {
                    id: songLine

                    width: parent.width
                }
                Flickable {
                    id: wideGrid

                    y: songLine.height + root.rowGap
                    width: parent.width
                    height: Math.max(0, parent.height - y - actions.height - root.rowGap)
                    contentHeight: thumbs.height + 4
                    clip: true
                    boundsBehavior: Flickable.StopAtBounds
                    // 滚动条覆盖在内容右侧，不占布局；列数计算时把它的宽度让出来
                    ScrollBar.vertical: EchoScrollBar {
                        resourceActive: wideGrid.visible
                    }

                    ThumbGrid {
                        id: thumbs

                        columns: root.gridColumns(wideGrid.width - 12)
                        live: root.wide
                    }
                }
                ActionRow {
                    id: actions

                    y: parent.height - height
                    width: parent.width
                }
            }
        }

        // ================= 窄版面：上下堆叠、整体滚动 =================
        Flickable {
            id: narrowScroll

            anchors.fill: parent
            visible: !root.wide
            clip: true
            contentWidth: width
            contentHeight: narrowContent.height + root.padTop + root.padBottom
            boundsBehavior: Flickable.StopAtBounds
            ScrollBar.vertical: EchoScrollBar {
                resourceActive: narrowScroll.visible
            }

            Column {
                id: narrowContent

                x: root.padSide
                y: root.padTop
                width: narrowScroll.width - root.padSide * 2
                spacing: 14

                SongLine {
                    width: parent.width
                }
                Item {
                    width: Math.min(parent.width, root.previewMaxWidth)
                    height: Math.min(620, Math.round(width / 0.75))
                    anchors.horizontalCenter: parent.horizontalCenter

                    RoundedClip {
                        anchors.centerIn: parent
                        width: Math.min(parent.width, Math.floor(parent.height * root.cardAspect))
                        height: Math.round(width / root.cardAspect)
                        radius: 16

                        CardSlot {
                            anchors.fill: parent
                            source: !root.wide && root.card ? root.templateUrl(root.template) : ''
                            card: root.card
                        }
                    }
                }
                ActionRow {
                    width: parent.width
                }
                ThumbGrid {
                    columns: root.gridColumns(parent.width)
                    live: !root.wide
                }
            }
        }
    }

    // ================= 导出用的可视区外对象 =================
    // 舞台与画布必须在场景树里且保持可见：宿主抓图要求源项有窗口、尺寸非空，
    // 画布也只在被渲染时才会触发 paint。x 取 -20000 把它们挪到裁剪区之外
    readonly property real offscreenX: -20000

    CardSlot {
        id: stage

        x: root.offscreenX
        card: root.exportCard
        fit: false
    }

    ImageCapture {
        id: encoder

        active: true
    }

    Canvas {
        id: readback

        x: root.offscreenX

        onImageLoaded: root.onImageLoaded()
        onPaint: root.paintReadback()
        // 画过图才算回传完成：画布改尺寸、重建时同样会触发 painted，那时图还没画上去
        onPainted: if (readback.isImageLoaded(root.imageUrl)) Qt.callLater(root.consumeReadback)
    }

    Connections {
        target: root.lease
        enabled: root.lease !== null

        function onChanged(): void {
            root.settleGrab(false)
        }
    }

    // ================= 等待工具 =================
    Timer {
        id: poll

        property var job: null
        property var check: null
        property real deadline: 0
        property string reason: ''

        interval: 30
        repeat: true
        onTriggered: {
            var job = poll.job
            if (!job) {
                poll.stop()
                return
            }
            var ok = false
            try {
                ok = poll.check()
            } catch (error) {
                ok = false
            }
            if (!ok && Date.now() < poll.deadline)
                return

            poll.job = null
            poll.check = null
            poll.stop()
            if (ok)
                job.resolve()
            else
                job.reject(new Error(poll.reason))
        }
    }

    Timer {
        id: once

        property var callback: null

        onTriggered: {
            var done = once.callback
            once.callback = null
            if (done)
                done()
        }
    }

    // 宿主抓图自带 10 秒超时，这里的看门狗只兜底它没有回音的情况
    Timer {
        id: grabWatchdog

        interval: 12000
        onTriggered: root.settleGrab(true)
    }

    Timer {
        id: readbackWatchdog

        interval: 5000
        onTriggered: root.settleReadback(false, new Error('导出图读取超时，请重试'))
    }

    // ================= 模板与版面 =================
    function templateOf(id: string): var {
        for (var i = 0; i < templates.length; i += 1)
            if (templates[i].id === id)
                return templates[i]
        return templates.length ? templates[0] : null
    }

    function applyStateTemplate(): void {
        var item = templateOf(stateTemplateId)
        currentId = item ? item.id : ''
    }

    function enableThumbs(): void {
        thumbsReady = true
    }

    /** 模板清单里的路径相对于本文件所在的 qml/ 目录；卡片内部的相对导入要按模板文件所在目录解析，所以给绝对 URL */
    function templateUrl(item: var): url {
        return item && item.file ? Qt.resolvedUrl(String(item.file)) : ''
    }

    function gridColumns(available: real): int {
        var cell = tileSize + tileBorder * 2 + tileGap
        return Math.max(1, Math.min(templates.length, Math.floor((available + tileGap) / cell)))
    }

    function pixelRatio(): real {
        var ratio = root.Screen.devicePixelRatio
        return ratio > 0 ? ratio : 1
    }

    // ================= 交互 =================
    function select(id: string): void {
        if (busy || !id || id === currentId)
            return
        currentId = id
        // 入口只记下这次选择，下次打开沿用；记不记上都不影响切换
        Backend.awaitOperation(root.plugin.executeCommand('select-template', { id: id })).then(null, function () {})
    }

    function copyLink(): void {
        Backend.awaitOperation(root.plugin.executeCommand('copy-link', {})).then(null, function () {})
    }

    /** 切换分享链接格式：入口记下并重新发布；记不记上都不影响复制 */
    function selectLinkStyle(id: string): void {
        if (!id || id === root.linkStyle)
            return
        Backend.awaitOperation(root.plugin.executeCommand('select-share-link-style', { id: id })).then(null, function () {})
    }

    // ================= 复制图片 =================
    function exportImage(): void {
        if (busy || !card || !template)
            return
        exportCard = card
        busy = true
        attempt = 0
        ratio = Backend.exportRatio(template.width, template.height)
        phase = '正在获取短链…'
        var life = root.life
        function alive(fn) {
            return function (value) {
                if (life.dead)
                    throw new Error('弹窗已关闭')
                return fn(value)
            }
        }
        fetchShortLink()
            .then(alive(function (shortUrl) { root.shortUrl = shortUrl; return captureAndRead() }))
            .then(alive(function (dataUrl) { return sendImage(dataUrl) }))
            .then(function () { if (!life.dead) root.finishExport() },
                  function (error) { if (!life.dead) root.failExport(error) })
    }

    /** 导出图二维码用的短链；拿不到就回退长链 */
    function fetchShortLink(): var {
        return new Promise(function (resolve) {
            var session = root.share
            if (!session || !session.hash) {
                resolve('')
                return
            }
            Backend.awaitOperation(root.plugin.executeCommand('short-link', {
                hash: String(session.hash),
                albumAudioId: String(session.albumAudioId || ''),
            })).then(function (result) {
                resolve(result && result.url ? String(result.url) : '')
            }, function () {
                resolve('')
            })
        })
    }

    /** 实例化舞台 → 等图片 → 抓图 → 回传，返回图片的 data URL */
    function captureAndRead(): var {
        return prepareStage()
            .then(function () { return settleStage() })
            .then(function () { return grabStage() })
            .then(function (captured) { return readBack(captured) })
            .then(function (dataUrl) { return acceptImage(dataUrl) })
    }

    function prepareStage(): var {
        return new Promise(function (resolve, reject) {
            var item = root.template
            if (!item) {
                reject(new Error('没有可用的模板'))
                return
            }
            if (attempt === 0)
                phase = '正在生成图片…'
            // 先定整数的舞台逻辑尺寸，导出像素、宿主抓图、画布三处尺寸才完全一致
            var plan = Backend.captureLayoutAt(item.width, item.height, ratio, pixelRatio())
            root.plan = plan
            readback.width = plan.logicalWidth
            readback.height = plan.logicalHeight
            stage.qrUrl = shortUrl
            stage.textureScale = ratio
            stage.width = plan.logicalWidth
            stage.height = plan.logicalHeight
            stage.source = templateUrl(item)
            waitUntil(function () { return stage.instance !== null }, 3000, '模板加载超时')
                .then(function () { resolve(plan) }, reject)
        })
    }

    /** 等封面、前景素材等图片就绪，再留几帧让图层、着色器稳定下来 */
    function settleStage(): var {
        return delay(50)
            .then(function () {
                return waitUntil(function () { return stage.pendingImages() === 0 }, 6000, 'timeout')
            })
            .then(null, function () {
                // 图片迟迟不就绪也照常导出，和预览里看到的一致
                console.warn('[music-share-plus] 舞台图片加载超时，按当前画面导出')
            })
            .then(function () { return delay(160) })
    }

    function grabStage(): var {
        return new Promise(function (resolve, reject) {
            var plan = root.plan
            var captured
            try {
                captured = encoder.encode(stage, plan.pixelWidth, plan.pixelHeight, 'png', 100)
            } catch (error) {
                reject(error)
                return
            }
            if (!captured) {
                reject(new Error('当前无法抓图'))
                return
            }
            root.lease = captured
            grabJob = { resolve: resolve, reject: reject, done: false }
            grabWatchdog.restart()
            settleGrab(false)
        })
    }

    function settleGrab(expired: bool): void {
        var job = grabJob
        var captured = lease
        if (!job || job.done || !captured)
            return
        if (captured.status === 'pending' && !expired)
            return
        job.done = true
        grabJob = null
        grabWatchdog.stop()
        if (captured.ready) {
            job.resolve(captured)
            return
        }
        var message = captured.status === 'pending' ? '抓图超时，请重试' : String(captured.errorString || '抓图失败')
        releaseLease()
        job.reject(new Error(message))
    }

    /** 画布按像素原样加载抓图文件；加载完成由 imageLoaded 接手 */
    function readBack(captured: var): var {
        return new Promise(function (resolve, reject) {
            var url = String(captured.url || '')
            if (!url) {
                releaseLease()
                reject(new Error('抓图结果无效'))
                return
            }
            readbackJob = { resolve: resolve, reject: reject, done: false }
            imageUrl = url
            readbackWatchdog.restart()
            readback.loadImage(url)
        })
    }

    function onImageLoaded(): void {
        if (!readbackJob || readbackJob.done)
            return
        if (readback.isImageLoaded(imageUrl))
            readback.requestPaint()
        else
            settleReadback(false, new Error('导出图读取失败'))
    }

    function paintReadback(): void {
        if (!plan || !readback.isImageLoaded(imageUrl))
            return
        var ctx = readback.getContext('2d')
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.clearRect(0, 0, readback.width, readback.height)
        // 画布按「逻辑尺寸 × 设备像素比」出图。换成 1/dpr 的变换后坐标就是像素，
        // 按原始尺寸贴图正好 1:1，不重采样
        var dpr = pixelRatio()
        ctx.setTransform(1 / dpr, 0, 0, 1 / dpr, 0, 0)
        ctx.drawImage(imageUrl, 0, 0)
    }

    function consumeReadback(): void {
        var job = readbackJob
        if (!job || job.done || job.reading)
            return
        // toDataURL 会同步触发 painted，必须在读取前阻止重入。
        job.reading = true
        var dataUrl
        try {
            dataUrl = String(readback.toDataURL('image/png'))
        } catch (error) {
            settleReadback(false, new Error('导出图转码失败'))
            return
        }
        settleReadback(true, dataUrl)
    }

    function settleReadback(ok: bool, value): void {
        var job = readbackJob
        if (!job || job.done)
            return
        job.done = true
        readbackJob = null
        readbackWatchdog.stop()
        readback.unloadImage(imageUrl)
        imageUrl = ''
        releaseLease()
        if (ok)
            job.resolve(value)
        else
            job.reject(value)
    }

    /**
     * 宿主剪贴板单张图片上限 8 MiB。照片类封面在 2 倍导出下可能超出，这时按比例降低
     * 导出分辨率重来（PNG 字节数大致与像素数成正比），比原版回退成截预览区清晰得多。
     * 仍超出时带 toast 标记抛出，入口把这个原因直接提示给用户。
     */
    function acceptImage(dataUrl: string): var {
        var comma = dataUrl.indexOf(',')
        var bytes = Math.floor((comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length) * 3 / 4)
        if (bytes <= maxImageBytes)
            return dataUrl
        if (attempt >= maxExportAttempts) {
            var error = new Error('导出图片超过 8 MiB，换个模板试试')
            error.toast = true
            throw error
        }
        attempt += 1
        ratio *= Math.max(0.5, Math.sqrt(maxImageBytes * 0.92 / bytes))
        phase = '图片过大，正在降低分辨率…'
        return captureAndRead()
    }

    function sendImage(dataUrl: string): var {
        var plan = root.plan
        return Backend.awaitOperation(root.plugin.executeCommand('export-image', {
            dataUrl: dataUrl,
            width: plan.pixelWidth,
            height: plan.pixelHeight,
        }))
    }

    function releaseLease(): void {
        var old = lease
        lease = null
        if (old)
            old.dispose()
    }

    function finishExport(): void {
        releaseLease()
        readback.unloadImage(imageUrl)
        imageUrl = ''
        readbackJob = null
        grabJob = null
        poll.job = null
        poll.check = null
        poll.stop()
        grabWatchdog.stop()
        readbackWatchdog.stop()
        stage.source = ''
        stage.qrUrl = ''
        exportCard = null
        plan = null
        phase = ''
        busy = false
        // 画布一直持有整图大小的纹理，缩回 1×1 把显存还回去
        readback.width = 1
        readback.height = 1
    }

    function failExport(error): void {
        console.warn('[music-share-plus] 导出分享图片失败：' + (error && error.message ? error.message : String(error)))
        finishExport()
        // 带提示的原因（如导出图超限）直接给用户看，其余环节的失败用入口的通用提示
        Backend.awaitOperation(root.plugin.executeCommand('export-failed', {
            message: error && error.toast ? String(error.message) : '',
        })).then(null, function () {})
    }

    /** 每 30 毫秒检查一次，超时按 reason 失败 */
    function waitUntil(check: var, timeoutMs: real, reason: string): var {
        return new Promise(function (resolve, reject) {
            poll.job = { resolve: resolve, reject: reject }
            poll.check = check
            poll.reason = reason
            poll.deadline = Date.now() + timeoutMs
            poll.restart()
        })
    }

    function delay(ms: real): var {
        return new Promise(function (resolve) {
            once.callback = resolve
            once.interval = ms
            once.restart()
        })
    }

    // ================= 内联组件 =================
    /** 模板缩略图。live 为 false 时（另一套版面当前不可见）不实例化卡片 */
    component ThumbGrid: Grid {
        id: grid

        property bool live: true

        spacing: root.tileGap

        Repeater {
            model: root.templates
            delegate: StyleTile {
                live: grid.live
            }
        }
    }

    component StyleTile: Item {
        id: tile

        required property int index
        required property var modelData
        property bool live: true

        readonly property bool current: root.currentId === tile.modelData.id
        readonly property real bodyHeight: Math.round(root.tileSize * (tile.modelData.height || 1000) / (tile.modelData.width || 750))

        implicitWidth: root.tileSize + root.tileBorder * 2
        implicitHeight: bodyHeight + root.tileBorder * 2

        RoundedClip {
            x: root.tileBorder
            y: root.tileBorder
            width: root.tileSize
            height: tile.bodyHeight
            radius: 10

            CardSlot {
                anchors.fill: parent
                source: tile.live && root.thumbsReady && root.card ? root.templateUrl(tile.modelData) : ''
                card: root.card
                thumbnail: true
            }
            // 名称压在底部的渐变遮罩上
            Rectangle {
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                height: 36
                gradient: Gradient {
                    GradientStop { position: 0; color: '#00000000' }
                    GradientStop { position: 1; color: '#b8000000' }
                }
            }
            Label {
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                anchors.bottomMargin: 5
                horizontalAlignment: Text.AlignHCenter
                elide: Text.ElideRight
                text: tile.modelData.name || ''
                color: '#ffffff'
                font: Theme.font(12, Theme.regularWeight)
            }
        }
        // 选中描边与外侧光环（原版 border:2px + box-shadow:0 0 0 3px）
        Rectangle {
            anchors.fill: parent
            radius: 12
            color: 'transparent'
            border.width: root.tileBorder
            border.color: tile.current ? root.colors.accent : 'transparent'
        }
        Rectangle {
            anchors.fill: parent
            anchors.margins: -3
            radius: 15
            visible: tile.current
            color: 'transparent'
            border.width: 3
            border.color: Theme.withAlpha(root.colors.accent, 0.22)
        }
        MouseArea {
            anchors.fill: parent
            enabled: !root.busy
            cursorShape: Qt.PointingHandCursor
            onClicked: root.select(tile.modelData.id)
            // 不拦截滚轮，网格区域照常滚动
            onWheel: wheel => wheel.accepted = false
        }
    }

    component SongLine: Label {
        height: 20
        verticalAlignment: Text.AlignVCenter
        elide: Text.ElideRight
        text: root.card ? String(root.card.name || '') + ' - ' + String(root.card.artist || '') : ''
        color: root.colors.secondaryText
        font: Theme.font(13, Theme.regularWeight)
    }

    component ActionRow: Row {
        id: actions2

        readonly property int half: Math.floor((width - spacing) / 2)

        spacing: 12

        EchoButton {
            colors: root.colors
            width: actions2.half
            text: root.busy ? root.phase : '复制图片'
            loading: root.busy
            onClicked: root.exportImage()
        }
        // 复制链接：左半点击直接复制；右半点击展开链接格式列表
        SplitButton {
            colors: root.colors
            width: actions2.half
            text: '复制链接'
            enabled: !root.busy
            menuVisible: root.linkStyles.length > 0
            onActivated: root.copyLink()
        }
    }

    /**
     * 原生风格的复制链接分裂按钮：复用 EchoSoftButton 的配色/圆角/阴影
     * （EchoActionBackground + Theme.controlRadius + EchoControlSize），
     * 右半是 chevron-down，点开 EchoMenu 选择分享链接格式。
     */
    component SplitButton: Item {
        id: split

        property string text: ''
        property bool menuVisible: true
        property ThemeColors colors: Theme.floating

        /** 左半点击 */
        signal activated()

        readonly property int rightWidth: 30
        readonly property bool hovered: leftArea.containsMouse || rightArea.containsMouse
        readonly property bool pressed: leftArea.pressed || rightArea.pressed
        readonly property color foreground: split.colors.text
        readonly property font buttonFont: Theme.font(12, Theme.semiboldWeight)

        height: EchoControlSize.heightFor(EchoControlSize.Standard)
        opacity: split.enabled ? 1 : 0.6

        EchoActionBackground {
            anchors.fill: parent
            colors: split.colors
            accent: false
            pressed: split.pressed
            highlighted: split.enabled && split.hovered
        }

        Item {
            id: leftPart

            anchors.left: parent.left
            anchors.top: parent.top
            anchors.bottom: parent.bottom
            anchors.right: divider.left

            Label {
                anchors.fill: parent
                horizontalAlignment: Text.AlignHCenter
                verticalAlignment: Text.AlignVCenter
                leftPadding: EchoControlSize.buttonPaddingFor(EchoControlSize.Standard)
                rightPadding: 4
                elide: Text.ElideRight
                text: split.text
                color: split.foreground
                font: split.buttonFont
            }
            MouseArea {
                id: leftArea

                anchors.fill: parent
                enabled: split.enabled
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                    // 菜单开着时点左半：先收起（原生 CloseOnPressOutside 行为），再复制
                    if (formatMenu.opened)
                        formatMenu.close()
                    split.activated()
                }
            }
        }

        Rectangle {
            id: divider

            anchors.top: parent.top
            anchors.bottom: parent.bottom
            anchors.right: rightPart.left
            anchors.topMargin: 6
            anchors.bottomMargin: 6
            width: split.menuVisible ? 1 : 0
            color: Theme.withAlpha(split.colors.text, 0.14)
        }

        Item {
            id: rightPart

            anchors.top: parent.top
            anchors.bottom: parent.bottom
            anchors.right: parent.right
            width: split.menuVisible ? split.rightWidth : 0

            EchoIcon {
                anchors.centerIn: parent
                width: 14
                height: 14
                name: formatMenu.opened ? 'chevron-up' : 'chevron-down'
                color: split.foreground
                visible: split.menuVisible
            }
            MouseArea {
                id: rightArea

                anchors.fill: parent
                enabled: split.enabled && split.menuVisible
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: formatMenu.opened ? formatMenu.close() : formatMenu.open()
            }
        }

        // 分享链接格式列表（宿主原生菜单）；选择后重新发布 share.url / share.text
        EchoMenu {
            id: formatMenu

            x: split.width - width
            // 向上展开：菜单底边贴近按钮顶边，留 4px
            y: -formatMenu.height - 4
            // 不用 CloseOnPressOutside：点右半展开按钮时不会先自动关掉再重新打开；
            // 用 CloseOnPressOutsideParent：点按钮外仍关闭；右半再点一次由 onClicked 收起
            closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent

            Repeater {
                model: root.linkStyles

                EchoMenuEntry {
                    required property var modelData

                    text: String(modelData.name || '')
                    checkable: true
                    checked: modelData.id === root.linkStyle
                    onTriggered: root.selectLinkStyle(String(modelData.id || ''))
                }
            }
        }
    }
}
