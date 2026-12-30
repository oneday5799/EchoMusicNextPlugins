# AGENTS.md —— 插件开发与发布规范

面向 AI 代理与贡献者。本文件同时适用于 `test`（开发线）与 `main`（发布线/默认分支）。

## 仓库构成

本仓库是 `hoowhoami/EchoMusicNextPlugins` 的 fork，内容分三类，改动规则不同：

| 类别         | 内容                                                                                          | 规则                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 上游共享文件 | `packages/`、`scripts/`、`tools/`、`.github/`、上游 `docs/` 与 `tests/`、README、各配置文件   | 与 `upstream/main` 保持一致，只允许「fork 对共享文件的增量」所列改动                          |
| 上游官方插件 | `dynamic-themes`、`folia-lyrics-skin`、`liquid-glass`、`spectrum-visualizer`、`webdav-backup` | 源码与 manifest 跟随上游；列在 `echo-plugin.build.json`，由上游 CI 发布，本仓库不构建、不发布 |
| 自研内容     | 自研插件、配套测试与 `tests/helpers/`、`contrib/`、`docs/host-*.md`、`AGENTS.md`              | 只存在于 test（main 上自研插件只留 `manifest.json` 与 `icon.svg`）                            |

`test` = `upstream/main` + 自研内容 + 有限的共享文件增量。**禁止用本地旧目录整体覆盖共享文件**：
2026-11-28 的 `7fbfd3b` 曾把旧版工具链、文档和测试带回 test；2026-12-12 已从 `upstream/main`（`a0a0004`）
重建，旧分支留在 `backup/test-before-rebuild-20261212`。

## 分支模型

| 分支               | 角色                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------- |
| `main`（默认）     | 发布分支：上游最新基线 + **每个自研插件的每个发布版本一个自包含提交**（新增提交，不重写历史）；安装源指向这里 |
| `test`             | 自研插件活跃开发分支，形态见「仓库构成」；定期 merge upstream                                                 |
| `upstream`         | `hoowhoami/EchoMusicNextPlugins`（上游基线）                                                                  |
| `feat/*` / `wip/*` | 实验分支，不合入 main                                                                                         |
| `backup/*`         | 重写或重建分支前的只读备份                                                                                    |

## 发布模型（GitHub Releases）

**核心规则：`.echomod` 包不进 Git，任何分支都不例外。** 仓库里没有 `artifacts/`，
`git ls-files -- '*.echomod' artifacts` 必须为空；构建产物只写到被忽略的 `dist/`。

- `plugins/<id>/` 在 main 上**只保留 `manifest.json` 与 `icon.svg`**；`src/`、`qml/`、`LICENSE`、
  `plugin.config.json`、`README.md` 等源码与配套文件仅存在于 test（构建包 `.echomod` 自含运行所需全部内容）。
- `manifest.json` 的 `distribution.artifact` 指向 HTTPS Release URL：
  `https://github.com/oneday5799/EchoMusicNextPlugins/releases/download/<id>-v<version>/<id>-<version>.echomod`
  （沿用上游 tag 命名 `<id>-v<version>`，附件名 `<id>-<version>.echomod`；历史版本包保留不删）。
- `distribution.sha256` 是包文件的 64 位小写哈希，必须与 Release 附件完全一致。
- `distribution` 字段**不进入包内 manifest**（避免哈希自引用），由 `publish-manifest` 自动剥离。
- test 上的自研 manifest：已发布版本带 `distribution`；开发中的未发布版本不写该字段，发布时由
  `publish-manifest` 补上。不要给未发布的版本填 Release URL。
- 源码目录根部已跟踪的 `plugins/<id>/entry.mjs`（apple-music-style、auto-team-vip、cloud-priority、
  custom-icon）是测试读取的入口包副本，不是安装包；apple-music-style 与 auto-team-vip 的被测试断言，不能删。
