# 妙妙小工具（miaomiao-tools）

四个互相独立的小开关，全部在插件设置面板里控制，默认关闭。

| 开关     | 行为                                              |
| -------- | ------------------------------------------------- |
| 单击播放 | 歌曲列表点一下即播放（原本需要点播放按钮或双击）  |
| 切歌预告 | 结束前 5 秒 toast：`即将播放：歌名 - 歌手`        |
| 完播经验 | 正常播完切歌时 toast：`本次播放预计增加 N 经验值` |
| 快速到底 | 在宿主「回到顶部」正上方加一个「快速到底」按钮    |

## 单击播放

通过 `ui.parts.observe` 监听 `song.row` 的 `activated` 事件（宿主仅在存在观察者时才发布），
收到后调用 `part.invoke('play')`。宿主目录列表本身还有 `onDoubleClicked` 处理，双击时第二次
点击会落到宿主的双击逻辑上；实现里用 350ms 的同实例去重窗口吞掉重复触发，避免一首歌被连播两次。

## 切歌预告

在 `timeupdate` 里按 `positionMs >= durationMs - 5000` 判定，每首歌（`clock.trackSeq`）只提示一次。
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
经验 = 播放分钟数 × 会员倍率
```

| 会员档位                | 倍率 |
| ----------------------- | ---- |
| 无 VIP / 畅听 VIP       | 1    |
| 概念 VIP / 豪华 VIP     | 1.5  |
| 超级 VIP                | 2    |
| 年概念 VIP / 年豪华 VIP | 2    |
| 年超级 VIP              | 2.5  |

档位默认「自动识别」，数据来自 `kugou.request('userVipDetail')`：`user_type_code` bit16 为超级、
`vip_type_code == 6` 为豪华、`products` 中 `active` 的 `svip` 为概念。接口没有「年费」标记，
因此到期时间距今 ≥ 300 天按年费档处理；识别不准时可在设置里手动指定倍率。会员信息按账号缓存
10 分钟，切换账号会立即失效并重新拉取。

## 快速到底

`ui.parts.contribute` 在 `scroll.container` 上挂一层前景装饰，按钮与宿主「回到顶部」同款
（36×36、`EchoIconButton` + `EchoDashedFrame`、hover 位移反馈），位置 `right 12 / bottom 60`——
在「回到顶部」（bottom 16）正上方，不重叠。与宿主一样用 `Loader` 按需创建：滚动超过 300 且未
到底时淡入，退出后销毁；点击调用 `part.invoke('bottom')`。

## 兼容性

- `requires.hostVersion: >=0.1.3`，`sdkVersion: >=1.0.0 <2.0.0`。
- 需要 `kugouApi` 能力（仅用于读取会员档位）；未登录时按无 VIP 计算。
- 所有开关状态通过 `ctx.io` 持久化，重启后恢复。
- 停用再启用会重置会话内状态（当前曲目、点击去重窗口、节流时间戳），会员请求以启用轮次
  校验，旧请求的回调不会写入新会话的缓存。
