# 宿主侧问题报告：插件存储 FFI 数组序列化、激活期读取竞态与命令名路由

- 日期：2026-11-06
- 宿主版本：`0.1.0-dev build=20261105T221716Z-9dd960da6b46-dirty`（Qt 6.12.0 / MSVC x86_64 / Windows）
- 受影响插件：`local-music 1.0.0`（本人开发，仓库 `hoowhoami/EchoMusicNextPlugins`）；问题 H3 同样影响 `webdav-music` 与 `spectrum-visualizer`
- 排查方式：插件内临时诊断快照持久化到插件私有 KV（`plugins/.data/local-music/values.sqlite`）、QML 侧指纹 toast、宿主日志与 KV 数据库直接比对
- 结论状态：插件侧已全部兜底修复并验证通过（设置页、曲库热启动、重启持久化均正常）；宿主侧仍有值得根修的两个缺陷，见 H1、H2

---

## TL;DR

排查「点击添加文件夹后设置页显示 0 个文件夹、能扫描到歌曲、重启后全部消失」这一现象过程中，确认了三个宿主侧行为缺陷与一个插件生态约定问题：

| 编号 | 问题                                                                                      | 严重度                                            | 状态                                                               |
| ---- | ----------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------ |
| H1   | io 服务跨 FFI 交付的 JSON 数组丢失 `Array` 原型（JS 与 QML 双方向）                       | 中（**运行时方向已根修**，余 QML 方向未单独复核） | **宿主已修**（`0eb1e4f4`，2026-11-06），本仓库 2026-12-25 真机复核 |
| H2   | 插件激活期 `io.readValue` / 授权账本首次读取存在“瞬态为空”窗口                            | 中                                                | 插件侧已自愈，建议宿主根修                                         |
| H3   | QML `plugin.executeCommand` 按命令名全局路由，跨插件同名命令互相抢答且**无任何告警**      | 高（静默数据错接）                                | 插件改名回避，建议宿主加冲突检测                                   |
| H4   | 队列曲目 `cover` 超过 16384 字符时整体拒收，错误信息不指明字段                            | 中                                                | 插件侧已钳制，建议宿主改进                                         |
| H5   | 队列入库重写 `sourceId`（追加 `<插件id>/` 前缀）后 resolver match 静默失配，无任何告警    | 中                                                | 插件侧已兼容，建议宿主统一约定                                     |
| H6   | 插件队列曲目缺 `songId` 时，解析成功的播放地址被 stableKey 守卫静默丢弃 → 无限转圈        | **高（起播链路，且完全无日志）**                  | 插件侧已补发，建议宿主根修                                         |
| H7   | 插件路由白名单缺 `song-comments`，评论页只能从 `song-detail` 侧门进，侧门页面少一整块内容 | **中（侧门开出来是另一套页面，插件侧补不回来）**  | **上游已修**（#94 · `35d285bb`），插件已改正门 + 侧门兜底          |
| H8   | 宿主歌曲行的收藏动作没有可见性旋钮，插件也没有按行的收藏写口                              | 低（能绕，只能表达成「点不动」）                  | 插件侧已复刻链路，建议宿主给旋钮                                   |
| H9   | 插件播过的歌在「播放历史 › 最近」与云端记录成对出现，且删一次只掉一边                     | 中（看着像数据错了，能绕）                        | **上游已修**（#93 · `35d285bb`），插件绕法暂留兼容旧构建           |

> H1–H5 与 E1 来自 2026-11-06 的 local-music 排查。**H6 是 2026-12-24 由 `ai-picks` 真机验收新增**，
> 与前面几条不同源（起播身份键，不是数据形状），只在同一份登记里顺延编号。
> **H7 同日同插件新增**，性质是「能力缺口」而非缺陷：宿主自己的评论路由是好的，只是没放进插件可见的那份名单。
> 2026-12-25 复核把它的代价从「语义分叉」改判成「少一整块内容」——侧门开出来的页面比宿主自己那张少评论筛选条、
> 头部计数、专辑跳转与播放动作，故严重度由低提到中（取证见 H7「影响」小节）。
> **H8 也是同日同插件新增**（`ai-picks` 行内收藏），同样是「能力缺口」：宿主那一格心形没有可见性旋钮，插件也没有按行写收藏的口。
> **H9 是 2026-12-25 由 `ai-picks` 真机验收新增**，与 H6 同一根因家族（外部载荷的 `songId` 只在写入侧被当真），
> 只是这次坏在历史读回与合并键上，不在起播链路上。
>
> **2026-12-25 收盘：H7 与 H9 上游已修。** 宿主提交 `35d285bb`（`fix(plugins): 按歌曲版本合并播放历史并开放歌曲评论页导航`，
> Refs #93 #94）一次改掉两条，随 `[0.1.17] - 2026-12-25` 发出；插件仓库侧的配套提交 `a0c16b3`
> （`feat(sdk): 增加歌曲评论页路由类型并说明队列歌曲版本号用法`）把 `HostRoute` 补上 `'song-comments'`
> 并在 `docs/host-access.md` 写清载荷口径。两条 issue 现均为 CLOSED (COMPLETED)。
> 宿主 `CHANGELOG.md` 的 `[0.1.17] - 2026-12-25` 里对应两条：「新增 —— 插件可直接打开歌曲评论页，使用与主界面相同的评论筛选和歌曲操作」、
> 「修复 —— 部分插件播放的歌曲在『最近播放』中重复显示、移除一次仍有残留的问题」。
> **注意 `35d285bb` 落在 0.1.17 版本号之内**：光看版本号判断不出手上的构建含不含这次修复，插件必须现问
> `ctx.ui.navigation.available()`，不能按版本号分支（见 H7「上游修复」小节）。
>
> **H1–H6、H8 与 E1 的状态各自以本文件对应小节首行的取证日期为准**，本文不保证跨日期复测。
> 2026-12-25 只对 H1 做了回访：它的**运行时方向已被宿主根修**（宿主提交 `0eb1e4f4`
> `fix(plugins): repair script values and scoped command handling`，落在登记同一天的 2026-11-06，
> 即本文取证构建 `20261105T221716Z` **之后**），本仓库当日的真机重启恢复验证通过 —— 详见 H1 末的
> 「2026-12-25 复核」。H2–H6、H8 与 E1 本轮**没有复测**，此前那句「状态不变」是沿用而非实测，特此更正。

---

## H1 io 服务跨 FFI 交付的 JSON 数组丢失 Array 原型

### 现象

- 插件 `activate()` 中 `await ctx.io.readValue('settings')` 明确读回了完整数据（对象、字段、字符串全部正常），但值内的 `folders` 数组在运行时里 **`Array.isArray()` 返回 false**，`.map` 等 Array 方法不可用。
- 插件代码里所有依赖 `Array.isArray`/`Array.prototype` 的判断因此把宿主返回的数据判空：设置文件夹列表为空 → “0 个文件夹”；曲库缓存块（每首歌是 10 元素数组）无法还原 → 重启后曲库为空；封面索引读回失败 → `coverIndex` 长期残缺（长期只剩 1 条）。
- **同一数据写回宿主再宿主持久化是完好的**：宿主把运行时递回的对象序列化成真正的 JSON 数组存进 SQLite；即“JS 读进来不是数组，JS 写出去是数组”。
- **QML 方向对称存在**：插件命令 `library.settings.get` 的返回值里的 `folders` 数组（由插件用 `.map()` 构造的真实 JS 数组），跨 FFI 交付到 QML 页面后 `Array.isArray(result.folders)` 同样为 false（`JSON.stringify` 显示为 `[...]`，数据完好）。而同一份结果中的 `result.songs`（曲库页数据）在 QML 里却是真数组、`.map` 可用——两种表现并存，说明丢原型的转换路径只覆盖了部分绑定/作用域。

### 证据

激活瞬间诊断快照（插件在 `activate()` 读取后立即持久化 `__diag2` 到 KV）：

```json
{
  "activation": 1,
  "raw": {
    "folders": [
      {
        "id": "b81f7da6-c29c-4d8d-9db1-54514c73cb3c",
        "name": "Music",
        "path": "E:/Users/Oneday/Music"
      }
    ],
    "onlineFetch": false,
    "readEmbedded": true
  },
  "foldersLoaded": 0,
  "shape": {
    "topType": "object",
    "foldersIsArray": false,
    "firstType": "undefined",
    "firstJson": null
  }
}
```

- `raw` 经宿主序列化落到 KV 后包含真正的数组与字符串；
- 同一进程、同一时刻，运行时侧 `typeof folders !== 'array'`（`firstType: undefined` 是因为 `Array.isArray` 失败导致没取到下标 0）。

