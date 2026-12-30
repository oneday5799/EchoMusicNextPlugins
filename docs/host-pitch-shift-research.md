# 宿主调研：变速降调的实现路径（TempoProcessor、插件 SDK 与 DSP Provider）

- 日期：2026-12-26
- 宿主：EchoMusicNext `main` @ `1403eba57819`（工作区干净；下文宿主路径均相对宿主仓库根，本机为 `D:\Code\EchoMusicNext`）
- 插件仓库：本仓库 `test` @ `6bd42f7cf71c`
- 目标：为 EchoMusicNext 制作「变速降调」插件
- 需求口径：按「变速不变调 + 降调不变速」两个独立参数理解；磁带式连带变调（`rate`）不在本次范围
- 方法：GitHub 搜索 API（`gh api search/repositories`、`search/code`）、直接阅读宿主源码与文档、读取第三方仓库文件
- 验证边界：**只读调研，没有构建、运行或听感验证**。标「未验证」的条目是读代码后的推断
- 状态：调研完成，未开始实现
- 更新（2026-12-29）：实现已落地为 `plugins/pitch-shift/`（含 `engine/`），设计见 `docs/host-pitch-shift-plugin-design.md`；发布 tag 从 `test` 打（含引擎源码，满足 LGPL 源码义务）

---

## TL;DR

| 问题                     | 结论                                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 只写插件能否实现降调     | 不能。插件是进程内 QML/JS，SDK 只有 `setSpeed`（0.1–5），没有任何音调接口，也拿不到 PCM                                                                            |
| 宿主有没有现成的变调能力 | 有但没接通。音频链路用的 vendored `soundtouch-rs` 两个引擎都支持按半音变调，`tempo.rs` 把 pitch 写死为 `1.0`                                                       |
| 路径 A：宿主补 pitch     | 照 `speed` 链路加一个 `pitch`，改动跨 Rust → FFI → C++ → 插件 SDK；插件界面完整；需要上游合入                                                                      |
| 路径 B：DSP Provider     | 不改宿主。ABI 明确支持带内部缓冲的引擎（`latencyFrames` / `initialPaddingFrames` / `drain`）；但它是原生库，需用户手动导入，独占 Provider 槽位，插件碰不到它的控件 |
| 参考项目                 | 算法：vendored `soundtouch-rs`（`examples/play.rs`）；Provider 骨架：`nlxxtw/echo-8d-dsp`；ABI 最小样例：`tests/qt/DspTestProvider.cpp`                            |
| 建议                     | 自用或先出可用版本走 B（本机只需一份 Windows x64 DLL）；面向全体用户发布走 A。两条路可以共用同一个基于 `soundtouch-rs` 的 Rust 变调内核                            |

---

## 1. 需求与口径

| 术语     | 含义                       | 宿主现状                    |
| -------- | -------------------------- | --------------------------- |
| 变速     | 改变播放速度，音高不变     | 已有，倍速 0.1–5.0          |
| 降调     | 降低音高，速度不变         | 没有                        |
| 连带变调 | 速度与音高一起变（磁带式） | 没有；对应 `rate`，本次不做 |

典型用法是练歌、扒谱时降 key 并放慢（推测，未与需求方确认）。下文「变调」均指只改音高、不改时长。

## 2. 开源变调工具摸底（GitHub）

Stars 与最近推送为 2026-12-26 的快照。许可证取 GitHub API 的识别结果，标注「原文」的已读过仓库内许可证文件。

| 项目                                    | 语言 / 形态     | 许可证                       | Stars | 最近推送   | 备注                                  |
| --------------------------------------- | --------------- | ---------------------------- | ----- | ---------- | ------------------------------------- |
| [breakfastquay/rubberband]              | C++ 库 + 命令行 | GPL-2.0（README：v2 或更高） | 835   | 2026-12-24 | 业界使用最广；闭源分发需购买商业授权  |
| [Signalsmith-Audio/signalsmith-stretch] | C++11 头文件库  | MIT（README 原文）           | 625   | 2026-10-22 | GitHub 镜像；宿主 spectral 引擎的来源 |
| [bungee-audio-stretch/bungee]           | C++ 库          | MPL-2.0                      | 372   | 2026-12-08 | 实时 + 离线，音高可连续变化           |
| [SoundTouch]                            | C++ 库          | LGPL-2.1                     | —     | —          | 官方仓库在 Codeberg                   |
| [dbry/audio-stretch]                    | C 库            | BSD-3-Clause                 | 69    | 2023-05-02 | TDHS，带命令行示例                    |
| [librosa/librosa]                       | Python          | ISC                          | 10482 | 2026-12-22 | `librosa.effects.pitch_shift`         |
| [spotify/pedalboard]                    | Python          | GPL-3.0                      | 6607  | 2026-11-09 | `PitchShift(semitones=…)`             |
| [maxrmorrison/psola]                    | Python          | GPL-3.0                      | 94    | 2023-08-16 | TD-PSOLA，适合单一人声                |
| [pytorch/audio]                         | Python          | BSD-2-Clause                 | 2981  | 2026-12-26 | README 声明已进入维护期               |
| [audacity/audacity]                     | 桌面软件        | 未识别（`LICENSE.txt`）      | 19471 | 2026-12-25 | 自带变调效果                          |
| [mmorise/World]                         | C++             | modified-BSD（README 原文）  | 1378  | 2026-10-09 | 语音分析、修改、合成                  |
| [waywardgeek/sonic]                     | C 库            | Apache-2.0                   | 711   | 2026-03-14 | 轻量语音变速变调                      |
| [cutterbl/SoundTouchJS]                 | TypeScript      | MPL-2.0（LICENSE 原文）      | 320   | 2026-08-03 | Web Audio                             |
| [jurihock/stftPitchShift]               | C 库            | MIT                          | 201   | 2026-10-18 | STFT 实时变调，含 C++ / Python 接口   |

