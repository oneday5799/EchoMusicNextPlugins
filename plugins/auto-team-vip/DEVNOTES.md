# auto-team-vip 开发备忘（内部，不随包分发）

## 未解决：开启自动组队后「状态异常」状态行不能即时显示（2026-11-02 暂停 → **2026-12-03 结案**）

> 结案见文末「20261203 · 根因定位并修复」一节：根因是 `applyKnownPoolDisable` 的赋值语义撞上
> `resetForAccountChange` 里未被等待的停用表回读，与 QML 和 set-auto 发布链路无关。
> 下面保留原始排查记录（含 diag2/diag3 插桩结论）作为过程档案。

状态：已解决（修复 + 回归用例已进 `test` 分支，版本号未 bump）。原状态：暂停排查，等待后续处理；
仓库内代码为 fix2（干净、无插桩），测试全绿，但在真实应用中仍未达到需求行为。

### 需求

poolDisabled 的状态行（“状态异常，请联系插件作者处理，或等待下期组队”，
`qml/TeamPanelBody.qml` 的 poolLine，可见条件
`autoEnabled && (poolDisabled || poolDown)`）应在打开「自动组队」开关的瞬间显示，
不必重开面板。

### 原始 bug 已确认的根因（diag2 插桩实测）

1. 新装/重启后拦截器尚未捕获鉴权头（capturedAuth=null），完整流程会被
   `runner.ts` 的鉴权门控挡在 ① getPeriodInfo 之前，永远到不了 ③ doSnapshot，
   poolDisabled 无人置位。
2. 第一版修复（applyKnownPoolDisable v1）依赖 state.periodId 与 uid，而新装会话
   两者皆空，函数直接早退，因此无效。

### fix2 的补偿方案（当前仓库代码）

- 激活时 `loadDisabled()` 载入 停用表 + `lastPeriodId` + `lastUid`
  （`lastCreatedTeam.uid` 兜底）到 `knownPeriodId`/`knownUid`；
- `runFullFlow` 通过鉴权门控后把 uid 落盘 `lastUid`（重启/重装后激活期即可用）；
- `settingsReady`（激活）与 `set-auto`（拨开关）都先 `applyKnownPoolDisable()`
  再 `publishPanel()`；编译产物已确认含该调用（entry.mjs set-auto 段）。
- 测试：tests/auto-team-vip.test.mjs 覆盖 标记命中/持久回退/建队码兜底/清除陈旧标记/
  期次未知不动/首跑落盘 lastUid。

### diag3 插桩实测：激活链路全部正确

diag3 = fix2 + console.warn('[atv3] …') 插桩（runner.ts：loadDisabledPeriods/
loadDisabled/applyKnownPoolDisable/doSnapshot/isPoolDisabled/requestRun/runFullFlow；
entry.ts：settingsReady/set-auto/publishPanel 签名日志）。真实应用激活序列：

```
02:26:47 loadDisabledPeriods setSize=1
02:26:47 loadDisabled period=302 uid=589524259 setSize=1
02:26:47 applyKPD auth=null runUid= knownUid=589524259 statePeriod= knownPeriod=302 setSize=1
02:26:47 applyKPD key=302:589524259 -> poolDisabled=true
02:26:47 settingsReady autoEnabled=true poolDisabled=true
02:26:47 publish true/true/false/unauth        ← autoEnabled/poolDisabled/authState
02:26:50 runFullFlow startup → flow GATED-OUT loggedIn=true（音乐暂停，无新鉴权头）
02:26:57 publish true/true/false/ok
```

此时打开弹窗：poolLine「状态异常…」与 messageLine「登录态同步中…」都正确渲染。

心跳/panel_open 快照流也正确：
`doSnapshot period=302 uid=589524259 → isPoolDisabled 302:589524259 memory-hit=true →
snap=disabled`（签名不变故不再 publish，符合设计）。

### 暂停点：两个未解释的现象