对照实验：

- `ctx.files.listGrants()` 的返回数组在运行时里是**真数组**（`ledger.map(...)` 正常工作）——files 服务的数组转换是对的，io 服务的不是。
- 使用 `Array.from`/`length`+循环索引/连续数字键三种兜底策略都能完整还原数据，证明不是内容问题，而是原型/包装问题。

### 复现

1. 插件通过 `ctx.io.writeValue('settings', { folders: [{ id, name, path }], readEmbedded, onlineFetch })` 写入任意数组型 JSON；
2. `await ctx.io.readValue('settings')`，在运行时执行 `Array.isArray(result.folders)` → false；
3. 同一对象把 `result` 直接 `ctx.io.writeValue('__probe', result)` 写回，从 KV 读出序列化内容为正常 JSON 数组。

QML 方向：注册一个返回 `{ folders: [...] }` 的命令，在 QML 页 `plugin.executeCommand` 完成回调里对 `result.folders` 做 `Array.isArray` 判断即可复现 false（同时 `JSON.stringify(result)` 显示 `[...]`）。

### 根因推测（host 代码定位建议）

- io 服务的值在 worker/sqlite 层反序列化后，经 Qt→JS 边界转换为某种**丢失 Array 原型的宿主列表包装**（例如直接以 `QObject`/custom wrapper/`QVariantMap` 引用形式暴露，而不是按 `QJsonArray → JS Array` 的标准转换）。
- files 服务的 `listGrants`/`listFiles` 走的转换路径是正确的，**以它的实现为基准修正 io 服务的值转换即可**。
- QML 方向的问题在 `EchoPluginOperation.result` 的 QProperty/SIGNAL 交付转换处，同样的包装泄漏到 QML JS 引擎（V4）中。

### 建议修复

1. io 服务 `readValue` 返回值转换处：确保 JSON 数组一律转换为 JS 原生 Array（或至少带上 `Array.prototype` 的宿主代理），并补充类型回调/单测：写入→读回→`Array.isArray` 断言。
2. `EchoPluginOperation.result` 的 QML 交付转换：与上一条同基准。
3. 回归用例建议包含：嵌套数组（对象内数组）、数组内嵌对象、空数组、大数组（约 500 项）四类形状。

### 插件侧临时规避（已上线）

`plugins/local-music/src/codec.ts` 的 `coerceJsonArray()`：真数组 → `Symbol.iterator` 可迭代 → 数值 `length`+循环索引 → 连续 `"0..n-1"` 数字键 → 空数组，四级还原；插件所有 io 读消费点（settings、library cache meta/chunks、cover index）与 QML 侧 `asArray()`（`Settings.qml`/`BrowserPage.qml`）均已接入。宿主根修后此兜底无害。

### 2026-12-25 复核：运行时方向已由宿主根修

上面全部取证来自 **2026-11-06**、宿主构建 `20261105T221716Z-9dd960da6b46-dirty`（11-05 构建）。
宿主在**登记当天**的提交 `0eb1e4f4 fix(plugins): repair script values and scoped command handling` 里
把运行时方向根修了，本仓库此前没回头改状态：

- 转换点：`EchoPluginOperation.cpp` 的 `scriptResult()` 在结果是容器时走
  `EchoPluginScriptValue_p.h` 的 `nativeValue()`，对 `QVariantList` / `QStringList` 逐格
  `engine.newArray(...)` 递归构造原生数组（该处注释原话：Qt 的 QVariant 序列包装
  "serialize as JSON arrays but fail Array.isArray"）。
- 契约已写进文档：`docs/plugin-sdk.md:25`（"Command callbacks and operation results arrive as native
  JavaScript values, so JSON containers have working `Array.isArray` / `map` / `filter` behaviour"）。
- 回归用例就在宿主测试里，且形状正是本文那条复现：`tests/qt/plugins/PluginRuntimeJson.cpp` 的
  `readValueRestoresNestedPluginSettingsArrays` 断言 `QTest::verify(result["folders"].isArray())`，
  另一条用例还要求原型恰为 `Array.prototype`。

本仓库侧的独立复核（真机，构建 `C:\Users\Oneday\AppData\Local\Programs\EchoMusicNext\bin\echomusicnext.exe`，
2026-12-25）：`ai-picks` 的重启恢复链只有一个入口 —— `readCache` → `normalizeCache` → `asArray(raw.rows)`，
而 `asArray` 写死 `Array.isArray(value) ? value : []`。把名单存进宿主私有 KV 后**重启宿主**再开侧栏
「AI 推歌」，30 行逐行恢复、副标题与首两行标题与 KV 里那份完全一致，即 `Array.isArray(raw.rows)` 在当前宿主为真。

**仍然成立的两件事，别跟着一起关掉**：

1. **QML 方向未单独复核**（本文 :60 那条 `plugin.executeCommand` 回包进 QML 的现象）。按
   `plugin-sdk.md:25` 的「命令回调参数」措辞应当同批修掉了，但本轮没有做 QML 侧直测。
2. **`ui.state` 的数组键仍是序列对象**，因为它不在这条修复承诺的面内（`ctx.ui.state` 是属性写入、
   不经 operation 边界）。同族的还有 `ctx.playlist.snapshot`（`Q_PROPERTY(QVariantList)`）与
   `ctx.playlist.tracks()`（`Q_INVOKABLE QVariantList`，`EchoPluginPlaylist.h:15/:19`）——
   直接返回序列的 SDK 面与本文 H1 是两类问题：H1 修的是 operation 边界，这类面本来就不该指望原生数组。
   真机 2026-12-25 对 `ctx.ui.navigation.available()`（`Q_INVOKABLE QStringList`）的读数：
   `Array.isArray` 假、`constructor.name === "Array"`、`length` 23、下标与 `indexOf` 都可读。
   插件侧对策见 `plugins/ai-picks/README.md` 局限 20 / 局限 24 与 `queue.ts` 的 `readQueueRows` 头注：
   只用 `length` + 下标这两样序列对象一定有的东西，**不要押注 `Symbol.iterator`**（真机未实测过）。

---

## H2 激活期 `io.readValue` / 授权账本瞬态为空

### 现象

- 插件 `activate()` 早期对 `ctx.io.readValue(SETTINGS_KEY)` 的首次读取偶发返回空/失败；同一会话稍后（实测 +2s 起）同一键可读回完整数据。
- 解析观察：某次激活的自愈定时器（t≈+2s）触发时**早于激活自身完成**（激活内首次 `readValue` 等待约 4 秒才落定），期间打开的页面看到空状态。
- 文档既有口径：「授权账本可在插件更新等窗口瞬态为空」（仓库注释所述），本次观察表明 io 读取同样处于该窗口且**失败不报错、静默返回 undefined**，而插件依赖激活读装载全部状态，导致整个会话空跑直至用户重新添加文件夹。

### 证据

- 同一会话诊断快照时间线：`__diag2`（激活内读取完成）于 `00:27:30.140Z` 写入、内容完整且 `foldersLoaded: 1`；自愈定时器快照 `__diag` 于 `00:27:28.306Z`（激活仍进行中）已能成功读回同一键数据。
- 多次重启中 `readValue('settings')` 在激活瞬间返回空、+2s 后返回数据，且 KV 内容自始至终未被破坏。

### 建议修复

1. io worker 的 SQLite 连接应在激活准入前完成绑定；激活期读未就绪时应**挂起（pending）**而非立即解析为 `undefined`，或直接让操作进入 Failed 态（带 errorCode），让插件可感知重试。
2. 激活预算（5s）与此竞态叠加时，建议：io 未就绪期间 `readValue` 操作处于 Running 而不结算；或宿主延迟插件激活直到存储服务可用。
3. 与授权账本（files service）行为对齐：同一个窗口两类资源一起修复。

### 插件侧临时规避（已上线）

- `ensureStorage()`：`settings.folders.length === 0` 时重读存储，恢复设置→重新认领文件夹→`warmStart()` 曲库缓存；
- 激活后 t≈+2s、必要 +6s 两轮自愈定时器；
- `settingsGet`/`libraryInfo` 响应前先跑 `ensureStorage/ensureGrants`；
- 恢复成功后递增 `settingsRevision`/`libraryRevision` 并推送 state，已渲染页面（`Settings.qml` 增加 `onStateChanged` 监听、`BrowserPage.qml` 沿用 revision 比对）自动重查。

---

## H3 QML `executeCommand` 按命令名全局路由，同名互相抢答