[breakfastquay/rubberband]: https://github.com/breakfastquay/rubberband
[signalsmith-audio/signalsmith-stretch]: https://github.com/Signalsmith-Audio/signalsmith-stretch
[bungee-audio-stretch/bungee]: https://github.com/bungee-audio-stretch/bungee
[soundtouch]: https://codeberg.org/soundtouch/soundtouch
[dbry/audio-stretch]: https://github.com/dbry/audio-stretch
[librosa/librosa]: https://github.com/librosa/librosa
[spotify/pedalboard]: https://github.com/spotify/pedalboard
[maxrmorrison/psola]: https://github.com/maxrmorrison/psola
[pytorch/audio]: https://github.com/pytorch/audio
[audacity/audacity]: https://github.com/audacity/audacity
[mmorise/world]: https://github.com/mmorise/World
[waywardgeek/sonic]: https://github.com/waywardgeek/sonic
[cutterbl/soundtouchjs]: https://github.com/cutterbl/SoundTouchJS
[jurihock/stftpitchshift]: https://github.com/jurihock/stftPitchShift

这份清单只是算法选型参考。外部库无法从插件侧接入（见 3.6），而宿主内已有的 `soundtouch-rs` 已覆盖需求。

### 2.1 搜索前排的伪仓库

按星标搜索 "pitch shift" 时，前排会大量出现以下仓库，它们**不是开源工具**，已全部排除：

| 仓库                                        | 仓库创建   | 账号创建   | Stars | fork | issue |
| ------------------------------------------- | ---------- | ---------- | ----- | ---- | ----- |
| `cli-plus/soundtoys-little-alterboy`        | 2026-12-13 | 2026-12-09 | 468   | 0    | 0     |
| `madhavho07/devious-machines-pitch-monster` | 2026-12-14 | 2026-12-07 | 469   | 0    | 0     |
| `dhruvsystems/eventide-h910`                | 2026-12-22 | 2026-12-21 | 342   | 0    | 0     |

- 名字全是商业收费插件（Soundtoys、Eventide、Waves、Valhalla、Arturia、iZotope），不是其源码。
- `cli-plus/soundtoys-little-alterboy` 的 LICENSE 为 CC BY-SA 4.0，正文声明只覆盖「reference page」内容、不覆盖上游厂商软件；README 徽章却写 MIT。
- 仓库结构一致：`files/{cli,errors,logger,telemetry,updater}.rs`、`scripts/{check,install}.sh`、`src/config.ts`。`install.sh` 注释写明会下载 "payload" 到 `%LOCALAPPDATA%`；`updater.rs` 的更新端点是 `https://updates.example/…` 占位符。
- 未下载、未运行其中任何内容，无法断言是否带毒；建议不要运行其脚本或从其链接页面下载。

## 3. 宿主现状

### 3.1 技术栈

来源：宿主 `README.md`。

- Qt 6.12.1（`CMakeLists.txt:42` 要求 `6.12.1 EXACT`）/ Qt Quick / QML，C++20，Rust 1.99.0，CMake + Cargo + Ninja。
- 音频引擎：FFmpeg 解码（vendored `ffmpeg-audio`）、SoundTouch 变速处理、原生音频输出。
- 许可证：GPL-3.0-only。
- `crates/echo-audio/Cargo.toml` 依赖：`cpal 0.18`、`fundsp 0.23`、`rubato 0.16`、`rustfft 6.4`、`libloading 0.8`、`soundtouch-rs`（path = `vendor/soundtouch-rs`）。

### 3.2 音频链路

依据节点快照（`crates/echo-audio/src/audio_graph.rs:1501`）与 `DspChain::process_interleaved`（`crates/echo-audio/src/dsp/basic.rs:321-361`）整理：

```text
FFmpeg 解码
  → format-convert
  → DspChain：sanitize → EQ →（有 Provider：Provider；无 Provider：空间音效 + 限幅）
  → TempoProcessor（节点名 tempo）
  → limiter
  → 输出
```

- Provider 属于 `DspChain`，与 EQ 同处 tempo 之前的阶段；`provider.rs:213-214` 注明其输出前缀修剪 "runs before tempo/output conversion"。
- 顺序含义：若用 Provider 做变调，就是**先变调、再变速**。

### 3.3 TempoProcessor（`crates/echo-audio/src/tempo.rs`）

| 项            | 位置                 | 内容                                                                                                  |
| ------------- | -------------------- | ----------------------------------------------------------------------------------------------------- |
| 速度范围      | :11-12               | `MIN_SPEED = 0.1`，`MAX_SPEED = 5.0`                                                                  |
| 引擎选择      | :14-52               | ≤ 0.5 或 ≥ 2.0 用 Spectral；0.7–1.5 用 WSOLA；0.5–0.7 与 1.5–2.0 之间保持当前引擎（滞回）             |
| WSOLA 构建    | :68-75               | `SoundTouch::builder(..).tempo(speed).pitch(1.0).rate(1.0).preset(Music).interpolation_algo(Shannon)` |
| Spectral 构建 | :84-89               | `SpectralStretch::builder(..).preset(Default).tempo(speed).pitch(1.0)`                                |
| `set_speed`   | :197-255             | 排空旧引擎 → 切换或更新 → 交叉淡化（`:8`，20 ms）→ 旧尾最多保留 200 ms（`:10`）                       |
| 直通条件      | :266-272、:276、:291 | `latency_secs`、`process_into`、`finish_into` 都以 `speed ≈ 1.0` 为直通                               |
| 单元测试      | :393-605             | 范围、帧数、引擎选择、滞回、切换尾部上限                                                              |

关键事实：两个引擎构建时 pitch 都写死为 `1.0`（`:70`、`:87`），`StretchEngine::build` 的入参只有 `speed`（`:59-65`），运行时只有 `set_tempo`（`:102-109`）。

### 3.4 vendored `soundtouch-rs`

路径：`crates/echo-audio/vendor/soundtouch-rs`。来源见 `ECHOMUSIC_VENDOR.md`。

- 上游 `apoint123/soundtouch-rs` @ `3e1b9014018a66c7d419e051ab8c2b91c8e93e92`，纯 Rust 实现，许可证按上游 README 为 LGPL-2.1。
- `src/spectral/`、`spectral` 特性、`benches/spectral_bench.rs` 是 EchoMusic 维护的扩展，上游没有；实现部分改编自 Signalsmith Stretch（MIT），声明保留在 `src/spectral/LICENSE-SIGNALSMITH.md`。
- 因此读 vendored 这份而不是上游。

变调相关 API：

