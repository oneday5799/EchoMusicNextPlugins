# 妙妙小工具（miaomiao-tools）

七个互相独立的小开关，全部在插件设置面板里控制，默认关闭。

| 开关     | 行为                                               |
| -------- | -------------------------------------------------- |
| 单击播放 | 歌曲列表点一下即播放（原本需要点播放按钮或双击）   |
| 切歌预告 | 结束前 5 秒 toast：`即将播放：歌名 - 歌手`         |
| 完播经验 | 正常播完切歌时 toast：`本次播放预计增加 N 经验值`  |
| 快速到底 | 在宿主「回到顶部」正上方加一个「快速到底」按钮     |
| 速刷模式 | 播放页右侧加「速刷」按钮：从高潮段起播、唱完切歌   |
| MV音频   | 音质面板加「MV音频」选项：切换到歌曲 MV 的音轨播放 |
| 快捷开关 | 标题栏加入口：弹窗里直接启用/停用已安装的插件      |

## 单击播放

通过 `ui.parts.observeChanges` 以 `['event']` 组监听 `song.row` 的 `activated` 事件（宿主仅在存在观察者时
才发布），收到后调用 `part.invoke('play')`。0.1.16 移除了全量监听接口 `ui.parts.observe` 与
`part.changed`，因此这里按变化组订阅，行数据、几何、可见性的变化不会触发回调。宿主目录列表本身还有
`onDoubleClicked` 处理，双击时第二次点击会落到宿主的双击逻辑上；实现里用 350ms 的同实例去重窗口吞掉
重复触发，避免一首歌被连播两次。

## 切歌预告

在 `timeupdate` 里按 `positionMs >= durationMs - 5000` 判定。宿主 `clock.trackSeq` 恒为 "0"
（`PlaybackService::m_sequence` 从不自增），不能用来去重；「每首歌只提示一次」由插件按曲目身份
（`track.id`，为空时用 hash 兜底）记录，换歌后重新装填。
下一首的推断对齐宿主 `TrackTransitionController::nextIndex` 与 `PersonalFmController::decision`：

- 私人 FM：先看队列里「下一首播放」的插队项，再看当前行之后的 FM 队列行，最后才用缓冲推荐；
  缓冲条目与队列行无法区分时宁可不说，也不给出错误预告。
- 单曲循环：重复当前这首。
- 随机播放：无法预测，不提示。
- 顺序播放：到末尾不提示；列表循环：回绕到第一首。

队列行只有 `title/artistText/resourceId/isCurrent/queuedNext` 角色，行数来自
`ctx.playlist.snapshot` 的 `count/currentIndex`。

## 完播经验

经验是服务端结算的，插件只能给出**预计值**：

```
经验 = 播放分钟数 × 听歌经验倍率
```

倍率优先读 `userGradeInfo` 的 `listening_speed`（宿主 0.1.10 起直接透出的服务端 `p_speed`），
拿不到时再用 `userVipDetail` 的新字段兜底；两者都不可用时按 1× 保守估算。

服务端只分四档：

| 倍率 | 身份                            | 判定特征                                                                            |
| ---- | ------------------------------- | ----------------------------------------------------------------------------------- |
| 1×   | 非会员；免费/试用概念版 VIP     | 无有效主站会员；概念版 svip `paid=false`                                            |
| 1.5× | 月费普通会员                    | 主站 `user_type=13` 且非年费；概念版 svip `paid=true, year_code=0`                  |
| 2×   | 年费普通会员；月费豪华/超级 VIP | 主站 `annual_type_code=5/13`，或豪华/超级月费；概念版 svip `paid=true, year_code=1` |
| 2.5× | 年费豪华/超级 VIP               | 主站豪华/超级身份 + `annual_type_code=21`                                           |

要点：

- **免费/试用概念版 VIP 不加速**（`is_paid_vip=0`），旧实现会把这类账号误算成 1.5×；
- 豪华月卡是 2×，不是 1.5×；只有带年费超级身份（`annual_type_code=21`）的豪华/超级 VIP 才到 2.5×；
- 主站与概念版会员同时存在时取更高倍率；
- 观测到的边缘身份码：`user_type=64`（仅概念版付费）不算主站会员，交由概念版结构判定；
  `user_type=149`（双卡超级）与 21 同档；`annual_type_code=5` 视同年费普通身份；
- `paid` / `year_code` / `annual_type_code` 缺失时（如接口未返回），才用「到期时间距今 ≥ 300 天」
  兜底推断年费档；
- 会员信息按账号缓存 10 分钟，切换账号立即失效并重新拉取；识别不准时可在设置里手动指定倍率。

## 快速到底