### 现象

- 插件 `local-music`、`webdav-music`、`spectrum-visualizer` 均注册了内部命令 `settings.get` / `settings.patch`（spectrum 还有 `settings.reset`）。
- 任一插件页面（含宿主「插件管理→设置」页面与插件自开对话框）调用 `plugin.executeCommand('settings.get')`，实际由**其他插件**响应：返回对方结构的 JSON（不含 `folders` 字段），`Array.isArray(result.folders)` 为 false → 页面显示“0 个文件夹”，**全程无错误、无日志、无告警**。
- 文档口径「内部命令不进入公开目录、不能被另一个插件调用」与实现行为不一致：QML 侧按名路由实际是全局命名空间。

### 证据（现场 toast 摘录）

- 同一插件会话内（能正常添加文件夹并通过 `folders.add` 拿到 `ok:true`）：
  - `library.settings.add → {"id":"b81f7da6-…","ok":true,…}`（local-music 独有命令，路由正确）
  - 改名前的 `settings.get` 返回 `{"folders":[],"onlineFetch":false,"readEmbedded":true}`——注意字段顺序是**字母序**（`folders < onlineFetch < readEmbedded`），说明响应大概率非本插件构造字面量/或经 Qt 字典序列化；结合两插件同名注册，判定为跨插件抢答。
- 命令改名（`library.settings.*`）后计数立即正确，证实路由按名匹配而非按注册作用域。

### 建议修复

1. 宿主在 `registerCommand` 时检测**跨插件同名注册**：要么拒绝注册（激活失败并给出明确错误），要么注册成功但在日志里产生 WARN——避免静默抢答。
2. `executeCommand` 路由应绑定发起方的作用域/插件实例（页面所属插件上下文），而非全局名字表；或为 QML 侧提供显式带插件限定符的路由参数。
3. 长期看，生态上应鼓励命名空间化命令名（如 `<plugin-id>.<命令>`），文档目前已有「内部命令」表述，建议把命名空间化写成硬性约定。
4. 顺手修一处：`webdav-music` 与 `spectrum-visualizer` 之间同款撞车仍在（两者互相抢答 `settings.get`），它们需做同样的改名（插件仓库 TODO）。

---

## H4 队列曲目 `cover` 超 16384 字符时整体拒收，且错误不指明字段

### 现象

- 插件点击播放任意歌曲，报 `Error: Invalid queue, tracks or startIndex`，播放完全无法开始。
- 该错误来自 `EchoPluginPlaylist::replace`（`PluginSdk/EchoPluginPlaylist.cpp`）的静态校验拒绝， bouquet 中所有有效负载形态（约 46 首、格式正确的字段）共用同一条错误，无法定位是哪个字段出错。

### 证据（插件端梯式探针实测）

插件在 `playlist.replace` 被拒后，用一次性队列 key + `startIndex=-1`（只入队不播放）把负载逐级切片重放，定位到：

```
A=fail                              ← 完整 46 首被拒
single-field probes（第 1 首）全 ok ← {id, sourceId, title} 基座 + 单字段子集全部通过
bad@4 covMax=808887@4 noCover=ok    ← 第 5 首的 cover 为 80.9 万字符，去掉后通过
```

- 第 5 首内嵌 600KB FLAC 封面图，插件把 `data:image/...;base64,` 全文作为 `track.cover` 提交；
- 宿主校验在 `EchoPluginPlaylist::parse`（约 88 行）：`track.cover.size() > 16384 → return false`；
- 同一批队列中其余 45 首的 cover 均正常，但整批因这一首被整体拒收。

### 根因定位

- 宿主 `PlaybackService::cover()` 直接取 `m_track.cover`，除 kugou 曲库的内嵌封面提取外没有其它面向插件队列封面的取道，插件只能把封面 art 塞进 `track.cover` 字符串；
- 16384 字符上限对 remote URL 足够，但对内嵌 base64（常见 200KB–1MB 级封面）必然超限；
- 超限后**整批 replace 拒收**而非裁剪/拒收该曲目，且 `Invalid queue, tracks or startIndex` 不指明哪个曲目/字段，插件只能盲猜。

### 建议修复

1. 超限时的错误信息细化：例如 `InvalidArgument: track[4].cover too large (808887 > 16384)`，并把校验结果带上曲目索引（宿主单点改动，成本极低）；
2. 长期考虑封面临界策略：播放队列 art 可由 playback 侧查询 `EchoCoverRegistry` 的 fallback（插件运行时注册 resolver、按当前曲目返回 `data:image/...`，上限 1MB 已在 `EchoPluginCover::setFallback` 实现好），这样队列持久化体积不膨胀，内嵌封面也能全量展示；
3. 若保留字符串通道，可考虑放宽 data URL 上限并对整队列 JSON 体积（4MB）统一设账。

### 插件侧临时规避（已上线）

`plugins/local-music/src/entry.ts`：

- `QUEUE_COVER_LIMIT = 16000`（宿主上限留 384 字符余量），`queueCoverForTrack()` 在装配播放队列时超限封面**整体不提交**；
- `coverForTrack()` 补上与 enrich 相同的 `COVER_STORE_LIMIT`（384KB 原始字节）判定，避免超限内嵌图反复写入 KV。

---

## H5 队列入库重写 sourceId 后 resolver match 静默失配

### 现象

- 插件队列播放开始后，宿主音源链完全跳过该插件的 resolver，最终报兜底错误「获取歌曲播放地址失败」，全程无 resolver 调用记录、无日志、无告警。
- 排查期间插件在 resolver 两侧埋点后确认：`match` 收到的 `sourceId` 是 `local-music/local:b81f7da6…`，而插件持久化与队列提交的形态是 `local:b81f7da6…`。

### 根因

`EchoPluginPlaylist::parse`（`PluginSdk/EchoPluginPlaylist.cpp`）在队列入库时对不带 `<插件id>/` 前缀的 sourceId 做了重写：

```cpp
const auto prefix = m_scope.id() + "/";            // "local-music/"
track.catalogMetadata["plugin_source"] =
    source.startsWith(prefix) || dependency ? source : prefix + source;
```

之后 `PlaybackSourceRequest::extensionContext` 把重写后的 `plugin_source` 原样交给 resolver 的 `match`/`resolve`。**文档只描述了「曲库 hash 自定义曲目需要 capability」，没有把 `<插件id>/<资源id>` 的 sourceId 命名形态写成硬性约定**——插件按自己的自然形态（`scheme:scope:id`）提交，入库后与 resolver 侧看到的值不再一致，match 用前缀判断即静默失配。

### 建议修复

1. 把「sourceId 必须为 `<插件id>/<资源id>` 形态」写成 SDK 契约：在 `registerResolver` / `registerCommand` 文档、`check-*` 工具链中给出硬性校验；
2. `EchoPluginPlaylist::parse` 对 sourceId 重写时产生 WARN 日志（当前完全静默）；
3. 或者在 resolver 上下文中同时提供原始 sourceId 与重写后 sourceId（`sourceIdRaw`），避免两侧各写一套前缀处理。

### 插件侧临时规避（已上线）

`plugins/local-music/src/library.ts` 的 `parseSourceId` 兼容可选的 `<插件id>/` 前缀（`/^(?:[^/:]+\/)?(?=local:)/` 剥离），`entry.ts` 的 `matchLocalTrack` 同样接受带前缀与不带前缀两种形态。

---

## H6 插件队列曲目缺 `songId` 时，解析到的播放地址被 stableKey 守卫静默丢弃

> 登记于 2026-12-24，来源是 `ai-picks 1.0.0` 的真机验收：点生成出来的歌**一直转圈**，封面与歌词却都拿到了。

### 现象

- 插件队列（`playlist.replace` 写入的 `hash` 型曲目）里点任何一首都不起播，播放态永久停在 loading；无错误提示、无 toast、无失败日志。
- 同一首曲目的封面与歌词正常显示——那不是巧合：`PlaybackService::resolve()`（`services/playback/PlaybackService.cpp:1204-1208`）的注释就写着「unmatched uploads keep songId 0」，并在 `m_track.songId == 0` 时**提前**发歌词请求。歌词/封面走的是另一条链，不受下面那道 stableKey 守卫影响，唯独地址交付被丢。
- 插件队列的宿主自己曲库/云盘/本地曲目播放都正常，问题只在**插件提交的载荷**上。
- 卡住之后没有任何自动退出（`m_loading` 的全部 11 个写入点里没有定时器/看门狗，超时只 `cancel()` 在飞请求、不改状态），但也不是绝对不可恢复：`setStartIndex`（:1008）与 `refreshCurrentSource`（:1720）都不守 `m_loading`，用户再点一次别的行、或改一次音质/音效（`refreshForQuality` :1666 / `refreshForEffect` :1680）都会起新一轮解析从而脱困；`onSourceFailed` :2061 里「云直链过期」那一支是唯一会自动重试的路径。单点当前这一首则永远转圈。

