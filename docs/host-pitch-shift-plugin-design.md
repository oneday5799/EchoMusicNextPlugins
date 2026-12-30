# 「简易升降调」插件化设计（pitch-shift）

日期：2026-12-29。状态：已确认；2026-12-30 修订——去掉独立页面，改为激活即自动安装（见「运行时流程」）。

## 背景与目标

`plugins/pitch-shift/engine`（原 `contrib/` 下的引擎目录）已交付可用的变调 DSP Provider（ABI v2，需手动导入 DLL）。
上游已具备两块新能力，使「插件携带引擎 + 宿主按平台自动分发安装」成为正路：

- `fe2ae90`（宿主 0.1.18）：`ctx.audio.installDspEngine(path, sha256)` 安装随包音效引擎，
  capability `dspInstall`、feature `audio.dsp.install`；插件激活时自动发起一次性授权
  （宿主弹确认窗），宿主核对摘要→复制→加载验 ABI→入引擎目录。**不支持静默安装。**
- `7241cc6`：同一 id/version 在 Release 下分平台附件 `<id>-<version>-<os>-<arch>.echomod`，
  作者清单 `distribution.targets` 按目标存 artifact+sha256，宿主按自身架构自动选包；
  包内 `requires.platforms` 只列自身目标。

目标：把引擎做成自研插件「简易升降调音效引擎」（id `pitch-shift`），GitHub Actions 六平台矩阵自动编译，
产出六个分平台 `.echomod` 并自动建 **draft** Release；上架（publish-manifest + 双分支提交）保持人工。

非目标：不做插件内变调滑杆（引擎装好后一切走宿主音效页）；不做独立插件页面与跳转音效设置页的按钮；
不做 CI 全自动推 main；不做 macOS/iOS 之外新平台。

## 目录结构

引擎源码整体迁入插件目录（先例：`plugins/xiaomi-cast/helper/`）：

```
plugins/pitch-shift/
├── manifest.json          插件清单（作者侧，含 distribution 前的形态）
├── plugin.config.json     { "entry": "src/entry.ts", "assets": ["icon.svg", "LICENSE", "NOTICE", "LICENSES", "engines"] }
├── icon.svg               新绘（升降调主题）
├── LICENSE                MIT，同仓库根
├── NOTICE                 MIT + LGPL-2.1（soundtouch-rs / Signalsmith Stretch）组合声明
├── src/
│   ├── entry.ts           装配：激活即检 + 自动安装流程（无独立页面）
│   ├── engine-meta.ts     开发默认元数据（占位 sha256；CI/构建脚本在暂存副本里覆写）
│   └── (按需拆分)
└── engine/                原 contrib 引擎目录全量迁入（git mv 保留历史）
    ├── Cargo.toml / Cargo.lock
    ├── src/ tests/ vendor/soundtouch-rs/
    └── (构建产物落 build/pitch-shift/，被 .gitignore 忽略)
```

配套改动：

- `.gitignore`：引擎 `target` 忽略行改指 `plugins/pitch-shift/engine/target`，并新增 `build/pitch-shift/`。
- `docs/host-pitch-shift-research.md`：保留，加一行指向本设计的迁移说明。
- `README.md` 自研插件列表追加「简易升降调」。
- `AGENTS.md` 增量表：`.gitignore` 行同步改路径；新增两行——
  `.github/workflows/pitch-shift.yml`（自研六平台构建工作流）与本 docs 行的说明并入
  `docs/host-*.md` 既有行；「fork 对共享文件的增量」表相应更新。
- `echo-plugins.json`：首次上架时在 test 与 main 各追加
  `{ "id": "pitch-shift", "repo": "https://github.com/oneday5799/EchoMusicNextPlugins", "path": "plugins/pitch-shift" }`。

## 插件清单（manifest.json 草案）

```json
{
  "format": "echomod",
  "schemaVersion": 1,
  "id": "pitch-shift",
  "name": "简易升降调音效引擎",
  "version": "1.0.0",
  "description": "一个简易的升降调音效引擎，可以按半音对音乐进行升降调。安装插件并授权后到右下角「音效-音效引擎」启用引擎即可。",
  "author": "Oneday5799",
  "license": "MIT",
  "icon": "icon.svg",
  "kind": "qml-js",
  "entry": "entry.mjs",
  "requires": {
    "hostVersion": ">=0.1.18",
    "sdkVersion": ">=1.0.0 <2.0.0",
    "platforms": [
      "windows-x64",
      "windows-arm64",
      "macos-x64",
      "macos-arm64",
      "linux-x64",
      "linux-arm64"
    ],
    "features": [
      "lifecycle",
      "operations",
      "storage",
      "storage.removeOnUninstall",
      "manifest.platforms",
      "audio.dsp.install",
      "audio.dsp.removeOnUninstall",
      "ui.toast"
    ]
  },
  "capabilities": ["dspInstall"],
  "contexts": ["main"],
  "tags": ["音效", "变调", "DSP"]
}
```