| 类型              | 构建时                                  | 运行时                                                   | 位置                                     |
| ----------------- | --------------------------------------- | -------------------------------------------------------- | ---------------------------------------- |
| `SoundTouch`      | `.pitch(ratio)`、`.pitch_semi_tones(n)` | `set_pitch`、`set_pitch_semi_tones`、`set_pitch_octaves` | `src/soundtouch.rs:77-87、:252-269`      |
| `SpectralStretch` | `.pitch_semi_tones(n)`                  | `set_pitch`、`set_pitch_semi_tones`                      | `src/spectral/stretch.rs:91、:287、:297` |

`examples/play.rs` 是「变速 + 按半音变调」的完整可运行示例：

- `:168` 用法：`play <音频文件路径> [--tempo <倍数>] [--pitch <半音>] [--algo <spectral|cpp|soundtouch>] [--formant <倍数>]`。
- `:219-223`、`:242-247`：两种引擎同时设置 `tempo` 与 `pitch_semi_tones`。
- `:216-218`：WSOLA 不支持 formant 映射；`:246`：Spectral 支持 `formant_factor`。降调幅度大时 formant 保持对人声有影响。

### 3.5 `speed` 的完整链路

| 层                   | 位置                                                                                                                        | 现状                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Rust 引擎参数        | `crates/echo-audio/src/dsp/basic.rs:51-58`                                                                                  | `DspSettings { equalizer, normalization_gain_db, speed, provider_* }`                           |
| Rust 图节点          | `crates/echo-audio/src/audio_graph.rs:371-376`、`:403-404`、`:435-436`、`:459`                                              | tempo 节点参数快照 `"speed"`；`TempoProcessor::new(settings.speed, …)`；`set_speed`             |
| Rust 控制命令        | `crates/echo-audio/src/control/dsp.rs:6-36`                                                                                 | `SetSpeedTask` → `apply_with_tempo_sync("set-speed", …)`（各 lane 重新对齐源帧）                |
| Rust 节点启用规则    | `crates/echo-audio/src/control/graph.rs:201-210`                                                                            | tempo 节点仅在 `speed ≠ 1` 时可启用；禁用时把 speed 复位为 1                                    |
| Rust 过桥过渡        | `crates/echo-audio/src/filter.rs:126-129`                                                                                   | `active_speed()` 把速度同步给 A/B 过渡的 deck                                                   |
| FFI 枚举             | `crates/echo-ffi/src/audio.rs:47-55`、`:771-772`                                                                            | `#[repr(C)] enum EchoAudioCommand { …, Speed = 5, LoopFile = 6, OutputGainDb = 7 }`             |
| FFI 头               | `include/echo_ffi.h:339`、`:2`                                                                                              | `echo_audio_command(audio, command, value)`；头文件由 `cargo run -p ffi-header -- --write` 生成 |
| C++ 引擎             | `services/playback/AudioEngine.h:26-36`                                                                                     | `enum Command { …, Speed, … }`，注释要求与 `EchoAudioCommand` 一致                              |
| C++ 下发             | `services/playback/PlaybackOutputController.cpp:80`                                                                         | `m_engine.command(AudioEngine::Speed, m_playback.m_speed)`                                      |
| 播放服务             | `services/playback/PlaybackService.h:99`、`:531`、`:797`；`.cpp:398-399`、`:1681-1695`、`:880`                              | `speed` 属性、`setSpeed`；启动时从设置恢复并钳制 0.1–5；状态键 `playbackRate`                   |
| 插件 SDK（C++）      | `modules/EchoMusic/PluginSdk/EchoPluginPlayer.h:82`、`:129`、`:154`、`:183`；`.cpp:182-184`、`:232-236`、`:554`、`:627-628` | `speed` 属性、`setSpeed`（范围检查 `Speed must be 0.1..5`）、快照键 `speed`                     |
| 插件 SDK（皮肤命令） | `modules/EchoMusic/PluginSdk/EchoPluginViewContext.cpp:86-93`、`:114-119`、`:176-177`                                       | 命令表含 `"speed"`，数值范围 `{.1, 5}`                                                          |
| 插件 SDK（TS 声明）  | 本仓库 `packages/sdk/index.d.ts:328`、`:383`、`:1488`、`:1533`、`:1549`                                                     | `speed`、`speedChanged`、`setSpeed(rate)`                                                       |
| 现有调用方           | `plugins/echo-remote-win/src/host.ts:105`、`:119`；`service.ts:719`                                                         | `settle(ctx.player.setSpeed(rate))`，按 `RATE_MIN` / `RATE_MAX` 钳制                            |

### 3.6 插件 SDK 的播放能力

- **只有倍速，没有音调。** `PluginSdk` 目录内搜不到任何 pitch 相关代码；`EchoPluginPlayer.h` 没有 effect、provider、preset 方法。`index.d.ts` 里的 `registerEffect` 属于 `EchoPluginLyricEffects`（`:1784-1785`），是歌词动效，不是音频。
- **`effect` 命令不是 DSP。** `EchoPluginViewContext.cpp:182-183` 的 `"effect"` 调 `PlaybackService::setSongEffect`（`PlaybackService.cpp:1784-1798`），只在 `none / piano / vocal / accompaniment / subwoofer / ancient / surnay / dj` 这些内置歌曲音效之间切换。
- **插件拿不到 PCM。** `docs/plugin-packages.md:3`、`:18`：插件是可信的进程内 QML/JS 扩展，原生 DSP 走独立 ABI；`docs/plugin-sdk.md:228`：`ctx.player.readMedia` 返回的是源文件，「不是 PCM、播放缓冲或 DSP 输出」。
- **皮肤可用命令全集**（`EchoPluginViewContext.cpp:86-93`）：`play`、`pause`、`toggle`、`stop`、`previous`、`next`、`seek`、`abLoop`、`volume`、`speed`、`mode`、`quality`、`effect`、`favorite`、`dislikeFm`、`translation`、`romanization`、`conversion`、`offset`、`resetOffset`、`copyLyrics`、`themes`、`source`、`settings`、`skins`、`closePlayback`、`playback`、`comments`、`barrage`、`queue`、`addToPlaylist`、`share`、`fmPlay`、`fmMode`、`fmPool`、`globalOffset`、`offsetStep`、`closeSkinSettings`。
- **可用的界面入口**：`ctx.ui.registerPlayerbarAction(id, title, icon, callback)`（`docs/sdk.md:99`，`index.d.ts:3514`，投放目标见 `:3500`）、`registerSettings`（`:3505`）。本地已有三个插件使用 `registerTitlebarActionDefinition`（`auto-team-vip/src/entry.ts:496`、`miaomiao-tools/src/entry.ts:1020`、`std-vip-gift/src/entry.ts:680`），尚无插件使用 `registerPlayerbarAction`。