### 证据（宿主日志按 category 分段统计）

| category                | 事件                                                                     | 含义                      |
| ----------------------- | ------------------------------------------------------------------------ | ------------------------- |
| `echo.playback.source`  | `resolve_started` 28 / `source_ready` 28                                 | 解析侧**每次都成功**      |
| `echo.playback.startup` | `source_started` 12 / `source_ready` 10 / `url_started` 10 / `retired` 1 | 有 2 次起播在交付环节消失 |

- gen 23：`source_started` 16:09:36.979 → 只在 26486ms 后出现 `retired`，服务侧始终没有 `source_ready`。
- gen 24：`source_started` 16:10:03.494，解析侧 16:10:03.883 就 `source_ready url_count:2`（不到 400ms 拿到两个可用地址），此后应用一直记录到 16:34（约 24 分钟）再无该曲目任何事件。
- 也就是说：地址在手，交付为 0，且这条静默失败路径没有任何 WARN。

### 根因

`PlaybackTrack::stableKey()`（`services/library/PlaybackTrack.h:56-63`）是宿主判「解析回来的还是不是刚才那首歌」的身份键：

```cpp
if (!localPath.isEmpty())
    return localPath;
if (!songId && !hash.isEmpty())
    return QStringLiteral("unmatched:") + hash;
return id + "/" + hash;
```

链路逐环（均已在 `0.1.17` 源码核对）：

1. 插件载荷不写 `songId` → `EchoPluginPlaylist::parse` 用缺省值 `"0"`（`modules/EchoMusic/PluginSdk/EchoPluginPlaylist.cpp:111-121`）→ 入队曲目 `songId == 0`，出生键形如 `unmatched:<hash>`。
2. `PlaybackSourceRequest` 复制了这份曲目去取地址；拿到 privilege_lite 后**就地改写自己那份的 songId**：
   `if (resource.value("song_id").toInteger() > 0) m_track.songId = ...`（`services/playback/PlaybackSourceRequest.cpp:445-446`）。
3. 改写之后才发信号：`privilegesReady`（:464、:543）与 `resolved`（:434、:641、:949），携带的是**已改写的**曲目。
4. `PlaybackService` 两个处理器开头都是同一句守卫（`services/playback/PlaybackService.cpp:279`、`:293`）：
   `if (m_closing || track.stableKey() != m_track.stableKey()) return;`
   此时 `track` 的键已是 `id/<hash>`，`m_track` 仍是 `unmatched:<hash>` → 两边对不上 → 直接 return。
   **身份漂移正是发生在被丢弃的这条信号上**，宿主没有任何机制重来一次。
5. 成功路径里清 `m_loading` 的代码在这个守卫之后（`loadNextUrl()` 于 :357），只有 `failed`（:368）一类分支会清；解析既然成功了就没人清 → 界面永远转圈，也没有看门狗。

为什么只有插件载荷踩中：宿主曲库行的 `id` 本身就是十进制 MixSongID，`t.songId = t.id.toULongLong()`（`services/library/PlaybackTrack.cpp:97-98`，登记时那两行还带着注释 “SongSummary.id is MixSongID”；`35d285bb` 把这句改成了 `t.songId = songVersionId(s)`，十进制 id 走第三档 `id.toULongLong()`，`SongIdentity.h:18`，结论不变）出生即非零，键从头到尾不翻转；云盘走 `startCloud`（不经 privilege_lite）；本地曲目有 `localPath` 且同步就发 resolved。这条「先 unmatched、后翻成 id/hash」的形状只有外部载荷能造出来。

同类残留（同一根因的另一张脸）：`toCatalog()` 不输出 `song_id`，`fromDomain()` 又从 `id` 重算，经这两道投影重建出来的曲目会退回 `songId == 0`。当前插件队列直链不经它们，但任何让播放曲目绕经 catalog 的路径都会重新触发同一个死局。**（登记后已随 #93 · `35d285bb` 修掉：`toCatalog()` 现在发顶层 `song_id`（`PlaybackTrack.cpp:195`），`fromDomain()` 走 `songVersionId()`（`:98`）。本条 H6 本身仍未修——坏在 `PlaybackService` 那两道 stableKey 守卫上，与投影无关。）**

顺带一问（核到 :445 时撞见的，不是本 bug 的成因）：`PlaybackSourceRequest.cpp:445-446` 取 `song_id` 用的是 `toInteger()`（返回 `int`）再转 `quint64`，而同一个函数里 `album_id` 走的是 `toULongLong()`。MixSongID 涨到 2^32 以上时，这条改写会把高位截断甚至判成 0 之外的小值，等于给曲目挂上一个错误的歌曲号（收藏 `mx:` 键、听歌历史上报都会跟着错）。今天酷狗的量级还够不到，但两边口径不一致看着像手误，建议一并改成 64 位取法。

顺带一提，宿主内部多处把「非零 songId」当成前提，插件队列缺它时这些能力是静默关闭的——这也是建议把 `songId` 写进 SDK 契约的原因：

- `ListeningReporter::observeHistory` / 计时上报都先判 `!songId` 即返回（`services/playback/ListeningReporter.cpp:55-57`、`:84`）→ 插件队列的歌不进退歌历史；
- `tryMvFallback` 见 `!m_track.songId` 直接给出「缺少歌曲关联 ID，无法查询曲库 MV」（`services/playback/PlaybackService.cpp:2013-2015`）→ MV 音频兜底不可用；
- `PlaybackQueueModel::replace` 的 `songId == 0` hash 折叠去重、`updateFacts` 的同名回退（`services/playback/PlaybackQueueModel.cpp:255-270`、`:323`）都以「没有歌曲号」为条件；
- `FavoriteSongIndex::keys()` 会追加 `"mx:" + songId`（`services/library/FavoriteSongIndex.cpp:402-408`）→ 没有歌曲号就连不上收藏匹配。

### 建议修复

1. **让守卫认得「同一首」**：`privilegesReady` / `resolved` 的比对在 `songId` 缺失的一侧退化到 `hash`（或先 `mergeResolvedTrack` 再比键），而不是直接丢弃。
2. 或者**别在信号之前改写身份**：`PlaybackSourceRequest` 改写 `m_track.songId` 前先快照 stableKey，把「请求侧已采纳新歌曲号」显式告诉 service，让它同步 `m_track`。
3. **加超时兜底**：`m_loading` 为真且长时间没有任何 engine/failed 事件时，走一次 `source_failed`（带原因）。当前这条路径既无日志又无退出，是「无限转圈」这种最差用户体验的直接来源。
4. **把 `songId` 写进 SDK 契约**：`playlist.replace/append` 的曲目字段目前 `songId` 可选、缺省 `"0"`，而它同时是播放身份键。要么文档要求外部载荷在带 `hash` 时尽量带真实歌曲号，要么让缺省值不参与 stableKey 判定（见第 1 条）。

### 插件侧临时规避（已实现）

`plugins/ai-picks` 把搜索行自带的 MixSongID 原样发成 `songId`（`src/kugou.ts` 的 `toCandidate` 取 `row.id`，语种补查那轮再用 `privilege_lite.song_id` 补漏），并只在「十进制且非全零」时进键（`src/queue.ts` 的 `isUsableSongId`；写 `'0'` 与不写在宿主侧是同一个 unmatched 分支，省略更诚实）。**补不到歌曲号的行仍然会转圈**——插件层无法穷举，这正是需要宿主根修的理由。同形问题对任何提交 `hash` 型队列曲目的插件都成立，不止 `ai-picks`。

---

## H7 插件路由白名单缺 `song-comments`，评论页只能从 `song-detail` 侧门进

> 登记于 2026-12-24，来源是 `ai-picks 1.0.0` 打通「行内查看评论」时对着宿主源码的逐条核对。
> **2026-12-25 上游已修**（#94 · `35d285bb`），下面「现状」按登记当时的源码描述，行号也是那一份的，留作取证。

### 现状

