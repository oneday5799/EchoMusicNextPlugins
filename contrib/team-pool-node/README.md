# team-pool-node（echo-team-pool 自托管版）

把码池从 Cloudflare Workers / Durable Objects 迁到常驻 Docker 服务（Armbian + 宿主 cloudflared）。
插件端不改：仍是 `https://echo-team-pool.oneday.vip` 与同一套 v2 快照/租约协议。

方案决策、切流 runbook 与风险清单见仓库内规划记录；本目录只放代码与契约测试。

## 当前状态

| 里程碑 | 内容                                                                | 状态                            |
| ------ | ------------------------------------------------------------------- | ------------------------------- |
| M1     | `schema.sql`、`db.mjs`、契约套件、Cloudflare 版参照运行时           | ✅ 契约套件在 oracle 上全绿     |
| M2     | 业务面重写：`ledger` / `views` / `admin` / `maintenance` / `router` | ✅ 同一套契约套件在本版全绿     |
| M3     | `server.mjs` 传输层 + `access`/`ip`/`config`/`log`（防线与装配）    | ✅ 全绿                         |
| M4     | `Dockerfile` / `compose.yaml` / `DEPLOY.md`（6787，loopback）       | ✅ 交付，镜像待在板子上构建验证 |
| 审查   | 双代理审查 + 覆盖率 + 差分模糊测试，修 13 处并补跨期次隔离套件      | ✅ 84 条全绿，行覆盖 95%        |

契约套件现为 **28 条 × 2 个适配器**（含 10 条跨期次隔离），加本版独有与传输层用例，
`node --test tests/team-pool-node.test.mjs` 共 **84** 条；全仓 `npm test` 同步收录。
部署、切流与回滚见 [DEPLOY.md](./DEPLOY.md)。

## 模块划分

```
server.mjs       node:http 传输层：流式 body 封顶、客户端 IP 解析、巡检与备份调度、优雅退出
service.mjs      组装根：store + audit + limiter + access + ledger + admin + maintenance + router
router.mjs       入口层：路由、版本门禁、4KB 上限、期次校验与登记、Admin 常时比较、CORS
access.mjs       本版防线：IP 令牌桶（替代 WAF 假设）+ 期次配额（替代 DO 天然隔离）
ip.mjs           IPv4/IPv6 规范化与 CIDR 匹配；cf-connecting-ip 仅在可信代理网段才被采信
config.mjs       环境变量装配与校验（默认 6787、IDENTITY_CHECK=on；可信网段见上节）
log.mjs          JSON 行结构化日志，零依赖
ledger.mjs       账本：身份签发与校验、队伍观测、租约分配与结果回报、状态自查
views.mjs        只读聚合：poolStats 与 summary（health / status 共用）
admin.mjs        运维端点：health / admin/data / admin/delete
maintenance.mjs  取代 DO alarm：巡检、终态租约清理、保留期清理、死期次回收、nextDue()
audit.mjs        审计：每期 500 条环形日志 + 小时桶
ratelimit.mjs    令牌桶（uid 桶守协议语义，IP 桶复用同一实现）
db.mjs           node:sqlite 封装：PRAGMA、tx()、写入计数、在线备份、幂等 close
schema.sql       单库多期次 DDL（幂等、追加式）
utils.mjs        输入净化（cleanStr / clampMemberCount / sanitizeMembers）、版本比较、错误表
constants.mjs    与 worker.js 逐项对齐的时间常量
```

行为对齐靠**同一套用例跑两个适配器**：`test/contract.mjs` 不含任何实现知识，
`test/reference.mjs` 与 `test/selfhost.mjs` 提供相同的 `post / advance / tick / writes` 接口。
本版独有的扩展（IP 限速、期次配额、`X-Pool-Impl`、`/internal/tick`、分块体硬封顶）
一律放在 `contract.mjs` 之外，由 `test/access.test.mjs` / `test/http.test.mjs` 约束。

## 运行

```bash
node --test contrib/team-pool-node/test/reference.test.mjs   # 只跑契约套件（oracle）
node --test tests/team-pool-node.test.mjs                    # 契约套件 + 存储层
```

无需 `npm install`：全部依赖是 Node 核心模块（`node:sqlite` / `node:test` / `node:module`）。

## 参照运行时（oracle）

`test/reference.mjs` 在 Node 里**原样加载** `contrib/team-pool-worker/worker.js`，只桥接它对
Cloudflare 的 6 处依赖（`cloudflare:workers` 导入经 resolve hook 指向替身，见
`test/cf-workers-hooks.mjs`；`ctx.storage.sql` → `node:sqlite` 内存库；`getAlarm/setAlarm` → 手动
`tick()`；`deleteAll` → 换库；`getByName` → 每 period 一实例；`blockConcurrencyWhile` → 直接执行）。

作用是把"重写不得改变行为"从散文变成可执行断言：**契约用例先在 CF 版上跑绿，M2 再用同一套
用例约束新版**。`test/contract.mjs` 因此只允许描述 CF 版真实行为，不得写入新版才有的扩展
（`X-Pool-Impl` 响应头、`/internal/tick`、IP 限速等，另见新版自身的测试）。

## 不变式 ↔ 用例映射

