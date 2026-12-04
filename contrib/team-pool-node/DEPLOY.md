# 部署与切流手册（echo-team-pool 自托管版）

目标机器：Armbian（arm64）+ 宿主已安装的 cloudflared。容器只跑应用，**不含** cloudflared。

> 本文件里的镜像构建与隧道步骤**尚未在真机验证**：开发机是 Windows 且没有 Docker，
> 代码层的等价性由 `test/contract.mjs` 双适配器证明，运行层请按 §8 清单在板子上过一遍。

## 1. 前置条件

- Docker（Armbian 仓库的 `docker.io` 或官方脚本装均可）+ `docker compose` v2。
- 已 `cloudflared tunnel login` 并有一条可用隧道（`cloudflared tunnel list`）。
- NTP 已同步（`timedatectl`）：租约 TTL、冷却与巡检锚点全依赖墙钟，**时间回跳会让过期租约短暂复活**。
- 决定数据落点：SD/eMMC 可用默认命名卷；在意磨损就 bind mount 到 USB SSD（见 compose.yaml 注释）。

## 2. 构建与启动

```bash
cd contrib/team-pool-node
cp .env.example .env && $EDITOR .env          # ADMIN_TOKEN 必须填，否则运维端点全关
docker compose build                          # 零依赖 → 构建不联网，ARM 上原生 build
docker compose up -d
docker compose ps                             # HEALTHY 才算起来
curl -s http://127.0.0.1:6787/                # {"name":"echo-team-pool","api":2,"ok":true}
```

裸跑（不起容器，调试用）：`ADMIN_TOKEN=… POOL_DATA_DIR=./data node server.mjs`，默认同样是 6787。

### 2.1 已落地形态（1Panel v2.5.1，Armbian arm64）

- 编排项目名 `team-pool`，工作目录 `/opt/1panel/docker/compose/team-pool`，
  由 1Panel 的「容器 → 编排」创建（`from=edit`），镜像 `team-pool-pool`，容器 `team-pool-node`。
- 部署文件是该目录下的 17 个 `*.mjs` + `schema.sql` + `Dockerfile` + `.dockerignore` +
  1Panel 生成的 `docker-compose.yml` / `.env`（`ADMIN_TOKEN` 在 `.env` 里，`openssl rand -hex 32` 生成）。
- 数据目录用 **bind mount** 落在 SSD：`/mnt/sda/www/team-pool-data:/data`（宿主属主 1000:1000，
  SQLite/WAL/备份都写这里）；镜像层与编排文件仍在 eMMC（只读为主）。原命名卷
  `team-pool_pool-data` 已确认删除。
- 改 `.env`（如切流时 `IDENTITY_CHECK=off`）后，在 1Panel 里对项目点一次「重建」，或调
  `POST /api/v2/containers/compose/operate {"name":"team-pool","operation":"up"}`。
- 验证过：容器 healthcheck 连续通过（探针会真读一次 SQLite），`/data/pool.sqlite` 随卷生成
  —— 即 **arm64 上 `node:sqlite` 可用**。
- 改代码后重建镜像：`POST /api/v2/containers/image/build`
  `{"from":"path","name":"team-pool-pool:latest","dockerfile":"<工作目录>/Dockerfile"}`
  （`dockerfile` 必须是**绝对路径**，框架按它的目录当构建上下文；`compose up` 不会自动重建已存在的镜像），
  然后对项目执行 `operation:"rebuild"`。

## 3. 接到 cloudflared

### 3.0 本机（1Panel）的实际形态：token 隧道 + 远端 ingress

Armbian 上的 cloudflared 是 1Panel 托管的编排项目（`/opt/1panel/apps/cloudflared/cloudflared`），
`command: tunnel --no-autoupdate run --token ${token}` —— **token 模式没有本地 `config.yml`**，
ingress 不在板上，而在 Cloudflare Zero Trust 后台（Networks → Tunnels → 该隧道 → Public Hostname）。

同时该容器跑在 `1panel-network` 桥接网里，**够不到宿主 `127.0.0.1:6787`**（loopback 只收本机回环）。
因此 pool 服务已额外接入 `1panel-network`（compose 里 `networks: [default, 1panel-network]`），
ingress 的 service 应填**容器服务名**而不是宿主回环：