要点：

- `capabilities.dspInstall` 是运行时硬门控（宿主按 capabilities 拦 API）；
  `audio.dsp.install` feature 供安装期校验与权限展示。
- 运行时不写 `distribution`；上架时由 `publish-manifest` 生成含 `targets` 的发布字段。
- 分平台包由构建脚本把 `requires.platforms` 覆写为单目标（照抄 build-xiaomi-cast 的 stage 改写逻辑）。
- 引擎 DLL 内的 provider manifest（`src/manifest.rs` 的 MANIFEST_JSON）`displayName` 同为
  「简易升降调」；引擎版本取自 `engine/Cargo.toml` 的 `version`（`CARGO_PKG_VERSION`，经 ABI
  `provider_version` 上报），发布时与插件 `manifest.json` 的 `version` 同步 bump。

## 构建脚本 scripts/build-pitch-shift.mjs

仿 `scripts/build-xiaomi-cast.mjs`，差异只在引擎库与元数据注入：

1. `cargo build --release --locked --manifest-path plugins/pitch-shift/engine/Cargo.toml
--target-dir build/pitch-shift`。
2. 从产物库文件解析目标三元组（复用 `packages/tools/platform-helpers.mjs` 的魔数判读；
   扩展或新写 `libraryTarget()` 识别 `.dll/.dylib/.so` + arch），断言与当前 runner 一致。
3. 暂存 `build/pitch-shift/local-package/`：拷 `src icon.svg LICENSE LICENSES NOTICE manifest.json
plugin.config.json`；`engines/<按 OS 前缀的库名>` 拷入库文件（macOS/Linux 产物带 `lib` 前缀）。
4. **覆写暂存副本** `src/engine-meta.ts`：
   `export const ENGINE_META = { file: "engines/…", sha256: "<实际摘要>", target: "<目标>", engineVersion: "<CARGO_PKG_VERSION>" }`。
   源树里该文件只存占位值（`sha256: "0".repeat(64)`），保证本地编译与单测可跑；
   占位包若真被安装，宿主摘要核对必失败，不会静默装错库。
5. 暂存 `manifest.json`：删 `distribution`、`requires.platforms = [target]`。
6. `echo-plugin build <stage> --out dist` → `dist/pitch-shift-<version>-<target>.echomod`
   （命名由工具产出为准）。
7. `npm run build:pitch-shift` 本机只出当前平台测试包；六平台全量只在 CI。

## CI 工作流 .github/workflows/pitch-shift.yml

触发：`push: tags: pitch-shift-v*` + `workflow_dispatch`（手动补跑，input 指定 tag）。

```
jobs:
  build:            # 六 runner 矩阵：windows-2022 / windows-11-arm / macos-26 / macos-26-intel
                    #           / ubuntu-22.04 / ubuntu-24.04-arm
    steps:
      - checkout（tag 触发时检出 tag）
      - setup-node 24 + npm ci --ignore-scripts
      - rustup stable（windows-11-arm 用 stable-aarch64-pc-windows-msvc，同 xiaomi-cast.yml）
      - node --test tests/pitch-shift.test.mjs
      - cargo test --release --locked --manifest-path plugins/pitch-shift/engine/Cargo.toml
                  --target-dir build/pitch-shift
      - npm run build:pitch-shift
      - upload-artifact: dist/pitch-shift-*.echomod
  release:
    needs: build
    runs-on: ubuntu-22.04
    permissions: { contents: write }
    steps:
      - download artifact（六个包）
      - gh release create <tag> <六个包> --draft --title "pitch-shift <version>" --notes <tag 说明>
```

约束与决策：

- Release 建为 **draft**：人工核对附件后再 Publish，衔接「人工上架」边界。
- 矩阵 `fail-fast: false`；六个附件齐全才允许建 draft release（聚合 job 数文件）。
- 版本一致性：tag `pitch-shift-vX.Y.Z` 与 `manifest.json`、`plugin.config.json` 无关字段由
  release job 断言（读清单比对 tag）。
- LGPL 义务：静态链接需在发布版本提供对应源码；本仓库公开 + 每版 tag 即满足，NOTICE 随包。

## 运行时流程（entry.ts，无独立页面）

2026-12-30 修订：去掉 QML 页面、侧栏条目与命令，安装改由激活自动触发。