### 3.7 小结

宿主具备变调所需的全部底层能力（两个引擎的 pitch API），但 `TempoProcessor`、`DspSettings`、FFI 命令、`PlaybackService`、插件 SDK 五层都只认识 `speed`。要让插件能降调，只有两条路：改宿主（第 4 节），或把变调做成原生 DSP Provider（第 5 节）。

## 4. 路径 A：宿主补 pitch

思路：照 `speed` 链路原样加一个以半音为单位的 `pitch`，再暴露给插件。

### 4.1 改动点

| 层                   | 现有 speed 位置                                                                     | 要加的 pitch                                                                            |
| -------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Rust 音频            | `tempo.rs:59-65`、`:70`、`:87`、`:102-109`                                          | `build` 入参与 `StretchEngine` 增加 pitch；两个引擎调用 `set_pitch_semi_tones`          |
| 直通条件             | `tempo.rs:267`、`:276`、`:291`                                                      | 改为 `speed ≈ 1 且 pitch ≈ 0` 才直通，否则只降调不变速时不会有任何效果                  |
| Rust 参数            | `dsp/basic.rs:54`                                                                   | `DspSettings.pitch`（半音）                                                             |
| Rust 控制            | `control/dsp.rs:6-36`                                                               | `SetPitchTask`。pitch 不改时间轴，不需要 `apply_with_tempo_sync` 的各 lane 重对齐       |
| 节点启用规则         | `control/graph.rs:201-210`                                                          | tempo 节点启用条件加上 pitch；禁用时复位                                                |
| 图快照               | `audio_graph.rs:371-376`、`:459`                                                    | tempo 节点增加 `"pitch"` 参数；`TempoProcessor::new` 调用点传入 pitch                   |
| 过桥过渡             | `filter.rs:126-129`                                                                 | pitch 需同样同步给 A/B 过渡的 deck（未细读）                                            |
| FFI                  | `echo-ffi/src/audio.rs:47-55`、`:771-772`                                           | 枚举**末尾**追加 `Pitch = 8`（`#[repr(C)]`，不能插中间）；重新生成 `include/echo_ffi.h` |
| C++ 引擎             | `services/playback/AudioEngine.h:26-36`                                             | 同步追加 `Pitch`                                                                        |
| 播放服务             | `PlaybackService.h:99`、`:531`；`.cpp:398-399`、`:1681-1695`                        | `pitch` 属性、`setPitch`、设置持久化、下发命令                                          |
| 插件 SDK（C++）      | `EchoPluginPlayer.h:82`、`:129`、`:154`、`:183`；`.cpp:232-236`、`:554`、`:627-628` | `pitch` 属性、`setPitch`、快照键、变更信号                                              |
| 插件 SDK（皮肤命令） | `EchoPluginViewContext.cpp:86-93`、`:114-119`、`:176-177`                           | 命令表、数值范围、分发分支                                                              |

### 4.2 实现注意

- **帧数核算不用改。** `audio_graph.rs` 的输出帧数换算只依赖 `speed`（如 `:511`、`:626-633`），变调不变速不改变帧率。
- **引擎切换只看 speed。** WSOLA / Spectral 的切换规则（`tempo.rs:14-52`）与 pitch 无关；两个引擎都支持 pitch，全速度范围可用。
- **formant。** 需要人声更自然时，Spectral 引擎有 `formant_factor`，WSOLA 没有（`examples/play.rs:216-218`、`:246`）。
- **测试面。** `tempo.rs` 单元测试（`:393-605`）、`audio_graph.rs` 的节点快照测试（`:1468-1508` 断言 `parameters[0].name == "speed"`）、`tests/qt` 下的 Qt 测试都要跟着更新。

### 4.3 插件仓库侧配套

- `docs/repository-contract.md`「修改 API」：宿主改 Qt 类型后要构建宿主并跑 `sdk:check`，再更新 `packages/sdk/index.d.ts` 与契约快照；`check-sdk` 会拒绝声明不存在的 native 成员。即路径 A 不只改宿主，本仓库也要同步绑定。
- 插件应按现有 `requires.features` 约定声明依赖（例见宿主 `docs/plugin-sdk.md:184` 的 `playback.dynamicCover`），在旧宿主上优雅降级。

### 4.4 代价

- 必须上游（`hoowhoami/EchoMusicNext`）合入，其他用户才能用。
- 改动面跨 Rust、FFI、C++、插件 SDK 四种代码，并触及实时音频链路与 ABI。

## 5. 路径 B：DSP Provider

思路：把变调做成实现 `include/echo_dsp_provider.h`（ABI v2）的原生库，用户在宿主里导入；变速仍用宿主已有的倍速。

### 5.1 ABI 结构

来源：`include/echo_dsp_provider.h`（77 行）。

```c
#define ECHO_DSP_ABI_VERSION 2u

typedef struct EchoDspConfig {
    uint32_t abi_version;
    uint32_t sample_rate;
    uint32_t channels;
    uint32_t preferred_block_frames;
    uint32_t mode;                 /* 0=headphone, 1=speaker */
    const char *resource_json;
    const char *preset_json;
} EchoDspConfig;

typedef struct EchoDspInfo {
    uint32_t abi_version;
    uint32_t latency_frames;
    uint32_t preferred_block_frames;
    uint32_t max_channels;
    const char *provider_id;
    const char *provider_version;
    const char *manifest_json;
    const char *state_json;
} EchoDspInfo;

typedef struct EchoDspApi {
    uint32_t abi_version;
    void *(*create)(const EchoDspConfig *, EchoDspInfo *);
    int (*process)(void *, float *, uint32_t frames, uint32_t channels);
    int (*drain)(void *, float *, uint32_t capacity_frames, uint32_t *written_frames);
    int (*reset)(void *);
    int (*configure)(void *, const char *preset_json);
    const char *(*get_state_json)(void *);
    void (*destroy)(void *);
} EchoDspApi;

ECHO_DSP_EXPORT const EchoDspApi *echo_dsp_get_api(void);
```

