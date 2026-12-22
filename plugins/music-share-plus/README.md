# 音乐分享+ (music-share-plus)

音乐分享功能增强：提供多种分享样式；识别、分享 EchoMusicNext/EchoMusic/酷狗标准版/酷狗概念版 音乐/歌单/歌手/专辑链接。

## 分享链接格式

分享弹窗「复制链接」按钮：**左半点击直接复制**；**右半点击向上展开链接格式列表**
（`EchoMenu`，向上，可再次点击收起），选择后重新发布 `share.url` / `share.text`；
选择写入宿主私有存储（`ctx.io` `share-link-style`），**首次安装默认 EchoMusicNext，之后跟随上次设置**。

| id                  | 名称          | 输出                                                                                                                                                                                                                                  |
| ------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `echomusicnext-web` | EchoMusicNext | `https://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=<hash>` + `<username> 给你分享了歌曲…`                                                                                                                                 |
| `echomusic-web`     | EchoMusic     | `https://hoowhoami.github.io/EchoMusic/share/?…`（带 `albumAudioId` 时 `?target=echomusic://…`）                                                                                                                                      |
| `kugou-standard`    | 酷狗标准版    | `{username}分享了{歌手}的单曲《{歌名}》，快去听听吧\n{链接} （@酷狗音乐）`（无歌手→`{username}分享了单曲《…》`）；链接 `m.kugou.com/share/song.html?chain=…`；插件自签 `sharesong.php`；失败回退 `buildKugouStandardShareFallbackUrl` |
| `kugou-concept`     | 酷狗概念版    | `{username}分享了{歌手}的单曲《{歌名}》，快去听听吧\n{链接} （@酷狗概念版）`（无歌手→`{username}分享了单曲《…》`）；链接 `t1.kugou.com/<id>`；失败回退 `h5.kugou.com/...?hash=…&album_audio_id=…`；与二维码同一 `t1` 短链             |

命令：`share-current-card`、`select-template`、`select-share-link-style {id}`、
`copy-link {style?}`、`short-link {hash, albumAudioId?}`、`export-image`、`export-failed`。
`copy-link` 的 `style` 可一次性覆盖格式，不改当前选中。
资源分享（歌单/歌手/专辑）命令：`select-resource-style {id}`、`copy-resource-link {style?}`。
`set-share-username {enabled}` 是插件设置页开关，同时作用于歌曲与资源分享文案里的署名
（关闭时署名固定为「EchoMusicNext用户」）。

## 分享链接识别

宿主原生 / EchoMusicNext / EchoMusic 链接优先。插件注册 `kugou-share` sharing resolver
（priority `50`），识别完整分享文案与无空格附着文案；需要 `sharing` 权限与
`sharing.resolvers` feature。

Kugou 标准版支持：

- `m.kugou.com/share/song.html?chain=…`
- `m.kugou.com/share/?action=single…&hash=…`（32 位 hash；可选 `album_id` / `album_audio_id`）
- `www.kugou.com/share/<chain>.html`
- `www.kugou.com/share/<chain>`

Kugou 概念版支持：

- `h5.kugou.com/v2/v-5a15aeb1/index.html?hash=…`（可选 `album_id` / `album_audio_id`）
- `t1.kugou.com/<id>`（读取最终 concept `h5` URL）

输出 `song` + 小写 32-hex `hash`；仅在源链接提供合法正整数 id 时保留
`query.albumAudioId` / `query.albumId`。解析本身不复制、不导航、不发送分享。

歌单 / 歌手 / 专辑（`type=playlist|artist|album`，无需请求直解）：

- `m.kugou.com/share/?share_type=songlist&gcid=…` / `share_type=singer&singerid=…` / `share_type=album&albumid=…` / `action=single&id=…&share_type=album`
- `m.kugou.com/share/zlist.html?listid=…`
- `m.kugou.com/songlist/gcid_…/`（落地页 `$output` 取 `specialid` + `list_create_userid`）
- `activity.kugou.com/share/v-a00a45b0/…`（`cType=0` 歌单 / `cType=2` 专辑 `specialid`；`v-cb1e85cd` 歌手）
- `m.kugou.com/share/album.html?chain=…`、`t1/t3.kugou.com/album.html?id=…`（落地页 `"albumid":N`）