- `activate`：**同步返回**，后台跑 `ensureEngine`——宿主对生命周期 promise 只给 5 秒
  （`PluginRuntimeActivation.cpp:20-34`），等授权弹窗必超时判 Failed，故安装绝不挂在 activate 上。
- `ensureEngine`：
  1. `ctx.io.readValue('installedEngineVersion')` 命中随包 `engineVersion` → 静默跳过（不再弹授权）；
  2. 否则 `installDspEngine(ENGINE_META.file, ENGINE_META.sha256)` → 宿主弹授权 → `awaitOperation`：
     - 成功：写 KV 记录版本，toast「引擎已安装：<name> <version>。到右下角「音效-音效引擎」启用引擎即可使用」；
     - `PermissionDenied`（含关窗取消形拒绝，先例 echo-remote-win 的取消码不保证）：
       warning toast「未获授权…重新启用插件或重启宿主后会再次询问」，不写 KV；
     - `Busy` / `InstallFailed`：warning toast，不写 KV，下次激活再试。
  3. 停用/换实例后落地（`ctxRef !== ctx || !ctx.active`）：不写 KV、不弹 toast。
- KV 读失败按未安装处理（宁可多问一次授权，不漏装）。
- 声明 `audio.dsp.removeOnUninstall` + `storage.removeOnUninstall`（宿主 ≥ 含 `6da6a940`/`bd26c52f`
  的构建）：卸载确认框默认同时勾选「删除独占引擎」与「删除插件私有数据」——KV 随数据一并清除，
  重装必然重新走授权，闭合「引擎删了、KV 谎报已装」的死区；两勾选独立，用户可改选，
  授权目录文件始终保留。
- 无常驻定时器、无网络；除 `installedEngineVersion` 一个 KV 键外无其它持久化。
- SDK 无查询已装引擎 API：KV 是「本安装记录过成功」的弱证据——用户手动移除引擎后，
  下次激活不会自动重装，需重新启用插件清 KV 或升级版本触发（接受该限制）。

## 上架流程（人工，沿用 AGENTS.md 双分支纪律）

前提：CI 已把 draft Release 发布（6 个附件可下载）。

```bash
# 1) 六包拉回本地核对（或直接用 CI artifacts）
npx echo-plugin publish-manifest dist/pitch-shift-1.0.0-*.echomod \
  --repo https://github.com/oneday5799/EchoMusicNextPlugins \
  --out plugins/pitch-shift/manifest.json
# 2) test 提交发布 manifest → 3) main 检出 manifest.json + icon.svg + echo-plugins.json 登记
#    feat: add pitch-shift plugin
# 4) 验收：curl manifest/任一包 200；npm run check:published --scope third-party
```

`publish-manifest` 对多文件产出 `distribution.targets`（六键=清单平台键）；宿主据此按架构选包。

## 测试

- `tests/pitch-shift.test.mjs`（node:test，进 `npm test`）：
  - 清单校验：dspInstall⇒audio.dsp.install；platforms 六目标；发布态 targets 键一致；
    页面/命令四类 feature 不得声明；
  - entry 逻辑（stub ctx）：安装转发 path+digest、三错误码、同步抛错、关窗取消按拒绝；
    KV 命中静默跳过、缺失安装+写 KV+引导 toast、版本变更重装、KV 读失败仍装、
    停用后不落 KV 不弹 toast、activate 同步返回；
  - 暂存改写函数：单目标 platforms、删 distribution、按 OS 的库名前缀。
- `tests/helpers/echo-plugin-sdk-stub.mjs`：补 `audio.installDspEngine` 可编程桩。
- 引擎：随目录迁走的 cargo 单测/ABI/DLL 测试在 CI 六 runner 原生跑；本机 `cargo test` 手动。
- 真机验收（人工）：装 draft 包 → 激活即弹授权 → 允许 → toast 引导 → 音效页出现「简易升降调」→ 预设滑杆变调生效；重启宿主不再弹授权。

## 风险与已知成本

- `windows-11-arm` runner 排队慢/配额（上游 xiaomi-cast 同样依赖，可接受）。
- linux-arm64 仅在 ubuntu-24.04-arm 构建，glibc 基线偏新；与上游选择一致，暂不额外处理。
- 引擎冷启动约 100 ms 淡入（湿路径）与瞬态涂抹——文案如实写「变调音质」预期，不改代码。
- 宿主不查询已装引擎状态：去重靠插件自己的 KV 版本记录——用户手动移除引擎后不会自动重装，
  接受该限制（重新启用插件或升级版本可再触发）。
- 更新正在使用的引擎需先切回内置引擎——InstallFailed 文案给出原因，无法代操作。
- draft Release 若长期未发布，test 上的 manifest 未写 distribution 即可，无悬挂状态。