这是 EchoMusic 自己的 ABI（入口符号 `echo_dsp_get_api`），不是 ViPER 或 JamesDSP 的接口。

### 5.2 契约要点

原文来自 `hoowhoami/EchoMusic/docs/dsp-provider-architecture.md`（旧版宿主仓库，默认分支 `main`；Next 的 `docs/` 下没有对应文档，以 Next 的 `provider.rs` 实现为准）：

- `process` is in-place and must not allocate, block, panic, throw exceptions, or change the number of frames. **Providers with internal buffering report their fixed latency and use `drain` at EOF.**（`:142-143`）
- `EchoDspInfo.latency_frames` is the initial delay. If `configure` changes the processing delay, the engine should publish the current frame count as the optional top-level `state_json.latencyFrames`.（`:148-153`）
- `initialPaddingFrames` declares a non-source startup prefix … The Host discards exactly that many frames once per create/reset/preset change and subtracts them from presentation latency; same-preset controls keep stream history. EOF and same-generation preset retirement flush pending source.（`:155-159`）
- The finite drain guard allows at least 64 blocks and scales to six seconds at the negotiated sample rate.（`:163-164`）
- Loading Rules：只加载用户显式选择的路径；创建实例前校验架构与 ABI；API 表不完整则拒绝；失败时重置图并禁用 Provider。A provider is not bundled, downloaded, or referenced by a hard-coded path.（`:166-176`）

**结论：带内部缓冲、固定延迟的引擎是一等公民。** 时长不变的变调器正属于这一类。

### 5.3 宿主加载与校验（`crates/echo-audio/src/dsp/provider.rs`）

| 步骤            | 位置     | 内容                                                                                    |
| --------------- | -------- | --------------------------------------------------------------------------------------- |
| 加载            | :130-137 | `libloading::Library::new`，取符号 `echo_dsp_get_api`                                   |
| ABI 校验        | :142-147 | `api.abi_version` 必须等于 2                                                            |
| 完整性          | :148-159 | `process` / `drain` / `reset` / `configure` / `get_state_json` / `destroy` 缺一即拒绝   |
| 创建            | :163-175 | 传入 `sample_rate`、`channels`、`preferred_block_frames: 512`、`mode`、preset、resource |
| 实例校验        | :176-186 | 实例 ABI 须为 0 或 2；`channels` 超过 `max_channels`（非 0 时）拒绝                     |
| `process`       | :249-270 | 原地处理 `samples.len() / channels` 帧；返回负值报错；累计输入帧数                      |
| `reset`         | :272-284 | 成功后 `remaining = declared`、`epoch += 1`、输入输出计数清零                           |
| `configure`     | :286-302 | 成功后 `refresh_state`                                                                  |
| `refresh_state` | :304-328 | 读取 `state_json.latencyFrames` 更新延迟，再刷新 padding 声明                           |
| `drain`         | :330-375 | 每次最多请求 4096 帧，循环到写满上限或返回 0 帧                                         |

### 5.4 延迟、启动前缀与排空

| 机制         | 位置                             | 行为                                                                                       |
| ------------ | -------------------------------- | ------------------------------------------------------------------------------------------ |
| 呈现延迟     | `provider.rs:207-211`            | `latency_frames − initialPaddingFrames`                                                    |
| epoch 重置   | `provider.rs:87-101`             | `declared` 或 state 中 `effect.id` 变化时：`remaining` 复位、计数清零、epoch 递增          |
| 前缀修剪     | `provider.rs:103-118`            | 从输出头部丢弃 `remaining` 帧，发生在 tempo 之前（`:213-214`）                             |
| 源帧核算     | `provider.rs:219-222`            | 仅在 `declared > 0` 时启用，返回 `(epoch, input_frames)`                                   |
| EOF 排空上限 | `provider.rs:224-235`            | `input_frames − output_frames + remaining`                                                 |
| 图侧调用     | `audio_graph.rs:493-495`、`:532` | `retire_provider_source`（Provider 退休前回收其缓冲的源）、`drain_pending_provider_source` |
| 行为测试     | `provider.rs:426-481`            | 前缀跨分块保留首个音乐帧、元数据刷新不重置、padding 可选且不超过延迟                       |

含义：同一预设内只改控件值（例如拖动降调滑杆）**不会**触发 epoch 重置，引擎必须保持流连续、不能清空缓冲；切换预设 ID 才会重新修剪前缀并排空。

### 5.5 处理链中的位置与副作用

- Provider 在 EQ 之后、tempo 之前执行（`dsp/basic.rs:326-346`）。
- Provider 激活时 `process_interleaved` 在其后直接返回（`:342-346`），宿主的空间音效阶段与其限幅器被跳过；`spatial_limiter` 也只在无 Provider 时创建（`:186-188`）。
- 内置 IRS 与 Provider 的互斥条件见 `services/playback/PlaybackAudioControls.cpp:303`、`:680`、`:690`（`m_irsEnabled && m_targetProvider.isEmpty()`）。
- **存疑：** 旧架构文档写有 "the Host preserves but does not apply its EQ values"（Provider 激活时宿主保留但不应用 EQ）。Next 的 `process_interleaved` 里 EQ 无条件先于 Provider 执行（`:326-341`），未找到「Provider 激活即跳过 EQ」的分支，两者不一致，未进一步追查，以实际表现为准。
- Provider 槽位唯一：`DspSettings.provider_path: Option<String>`（`dsp/basic.rs:55`），同一时间只能激活一个 Provider。

### 5.6 参考实现