资源 id 限定形状：数字 id（歌手 / 专辑 / 歌单编号）纯数字且 ≤24 位，集合 id
（`gcid` / `collection_…`）仅 `[A-Za-z0-9_-]` 且 ≤64 位；超限或含非法字符视为未识别，
不会带进导航与分享 URL。

## 资源分享（歌单 / 歌手 / 专辑）

宿主「分享歌单 / 分享歌手 / 分享专辑」按钮由插件接管（`kugou-resource-share` handler，
`sharing.handlers`），打开 `ResourceShareDialog.qml`，同样四种链接格式（记忆键
`share-resource-link-style`，与歌曲分享各自独立）。酷狗两版均自签短链：概念版走
`sharesong.php`（歌单/歌手/专辑 → `t1`）；**标准版专辑走 `shortlink/v1/generate/common`**
（POST JSON，APK 反查确认；sharesong.php 签的专辑短链落地页是歌曲形态会 0 首歌，
generate/common 才给 `c_` 前缀的专辑短链，与真实 App 20.9.0 捕获一致），
失败回退活动页 / `share_type=album` 长链。专辑分享文案「分享专辑《…》，快来听听吧!（来自 @酷狗音乐/概念版）」。

再次分享其它资源时**先关掉上一个弹窗再新建**（宿主 `EchoPluginDialog` 没有 `title` 属性，
窗口标题只能在 `showDialog` 时定，原地复用会把标题留在上一次的「分享歌单」）；
弹窗打开失败会提示「分享面板打开失败」并写日志，按 Esc / 点遮罩取消不算失败、保持静默。

## 二维码与卡片

12 张卡片（`CARD_TEMPLATES`）。卡片二维码 `h5.kugou.com` 官方页 `?hash=…&album_audio_id=…`；
导出图片时 `short-link` 取 kugou 概念版 `t1.kugou.com` 短链，失败回退长链。
导出 PNG 2048px、8 MiB、离屏 `ImageCapture` → `clipboard.writeImageCapture`。

## 酷狗短链（kugou-standard / kugou-concept）

纯 TS md5（`md5.ts`）+ `buildKugouChainRequest` + `buildKugouSignature`（盐 `LnT6xp…WdRSA`，
`md5(salt + sorted k=v + salt)`，mid/dfid 仅需非空，`ctx.io` 持久化 `kugou-share-identity`；
恢复存储时按生成形态校验（`mid` 32-hex、`dfid` 20-hex、`uuid` `[A-Za-z0-9-]{1,64}`），
畸形值丢弃并重新生成 —— 这些值原样进 query 与请求头，而存储可被备份类插件回灌）。
`GET gateway.kugou.com/t.service/app/sharesong.php` → `m.kugou.com/share/song.html?chain=…` / `t1.kugou.com/<id>`。
缓存 `kugouChainCache` / `kugouConceptCache`；成功短链与 in-flight 请求按 edition 分离，每版最多保留
**128 条 LRU**。Kugou standard key `hash|title|durationMs|albumId`；concept key
`hash|albumAudioId|albumId|sourceId|aiSongId`。概念版 `album_audio_id`
不匹配（err_code=31001）自动去掉它重签（`hashOnly`）。

## 歌曲数据

`resolveSong` 三层补齐：当前播放 → 活跃队列（500/页）→ kugou `songMetadata`；
`mergeSong`；hash 32-hex 小写；标题 `歌手 - ` 前缀剥离；封面 `{size}`→400 / https / `c1.kgimg.com`→`imge.kugou.com`；
`albumAudioId` / `albumId` / `artist` / `album` / `duration` 字段对齐宿主。

## 接管范围与宿主要求