```
Public Hostname: echo-team-pool.oneday.vip
Service:         http://team-pool-node:6787
```

服务仍保留 `127.0.0.1:6787:6787` 端口映射，仅供板上本机调试。这条拓扑也顺带满足
`TRUSTED_PROXY_CIDRS` 的信任面（cloudflared 进容器时对端是 `172.16.0.0/12`）。

### 3.1 宿主直接用 config.yml 管理隧道时

宿主机 `/etc/cloudflared/config.yml` 增加一条 ingress：

```yaml
ingress:
  - hostname: echo-team-pool.oneday.vip
    service: http://127.0.0.1:6787
  - service: http_status:404
```

```bash
sudo cloudflared tunnel route dns <tunnel-name> echo-team-pool.oneday.vip
sudo systemctl restart cloudflared
```

**这一步单独做完不会生效**：该域名当前是 Workers 的 _custom domain_ 绑定，
自定义路由优先级高于隧道的 CNAME。必须在 Cloudflare 后台
Workers & Pages → Settings → Domains & Routes 里把 `echo-team-pool.oneday.vip` 那条绑定删掉，
请求才会走到隧道。保留 Worker 的**部署**本身（只是不接域名），这就是回滚的落点。

另需注意：删掉绑定后**不要再对 CF 版跑 `wrangler deploy`**——`wrangler.toml` 的 `routes`
会把域名静默抢回去。切流稳定后建议注释掉那几行并在文件头写明原因。

## 4. 切流窗口（身份连续性）

新库是空的，而 `users.token` 按期次只签发一次、期内永不重签，且 `/v2/admin/data` 不导出 token。
直接切 DNS 会让所有老客户端快照 401，插件随即落"本期码池停用"标记（下期才自愈）。
所以切流要配一个 rebind 窗口：

```bash
# 1) 切流前把 .env 改成 off 并重建（off 下 snapshot 会把 token 重绑给来者）
sed -i 's/^IDENTITY_CHECK=.*/IDENTITY_CHECK=off/' .env && docker compose up -d

# 2) 解绑 Workers custom domain（§3），重启 cloudflared

# 3) 确认生效的是本版服务，且处于恢复模式
curl -s -X POST https://echo-team-pool.oneday.vip/v2/health \
  -H 'Content-Type: application/json' -H 'X-Plugin-Version: 1.2.8' \
  -H "X-Admin-Token: $ADMIN_TOKEN" -d '{"period_id":"<当期期次ID>"}' | jq '.identity_check'
# 期望 "off"
```

等一个心跳周期（插件未入队时每 10 分钟走完整流程，`IDENTITY_CHECK=off` 的重绑就发生在这一步的
snapshot 里）。判据：`/v2/health` 的 `users.total` 爬回基线、`events_24h.auth_fail` 回落。

```bash
# 4) 改回 on 并重建，再查一次确认
sed -i 's/^IDENTITY_CHECK=.*/IDENTITY_CHECK=on/' .env && docker compose up -d
```

已经带了正确 token 的客户端不受影响；本期已入队的用户也不会被重复分配——
插件在 ④ DECIDE 就 return（`runner.ts:1003`），空 `last_joined_code` 换不来一次多余的 join。

## 5. 回滚

改回 Workers 绑定即可，秒级生效，插件与安装源都不动：Cloudflare 后台把
`echo-team-pool.oneday.vip` 重新绑到 Worker（或恢复那条 custom route），必要时停掉本容器。
CF 侧数据仍在原 DO 里，只是切流期间不再更新。

## 6. 备份与恢复

- 备份由服务自己在巡检后触发（`node:sqlite` 在线备份，不阻塞写入），落在 `POOL_BACKUP_DIR`，
  保留 `BACKUP_KEEP` 份。手动补一次：`curl -s -X POST http://127.0.0.1:6787/internal/tick -H "X-Admin-Token: $ADMIN_TOKEN" -H 'X-Plugin-Version: 1.2.8' -d '{}'`
  （巡检是全局的，不需要 `period_id`；返回本轮结果与 `next_due_iso`）。
- 恢复：`docker compose stop` → 把某个备份文件覆盖到卷里的 `pool.sqlite`（**只覆盖单文件**，
  并删掉同目录的 `pool.sqlite-wal/-shm`，否则旧 WAL 会盖回新数据）→ `docker compose up -d`。