| 用途         | 项目                                                         | 说明                                                                                                                                                       |
| ------------ | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工程骨架     | [nlxxtw/echo-8d-dsp]                                         | 第三方现成 Provider。Rust `cdylib`，仅 `src/abi.rs`、`src/dsp.rs`、`src/lib.rs`（684 行）；带 macOS arm64 构建脚本与 Actions。Stars 1，2026-09-12 后未更新 |
| ABI 最小样例 | `tests/qt/DspTestProvider.cpp`                               | 官方 97 行样例；构建目标在 `tests/qt/CMakeLists.txt:1557-1572`；配套测试 `tests/qt/DspProviderTest.cpp`（`:422` 解析入口符号）                             |
| 契约文档     | [dsp-provider-architecture.md]                               | 旧版宿主仓库；C ABI 一节 `:102-165`，Effect Selection `:178` 起                                                                                            |
| 真实引擎样例 | `tests/fixtures/native/dsp/viper-0.30.0.json`、`SOURCE.json` | ViPER 引擎的清单与描述符快照（macOS arm64，62.6 MB，采样 48 kHz，`blockFrames: 512`）；对应仓库 `hoowhoami/EchoMusicViper`                                 |
| 算法内核     | vendored `soundtouch-rs`                                     | 纯 Rust，可直接作为 Provider crate 的依赖；API 见 3.4                                                                                                      |

[nlxxtw/echo-8d-dsp]: https://github.com/nlxxtw/echo-8d-dsp
[dsp-provider-architecture.md]: https://github.com/hoowhoami/EchoMusic/blob/main/docs/dsp-provider-architecture.md

echo-8d-dsp 的要点：

- `Cargo.toml`：`crate-type = ["cdylib"]`，库名 `echo_8d_dsp`，GPL-3.0-only，依赖仅 `serde` / `serde_json`；`panic = "abort"`。
- `src/lib.rs`：`MANIFEST_JSON`（`:15`）、`Engine`（`:343`）、状态 JSON（`:429-432`，`latencyFrames: 0`）、七个 ABI 函数（`:589-668`）、`echo_dsp_get_api`（`:681-684`）。
- 它的 `drain` 固定写 0（`:619-632`），**没有示范缓冲与排空**；这部分要靠头文件注释与 `provider.rs`。
- GitHub 代码搜索 `echo_dsp_get_api` 共 11 处、4 个仓库，第三方实现只有它一个。

### 5.7 JSON 约定

**manifest**（声明模块与控件，宿主据此生成界面）。官方样例（`DspTestProvider.cpp:10-11`）：

```json
{
  "schemaVersion": 1,
  "displayName": "Test DSP",
  "presets": [
    {
      "id": "gain",
      "label": "Gain",
      "controls": [
        {
          "id": "gain",
          "type": "number",
          "label": "Gain",
          "defaultValue": 2,
          "ownership": "provider",
          "range": { "min": 0.5, "max": 2, "step": 0.5 }
        }
      ]
    }
  ]
}
```

顶层还可有 `description`、`vendor`、`resources`、`controls`；预设可带 `recommendedDevice`（架构文档 Effect Selection 一节）。

**preset**（宿主传给 `configure`）。解析逻辑见 `DspTestProvider.cpp:18-35`：

```json
{ "presetId": "gain", "controls": { "gain": { "value": 2 } } }
```

**state**（`get_state_json` 返回，借用字符串，存活到下一次 Provider 调用）。架构文档示例：

```json
{
  "schemaVersion": 1,
  "effect": { "id": "preset-8061", "name": "Example" },
  "latencyFrames": 256,
  "initialPaddingFrames": 256,
  "controls": {
    "band.0.gain": { "type": "number", "value": 4.5, "unit": "dB", "ownership": "provider" }
  }
}
```

- `ownership` 取 `provider`、`host`、`disabled`。控件卡只在 `ownership === "provider"` 时可编辑（`DspProviderControlCard.qml:16`）。
- `effect.id` 变化会触发 epoch 重置（见 5.4）。

**控件类型**。宿主控件卡渲染三种：`number`（`DspProviderControlCard.qml:66`）、`boolean`（`:117`）、`select`（`:146`）。ViPER 清单中三者的数量为 13 / 7 / 5，字段示例：

- `number`（`viper-0.30.0.json:587-600`）：`range { min, max, step }`、`unit`、`description`。
- `select`（`:107-125`）：`options [{ value, label }]`、`visibleWhen { controlId, value }`。

宿主写入控件前会校验：`PlaybackAudioControls::setProviderControl`（`PlaybackAudioControls.cpp:875` 起）要求控件 `shown` 且 `ownership == "provider"`，数值须在 `range` 内。Provider 相关设置键为 `SettingsKeys::Audio::ProviderId / ProviderPreset / ProviderMode`，预设按 `presetBankKey` 分组保存（`:67-73`、`:400-408`）。

### 5.8 变调 Provider 的设计（未验证）

`process()` 原地处理、不能改帧数、不能分配内存，所以变调器要自带一个先进先出缓冲：

```text
create / reset:
    清空变调引擎与 FIFO
    FIFO 预填 L 帧静音（预分配）
    state 上报 latencyFrames = L，initialPaddingFrames = L   → 呈现延迟为 0

process(N 帧):
    拆交错 → engine.put_samples
    engine.receive_samples → 追加到 FIFO
    从 FIFO 头取 N 帧 → 交错写回

drain:
    engine.flush → receive → 把 FIFO 中剩余的真实音频写出（不超过 capacity_frames）

configure（同一预设内只改控件）:
    engine.set_pitch_semi_tones(n)     # 不清空引擎
```

- 引擎配置为 `tempo = 1.0`、`pitch = 目标半音`，长期进出帧比须为 1:1。
- 风险一：相位声码器是突发输出，FIFO 的 L 要在引擎标称延迟之外留余量，否则欠载会出现静音断点。
- 风险二：长期进出帧比若有微小偏差，FIFO 水位会缓慢漂移；EOF 时由 `drain` 吐出余额。
- 风险三：`process` 内不能分配内存，SoundTouch 类引擎内部的缓冲增长需要在创建时预热。
- 风险四：实时线程上同时运行 Provider 的变调引擎与宿主 `TempoProcessor` 的变速引擎，低端机器的 CPU 占用未评估。

### 5.9 安装与分发

- 安装路径：设置 → 音效管理 → 导入音效引擎（`DspProviderRegistry::importFile`，`services/playback/DspProviderRegistry.h`）。
- 接受的文件按平台固定为 `*.dll` / `*.dylib` / `*.so`（`DspProviderRegistry.cpp:82-96`），按内容摘要命名存入应用目录（`:126`），目录索引在 `catalog.sqlite`（`:40`）；导入后在非实时 actor 上探测 ABI（`NativeBridge::InspectDsp`，`:281`）。
- 界面：`modules/EchoMusic/Playback/DspProviderDialog.qml`、`DspProviderPanel.qml`、`DspInstalledProviderCard.qml`、`DspProviderControlCard.qml`、`Settings/AudioEffectSettingsSection.qml`。
- `DspProviderRegistry.h` 注释：Application-owned trusted native DSP catalog; **this is separate from QML/JS plugins**。Provider 不能打进 `.echomod`。