- **宿主自己有这条路由**：`modules/EchoMusic/Shell/RouteController.cpp:19` 的在册名单含 `song-comments`，`:48` 给它 `/main/comments/:id`，`:67-68` 单独给它 `tabQueryKeys = {"commentTab"}`；页面也确实注册了（`modules/EchoMusic/Details/DetailsService.cpp:132-139`，与 `song-detail` 共用 `SongDetailPage.qml`）。
- **宿主自己就是按这个名字跳的**：`ShellController.cpp:301-302` 把 `SongCommands::commentsRequested` 直接接到 `openSongPage(track, "song-comments")`，`:485-488`（播放页那颗「评论」）同一条路。
- **只有插件侧看不见它**：`EchoPluginNavigation.cpp:12-17` 那份 `routes` 名单里没有 `song-comments`，而 `navigate()` 在 `:51-53` 就按它判 `InvalidArgument / "Unknown host route"`——**闸在授权弹窗之前**（`:74-75` 才 `authorize`），插件连一次「让宿主自己决定」的机会都没有。`available()`（`:20-31`）逐条过同一份名单（`:27-29`），所以 `ctx.ui.navigation.available()` 也永远列不出这个名字。SDK 的 `HostRoute` 联合类型同样没有它（`packages/sdk/index.d.ts:2881-2904`，23 条字面量；修后是 `:2881-2905` 的 24 条，新增的正是这一条）。

### 影响

当时插件要开评论区只剩一条侧门：`name: "song-detail"` 配 `query.type ≠ "music"`（`SongDetailContext.cpp:568-571` 的 `commentsPage()` 与 `SongDetailPage.qml:14-15` 都认这个条件）。侧门今天确实能开，代价是同一件事出现两套并行语义——宿主用**路由名**，插件用 **query 值**：

- 宿主哪天收紧 `type` 的判定（比如只认 `music` 与缺省），插件的评论入口会**静默退化成信息页**，用户看到的是「点了评论开了详情」，比报错更难查。
- `song-comments` 独有的 `commentTab` 页签记忆（`RouteController.cpp:67-68`）走侧门拿不到：从评论页返回再进去，宿主记得的页签状态不覆盖这条路。
- 每个想做这件事的插件都要各自复刻一遍 `openSongPage` 的九个 query 键（`ShellController.cpp:498-519`），复刻漏一键就退化成「先进去再回查」的空壳首帧。

#### 2026-12-25 复核：侧门开出来的页面比宿主少一整块

上面三条是「哪天会坏」的风险，这一节是**现在就看得见**的差。同一张 `SongDetailPage.qml` 上有两个各自独立的布尔量（`:14-15`）：

```qml
readonly property bool music: !context.query.type || context.query.type === "music"
readonly property bool commentTab: context.name === "song-comments" || !music
```

宿主开评论是 `song-comments` + `type: "music"`（`ShellController.cpp:488` 走 `:498-499`）→ `commentTab` 与 `music` **同时为真**；插件只能 `song-detail` + `type: "song"` → `commentTab=true` 但 **`music=false`**。两个标志分别绑在路由名与 query 值上，而路由名正是被白名单挡掉的那一个，所以**插件没有任何一种载荷能同时点亮它们**：填 `type: "music"` 会让 `showComments`（`SongDetailPage.qml:51`）变假，整页开成信息页。`music=false` 直接关掉的：

1. **评论筛选条**「全部 / 热度 / 时间 / 分类 / 热词」——`CommentsView.qml:127` 的 `commentSections` 要 `showSections || compact`，而 `showSections` 就是 `page.music`（`SongDetailPage.qml:52`）；分类/热词那排 chip 在 `CommentsView.qml:148` 同样要 `showSections`。侧门那页因此永远停在 `controller.tab = 0`（全部），用户无从切换。对照：宿主整页有 5 档，播放页那颗「评论」在无歌词皮肤时也是 5 档，有歌词皮肤时改开抽屉（`ShellController.cpp:485-486`），抽屉靠 `compact: true` 翻回 3 档（`PlaybackCommentDrawer.qml:70-71`）。
2. **头部计数行**「N 收藏 · M 评论」（`objectName: "songHeaderMetadata"`，`SongDetailPage.qml:179`）。
3. **专辑跳转**与它前面的「•」分隔（`:143`、`:128`）。
4. **头部播放类动作**（`showPlaybackActions`，`:85`）与折叠态那一排按钮（`:226`）。

C++ 侧还有第二条判据，同样只看 `type != "music"` 而不看路由名（`SongDetailContext.cpp`）：`:175-178` 的 `adoptEntryTrack()` 直接 return，宿主那份从在播/曲库条目带来的完整曲目事实不会灌进头部；`:214-216` 与 `:252-254` 让 `artistNavigationId()` / `albumNavigationId()` 返回空，`:241-247` 把 `artistLinks()` 里每个歌手 id 抹平——歌手名退化成点不动的纯文本。

评论条目本身按代码是同一批：`startComments()`（`:583-604`）交给 `CommentsController` 的是 `(Music, <歌曲号>, 标题, mix, hash)`，两条路同形；真机日志也印证侧门那页 `comment_music_main` / `comment_music` / `comment_count` 全 Success（2026-12-25 14:33:41 与 14:50:24 两次，与宿主 `song-comments` 13:18:15 那一组同形）。**唯一还没排掉的是 hash 形状**（同日钉成用例，见下）：`comment_music` 带 `hash`（`SocialClient.cpp:76-77`）、`comment_count` 更是只按 hash 取（`:111-114`），宿主一路原样转发不折叠——`SongDetailContext.cpp:128` 直接 `q.value("hash").toString()`，`:581` 与 `:602` 把它送进请求。

插件侧同一首歌因此有两种形状：源头 `toCandidate`（`kugou.ts:66`）只 trim 截断、保留酷狗的大写原形；`cache.ts:123` 的 `normalizeCandidate` 强制小写，且**写入侧**（`buildCacheBox`）就走这条闸，所以「刚生成的那一行」大写、「重启回填的那一行」小写；`toQueueTrack`（`queue.ts:158`）与 `projectRows`（`view.ts:165`）各自折过小写，只有评论载荷（`detail.ts:92`）原样转发——四处出口三种口径。宿主对大小写并非无所谓：`adoptEntryTrack` 的 `m_hash != track.hash`（`SongDetailContext.cpp:177`）是 `QString` 逐字符比较（这一条在侧门走不到，`:175` 的 `type != "music"` 先 return）。酷狗评论桶是否按大小写分家仍未证实，需要同一首歌「刚生成」与「重启回填」两种状态下各开一次评论区对照条数；`tests/ai-picks.test.mjs` 的 `the comments exit is the one place a hash reaches the host in its source case` 已经把分叉钉住（当前断 `notEqual`，任一出口统一后它会失败并逼着改成「四处同形」的不变量）。这条与白名单无关，是插件自己的账。

### 建议修复

在 `EchoPluginNavigation.cpp:12-17` 的 `routes` 里补一个 `"song-comments"`。除此之外不用动任何东西：

- `available()` 已经逐条走 `router.available(name)`（`:27-29`），评论页在当前上下文不可用时插件自然看不见，无需额外闸门；
- `navigate()` 的字段白名单与长度闸（`:54-73`）对新名字同样成立；
- SDK 侧同步给 `HostRoute` 补一条字面量即可（本仓库 `packages/sdk/index.d.ts` 会跟着宿主导出走）。

### 上游修复（2026-12-25 · #94 · 宿主 `35d285bb`）

登记时提的三件事上游全按最小口径落了，没有多余改动，两边文档各补一段用法：

1. `EchoPluginNavigation.cpp:12-35` 的名单从 23 个名字扩到 24 个，新增的就是 `"song-comments"`；`available()`（`:38-49`）仍然只看 `m_scope.active()` + `router.available(name)`，所以**探测不会弹授权、也不会改状态**，插件可以在按钮渲染前放心现问。
2. `HostRoute`（本仓库 `packages/sdk/index.d.ts:2891`）补了 `'song-comments'` 字面量——这是插件仓库侧的提交 `a0c16b3` 带来的，与本仓库 `detail.ts` 的 `name: HostRoute` 类型闸直接对上。
3. `docs/host-access.md:22-35` 写死了载荷口径：`resourceId` 与 `mixSongId` 都用十进制 MixSongID 字符串、`query.type` 填 `music`、可选补 `hash`/`title`/`artist`/`artistId`/`album`/`albumId`/`cover`，并且明确「旧宿主可能只提供资料页，请按 `available()` 的结果显示评论入口」。
4. 宿主仓库那份 `docs/plugin-sdk.md`（「宿主导航、偏好、操作与封面」一节开头）写的是同一条契约，且更硬：先 `available().includes("song-comments")` 检查支持、载荷 `{ name: "song-comments", resourceId: songId, query: { type: "music", mixSongId: songId, hash } }`、未知的 `hash` 可省略、资料页仍走 `song-detail`。本插件的 `songCommentsTarget` 与之逐键一致（区别只是我们把已知的 `hash` 与头部字段一并填上，省掉宿主页面的回查空窗）。