- `echo-plugins.json`（schema2）只收录稳定定位：`id`、`repo`（作者 GitHub）、可选 `path`/`ref`；
  省略 `repo` 表示同仓，安装时从作者默认分支取 manifest，再按 manifest 的 Release URL 下载包。
  自研插件以 `"repo": "https://github.com/oneday5799/EchoMusicNextPlugins"` 登记，**不进
  `echo-plugin.build.json`**（那是上游 5 个插件的构建清单，`tests/publications.test.mjs`、`prepare:source`、
  `publish:ci` 只认它）；test 与 main 的登记保持一致。

## 在 test 上开发插件

1. **先同步上游**：`git fetch upstream && git merge upstream/main`，冲突按「与上游同步」处理。
2. 插件目录 `plugins/<id>/` 必备：`manifest.json`（id / version / entry）、`src/*.ts`、`qml/`、
   `icon.svg`、`LICENSE`、`plugin.config.json`。**源码 entry 与发布 entry 必须不同**，工具会拒绝覆盖作者入口。
3. 构建包（产物只放 `dist/`，不提交）。需要压缩入口时在命令前加 `ECHO_MINIFY=1`；它会改变产物字节，
   务必在 `publish-manifest` 之前定好：

   ```bash
   npx echo-plugin build plugins/<id> --out dist
   npx echo-plugin validate dist/<id>-<version>.echomod
   ```

4. 测试：`npm test`（`test` 脚本已通过 `tests/helpers/register-echo-sdk.mjs` 把 `echo:plugin-sdk` 指到本地
   测试桩）；新插件应配套 `tests/<id>.test.mjs`。提交前 `npm run check` 与 `npm test` 全绿。
   `check` 里的 `tests/helpers/qml-lint.mjs` 是 QML 属性门：只拦 `Could not find property` 与语法错误
   （宿主对前者直接判加载失败，日志里是 `Type X unavailable` 的嵌套链，且含 file URL 的行会被脱敏；
   tsc / prettier / npm test 全抓不到），范围限自研插件——上游官方插件里 qmllint 会对宿主未声明的
   复合类型误报。它需要 `qmllint`（PATH / `QT_ROOT_DIR` / `qtpaths` / 指向 Qt bin 的 `ECHO_QSB`），
   找不到即 exit 1，不会静默放行。

## 发布流程：test → GitHub Releases → main

1. 确认 test 已合并最新 `upstream/main`，插件版本冻结，`npm run check` 与 `npm test` 全绿。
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
   写完后在 test 上提交这份 manifest，下一步要从 test 分支检出它。

3. **在 main 上创建单个自包含提交**（只检出新文件，不带源码，不带 artifacts）：

   ```bash
   git checkout main
   git checkout test -- plugins/<id>/manifest.json plugins/<id>/icon.svg
   # 仅首次收录的插件：在 echo-plugins.json 末尾追加登记（同提交）：
   # { "id": "<id>", "repo": "https://github.com/oneday5799/EchoMusicNextPlugins", "path": "plugins/<id>" }
   git commit -m "feat: add <id> plugin"
   ```

   首次收录的登记也要同步补进 test 的 `echo-plugins.json`。

4. 一致性校验：Release URL 可下载；`sha256sum` 与 manifest `distribution.sha256` 一致。
5. `npm test` 全绿后推送；fast-forward 优先。
6. 推送后验收：

   ```bash
   curl -f https://raw.githubusercontent.com/oneday5799/EchoMusicNextPlugins/HEAD/plugins/<id>/manifest.json
   curl -fL https://github.com/oneday5799/EchoMusicNextPlugins/releases/download/<id>-v<version>/<id>-<version>.echomod
   # 均应返回 200；完整校验：npm run check:published（--scope third-party|official|all）
   ```

   自研插件属于第三方范围，日常用 `--scope third-party`；`official` 校验的是上游 5 个插件。

7. **插件版本更新 = 在 main 新增一个自包含提交**（不新增 `echo-plugins.json` 条目）：
   先上传新版本 Release，再检出新版 `manifest.json` / `icon.svg`，提交
   `feat: update <id> plugin to <version>`；**不重写该插件已有的提交**，保持线性历史。
   仅当修正已推送提交本身的错误（补登记、改错 URL/哈希）时才重写该提交及其后的插件提交，
   用 `--force-with-lease` 推送；重写前先建 `backup/*` 分支。