### 5.10 代价

| 代价           | 说明                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------- |
| 分发           | 原生库，用户手动导入；宿主适配的目标平台是 Windows / macOS / Linux 的 x64 与 ARM64，各编一份    |
| 插件只能管变速 | SDK 无法读写 Provider 控件；降调滑杆只能用宿主根据 manifest 生成的控件卡                        |
| 独占槽位       | 与 ViPER 等其他引擎互斥；激活时宿主空间音效阶段被跳过                                           |
| 实时约束       | `process` 不得分配、阻塞、panic；缓冲与排空逻辑要自己写且无现成示范                             |
| 现有引擎无变调 | ViPER 清单 71 个标签里没有音调类控件（`speed` 是环绕旋转速度 / 周期），没有可直接导入的现成引擎 |

## 6. 对比与建议

| 维度           | 路径 A：宿主补 pitch                                   | 路径 B：DSP Provider                         |
| -------------- | ------------------------------------------------------ | -------------------------------------------- |
| 是否改宿主     | 是（Rust / FFI / C++ / 插件 SDK），本仓库同步 SDK 绑定 | 否                                           |
| 是否需上游合入 | 是                                                     | 否                                           |
| 分发           | 随宿主发布；插件是纯 QML/JS `.echomod`                 | 原生库，手动导入，按平台各编一份             |
| 插件能控制     | 变速、降调都放进插件界面                               | 只有变速；降调在宿主生成的控件卡里           |
| 共存           | 不占槽位                                               | 独占 Provider 槽位，跳过宿主空间音效         |
| 算法一致性     | 复用宿主 `TempoProcessor` 的两个引擎                   | 自带引擎；可与宿主使用同一份 `soundtouch-rs` |
| 验证状态       | 改动点已逐层定位，未实现                               | 契约已核实；变调器的缓冲设计为推断，未实现   |

建议：

1. **自用或先出可用版本 → 走 B。** 不用等上游，本机只需编一份 Windows x64 DLL；先用它验证音质、延迟与 CPU 占用。
2. **要作为插件发给全体用户 → 走 A。** B 的手动导入原生库、多平台构建、独占槽位、滑杆不在插件里，对普通用户不可接受。
3. 两条路共用同一个基于 `soundtouch-rs` 的 Rust 变调内核：B 的成果可以原样作为 A 的实现依据和 PR 附件。

## 7. 未验证项与待决问题

| 编号 | 事项                                                               | 状态                      |
| ---- | ------------------------------------------------------------------ | ------------------------- |
| Q1   | 变调 Provider 的 FIFO 设计是否满足 `process` 的实时与帧数约束      | 推断，未实现              |
| Q2   | `soundtouch-rs` 纯变调模式的长期进出帧比是否稳定为 1:1             | 未测                      |
| Q3   | 变调 + 变速双引擎叠加的 CPU 占用与听感                             | 未测                      |
| Q4   | Provider 激活时宿主 EQ 是否生效（Next 代码与旧文档不一致，见 5.5） | 存疑，未追查              |
| Q5   | 路径 A 中 `filter.rs:126-129` 的 A/B 过渡 deck 是否需要同步 pitch  | 未细读                    |
| Q6   | 上游对路径 A 的接受意愿，以及 `requires.features` 的命名           | 未沟通                    |
| Q7   | 需求口径是否确为「变速不变调 + 降调不变速」                        | 未与需求方确认            |
| Q8   | 旧架构文档与 Next 实现的差异（文档在旧仓库，可能滞后）             | 仅核对了 padding 相关实现 |
| Q9   | 星标数、最近推送时间为 2026-12-26 快照                             | 会变化                    |

## 8. 附录

### 8.1 GitHub 搜索关键词

仓库搜索（按星标排序，`gh api search/repositories`）：

```text
pitch shift audio
pitch shifting
pitch-shift in:name,description,topics
time stretch pitch audio
变调 音频
topic:pitch-shifting
topic:time-stretch
topic:autotune
pitch correction audio
pitch shift language:Python
pitch shift language:Rust
pitch shift language:Java
pitch shift language:Swift
pitch shift language:Kotlin
SoundTouch in:name
pyworld in:name
audio-stretch in:name
EchoMusicViper
```

- `pitch shift language:Rust` 的结果全是 2.1 节的伪仓库；`language:Go` 只有 1 个玩具项目；`language:C#` 的查询因 TLS 握手超时未完成。
- `pyworld in:name` 没有命中 WORLD 声码器的 Python 封装（结果是不相关的 World3 模型），该封装未找到，未列入清单。

代码搜索（`gh api search/code`）：

```text
setSpeed repo:hoowhoami/EchoMusicNextPlugins          → 3 处，均在 docs/ 与 packages/sdk/
setSpeed repo:oneday5799/EchoMusicNextPlugins         → 0 处（main 上没有自研插件源码，结论无效）
echo_dsp_get_api                                     → 11 处、4 个仓库
```

第二条已改为在本地 `test` 分支工作区 grep：`ctx.player.setSpeed` 的实际调用方只有 `plugins/echo-remote-win`。

### 8.2 文件与行号速查（宿主 `1403eba57819`）