1. **fix2 拨开关路径无效果**：02:11:53 拨开关（storage 确认 set-auto 已把
   settings.autoEnabled 写为 true），1 秒后截图无状态行；此后数分钟心跳、刷新、
   重开面板均无。与 diag3 激活链路（同一段代码）表现矛盾。
2. **02:28:00 会话重建/包回退**：误点插件卡「移除」弹出卸载确认框、随后取消期间，
   宿主用干净 fix2 重建了插件——新解包 743fae05 的 entry.mjs sha=20a725c9（干净
   fix2），diag3 解包消失，安装目录文件全部变为 02:28、sha=fix2，日志无任何 [atv3]
   输出。重建的确切机制未确认（宿主回退或人工重装）。存储幸存
   （poolAuthDisabled/lastPeriodId/lastUid/lastCreatedTeam/settings 全在，
   mtime 02:28:09）。重建后的会话按 fix2 逻辑激活（autoEnabled=true + 有标记）应
   publish true/true，但当前弹窗仍无状态行。

下一步建议（届时从此处继续）：

- publishPanel 改为无条件打印签名 + QML 侧对 poolDisabled 变化加日志，双端对时；
- 重启应用后用全新会话只测一次「关→开」，排除会话重建/弹窗绑定干扰；
- 重点怀疑方向：a) set-auto 即时发布是否真的到达 QML；b) 卸载确认/取消触发宿主
  重建会话后，旧弹窗实例与新会话的 setState 是否失联。

### 复现/诊断材料

- 真实应用日志：`C:/Users/Oneday/AppData/Local/hoowhoami/EchoMusicNext/logs/
echomusicnext-2026-11-01_23-39-59-701-2200.log`（含 [atv-diag2]/[atv3] 行，
  关键窗口 02:26:47–02:28:10）
- 存储：`C:/Users/Oneday/AppData/Local/hoowhoami/EchoMusicNext/plugins/.data/
auto-team-vip/values.sqlite`（plugin_values 表；key：poolAuthDisabled /
  lastPeriodId / lastUid / lastCreatedTeam / settings）
- 停用标记 key 格式：`期次:uid` = `302:589524259`（302=第152期）
- 干净包：`artifacts/auto-team-vip-1.2.6.echomod`
  （sha256 d120db5bd81cea6f8a57746b05cb946a6f0faa7db78f92cd81b53c331543eec0，
  entry.mjs 20a725c9d89cfbfb42eef408a73553ad87d021291cd8bd489d15a962f2a0e230）；
  暂存副本 `C:/tmp-atv/auto-team-vip-1.2.6-fix2.echomod`
- 插桩版重建法：复制 `plugins/auto-team-vip` → `C:/tmp-atv/atv-diagN`，按上文清单加
  `console.warn('[atvN] …')`（注意：console.info 不落盘，console.warn 落为
  `[qml] WARN`），`npx echo-plugin build <目录> --out <输出目录>`，经应用
  「安装插件」选择器安装，两个授权框都选 Yes。音乐暂停时拦截器捕获不到新鉴权头，
  流程会 GATED-OUT（播一首歌即可恢复）。

### 顺带记录

- 插件管理「移除」→ 确认框出现时宿主即停用会话；取消后会用既有包重建会话，
  期间旧弹窗实例可能失效。
- QML 引擎对 esbuild 产物报 `usedbeforedeclared("step")` 警告（entry.mjs 顶部），
  无实际影响，暂不处理。

## 2026-11-03 创建队占用设备：DECIDE 规则修正（1.2.7）

- 用户实测（第152期/302，uid 2154330018）：创建队 1/3 **未满员**时队长申请加入他人
  队伍同样被 143005"每台设备只能加入一个队伍"拒绝。旧观察"未满员创建队仍可加入
  他人"不成立（可能酷狗已调整规则）。
- ④ DECIDE 由此改为：设备在任一队伍（加入的或创建的，无论满员）即终态，队长只等
  待队员经组队码加入；快照照常上报，不再为队长消耗租约（旧行为会领码→join→143005
  →device_already_bound 报错，浪费一个租约并吓到用户）。