- 数据本身是可重建的：酷狗才是队伍权威，快照会在几分钟内重建成员观测。真正不可丢的只有
  `users.token` 绑定与 `leases` 账目——所以恢复点旧了最坏等价于"再走一次 §4 的 rebind 窗口"。

## 7. 日常运维

- 看板：直接用 `contrib/team-pool-worker/admin.html`（基址填 `https://echoteam.oneday.vip`，
  配置只存本地 localStorage）。它调 `/v2/health`、`/v2/admin/data`、`/v2/admin/delete`，本版全部保留。
  另：`GET /admin` 会固定 302 到托管看板 `https://team-manage.oneday.vip/`（目标写死，不接受参数）。
- 解除某账号的 token 绑定：看板「删除用户」或 `admin/delete` 的 `delete_user`（需 `confirm:true`）。
- 观察：`docker compose logs --since 1h | jq -s 'group_by(.msg) | map({msg: .[0].msg, n: length})'`。
  关注 `maintenance`（巡检是否在跑）、`backup written`、`request failed`。
- 调参：IP 限速 `IP_LIMIT_PER_MINUTE`、期次配额 `MAX_ACTIVE_PERIODS`、可信网段 `TRUSTED_PROXY_CIDRS`
  都在 `.env`，改完 `docker compose up -d` 重建生效。

## 8. 真机待验证清单

| 项                                                         | 为什么本地证明不了                        | 怎么验                                                                                                                                                                                                                             |
| ---------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node:sqlite` 在 arm64 镜像可用                            | 本机无 Docker，仅在 x64 Node 24 实测过    | `docker run --rm team-pool-node:local node -e "require('node:sqlite');console.log('ok')"`                                                                                                                                          |
| SD/eMMC 写放大                                             | 依赖真实卡与真实流量                      | 跑 24h 后看 `iostat -x 1`、`du -h /data`（`-wal` 应在每次 prune/daily 后被收敛）                                                                                                                                                   |
| cloudflared 版本是否支持 `originRequest.additionalHeaders` | 取决于板子上的版本                        | `cloudflared --version` 后试配一条自定义头，服务侧可再加一道密钥校验                                                                                                                                                               |
| CF 对该隧道主机名的 Security Level / Bot Fight Mode        | 属账号级设置                              | 面板打开插件点「刷新」，若日志出现 `pool_cf_challenge` 就是把质询打到了无 JS 的客户端上，需为该主机名加 WAF 跳过规则                                                                                                               |
| **容器里的 socket 对端**                                   | 本机无 Docker，测不到 docker-proxy 的 NAT | `docker compose logs pool \| grep -i "cf-connecting-ip"`：出现该 warn 说明 `TRUSTED_PROXY_CIDRS` 没覆盖 bridge 网段，此时每 IP 限速会把所有访客挤进同一个桶（全站 60 次/分钟）。compose 默认已含 `172.16.0.0/12`，仍要核对实际网段 |
| 断电后 WAL 恢复                                            | 需要真断电                                | 拔电重启 → `docker compose up -d` → `/v2/health` 计数应与断电前一致                                                                                                                                                                |

## 9. 故障速查

| 现象                                 | 含义                                                     | 处置                                                                    |
| ------------------------------------ | -------------------------------------------------------- | ----------------------------------------------------------------------- |
| 面板"身份校验失败，本期码池功能停用" | token 与库内绑定不符（正常期内不该出现；切流或换库后会） | 走一次 §4 的 off 窗口，或看板删该用户                                   |
| 面板"码池暂时不可用" + `pool_down`   | 5xx / 网络 / 期次配额 503                                | 看容器日志；若是 `period_quota`，调大 `MAX_ACTIVE_PERIODS` 或查异常期次 |
| 面板"请求过于频繁"                   | 命中 uid 或 IP 令牌桶（429）                             | 正常退避 60s；持续出现说明有异常客户端，查 `admin/data` 的 users        |
| `X-Pool-Impl` 缺失                   | 请求没走到本版（DNS/路由仍指向 Worker）                  | 检查 §3 的 custom domain 是否还绑着                                     |
| `/v2/health` 返回 404                | `ADMIN_TOKEN` 未配或密钥不符（设计如此，不暴露存在性）   | 核对 `.env` 与看板里的 token                                            |