| 文件                                                      | 行号                                                                                                                                                       | 内容                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `crates/echo-audio/src/tempo.rs`                          | `:11-12`、`:14-52`                                                                                                                                         | 速度范围、引擎选择                                    |
|                                                           | `:59-65`、`:68-89`                                                                                                                                         | `StretchEngine::build`，pitch 写死 1.0                |
|                                                           | `:197-255`                                                                                                                                                 | `set_speed`                                           |
|                                                           | `:266-301`                                                                                                                                                 | 直通条件三处                                          |
| `crates/echo-audio/src/audio_graph.rs`                    | `:371-376`、`:403-404`、`:459`                                                                                                                             | tempo 节点与 `TempoProcessor` 调用                    |
|                                                           | `:493-495`、`:532`                                                                                                                                         | Provider 源回收与排空                                 |
|                                                           | `:1501`                                                                                                                                                    | 节点快照顺序                                          |
| `crates/echo-audio/src/dsp/basic.rs`                      | `:51-58`                                                                                                                                                   | `DspSettings`                                         |
|                                                           | `:159-169`、`:186-188`                                                                                                                                     | Provider 加载、限幅器创建条件                         |
|                                                           | `:321-361`                                                                                                                                                 | `process_interleaved`                                 |
| `crates/echo-audio/src/dsp/provider.rs`                   | `:78-120`                                                                                                                                                  | `ProviderOutputPadding`                               |
|                                                           | `:122-201`                                                                                                                                                 | `NativeDspProvider::load`                             |
|                                                           | `:207-235`                                                                                                                                                 | 呈现延迟、源帧核算、排空上限                          |
|                                                           | `:249-375`                                                                                                                                                 | `process` / `reset` / `configure` / `drain`           |
| `crates/echo-audio/src/control/dsp.rs`                    | `:6-36`                                                                                                                                                    | `SetSpeedTask`                                        |
| `crates/echo-audio/src/control/graph.rs`                  | `:201-210`                                                                                                                                                 | tempo 节点启用规则                                    |
| `crates/echo-audio/src/filter.rs`                         | `:126-129`                                                                                                                                                 | `active_speed`                                        |
| `crates/echo-ffi/src/audio.rs`                            | `:47-55`、`:771-772`                                                                                                                                       | `EchoAudioCommand` 与分发                             |
| `include/echo_ffi.h`                                      | `:2`、`:339`                                                                                                                                               | 生成声明、`echo_audio_command`                        |
| `include/echo_dsp_provider.h`                             | `:16`、`:24-71`                                                                                                                                            | ABI v2 全部定义                                       |
| `services/playback/AudioEngine.h`                         | `:26-36`                                                                                                                                                   | `enum Command`                                        |
| `services/playback/PlaybackOutputController.cpp`          | `:80`                                                                                                                                                      | 下发 Speed                                            |
| `services/playback/PlaybackService.h`                     | `:99`、`:531`、`:797`                                                                                                                                      | `speed` 属性、`setSpeed`                              |
| `services/playback/PlaybackService.cpp`                   | `:398-399`、`:880`、`:1681-1695`、`:1784-1798`                                                                                                             | 速度恢复、`playbackRate`、`setSpeed`、`setSongEffect` |
| `services/playback/PlaybackAudioControls.cpp`             | `:67-73`、`:303`、`:875`                                                                                                                                   | 预设分组键、IRS 条件、`setProviderControl`            |
| `services/playback/DspProviderRegistry.h` / `.cpp`        | `.cpp:40`、`:63`、`:82-96`、`:126`、`:281`                                                                                                                 | 目录索引、扫描、导入、摘要命名、ABI 探测              |
| `modules/EchoMusic/PluginSdk/EchoPluginPlayer.h` / `.cpp` | `.h:82`、`:129`、`:154`、`:183`；`.cpp:182-184`、`:232-236`、`:554`、`:627-628`                                                                            | 插件可见的 `speed`                                    |
| `modules/EchoMusic/PluginSdk/EchoPluginViewContext.cpp`   | `:86-93`、`:114-119`、`:176-183`                                                                                                                           | 皮肤命令表与分发                                      |
| `modules/EchoMusic/Playback/DspProviderControlCard.qml`   | `:16`、`:66`、`:117`、`:146`                                                                                                                               | 控件卡可编辑条件与三种控件类型                        |
| `tests/qt/DspTestProvider.cpp`                            | `:10-11`、`:18-35`、`:36-56`、`:88-91`                                                                                                                     | 官方 ABI 样例                                         |
| `tests/qt/CMakeLists.txt`                                 | `:1557-1572`                                                                                                                                               | 测试 Provider 构建目标                                |
| `tests/fixtures/native/dsp/`                              | `SOURCE.json`、`viper-0.30.0.json:107-125`、`:587-600`                                                                                                     | ViPER 引擎快照与控件示例                              |
| `crates/echo-audio/vendor/soundtouch-rs/`                 | `ECHOMUSIC_VENDOR.md`；`examples/play.rs:168`、`:216-223`、`:242-247`；`src/soundtouch.rs:77-87`、`:252-269`；`src/spectral/stretch.rs:91`、`:287`、`:297` | vendored 库与示例                                     |
| `docs/`                                                   | `plugin-packages.md:3`、`:18`；`plugin-sdk.md:21-23`、`:184`、`:228`；`plugin-playback-commands.md:7`                                                      | 插件边界与能力                                        |

本仓库：`packages/sdk/index.d.ts:328`、`:383`、`:1488`、`:1533`、`:1549`、`:1784-1785`、`:3488-3514`；`docs/sdk.md:93`、`:99`；`docs/repository-contract.md`「修改 API」；`plugins/echo-remote-win/src/host.ts:105`、`:119`，`service.ts:719`。

### 8.3 外部仓库快照（2026-12-26）

| 仓库                              | Stars | 许可证                               | 最近推送   | 用途                               |
| --------------------------------- | ----- | ------------------------------------ | ---------- | ---------------------------------- |
| `hoowhoami/EchoMusicNextPlugins`  | 7     | MIT                                  | 2026-12-26 | 上游插件仓库（官方 6 个插件）      |
| `oneday5799/EchoMusicNextPlugins` | 3     | MIT                                  | 2026-12-25 | 本 fork（`test` 上 18 个插件目录） |
| `nlxxtw/echo-8d-dsp`              | 1     | 未识别（`Cargo.toml`：GPL-3.0-only） | 2026-09-12 | 第三方 DSP Provider                |
| `hoowhoami/EchoMusicViper`        | 1     | 未识别                               | 2026-11-30 | ViPER 音效引擎 Provider            |
| `hoowhoami/EchoMusic`             | 4275  | 未识别                               | 2026-12-23 | 旧版宿主，含 DSP Provider 架构文档 |
| `apoint123/soundtouch-rs`         | 3     | 未识别（上游 README：LGPL-2.1）      | 2026-10-09 | vendored 库的上游                  |
