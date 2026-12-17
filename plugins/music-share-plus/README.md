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
`copy-link {style?}`、`short-link {hash, albumAudioId?}`、`export-image`、`export-failed`、`share-entry`。
`copy-link` 的 `style` 可一次性覆盖格式，不改当前选中。
资源分享（歌单/歌手/专辑）命令：`select-resource-style {id}`、`copy-resource-link {style?}`、
`set-share-username {enabled}`（分享文案里的「EchoMusicNext用户」署名开关）。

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

## 开发

```bash
node --import ./tests/helpers/register-echo-sdk.mjs --test \
  tests/music-share-plus.test.mjs tests/music-share-plus-kugou-share.test.mjs
npx echo-plugin build plugins/music-share-plus --out dist
npx echo-plugin validate dist/music-share-plus-1.0.6.echomod
```

Shader：5 个 `.frag` → `.qsb`；QML `SplitButton`；`Theme.floating`。见 `AGENTS.md`（根）。