`ui.parts.contribute` 在 `scroll.container` 上挂一层前景装饰，按钮与宿主「回到顶部」同款
（36×36、`EchoIconButton` + `EchoDashedFrame`、hover 位移反馈），位置 `right 12 / bottom 60`——
在「回到顶部」（bottom 16）正上方，不重叠。contribution 只在 `quickToBottom` 开启时创建，
关闭时 `dispose()`。按钮与宿主一样用 `Loader` 按需创建：滚动超过 300 且未到底时淡入，
退出后销毁；点击调用 `part.invoke('bottom')`。

滚动位置读宿主的直读属性 `part.scrollPosition` / `part.scrollAtBottom`（feature
`ui.parts.scrollPosition`），不读 `part.state`：后者每次求值都把整包状态表重编成 JSON，
而宿主的滚动容器在每个滚动帧都发 `stateChanged`。

## 速刷模式

设置里只控制「播放页右侧是否出现速刷按钮」；按钮本身是会话内开关（不持久化，重启后默认退出），
样式与宿主播放页右侧「译」「音」按钮同款（36×36 `EchoSoftButton`、「刷」字文本按钮）。
通过 `lyricOffsetAction-0` + `position: after` 直接插入宿主 `PlaybackLyricTools`（参照 apple-music-style），
与宿主按钮共享列布局、`EchoUiPartPalette`、`opacity` / `enabled` 显隐及 200ms 自动隐藏；
contribution 只在 `speedrun` 开启时创建，关闭时撤销；组件自身的 `visible` 只作防御性重复检查，
激活态用强调色区分，不阻止工具栏自动隐藏。

点击进入速刷后：

- 高潮数据来自宿主只读模型 `ctx.player.climax`（与宿主进度条上的高潮标记同源）；
  在 `requires.features` 声明 `playback.climax`，不再调用 `kugou.request('songClimax', ...)`，
  读取高潮本身也不需要 `kugouApi`；
- 每行 `start/end` 是宿主归一化后的 0–1 比例，不是毫秒；乘以 `climaxchange` 回调快照或
  当前播放快照的 `durationMs` 可换算时间。`start===end` 表示单点；速刷只选择有正时长的
  高潮区间。无数据时 `count` 为 0，越界 `row(i)` 返回空对象，该曲目按正常方式播放；
- `climaxchange` 在标记异步到达、时长变化使标记重新归一化、切歌、账号会话变化或切到 MV
  音源清空数据时发出；即使数量不变，内容变化也通知，内容未变不重复通知。播放进度判定仍随
  `timeupdate` 采样；QML 也可直接使用 `climax` 模型或监听 `climax.changed`；
- 换歌或开启速刷时，若当前位置还没进高潮，跳到所选高潮段的起点。曲目绑定按曲目身份
  （`track.id`，为空时用 hash 兜底）逐拍与实时快照核对——宿主 `clock.trackSeq` 恒为 "0"
  （`PlaybackService::m_sequence` 从不自增），不能用于区分曲目；
- 加载期宿主会静默丢弃 seek（`PlaybackService::seek` 在 `m_loading` 时直接返回），此期间
  不发起跳转也不消耗重试预算，起播后按 1s 节流重试（最多 3 次）；跳转落地后预算归零，
  单曲循环回到开头时还能再跳；
- 播放到高潮结束标记点后调用 `player.next()` 切下一首，同一次高潮只触发一次；回到高潮
  起点之前（单曲循环重播、手动回退）会重新允许跳转与切歌；
- 多段高潮取起点最早的一段（对齐宿主进度条上第一组标记，即通常意义的副歌）；区间超出曲目
  时长时截断到时长；

已知局限：切歌走宿主 `next()`，播放模式（单曲循环/随机）仍由宿主决定；提前切歌不触发
「完播经验」的完播判定（正常播完才有）。

## MV音频

开关启用后，播放页音质弹层末尾会多出「MV音频」一行：点击后当前歌曲改用歌曲 MV 的音轨播放。
与宿主音质选项一致，已选中时再点击无效果——改选任一普通音质即可回到普通音源，换歌自动解除。
该开关只负责「面板里出现选项」，MV 播放本身是会话内状态（不持久化）。

宿主音质面板没有插件 UI 扩展点（`PlaybackService::qualities()` 硬编码、弹层未声明 UI part
角色），因此分两步实现：