`SongDetailPage.qml:14-15` 那两个布尔量本身没动，也不需要动：正门 `song-comments` + `type: "music"` 让 `commentTab` 与 `music` 同时为真，上面「复核」小节列的四块缺失一次全回来。C++ 侧的 `adoptEntryTrack()`、`artistNavigationId()`、`albumNavigationId()`、`artistLinks()` 判据也照旧按 `type != "music"` 走——正门填的是 `music`，因此这几条一并放行。

**版本闸不可用**：`35d285bb` 落在 `CHANGELOG` 的 `[0.1.17] - 2026-12-25` 之内，也就是说 0.1.17 既有不含修复的构建也有含修复的构建，`ctx.host.version` 判不出来。插件只能现问 `available()`；这也正是上游文档给的用法。

### 插件侧现状（正门为主，侧门兜底）

`plugins/ai-picks` 现在按 `ctx.ui.navigation.available()` 分流（`src/entry.ts` 的 `commentsRouteReady()`）：名单里有 `song-comments` 就发正门 `{ name: "song-comments", resourceId: <歌曲号>, query: { type: "music", ... } }`，没有就退回侧门 `{ name: "song-detail", query: { type: "song", ... } }`。两条路的其余载荷逐键同形，都对照宿主 `ShellController::openSongPage`（`:494-530`），构造在 `plugins/ai-picks/src/detail.ts` 的 `songCommentsTarget(item, fullRoute)`，差异只有路由名与 `type` 两键——`tests/ai-picks.test.mjs` 的 `the two comment doors differ only by route name and type` 就是钉这条差异的。因为评论页把资源号折成 `toULongLong`（`SongDetailContext.cpp:598-602`），没有可用歌曲号就是拿 0 去问、开出一页空评论，所以本插件在跳转前先惰性补号（`src/kugou.ts` 的 `fillSongId`），补不到就明确拒绝而不是打开空壳页（`canOpenComments`）。侧门那条不是历史包袱：只要还有人跑没含 `35d285bb` 的 0.1.17 或更早宿主，它就还是那批用户唯一的开法。

---

## H8 宿主歌曲行的收藏动作没有可见性旋钮，插件也没有按行的收藏写口

> 登记于 2026-12-24，来源是 `ai-picks 1.0.0` 打通「行内收藏」时对着宿主源码的逐条核对。性质同样是「能力缺口」。

### 现状

- 那颗心是**宿主自己画的**：`modules/EchoMusic/Music/SongRow.qml:457-470` 的 `favoriteAction` 只有 `enabled: row.actionsAvailable`（`:465`），字形按 `row.favorite` 在 `heart-filled` / `heart` 之间选（`:460`），**没有 `visible:` 绑定** —— 同排的 `mvAction` 两条都有（`visible: Number(row.resourceId) > 0` 在 `:439`，未悬停时 `opacity: 0` 在 `:440`）。
- 于是 `enabled === false` 的形态不是「这一格不存在」：`RowAction` 就是 `EchoIconButton`（`SongRow.qml:170`），经 `EchoIconButton.qml:85` 的 `opacity: control.enabled ? 1 : control.disabledOpacity` 落到 `:66` 的默认 `0.6` —— 灰心占位、点不动，位置与字形都在。
- 插件侧没有更细的口子可用：`ctx.favorites`（`packages/sdk/index.d.ts:1216-1221`）只能向宿主**上报**状态、没有写口；UI 贡献项也没有「按行动作 + 该项自己判可见」这种形态。要收藏只能自己复刻 `userPlaylists` → `cloudPlaylistTracks` → `add/removePlaylistTracks` 整条链。

### 影响

1. 文档口径只能写成「灰心、点不动」，写不成「判不出来的行不画心形」。插件如果照后一句去实现，用户在界面上看到的仍然是一颗心 —— 承诺与画面不符。
2. 可达的最窄一格会误导：`{on: true, shown: false}`（已判定在收藏夹里、却没读到 `file_id`，且这一行本身过不了加歌那三条硬闸）在宿主面上是一颗**实心红心且点不动**。插件宁愿留这颗也不猜方向 —— 撤销只需要文件号，把真收藏着的歌画成空心，用户就会再点一次「收藏」，撞酷狗 206。
3. 复刻链路的代价由用户承担：需要登录、需要那张表存在、宿主自己的「我喜欢的音乐」列表不会跟着刷新、多于 50 页 × 300 首时判不到底（逐条见 `plugins/ai-picks/README.md` 局限 23/25）。

### 建议修复（任一即可解掉本条）

1. **最小**：给 `SongRow` 一个收藏动作的可见性旋钮，例如 `property bool favoriteActionVisible: true` 并在 `favoriteAction` 上 `visible: row.favoriteActionVisible && …`；或干脆把 `:465` 换成 `visible: row.actionsAvailable`，与 `mvAction:439` 同口径（代价：宿主自己的列表在 `actionsAvailable` 为假的场景里会少一格，需要确认没有依赖它占位的排版）。
2. **更根本**：给插件一个按行的收藏写口（形如 `ctx.favorites.setFavorite(resourceId, want)`），并让宿主的收藏账本与列表跟着刷新。这样插件不必读整张云歌单表去凑 `file_id`，上面 2、3 两条影响一起消掉。

### 插件侧临时规避（已实现）

`plugins/ai-picks` 把「判没判得出来」与「点不点得动」拆成侧带的 `on` / `shown` 两键（`ui.state.favorites`，按 `resourceId` 索引），行上的 `actionsAvailable` 吃 `shown`、`favorite` 吃 `on`；文档一律写「灰心、点不动」，不写「不画心形」。宿主补了旋钮之后，本插件只需把 `shown` 同时喂给可见性，判定逻辑不动。
---

## H9 插件播放过的歌在「播放历史 › 最近」与云端记录成对出现，且删不干净

2026-12-25 追加，宿主 `0.1.17` 的源码 + 真机 + DB 三侧核过。与 H6 是同一根因家族：宿主只在**写入**一侧把外部载荷的 `songId` 当真，**读回与合并**时又退回「从 id 重算」，于是同一个身份在两处得到两个答案。

> **2026-12-25 上游已修**（#93 · `35d285bb`）。下面「证据」表按登记当时的源码写，行号也是那一份的，留作取证；修复后的等价位置见「上游修复」小节。

### 现象

- 插件里播过的**每一首歌**，在「播放历史 › 最近」都出现两条；播过四次的歌仍是两条，且播放次数被劈开各算各的。
- 两条里删一次只掉一边（掉的是云端那条，本机那条还留着），要点第二次。
- 宿主自己曲库/云盘播过的歌只有一条。真机对照：搜 `Billie Jean`（本插件播过）→ 2 行；搜 `Can't look away`（宿主播的）→ 1 行。两条里通常有一条带 Hi-Res 徽标——那是云端行被曲目元数据 hydrate 的结果，本机行没有；谁排前面由 `rebuild()` 之后的 `played_at DESC` 决定，所以「第二行」不是固定位置。

### 证据

本机库里**没有双写**。表 `playback_history` 的主键是 `(account_id, track_key)`，结构上就不允许同一首插件歌两行：

| 取证                                                          | 结果                                                              |
| ------------------------------------------------------------- | ----------------------------------------------------------------- |
| `Billie Jean` 那条（`track_key = kugou:6c57b4c8…/6C57B4C8…`） | 1 行，`play_count = 4`                                            |
| 全表按 `upper(hash)` 分组取多行的组                           | 只有 3 组，且都是跨账号的无关记录                                 |
| `track_key` 形态分布                                          | 插件行是 `kugou:<hash>/<HASH>`，宿主曲库行是 `<catalogId>/<HASH>` |

（`track_key` 前段小写、后段大写不是笔误，也不是插件发的形状：本插件发的 `id` 与 `hash` 都过了 `toLowerCase`（`src/queue.ts` 的 `toQueueTrack`），而 `stableKey()` 是 `id + "/" + hash` 原样拼接（`PlaybackTrack.h:59-63`），所以大写那一段来自宿主写入历史时用的另一份曲目对象——本次没有逐环追那条回填路径，登记在此只为读者不必怀疑结论。结论不受影响：被判「非数字」的是前段 id，`groupKey()` 也只用 `songId` 与 `hash` 的值。）