- `device_already_bound`（143005 且查不到任何队伍）分支保留：覆盖设备绑定来源不可
  见的场景（如旧客户端残留绑定）。
- `deviceCreatedPeriods` 标记分支补充建队探测：直查仍取不到码时探测一次 create——
  若用户已在概念版APP解散队伍，借此自动恢复；仍被拒则维持 created_code_pending 轻提示。
- 自动模式随之改为 **joiner-first**：不再预建队（旧版 ② MYINFO 后无条件 create——
  若保留，所有设备都立刻成为队长终态，码池里只有 1/3 的队、无人租码加入，全局死锁）。
  新顺序：② MYINFO → ③ SNAPSHOT → ④ DECIDE（joined/created 即终态）→ ⑤ 租码 →
  join；仅当码池返回 pool_empty 时才转入建队（ensureTeamCreated），成队后补一次
  快照把新码注册入池，失败则报 create_team_failed 并武装空池退避（20/30/60min）。
  角色由此按池内供需自发分配：有队可加就加入（快满优先填满 3/3），池空才建队供码。
- 手动模式（自动开关关闭）保持"无条件自动建队"语义（用户 2026-11-03 要求），
  零码池交流不变；deviceCreatedPeriods 标记分支与探测恢复对手动模式照常生效。
- 队长（创建队）心跳仍走完整流程（state.joined 只覆盖加入侧）：DECIDE 直接终态，
  但完整流程顺带刷新成员人数，且 APP 解散队伍后可经 pool_empty 建队路径自愈。

## 2026-11-03 用户更正：资格问题与组队不可解散（1.2.7 内修正）

- 用户反馈两条关键事实：
  1. 本次的"无法加入其他队伍"（143005/device_already_bound）与稍早的"当前设备已经
     创建过队伍"（拒建）**都是因为该账号从没有组过队**——从未组过队的账号首次使用
     必须先在概念版APP中**手动组队一次**，之后 create/join 才正常。酷狗在两种场景
     给出的都是误导性文案（"设备"措辞），并非真实的设备绑定原因。
  2. **组队没有解散的方法，官方APP也不行**。期内一旦入队即为终态，只能等期次切换。
- 据此修正：
  - ④ DECIDE 撤回"任意创建队即终态"：恢复旧规则——已加入他人队伍、或创建队**满员**
    才是终态；未满员队长默认可租码加入他人。
  - 自适应兜底：队长 join 被拒且 myinfo 可见创建队（143005）时，落期次级
    `joinBlockedPeriods` 标记（仅内存，重启重新学习，每期至多浪费一个租约），
    本期退回等待态不再逐轮租码。若"创建队占用设备"实际不存在，该分支永不触发。
  - 移除 marker 分支的建队探测：组队无法解散，"已建队查不到码"只能是查询滞后或
    资格性拒建，再次 create 无意义；直查 miss 给 created_code_pending 轻提示。
  - 三条错误文案（created_team_unreadable / created_code_pending / device_already_bound
    两分支）统一补充"若本账号从未组过队，需先在APP中手动组队一次"的补救指引。
  - pool_empty 转建队路径无论成败都武装空池退避（等待中的队长经 snapshotOnly 分支
    继续按面板开/关 5/30min 刷新人数，不再每 10min 空转完整流程）。
- joiner-first（先租码后建队）不受影响保留：与资格问题无关，它解决的是角色分配
  效率（避免开局人人预建队互等），且在"队长可加入"与"队长被锁"两种世界里都能收敛。
- 用户进一步澄清（同日）：建队被拒（"当前设备已经创建过队伍"）的补救是**在概念版APP
  中打开一次组队页面**——打开组队页即自动建队；加入被 143005 拒（含面板手动加入）
  的补救是**在APP组队页手动加入一次其他人的队伍**。toast 一律只显示酷狗原始
  errorMsg（如"每台设备只能加入一个队伍~~"），完整补救指引显示在面板下方状态区。