## fork 对共享文件的增量

除下表外，共享文件不得偏离 `upstream/main`；合并上游后逐项确认这些增量仍在。

| 文件                                           | 增量                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                                 | `test` 脚本预加载 `tests/helpers/register-echo-sdk.mjs`；`check` 链加入 `node tests/helpers/qml-lint.mjs`；`scripts` 新增 `build:pitch-shift`                                               |
| `tsconfig.json`、`packages/tools/packages.mjs` | `allowImportingTsExtensions: true`，允许源码用 `.ts` 后缀做相对导入                                                                                                                         |
| `packages/tools/packages.mjs`                  | `ECHO_MINIFY=1` 压缩入口模块                                                                                                                                                                |
| `packages/tools/README.md`                     | `ECHO_MINIFY` 说明段                                                                                                                                                                        |
| `packages/sdk/index.d.ts`                      | Kugou 会员 DTO 的额外字段（`membership_grade`、`membership_score`、`annual_type_code`、`paid`、`paid_code`、`daily_quota`、`listening_speed` 等）                                           |
| `tests/tooling.test.mjs`                       | `ECHO_MINIFY` 用例；类字段与对象展开两条 `Unexpected token` 断言                                                                                                                            |
| `echo-plugins.json`、`README.md`               | 自研插件的登记与链接                                                                                                                                                                        |
| `.gitignore`                                   | 不再忽略 `AGENTS.md`；新增忽略 `contrib/team-pool-worker/.wrangler/`、`contrib/team-pool-node/data/`、`plugins/pitch-shift/engine/target`、`build/pitch-shift/`、`.zcode/`、`.superpowers/` |
| `.github/workflows/pitch-shift.yml`            | 自研新增：pitch-shift 六平台构建与 draft Release 工作流（tag `pitch-shift-v*` 触发，另支持手动补跑）                                                                                        |
| `scripts/build-pitch-shift.mjs`                | 自研新增：pitch-shift 分平台打包脚本（暂存覆写 manifest/engine-meta 后 `echo-plugin build`）                                                                                                |

## 与上游同步

test 与 main 都用 `git merge upstream/main`；`echo-plugins.json` / `echo-plugin.build.json`
冲突按并集解决，其余以「不改共享文件」为原则：共享文件取上游版本，再按上表重新应用增量；
自研内容（插件目录、自研测试、`tests/helpers/`、`contrib/`）一律保留本地版本。

## 环境备注

- `check:published` / `npm test` 需 `ECHO_QSB` 指向 Qt 6.12.1 的 `qsb.exe`（`setx ECHO_QSB "<路径>"` 持久化，重启终端生效）。
- 自研 QML 测试（`tests/miaomiao-tools-qml.test.mjs`、`tests/music-share-plus-qml.test.mjs`）的 **qmllint 棘轮**要宿主类型声明目录：`ECHO_HOST_QML`（或等价的 `ECHO_QML_IMPORT_PATH`，先命中者胜）指向 `<宿主 build>/release/qml`；两个都没设时依次回退仓库同级的 `../EchoMusicNext/build/release/qml` 与 `D:/Code/EchoMusicNext/build/release/qml`。**变量设了但目录不存在不会回退**，直接视为找不到 —— 该用例 `skip`，不判失败。
- 同两个文件里的 **qmltestrunner 闸**不读宿主声明目录（自带 `EchoMusic/Theme` 桩模块），它要的是与解析出的 `qmllint` **同目录**的 `qmltestrunner.exe`；工具落点由 `ECHO_QMLLINT` → `ECHO_QT_DIR/bin` → `ECHO_QSB` 同目录 → 常见 Qt 安装位置 → PATH 依次决定，缺了同样 `skip`。
- 直连 GitHub 失败：git 加 `-c http.proxy=http://127.0.0.1:7890`；`schannel` 握手失败再加 `-c http.sslBackend=openssl`。
- Node 联网脚本设 `HTTPS_PROXY=http://127.0.0.1:7890`，Node ≥ 24 还需 `NODE_USE_ENV_PROXY=1`。