最低宿主版本：**0.1.16**——`manifest.json` 的 `requires.hostVersion` 写的是 `">=0.1.16"`（与 `packages/sdk/host-contract.json` 的契约版本一致），宿主据此判断是否加载本插件。门槛由 `playback.currentTrack` 顶着（`sharing.handlers` 自 0.1.13 就有）。

`requires.features` 与 `capabilities` 只列源码真在调用的项，`tests/music-share-plus.test.mjs` 有双向闸。多声明一条，老宿主就会在 `PluginPackage` 的清单校验里把包判为 incompatible（「Required feature is unavailable」），白白缩小可安装范围；`ui.songMenu` / `ui.parts` / `ui.parts.changes` / `ui.composition` / `ui.transactions` / `ui.navigation` 与 `navigation` capability 是 UI 替换时代的遗留，统一管道迁移后已随本轮删除。

歌曲分享通过宿主统一分享管道接管：插件用 `ctx.sharing.registerHandler('song-card-share', { types: ['song'] })`
注册 handler（`sharing.handlers` feature），不替换任何宿主按钮，也不往歌曲右键菜单里追加「分享+」。
右键「分享」、歌曲详情页、播放栏、播放页侧栏与搜索等原生入口都保留宿主界面，经宿主分享管道进入本 handler：

- 目标有效（32 位十六进制 hash）：打开 `ShareDialog.qml` 并返回 `true`，宿主不再复制链接；
  弹窗已在场时换歌只重发状态并立刻返回 `true`（元数据与署名在后台补齐，补齐失败只 toast +
  写日志，不改接管结果——宿主对每个 handler 有 15s 期限，且整条分享动作串行化，挂住 promise
  会让期间的分享入口静默失效）；弹窗正在打开时同样返回 `true`。
- 目标无效（本地音乐等无 hash）、已停用或弹窗打开失败：返回 `false`（失败会 toast「分享卡片打开失败」并写日志），
  宿主按原流程回退复制链接；用户在加载中按 Esc / 点遮罩取消（`Canceled`）返回 `true`，避免取消后反而触发复制。
- handler 内部抛错一律收敛为 `false`：宿主只在收到 `true` 时认为已接管，异常既不会弹窗也不会复制。
- 歌单 / 歌手 / 专辑：同一管道上的 `kugou-resource-share` handler（见上文「资源分享」）。

handler 入参只取宿主 payload 的 `target` / `title` / `metadata`：`title` 优先，缺省用 `metadata.title`；
`target.query.albumAudioId` / `metadata.songId` 作为 `albumAudioId`，`target.query.albumId` / `metadata.albumId`
作为 `albumId`，都经正整数校验后才采用。宿主只对歌曲与歌单下发 `metadata`，专辑与歌手只有
`target.id` + `title`，因此专辑取 `album_id`（缺省回退 `target.id`，必须是正整数），
歌手直接用 `target.id`（非空即可，进 URL 时编码）；形状不合即判为未接管，交给宿主原生复制。注册失败只打一条 `console.warn`
（「歌曲分享 handler 注册失败，保留宿主默认分享」/「资源分享 handler 注册失败，保留宿主默认分享」）
并保留宿主默认分享；未授予 `sharing` 权限时不注册任何 handler。

排查「分享按钮没被接管」：先看插件是否被加载（低于 `requires.hostVersion` 的宿主会直接判为
不兼容、不加载），再看宿主日志里 `SharingExtensions` / `music-share-plus` 的告警；两者都正常
时才需要看 handler 的返回值。

## 开发

```bash
node --import ./tests/helpers/register-echo-sdk.mjs --test \
  tests/music-share-plus.test.mjs tests/music-share-plus-kugou-share.test.mjs
npx echo-plugin build plugins/music-share-plus --out dist
npx echo-plugin validate dist/music-share-plus-1.0.8.echomod
```

Shader：5 个 `.frag` → `.qsb`；QML `SplitButton`；`Theme.floating`。见 `AGENTS.md`（根）。
