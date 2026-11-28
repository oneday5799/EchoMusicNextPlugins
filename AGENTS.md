# AGENTS.md —— 插件开发与发布规范

面向 AI 代理与贡献者。本文件同时适用于 `local`（开发线）与 `main`（发布线/默认分支）。

## 分支模型

| 分支 | 角色 |
| --- | --- |
| `main`（默认） | 发布分支：基于上游最新基线 + **每个插件的每个发布版本一个自包含提交**（版本更新 = 新增提交，不重写历史）；安装源指向这里 |
| `local` | 插件活跃开发分支；新插件在此开发、测试、构建；定期 merge upstream |
| `upstream` | `hoowhoami/EchoMusicNextPlugins`（上游基线） |
| `feat/*` / `wip/*` | 实验分支，不合入 main |

## 发布模型（GitHub Releases）

**核心变化：`.echomod` 包不进 Git，改为 GitHub Releases 附件。**

- `plugins/<id>/` 在 main 上**只保留 `manifest.json` 与 `icon.svg`**；`src/`、`qml/`、`LICENSE`、
  `plugin.config.json`、`README.md` 等源码与配套文件仅存在于 local（构建包 `.echomod` 自含运行所需全部内容）。
- `manifest.json` 的 `distribution.artifact` 指向 HTTPS Release URL：
  `https://github.com/oneday5799/EchoMusicNextPlugins/releases/download/<id>-v<version>/<id>-<version>.echomod`
  （沿用上游 tag 命名 `<id>-v<version>`，附件名 `<id>-<version>.echomod`；历史版本包保留不删）。
- `distribution.sha256` 是包文件的 64 位小写哈希，必须与 Release 附件完全一致。
- `distribution` 字段**不进入包内 manifest**（避免哈希自引用），由 `publish-manifest` 自动剥离。
- `echo-plugins.json`（schema2）只收录稳定定位：`id`、`repo`（作者 GitHub）、可选 `path`/`ref`；
  省略 `repo` 表示同仓，安装时从作者默认分支取 manifest，再按 manifest 的 Release URL 下载包。

## 在 local 上开发插件

1. **先同步上游**：`git fetch upstream && git merge upstream/main`。
   冲突原则：`echo-plugins.json` / `echo-plugin.build.json` 取并集；README、docs、packages、tests
   等共享文件尽量不动。
2. 插件目录 `plugins/<id>/` 必备：`manifest.json`（id / version / entry）、`src/*.ts`、`qml/`、
   `icon.svg`、`LICENSE`、`plugin.config.json`。**源码 entry 与发布 entry 必须不同**，工具会拒绝覆盖作者入口。
3. 构建包（产物只放 `dist/`，不提交）：

   ```bash
   npx echo-plugin build plugins/<id> --out dist
   npx echo-plugin validate dist/<id>-<version>.echomod
   ```

4. 测试：`npm test`；新插件应配套 `tests/<id>.test.mjs`。

## 发布流程：local → GitHub Releases → main

1. 确认 local 已合并最新 `upstream/main`，插件版本冻结，`npm test` 全绿。
2. **先上传包到 Release**（包地址必须可下载后再提交 manifest）：

   ```bash
   # 用 gh CLI 创建 Release 并上传构建包（tag 命名 <id>-v<version>）
   gh release create "<id>-v<version>" "dist/<id>-<version>.echomod" \
     --repo oneday5799/EchoMusicNextPlugins --title "<id> <version>" --notes "<说明>"
   # 从实际包提取清单并生成含 Release URL 的发布 manifest
   npx echo-plugin publish-manifest dist/<id>-<version>.echomod \
     --artifact "https://github.com/oneday5799/EchoMusicNextPlugins/releases/download/<id>-v<version>/<id>-<version>.echomod" \
     --out plugins/<id>/manifest.json
   ```

   `publish-manifest` 从实际包提取清单、计算哈希，原子写入 manifest；`distribution` 不进包内清单。
3. **在 main 上创建单个自包含提交**（只检出新文件，不带源码，不带 artifacts）：

   ```bash
   git checkout main
   git checkout local -- plugins/<id>/manifest.json plugins/<id>/icon.svg
   # 仅首次收录的插件：在 echo-plugins.json 末尾追加登记（同提交）：
   # { "id": "<id>", "repo": "https://github.com/oneday5799/EchoMusicNextPlugins", "path": "plugins/<id>" }
   git commit -m "feat: add <id> plugin"
   ```

4. 一致性校验：Release URL 可下载；`sha256sum` 与 manifest `distribution.sha256` 一致。
5. `npm test` 全绿后推送；fast-forward 优先。
6. 推送后验收：

   ```bash
   curl -f https://raw.githubusercontent.com/oneday5799/EchoMusicNextPlugins/HEAD/plugins/<id>/manifest.json
   curl -fL https://github.com/oneday5799/EchoMusicNextPlugins/releases/download/<id>-v<version>/<id>-<version>.echomod
   # 均应返回 200；完整校验：npm run check:published（--scope third-party|official|all）
   ```

7. **插件版本更新 = 在 main 新增一个自包含提交**（不新增 `echo-plugins.json` 条目）：
   先上传新版本 Release，再检出新版 `manifest.json` / `icon.svg`，提交
   `feat: update <id> plugin to <version>`；**不重写该插件已有的提交**，保持线性历史。
   仅当修正已推送提交本身的错误（补登记、改错 URL/哈希）时才重写该提交及其后的插件提交，
   用 `--force-with-lease` 推送；重写前先建 `backup/*` 分支。

## 与上游同步

local 与 main 都用 `git merge upstream/main`；`echo-plugins.json` / `echo-plugin.build.json`
冲突按并集解决，其余以「不改共享文件」为原则。

## 环境备注

- `check:published` / `npm test` 需 `ECHO_QSB` 指向 Qt 6.12.1 的 `qsb.exe`（`setx ECHO_QSB "<路径>"` 持久化，重启终端生效）。
- 直连 GitHub 失败：git 加 `-c http.proxy=http://127.0.0.1:7890`；`schannel` 握手失败再加 `-c http.sslBackend=openssl`。
- Node 联网脚本设 `HTTPS_PROXY=http://127.0.0.1:7890`，Node ≥ 24 还需 `NODE_USE_ENV_PROXY=1`。