## 2026-11-05 用户确认：建队与加入相互独立（1.2.7 注释修正）

用户确认每个账号"加入其他队伍"与"自身建队"是两个独立行为：创建队（哪怕无人加入）
不占用设备、不妨碍加入他人队伍。此前注释中"创建队占用设备 / 设备级单队约束 / 设备
绑定"的旧理论（源自 2026-11-03 对 143005 样本的误读）全部修正：

- joinBlockedPeriods 声明与 143005 两分支注释改为"账号从未组过队的资格问题"归因；
- ensureTeamCreated 已加入分支的跳过理由改为"目标已达成，无建队诉求"（非"建队必然
  被拒"）；
- joiner-first 注释统一为供需效率论证：预建队让开局人人 1/3 队，每个设备至多贡献一个
  外部成员身份，而每支待满队需要两个，约一半队伍永远停在 1/3；
- 测试注释同步修正（占用/绑定措辞 → 独立行为/资格问题/池空兜底）。

行为零改动：未满员队长默认照常租码；joinBlockedPeriods 仍只对真实 143005 落标记
（自适应防御，上限每期一个租约）。entry.mjs 与 1.2.7 产物随注释重建并重算
distribution 哈希。

## 2026-11-05 用户决策：移除 joiner-first，恢复前置建队（1.2.7 内修正）

用户指出：开闸突发场景下 joiner-first 实际失效——pool_empty 是滞后信号（队伍要等
"建队→重查→快照"走完才注册入池），并发开闸时所有设备都会在首轮看到 pool_empty 并
立即建队，结局退化为预建队（人人 1/3 队，外部成员总供给 N 不足以填满 2N 个空位，
约一半队伍滞留）。权衡后用户拍板：**没必要保留"池内有未满队伍就不建队"的条件逻辑，
直接自动建队放入码池**。

- 自动模式 ② MYINFO 后前置 ensureTeamCreated（与手动模式同路径），新码经 ③ 快照
  立即入池；建队失败不阻断本轮，仍可队员身份租码加入，下轮自动重试建队。
- pool_empty 分支退化为纯等待：武装空池退避 + "暂无可加入的队伍，可手动组队或耐心
  等待"提示，不再补建队/补快照。
- ensureTeamCreated 移除"已加入他人队伍则跳过建队"分支：建队与加入相互独立（旧插件
  同此语义），面板两维度都展示。
- 未满员队长照常租码加入他人、joinBlockedPeriods 自适应防御、deviceCreatedPeriods
  标记与期次裁剪均不变；DECIDE 终态规则不变。
- QML 开关副标题与空态文案、README 流程描述同步；相关测试重写（fresh-device /
  pool_empty / 手动已加入等 9 处 fixture 补前置建队路由）。

## 2026-11-05 代码审查结论（前置建队版）

全面复核前置建队改造后的插件（runner/pool/kugou/crypto/entry/QML/测试/文档）：

- 状态机装配正确：前置建队 → 快照入池 → DECIDE → 租码；pool_empty 纯等待；终态
  判定、标记裁剪、退避体系、手动模式零码池交流均与设计一致，61/61 测试通过。
- 修正 1（行为）：resetForAccountChange 现在同时清除 joinBlockedPeriods——143005
  是账号资格问题，新账号不应继承上一账号在本设备的退回状态；deviceCreatedPeriods
  维持设备维度（该设备名下确有队伍）跨账号保留。补充账号切换后的重租断言。
- 修正 2（格式）：manifest.json 的 contexts/tags 被 publish-manifest 展开成多行，
  收回单行；后续每次 publish-manifest 之后需再过一遍 prettier 收敛格式。
- 修正 3（注释）：entry.ts 头部"Vue 弹窗改为 QML 页面"更新为"共享弹层 + 页面回退"
  的现状描述。