| 不变式                                                  | worker.js 出处                                 | 用例                           |
| ------------------------------------------------------- | ---------------------------------------------- | ------------------------------ |
| 名额 = 队员槽位 −(观测人数−1) − 在途；过期只看时间戳    | [:698-726](../../team-pool-worker/worker.js)   | 名额账本 / 满员终态 / 确认窗口 |
| 快照 joined 事实优先于在途租约                          | [:627-644](../../team-pool-worker/worker.js)   | 已加入优先                     |
| `exclude_codes` 能挣脱未回报的 pending                  | [:646-687](../../team-pool-worker/worker.js)   | exclude_codes                  |
| 失败纠偏：末位名额报 full 采信终态，否则 10min/24h 冷却 | [:809-840](../../team-pool-worker/worker.js)   | 三条「失败纠偏」               |
| `confirmed` 恒占且不被 prune 删除（防重复分配同一队）   | [:712-715](../../team-pool-worker/worker.js)   | confirmed 账目                 |
| 仅 snapshot 可签发 token；限速/鉴权顺序两端点刻意相反   | [:310-358](../../team-pool-worker/worker.js)   | 身份 / 限速                    |
| 观测无变化不写；冷却只认新证据                          | [:441-511](../../team-pool-worker/worker.js)   | 写放大与冷却                   |
| alarm 三层：懒清扫 / prune / 每日清理 + 空库重建        | [:1177-1236](../../team-pool-worker/worker.js) | alarm                          |
| `joined_checked` 缺失时绝不清空 `last_joined_code`      | [:534-536](../../team-pool-worker/worker.js)   | joined_checked                 |
| 错误体恒为 `{ok:false,error:"码",message}`；门禁顺序    | [:38](../../team-pool-worker/worker.js)        | 形状与门禁 / 运维端点          |
| `IDENTITY_CHECK=off` 重绑而不签发                       | [:304-350](../../team-pool-worker/worker.js)   | IDENTITY_CHECK=off             |
| 租约回报幂等、过期不复活                                | [:751-843](../../team-pool-worker/worker.js)   | 回报幂等                       |
| `/v2/status` 只返回请求者自己的数据                     | [:846-908](../../team-pool-worker/worker.js)   | status 自查                    |

## 与 CF 版的结构差异（有意为之）

| 项               | CF 版                             | 自托管版                                                                      | 原因                                                                               |
| ---------------- | --------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 期次隔离         | 每期一个 DO 实例                  | 单库 + 每表 `period_id` 前置列                                                | 备份是单文件；顺带消灭"换 period_id 即无限建实例"（worker.js:1324 承认的残留风险） |
| 期次登记         | DO 隐式                           | 新增 `periods` 表                                                             | 期次配额与死期次回收需要显式行                                                     |
| `rate_limit` 表  | 保留（已废弃）                    | 取消                                                                          | CF 版早已改内存桶，只剩 adminDelete 还在清它                                       |
| 清理触发         | `ctx.storage.setAlarm`            | 常驻调度器 + `meta` 持久化锚点 + `/internal/tick` 兜底                        | 常驻进程无"驱逐"概念                                                               |
| 空库重建         | `deleteAll()` + `_init()`         | 按 `period_id` 删行                                                           | 单库下"判空 deleteAll"不成立；死期次回收取代它                                     |
| 审计环形日志     | 每 DO 500 条                      | 每 `period_id` 500 条                                                         | 语义等价，作用域改为期次                                                           |
| Admin Token 比较 | `!==`                             | `crypto.timingSafeEqual`                                                      | CF 侧原本靠边缘；自托管需常时比较                                                  |
| IP 限速          | 依赖 Cloudflare WAF 60 次/分钟/IP | 应用层 IP 桶（来源 IP 取自 `cf-connecting-ip`，仅信任 `TRUSTED_PROXY_CIDRS`） | 容器里的 socket 对端见下节，不是简单的 loopback                                    |

## 容器里的 socket 对端是谁（决定 IP 限速是否真的生效）

`ports: "127.0.0.1:6787:6787"` 由 docker-proxy 转发，容器内看到的对端是 **bridge 网段地址，
而不是 127.0.0.1**。若 `TRUSTED_PROXY_CIDRS` 只写 loopback，`cf-connecting-ip` 会被判为不可信
并回退成 socket 对端 → 所有访客共用一个桶，60 次/分钟变成**全站** 60 次/分钟（自伤式限流）。
因此：

- `compose.yaml` 的默认值已包含 `172.16.0.0/12`；裸跑 `node server.mjs`（对端确实是 loopback）
  用 `config.mjs` 的默认值即可。
- 服务在"带 `cf-connecting-ip` 但对端不可信"时会 warn 一次，拓扑配错不至于静默。
- 上板后请用 `docker compose logs | grep cf-connecting-ip` 复核一次（见 DEPLOY.md §8）。

信任面权衡：放开 `172.16.0.0/12` 意味着板上其他容器可以伪造该头来洗掉自己的 IP 记账；
由于端口只绑宿主 loopback、外部无法直连容器，这个代价换掉"全站共用一个桶"是可接受的。
若要更严，可让 cloudflared 与 pool 同处一个自定义网络并用服务名访问，再把该网段单独列出。

## Node 侧的三个坑（已实测，写在这里免得重踩）

1. `node:sqlite` 的 `prepare()` 对多语句串**只编译第一条且不报错** → DDL 块必须走 `db.exec()`。
2. 没有 `reader` 属性，且对 SELECT 误调 `run()` 会静默返回 `changes=1` → 用 `stmt.columns()` 是否
   非空来分流（`db.mjs` 的 `isReader`）。
3. 参照运行时里执行 `alarm()` 必须先把受控时钟装上，否则保留期/冷却判定会拿真实墙上时间和
   假想数据比较，表现为"每日清理静默不跑"。