界面 2 行 vs 库里 1 行 ⇒ 第二条来自云端 `youth_playhistory_get`，两边走的是**合并**，坏在合并键。链路逐环（行号按 `0.1.17`）：

| 环节     | 位置                                                                      | 对本插件行的作用                                                                                                                                                                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 出生键   | `services/library/PlaybackTrack.h:56-63` `stableKey()`                    | `id = "kugou:<hash>"` 且 `songId != 0` → `track_key = kugou:<hash>/<HASH>`（非数字前缀）                                                                                                                                                                                                                                                       |
| 读回投影 | `modules/EchoMusic/History/HistoryService.cpp:15-35` `historyTrackSong()` | 固定键列表**不含顶层 `song_id`** → 快照里那个可用的 `song_id` 被丢掉（`metadata` 整块是透传的，见下一行）                                                                                                                                                                                                                                      |
| 重算     | `services/library/PlaybackTrack.cpp:98-101` `fromDomain()`                | `t.songId = t.id.toULongLong()` → 非数字 id ⇒ `songId = 0`。`:99-101` 确实会改读 `catalogMetadata.cloud_source.song_id`，但插件自定义字段被宿主收进 `catalogMetadata.plugin_data`（`modules/EchoMusic/PluginSdk/EchoPluginPlaylist.cpp:83-84`），顶层没有 `cloud_source`，外部载荷拿不到这条路（对照：`fromSnapshot():151` 是读 `song_id` 的） |
| 规范化   | `HistoryService.cpp:50-67` `normalizeHistoryEntry()`                      | id **不是可用数字号**（`:55-56` 判的是 `numeric && catalogId`，故非十进制与十进制零值同命）且 `local_path` 空、`hash` 非空（`:58-60`）→ 改写成 `cloud:<hash>`；可用十进制号在 `:56` 早返回，不受改写                                                                                                                                           |
| 合并键   | `modules/EchoMusic/History/HistoryRecentSource.cpp:11-27` `groupKey()`    | 先算 `catalog:<songId>`，拿不到才 `audio:<hash>` → 本机行 `audio:<hash>`、云端行 `catalog:<songId>`，两个键就是两行                                                                                                                                                                                                                            |
| 删除     | 同文件 `:248-250` `next()`                                                | 只有 `record.songId` 非零才把本机行凑进云端批删 → 成对记录删一次只掉一边                                                                                                                                                                                                                                                                       |

宿主自己的用例钉的就是这个口径：`tests/qt/HistoryTest.cpp:1271-1326`（`mergedHistorySharesSqlOrdersByNewestAndKeepsLocalLedger`），末句注释 `// Same title never merges versions.` —— 合并只认数字曲目号，标题和 hash 都救不回来。

### 建议修复

1. **首选（一处改动统一两处口径）**：`historyTrackSong()` 的键列表补上 `song_id`，`PlaybackTrack::fromDomain()` 在顶层 `song_id` 非零时采纳它——`fromSnapshot():151` 已经是这个写法，两边对齐即可。修完非数字前缀不再是障碍，H6 末尾那条「经 `toCatalog()` / `fromDomain()` 重建的曲目退回 `songId = 0`」的残留也一并消掉。
2. 退一步的两个等价点：`normalizeHistoryEntry()` 在快照带可用 `song_id` 时不改写 id；或 `groupKey()` 在 `identity.songId` 为 0 时改读快照的 `song_id`。都能合上，但会留下「键的形态仍然分两派」的债。
3. **补一条回归用例**：现有用例只覆盖数字 id 的本机行。加一条「外部载荷写入的 `kugou:<hash>` 形状行 + 同曲云端记录 → 合并成一条，且一次删除两侧都不剩」，把这条契约钉住——它现在是靠插件侧载荷形状侥幸绕开的。

### 上游修复（2026-12-25 · #93 · 宿主 `35d285bb`）

走的是「建议修复」里的**首选 + 补回归用例**两条，第二条退让方案没要：

1. 新身份助手 `songVersionId(song)`（`services/library/SongIdentity.h:8-19`）：顶层 `song_id`（十进制串按字面精确取，注释明确说要保住超出 JS 整数范围的值）→ `metadata.cloud_source.song_id` → `id.toULongLong()`。四道投影统一改吃它：`fromDomain()`（`PlaybackTrack.cpp:98`）、`normalizeHistoryEntry()`（`HistoryService.cpp:55`）、`SongMetadataService::catalogId()`（`SongMetadataService.cpp:188-196`，`completionId()` 在 `:205-208` 转调它）、`PlaybackStorageWorker::loadHistory` 侧的按 hash 并行的判据（`services/playback/PlaybackRepository.cpp:957` 起，判据在 `:1001`，注释 :976-978 明说「catalog rows never merge」）。
2. `historyTrackSong()` 的键列表补上了顶层 `song_id`（`HistoryService.cpp:16-37`，键在 `:26`），`toCatalog()` 也开始输出它（`PlaybackTrack.cpp:195`）——写入与读回两侧从此同一个形状，H6 末尾那条「经 `toCatalog()` / `fromDomain()` 重建的曲目退回 `songId = 0`」的残留一起没了。
3. `groupKey()` 不再从 id 猜，改成显式收 catalog 参数（`HistoryRecentSource.cpp:11-26`）；`record.songId` 在 `:106-107` 从 `identity.completionId`（sql 路径）或 `SongMetadataService::completionId`（回落路径）取，批删同键（`:251-252`）。
4. 回归用例正是建议的那条形状：`tests/qt/HistoryTest.cpp:1277-1343`（`pluginHistoryMergesAndDeletesBySongId`，session-sql 与 memory 两跑）。它用**不透明 id** `kugou:<32 个 a>`、`track.songId = 123`，还在 `plugin_data.song_id` 里故意塞了个不同的 `999`（`:1300`）证明宿主不读那块；断言本机两条播放合并成 1 行（`:1306`）、云端记录到位后仍是 1 行（`:1318`）、删除请求发的是 `song_ids: [123]`（`:1331`）、删完本机与云端两侧都空（`:1335-1337`）。
5. 契约写进了文档，不再只是实现细节：宿主 `docs/plugin-sdk.md` 现在明说「曲库歌曲的队列 `id` 可用稳定的自定义字符串。已知酷狗歌曲版本号时，在曲目顶层用十进制字符串传入 `songId`（MixSongID）。最近播放据此合并本机与云端记录，移除时按同一版本号处理云端记录。**不要把插件私有编号放入 `songId`**」。本插件三条都符合：入队 `id` 是十进制歌曲号或 `kugou:<hash>`（都不是私有编号），顶层 `songId` 发的是 MixSongID 原样字符串（`src/queue.ts` 的 `toQueueTrack`），私有编号只出现在 `sourceId` / `data` 那侧且不写。

也就是说，当初列的三条建议里 1 与 3 照原样落地，2（退让方案）没必要了；而且「外部载荷 id 只能是数字」这个隐含要求从此解除——`kugou:<hash>` 这种不透明 id 现在是被文档承认的写法。

两条如实补充，免得把这次修复读宽了：

- **合并仍然只认曲目号，不认标题与 hash**。原来那条对照用例 `mergedHistorySharesSqlOrdersByNewestAndKeepsLocalLedger` 原样保留（现在在 `tests/qt/HistoryTest.cpp:1344`，末句 `// Same title never merges versions.` 在 `:1387`）。修的是「外部载荷的 `songId` 能不能活过读回」，不是「任意两行能不能认出同一首歌」。
- **`normalizeHistoryEntry()` 的改写规则没变**，只是判据换成了 `songVersionId()`（`HistoryService.cpp:55`）：顶层有可用 `song_id` 就早返回，没有才折成 `cloud:<hash>`。

### 插件侧现状（绕法暂留）

`plugins/ai-picks` 把入队 `id` 从 `kugou:<hash>` 改成「可用歌曲号优先，取不到才退回 hash 键」（`src/queue.ts` 的 `queueTrackId`，判据与 H6 那条 `isUsableSongId` 同一条尺子），本机行的 `track_key` 因此与宿主曲库行同形，合并与批删一起恢复。副作用是页面当前行不能再拿 `track.id` 比对，`qml/PicksPage.qml` 改为按宿主当前曲目的 hash 反推行身份（`rowKeyOf`），行上的 `resourceId = kugou:<hash>` 保持不变。