- 记录暂不改的事项：1.2.7 tag（旧字节）与 main 1.2.7（新字节）并存，新模型发布时
  再决定是否升 1.2.8；pool_empty 提示会覆盖 create_team_failed（旧插件同语义）；
  关闭开关触发的 refresh 也会经手动模式建队（既有设计）。

## 2026-11-30 test 分支：前置建队版 + floating palette 合并（1.2.8）

`test` 上的 1.2.8（提交 b565448）只做了面板配色适配，其 `src/runner.ts` 仍是已废弃的
joiner-first（`pool_empty` 才补建队），也缺少账号切换清除 `joinBlockedPeriods` 的修正。
直接以该状态发布 1.2.8 等于回退 1.2.7 已上线的前置建队行为，故在 test 上重做合并：

- 源码回退到 tag `auto-team-vip-v1.2.7` 指向的提交 `90a4f13`（1.2.7 最终态）：
  `src/runner.ts`、`src/entry.ts`、`README.md`、`DEVNOTES.md`、`tests/auto-team-vip.test.mjs`
  与该提交逐字节相同；自动模式恢复 ② MYINFO 后前置建队 → ③ 快照入池 → 租码加入，
  `pool_empty` 仅武装空池退避并提示等待。
- 在此之上重新叠加 b565448 的 floating palette 适配：`TeamPanelBody.qml` 保留
  `required property ThemeColors colors` 与全部 `colors.*` 绑定，`PanelDialog.qml` 传
  `Theme.floating`、`TeamPanel.qml` 传 `Theme.colors`。QML 相对 90a4f13 的差异仅为配色
  绑定，无逻辑改动。
- 面板文案按前置建队语义收敛（原版 joiner-first 措辞已无意义）：「将自动建队并分享
  组队码，同时加入可用的队伍」「已开启：自动建队入池并展示队伍码，同时加入他人队伍」。
- 版本 1.2.7 → 1.2.8（entry.ts 的 `PLUGIN_VERSION` 与 manifest 同步）。1.2.8 从未发布
  过 Release（远端仅有 1.2.7 及更早），故同一版本号下重建产物不违反“已发布产物不可变”。
- 产物 `artifacts/auto-team-vip-1.2.8.echomod` 重建后为
  `628f246f9d98579e0474284ec5b57902b0c31b141ec090415da2312ceaa168f2`
  （合并前 b565448 记录的 `9619f2c0…` 作废）；已验证两次独立构建字节一致。
- 校验：插件测试 61/61；全量 564 通过 / 0 失败 / 2 跳过；tsc 无错误；prettier 合规。
  注：宿主 Qt 已升级到 6.12.1，qsb 路径为
  `EchoMusicNext/build/qt-official/6.12.1/msvc2022_64/bin/qsb.exe`（6.12.0 已移除）。

## 2026-12-03 「状态异常」状态行不即时显示：根因定位并修复（原「未解决」一节结案）

- 根因不在 QML，也不在 set-auto 的发布链路，而是 **`applyKnownPoolDisable` 的赋值语义撞上停用表异步回读**：
  - `applyKnownPoolDisable` 写的是 `state.poolDisabled = disabledPeriods.has(key)`——**集合里没有就等于"未停用"**，
    于是它不只是"补显示"，还会主动清除已有标记。
  - `resetForAccountChange` 在 `disabledPeriods.clear()` 之后用 `void loadDisabledPeriods()` 启动回读，
    **不等待**，同时把 `state.poolDisabled` 置 false 并 publish。
  - 因此"会话重建/切号 → 紧接着拨开关"这条时序里，回读还没落地，判定就把标记抹成 false，
    且此后没有任何路径重新补它（`loadDisabled`/`applyKnownPoolDisable` 只在一次性的 `settingsReady` 里跑）。