- **注入**：`MvQualityInjector.qml` 仅在 `mvAudio` 开启时，挂在播放页（`playback.page`）与主窗口背景
  （`background.window`）上的不可见贡献——音质弹层可从两处底栏打开，而 part 不可见时宿主会
  销毁贡献项，所以两处各挂一份；开关关闭时两份都 `dispose()`。宿主弹层在 Overlay 下是内部 `QQuickPopupItem`（Popup 的
  `objectName` 不透传），因此按弹层内部锚点定位：找到任意音质行（`playbackOptionRow-<音质键>`）
  后，把 `MvQualityRow.qml` 追加到其父布局末尾；弹层关闭或开关关闭时移除；
- **播放**：`ctx.player.audioSource` 注册 `before-catalog` 解析器，仅在「当前曲目 hash +
  当前音质档」绑定成立时接管音源。链路与宿主 MV 兜底一致：`songMv` → 候选视频按推荐码 /
  编码（H.264 → H.265 → MKV）/ 分辨率排序 → `videoUrl`，返回 `sourceKind: 'mv'`（宿主据此
  显示「当前播放 MV 音频，歌词时间轴可能不同」并把 `effectiveQuality` 报为 `mv`）；
  失败时解除绑定并提示，宿主回退普通目录音源；
- 选片规则对齐宿主 `MvAudioSourcePlan`：只接受 `audio_fallback_eligible`、有时长且带片源的
  条目；同一编码先比较最高/最低分辨率；候选哈希大小写不敏感去重。
- MV 绑定期间速刷模式暂停跳转与切歌（两份音轨时间轴不同）；关闭设置开关会立即退出 MV
  并回到普通音源。
- 进入与退出 MV 都会重播当前歌曲：有队列行时走 `playIndex`（与宿主重试同一条路径），否则
  `stop` + `play`（`entry.ts` 的 `reloadCurrentSource`）。两个方向上播放进度都会归零——重播是
  让宿主重新走一遍音源解析的必要代价，不是多余的状态写入。

排查用：注入器每次状态变化通过 `miaomiao.diag` 命令上报一条记录，落在插件存储的 `mv-diag` 键里。
它只在 `mvAudio` 开启时写入，条数达到 60 时先裁到最近 40 条再追加（`entry.ts` 的 `pushMvDiag`），只用于
回答「为什么没出现 MV音频 这一行」，不参与任何决策，也不被 UI 读取。

已知局限：MV 音轨与录音室版本时长/时间轴可能不同，进度、歌词与高潮标记按 MV 音轨重新计算；
需要歌曲关联 MV（`track.songId` 有效）且已登录；开启歌曲音效时不接管（会提示先关闭音效）。
注入还依赖宿主音质行的 `objectName` 约定：`qml/MvQualityInjector.qml` 的 `isQualityRow` 硬编码了
锚点后缀——`playbackQualityKeys()` 的 7 个音质键（`standard`、`higher`、`flac`、`hi_res`、
`viper_tape`、`viper_clear`、`viper_atmos`），外加 `cloud`（不是音质键，而是宿主在有云盘音源时
插到队首的「云盘文件」行，见 `PlaybackService::qualities()`）。播放模式行复用同一前缀但后缀是
数字，被显式排除。宿主新增或改名后这里要跟着更新，否则那一行不会被认作插入锚点。

## 快捷开关

开关打开后标题栏出现「快捷开关」入口（`ui.titlebar`，图标 `adjustments-horizontal`），点击弹出
`QuickSwitchDialog.qml`（`ui.dialogs`）列出已安装插件，就地启用/停用，不必再进宿主插件管理页。

- 数据只来自宿主 `ctx.pluginManagement`（feature `plugins.management`，能力 `pluginsRead` +
  `pluginsControl`）。弹窗存续期间用 `observe('quick-switch', …)` 订阅目录：首次推送当前内容，
  之后宿主合并同一轮变更、相同内容不重复推送；关窗（遮罩/Esc/✕）、关掉开关、重置或停用插件
  都会取消订阅并丢弃缓存，不保留跨会话的插件状态；
- 每行的**开关绑定宿主已保存的 `enabled`**，右侧说明里的「运行中」来自 `state === 'Active'`——
  已启用仍可能正在加载（`Activating`）、加载失败（`Failed`）或被依赖阻塞（`Blocked`）；
- 副标题优先说这一行自己的持久原因（自身、依赖链、不兼容、安全模式），其次说运行状态；
  写入在途的那一行显示「正在保存…」。宿主的 `PluginRuntime::managementRow` 把 `Busy` 判成
  `busy || entry.retirementPending || entry.mutation != Entry::None`——既可能是写入期间加在整张目录上的
  瞬时锁，也可能是这一行自身正在退役或变更在途，行数据分不出这两者，所以不拿来盖每行的状态文案，
  否则一次开关会让整表看起来都出错了；