修复之后这条绕法**不再是必需的，但仍然留着**，理由与 H7 的版本闸同一条：`35d285bb` 落在 CHANGELOG 的 `[0.1.17] - 2026-12-25` 之内，光看 `ctx.host.version` 分不出手上的构建含不含修复，而历史合并不是插件能探测的能力（没有对应 `available()` 之类的闸）。含修复的宿主上它也没有副作用——`songVersionId()` 第一档吃的是顶层 `song_id`，与 id 怎么写无关；十进制 id 同时还是 H6 起播身份键要求的形状。等确认用户侧最低构建已含修复，可以把它退回恒定 `kugou:<hash>`，那时页面当前行也能重新直接比 `track.id`。

另两点如实记录，供上游判断这条契约的影响面：

- 换数字 id 之后，插件行开始被宿主**按同一首歌曲对待**：`PlaybackQueueModel::updateFacts()` 的 `row.id == id` 分支（`services/playback/PlaybackQueueModel.cpp:317-333`）能命中本插件的队列行，跨来源取「稍后播放」时也会把它当成在播曲目排除掉。影响良性（改的都是显示字段与去重判断），但它说明「外部载荷的 id 只是插件自己的记账键」这个假设在宿主侧并不成立。
- 插件**无法**用自定义字段补上那条被丢掉的 `song_id`：宿主把载荷里的 `data` 整块塞进 `catalogMetadata.plugin_data`（`EchoPluginPlaylist.cpp:83-84`），而 `fromDomain()` 只在顶层 `cloud_source` 里找 `song_id`。所以本条只有「宿主读回时采纳」与「插件改用数字 id」两种解法，插件侧没有第三条静默通道。

残留：规避生效之前写入的历史行与已排进临时队列的行仍会成对（插件不删宿主的历史行，装载期那道兜底只补 `songId`、不改键），永远拿不到可用 MixSongID 的行也仍落 `kugou:<hash>`；见该插件 README 局限 28。宿主按上面第 1 条修好后，这套绕法可以整体退回「id 只用 hash」的形状。

---

## E1 生态约定：通用命令名命名空间化

- 本次事故的 H3 一半根因是三个插件都选了“通用度最高”的名字。建议在插件开发文档中明确：
  - 内部命令一律 `<插件id>.<域>.<动作>`（local-music 现为 `library.settings.get/patch`）；
  - 宿主对同名注册给出构建/激活期错误；
  - `check-*` 工具链增加「仓库内跨插件命令名重复」静态检查（`plugins/webdav-music`、`plugins/spectrum-visualizer` 当前即重复）。

---

## 排查过程时间线（摘要）

| 时刻（本地） | 事件                                                                                                 | 关键证据                                                        |
| ------------ | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 07:15 会话   | 旧构建加载；用户报告添加后计数 0、能扫描                                                             | 插件 runtime 目录与 KV 均正常写入                               |
| 07:15        | 重装新构建（含两笔授权自愈修复）；用户添加 `3ea98a30…`、扫描 46 首                                   | KV `settings`/`library` 均正确持久化                            |
| 07:45 重启   | 设置页 0、曲库空（用户观察）；日志无插件错误                                                         | KV 数据仍在 → 数据未丢，读取链路存疑                            |
| 08:01        | 用户重新添加（新 grant `acc5f819…`）                                                                 | 库 `library` 元数据变为新 id（id 每场会话变化，与 H2 竞态一致） |
| 08:12        | 安装改名版 + 重启；报告仍丢                                                                          | `settings` 落盘 `bded9075…`；激活读取仍空                       |
| 09:06        | 安装持久化诊断版；`__diag2` 显示**激活读取已拿到完整数据但 `foldersLoaded: 0`**                      | 定位到归一化层的 `Array.isArray` 误判                           |
| 09:18        | 类型指纹版：`foldersIsArray: false`、真数组还原后 `foldersLoaded: 1`                                 | **H1 实锤**                                                     |
| 09:27+       | `coerceJsonArray` 全链路修复；toast 显示结果含完整 folders 但 QML 计数仍 0                           | **H1/QML 方向实锤**                                             |
| 最终         | QML `asArray` 兜底后全部正常：设置页 1 个文件夹、曲库 46 首热启动、重启持久                          | 用户确认                                                        |
| 下午         | 播放报 `Invalid queue...`；探针梯三轮定位：单字段全过 → 二分 → `bad@4 covMax=808887@4 noCover=ok`    | **H4 实锤**（队列 cover 超限整批拒收）                          |
| 下午         | 队列修复后播放报「获取歌曲播放地址失败」；resolver 两侧埋点发现 `match-skip sid=local-music/local:…` | **H5 实锤**（sourceId 入库重写 → match 静默失配）               |

旁证：`coverIndex` 长期只剩 1 条、专辑封面清理失效，与 H1 同源（`cleanupCovers` 读回失败即提前返回）。

---

## 宿主修复建议优先级

排序口径：先按「是否阻断核心链路」，再按「影响面（涉及多少插件/多少用户可见行为）」，最后按「修复改动量」。同层里插件侧已能绕开的排后。

1. **H6 插件队列曲目的 stableKey 翻转**——直接表现为「点了不放、无限转圈、零日志」，影响所有提交 `hash` 型队列曲目的插件；插件侧只能补发歌曲号，补不到的行无解。
2. **H9 历史合并键只认数字曲目号**——与 H6 同一根因家族（外部载荷的 `songId` 只在写入侧被当真，读回与合并时从 id 重算），表现是「播放历史 › 最近」一首歌两条、播放次数被劈开、删一次只掉一边。排在 H6 之后：用户看得见但不阻断使用，且插件改一下入队 `id` 的形状就能绕开；排在其余之前：修法就是两处口径对齐（`historyTrackSong` 透传 `song_id` + `fromDomain` 采纳，`fromSnapshot():151` 已有现成写法），改动量比 H6 更小。**（2026-12-25 上游已修：#93 · `35d285bb`，正是这个写法；插件绕法暂留兼容旧构建，见 H9「上游修复」。）**
3. **H1 io/操作结果数组原型丢失**——影响所有插件的所有数组型数据读写，建议尽快修，并补形状回归用例。
4. **H3 命令名全局路由抢答**——静默数据错接，影响面是所有使用通用命令名的插件；建议注册期冲突检测 + 作用域路由。
5. **H2 激活期读取竞态**——影响首体验（空页面/丢状态假象）；建议 ioutil 就绪前挂起 或激活延后。
6. **H4 队列 cover 校验**——字段级错误信息（低改动量即可），长期考虑 playback 侧 fallback 注册播放封面。
7. **H5 sourceId 命名约定**——SDK 契约补全 + 重写时 WARN，避免 resolver 静默失配。
8. **E1 文档与工具链**——命名约定写成规范，`check-*` 增加重名检测。
9. **H7 插件路由白名单补 `song-comments`**——一行名单改动，换来「插件与宿主用同一条评论路由」。2026-12-25 复核把它从「语义分叉」改判成「少一整块内容」：侧门那页没有评论筛选条（全部/热度/时间/分类/热词）、没有「N 收藏 · M 评论」计数行、没有专辑跳转与头部播放动作，歌手名还点不动，而宿主自己的两条入口（整页 5 档 / 抽屉 3 档）都有。排在 H8 之前：H8 的绕法只是语义不准，H7 的绕法是**功能缺一块且插件侧补不回来**。**（2026-12-25 上游已修：#94 · `35d285bb` 把名字补进名单，插件仓库侧 `a0c16b3` 补 `HostRoute` 与 `docs/host-access.md` 口径；`ai-picks` 已切成正门 + 侧门兜底，见 H7「上游修复」。）**
10. **H8 宿主歌曲行没有按行的收藏可见性旋钮**——「能力缺口」：插件想把某行的心形藏起来只能表达成「点不动」，而宿主画的是灰心占位，语义分叉（本插件已复刻整条判定链路绕过，但绕完仍然给不出「没有这一格」）。宿主给一个行级可见性即可。

（1 是 2026-12-24 追加，排在 2026-11-06 那批之前；2 是 2026-12-25 追加，紧跟同家族的 1；9、10 是 2026-12-24/25 登记时补在表尾的两条「能力缺口」；其余次序沿用原报告。2 与 9 已在 2026-12-25 由上游修掉（#93 / #94 · `35d285bb`），本表按登记时的排序留档，不再重排。）

## 插件仓库状态（2026-11-06）

- `local-music` 已发布兜底修复版 `dist/local-music-1.0.0.echomod`（rename + coerceJsonArray 全链路 + 自愈 + revision 推送），158 项单测通过。
- 待办：`webdav-music`/`spectrum-visualizer` 改名同款命令；插件诊断代码已全部移除，激活时会清理遗留 `__diag`/`__diag2` 键。