- 这同时解释当年两个未解释现象：
  1. **拨开关路径无效果而激活路径正常**——激活时 `auth=null`，uid/期次走 `knownUid/knownPeriodId` 且停用表已在
     `loadDisabled` 里 await 完成，判定命中；会话中途重读时集合为空，判定落空并清除。同一段代码，前置状态不同。
  2. **02:28 卸载确认→取消后会话重建后仍无状态行**——重建触发 `sessionInvalidated` → `resetForAccountChange`，
     标记被清、回读未被等待、`settingsReady` 不会再跑，所以既不显示也不会自行恢复。
- 修复（`src/runner.ts`）：
  - 新增 `disabledLoad` 追踪当前回读链；`loadDisabled` 赋值它，`resetForAccountChange` 也赋值它，
    并在回读完成后 `syncPoolDisableFlag()` + `publish()` 自动补回标记。
  - 判定体拆成同步的 `syncPoolDisableFlag()`；`applyKnownPoolDisable()` 改为 `async`，先 `await disabledLoad` 再判定。
  - `src/entry.ts` 两处调用点（`settingsReady` 与 `set-auto`）改为 `await`。
- 回归用例：`tests/auto-team-vip.test.mjs` 的 `applyKnownPoolDisable waits for a reload started by account reset`
  ——用一次性延迟的 `readValue('poolAuthDisabled')` 复现竞态，修复前该用例必红。
- 顺带的诊断与卫生改进（同属本轮，不改协议行为）：
  - `ctx.ui.setState` 不再下发 `lastError.detail`（QML 只用 `lastMessage` 与 `lastError` 布尔，剪贴板走
    `error-detail` 命令读插件内部状态）——少一份可被宿主侧 dump 的数据。
  - 三处 401 分支与 join 的 429 分支补 `buildPoolDiag(...)`；此前 join 路径的 401 完全无现场。
  - `normalizePoolResponse` 对**所有**失败响应提取 `cf-ray`/`cf-mitigated`，并识别 Tunnel 回源失败
    （HTTP 530 / `error code 10xx` / `Cloudflare Tunnel error`）——自托管走 cloudflared 后这是主要故障形态。
  - `buildPoolDiag` 增加 `poolImpl`（服务端 `X-Pool-Impl`），切流并行期可从用户反馈里分辨打的是 Worker 还是本版。
  - `buildErrorDetail` 出口按形状脱敏 `token=` 一类查询串参数（酷狗 h5 token 在 query 里，宿主错误文本可能带 URL）。
- 版本：本轮只改 `test` 分支源码，**版本号仍为 1.2.8**（未 bump、未重建发布产物）。若要把这些改动发出去，
  需要 1.2.8 → 1.2.9：`PLUGIN_VERSION` 常量与 `manifest.json` 同步、产物重建并核 sha256、按 AGENTS.md 走 Release 流程。

## 2026-12-03 版本 1.3.0（自托管切流）

- 码池计算迁到自托管服务（`contrib/team-pool-node`，1Panel/Armbian + Cloudflare Tunnel），
  插件 `POOL_URL` 改为 `https://echoteam.oneday.vip`；协议不变，CF 仍在链路上。
- 同批进入 1.3.0 的还有上一节的停用标记竞态修复与诊断/脱敏改进；上一节"版本仍为 1.2.8、
  需要 1.2.9"的悬置项以 1.3.0 收口（换域属于非兼容变更，故直接跳次版本号）。
- 三类同步落地：`src/entry.ts` 的 `PLUGIN_VERSION`、`manifest.json` 的 `version`、
  随源码提交的 `entry.mjs` 构建产物（三处由测试锁定一致）。
- 产物 `dist/auto-team-vip-1.3.0.echomod` 已构建并回填 manifest `distribution.sha256`；
  `manifest.distribution` 不进包内清单，发布时仍以 `publish-manifest` 生成的 Release URL/哈希为准。
- 切流提醒：升级用户的旧 token 由 Worker 库签发，新服务需在 `IDENTITY_CHECK=off` 窗口内重绑；
  窗口结束后两边都应恢复 `on`。