- 启停走 `miaomiao.quickToggle` 命令：`canToggle` 为假的行（自身、会影响自身运行的依赖链、
  安全模式、不兼容、宿主正忙）不发写入；一次只允许一个在途写入，写入期间整表禁用，避免重复提交；
  回执只合并该行，运行结果仍以订阅推送为准，不做乐观更新；
- 首次读取目录会申请**读取授权**，首次启停再单独申请**控制授权**；被拒绝或宿主报错时按原因提示
  （如「未获得宿主授权，无法切换插件」「插件已变化，请重新打开列表」），不暴露原始错误码；
- 换账号或撤销读取授权会由宿主销毁订阅句柄：此时列表已不可信，直接收窗并提示重新打开，
  不会留下陈旧行；再次点击入口会重新订阅；
- 正文异步构造期间的连点不会叠加第二个弹窗；弹窗在会话结束后才送达时自行关闭，旧回调不再落地。

已知局限：只能启停，不能安装、升级、卸载或修改其它插件的设置；本插件与依赖本插件的条目由宿主判定为
不可切换，请在宿主插件管理页操作。

## 兼容性

- `requires.hostVersion: >=0.1.16`（0.1.16 移除了 `ui.parts.observe` 等全量监听接口，「单击播放」改用
  `observeChanges` 并声明 `ui.parts.changes`；完播经验依赖新版会员字段与 `userGradeInfo.listening_speed`；
  速刷依赖 `playback.climax` 与 `climaxchange`；快捷开关依赖 `ctx.pluginManagement`），
  `sdkVersion: >=1.0.0 <2.0.0`。
- 插件整体需要 `kugouApi` 能力（会员档位与 `songMv`/`videoUrl`）、`audioSource` 能力（MV 音频解析器）
  与 `pluginsRead` / `pluginsControl` 能力（快捷开关的读取与启停）；
  高潮标记本身无需额外授权。未登录时按无 VIP 计算，MV音频不可用。
- 所有开关状态通过 `ctx.io` 持久化，重启后恢复。
- 停用再启用会重置会话内状态（当前曲目、点击去重窗口、节流时间戳），会员请求以启用轮次
  校验，旧请求的回调不会写入新会话的缓存。

## 真机验收清单（测试桩替代不了宿主的部分）

`tests/miaomiao-tools-activation.test.mjs` 里的 harness 按 SDK 契约与宿主源码约束了事件名、
观察组、选择器键和注册 id，但下面这些只有装进宿主才能确认——「测试全绿」不等于「能用」，
缝隙就在这一节：

- **授权流程**：首次读目录申请 `pluginsRead`、首次启停申请 `pluginsControl`；被拒绝时的提示、
  以及「失败会话不留半初始化注册」，只有真宿主会真的判定 `ctx.active` 与注册返回值；
- **声明与调用一致**：`requires.features` 少写 `ui.parts.changes` / `ui.parts.scrollPosition` 时宿主不拦、
  功能照常（运行期 `ctx.supports` 只查全局清单，不校验包内声明），只是清单不准；反过来多写一个宿主
  不认的 id 会被直接判 `incompatible` 装不上——这两个 id 都出自宿主 0.1.16（`7703a1df`），而
  `hostVersion: ">=0.1.16"` 已经把它们钉在同一个版本上，所以声明影响的是旧宿主挡不挡得住，
  不是功能坏不坏；
- **真 `ListModel` 语义**：角色集由首次 `insert` 的键决定，`setProperty` 新键、`move()` / `clear()`
  是否可用——`applyRows` 的「不重建委托」承诺依赖这套语义；
- **弹窗时序**：`EchoPluginDialog` 的 `loading` 合成规则，以及 `contentReady` / `errorMessage`
  与 `changed` 的到达顺序；
- **滚动部件**：`part.invoke('bottom')` 的动作白名单，以及 `scrollPosition` / `scrollAtBottom` 在长列表
  快速惯性滚动下的更新频率（决定淡入淡出是否抖动）；
- **持久化**：`ctx.io` 落盘与跨重启恢复，改设置后宿主是否真的回调 `onSettingsChanged`；
- **会员 DTO 真实取值**：`userGradeInfo.listening_speed` 与各 `*_code` 字段（字段漂移直接影响经验倍率，
  识别不准时用设置里的手动倍率兜底）；
- **标题栏排布**：`order: 110` 与多插件并存时的实际位置；
- **音源解析上下文**：resolver 实际收到的 `forceReload` / `quality` / `effect` 组合——退出 MV 依赖
  宿主改音质时走 `refreshCurrentSource()` 并带 `forceReload: true`；
- **回收**：停用/卸载时宿主是否回收定时器与订阅（测试只在 JS 层调 `dispose()`）。
