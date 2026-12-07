# 音乐分享+ (music-share-plus)

把歌曲生成精致分享卡片：12 种样式，一键复制高清图片；分享链接支持 EchoMusicNext / EchoMusic / 酷狗标准版 / 酷狗概念版，并记住上次选择。

## 分享链接格式

分享弹窗「复制链接」按钮：**左半点击直接复制**；**右半点击向上展开链接格式列表**
（`EchoMenu`，向上，可再次点击收起），选择后重新发布 `share.url` / `share.text`；
选择写入宿主私有存储（`ctx.io` `share-link-style`），**首次安装默认 EchoMusicNext，之后跟随上次设置**。

| id                  | 名称          | 输出                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `echomusicnext-web` | EchoMusicNext | `https://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=<hash>` + `EchoMusic 给你分享了歌曲…`                                                                                                                                                                                                                  |
| `echomusic-web`     | EchoMusic     | `https://hoowhoami.github.io/EchoMusic/share/?…`（带 `albumAudioId` 时 `?target=echomusic://…`）                                                                                                                                                                                                                      |
| `kugou-standard`    | 酷狗标准版    | 官方 20.9.0 模板 `分享{歌手}的单曲《{歌名}》{链接} （@酷狗音乐）`（无歌手→`分享单曲《…》`）；链接 `m.kugou.com/share/song.html?chain=…`，**插件自签 `sharesong.php`**；失败回退 `buildKugouStandardShareFallbackUrl`（用户可点 `m.kugou.com/share/?action=single…`；`m.kugou.com/weibo` 只做 `sharesong.php` 中间链） |
| `kugou-concept`     | 酷狗概念版    | 同上但品牌 `（@酷狗概念版）`；链接 `t1.kugou.com/<id>`；失败回退 `h5.kugou.com/...?hash=…&album_audio_id=…`；与二维码同一 `t1` 短链                                                                                                                                                                                   |

命令：`share-current-card`、`select-template`、`select-share-link-style {id}`、
`copy-link {style?}`、`short-link {hash, albumAudioId?}`、`export-image`、`export-failed`、`share-entry`。
`copy-link` 的 `style` 可一次性覆盖格式，不改当前选中。

## 二维码与卡片

12 张卡片（`CARD_TEMPLATES`）。卡片二维码 `h5.kugou.com` 官方页 `?hash=…&album_audio_id=…`；
导出图片时 `short-link` 取 kugou 概念版 `t1.kugou.com` 短链，失败回退长链。
导出 PNG 2048px、8 MiB、离屏 `ImageCapture` + Canvas。

## 酷狗短链（kugou-standard / kugou-concept）

纯 TS md5（`md5.ts`）+ `buildKugouChainRequest` + `buildKugouSignature`（盐 `LnT6xp…WdRSA`，
`md5(salt + sorted k=v + salt)`，mid/dfid 仅需非空，`ctx.io` 持久化 `kugou-share-identity`）。
`GET gateway.kugou.com/t.service/app/sharesong.php` → `m.kugou.com/share/song.html?chain=…` / `t1.kugou.com/<id>`。
缓存 `kugouChainCache` / `kugouConceptCache`，**key `hash|albumAudioId|albumId`**。概念版 `album_audio_id`
不匹配（err_code=31001）自动去掉它重签（`hashOnly`）。

## 歌曲数据

`resolveSong` 三层补齐：当前播放 → 活跃队列（500/页）→ kugou `songMetadata`；
`mergeSong`；hash 32-hex 小写；标题 `歌手 - ` 前缀剥离；封面 `{size}`→400 / https / `c1.kgimg.com`→`imge.kugou.com`；
`albumAudioId` / `albumId` / `artist` / `album` / `duration` 字段对齐宿主。

## 开发

```bash
node --import ./tests/helpers/register-echo-sdk.mjs --test tests/music-share-plus.test.mjs
npx echo-plugin build plugins/music-share-plus --out dist
npx echo-plugin validate dist/music-share-plus-1.0.0.echomod
```

Shader：5 个 `.frag` → `.qsb`；QML `SplitButton`；`Theme.floating`。见 `AGENTS.md`（根）。
