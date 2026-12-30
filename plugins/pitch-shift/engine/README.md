# pitch-shift-dsp

EchoMusicNext 的变调 DSP Provider（ABI v2）：只改音高，不改播放速度。

用的是宿主 `crates/echo-audio/vendor/soundtouch-rs` 里同一份相位声码器引擎，只是固定成速度 1、只移调，
所以降调后歌还是原来的速度。需要变速时继续用宿主的倍速，两者互不影响。

- Provider ID：`echo-pitch-shift`，导入后显示为「简易升降调」
- 预设「变调」，两个控件：**音调**（−12 ~ +12 半音，默认 0）、**保留共振峰**（默认关）
- 0 半音时走直通路径，输出与输入逐比特相同
- 支持 1 ~ 2 声道、8 kHz ~ 384 kHz（宿主会协商到 96k / 48k / 44.1k）

## 导入

1. `cargo build --release`，产物是 `target/release/echo_pitch_shift_dsp.dll`（打包工作流用
   `--target-dir build/pitch-shift` 构建，落点相应为 `build/pitch-shift/release/`）
2. 宿主里打开「设置 → 音效管理 → 导入音效引擎」，选中这个 DLL
3. 音效里选引擎「简易升降调」、预设「变调」，拖动音调滑杆

引擎现在位于 pitch-shift 插件包内（`plugins/pitch-shift/`），由打包工作流
（`npm run build:pitch-shift` / CI）随各平台 `.echomod` 一起分发，插件页一键安装是主要路径；
上面的手动 DLL 导入仍可用于本地调试。

## 构建与测试

```bash
cargo build --release   # 首次需要联网解析依赖，之后可加 --offline
cargo test --release    # 单元测试 + ABI 回放 + 加载真实 DLL
cargo clippy --all-targets --no-deps -- -D warnings
cargo fmt
```

`cargo test` 分三部分：

| 目标           | 测什么                                                                             |
| -------------- | ---------------------------------------------------------------------------------- |
| `src/` 内单测  | 引擎：帧数守恒、分块无关、音高与时间对齐、共振峰；环形缓冲对照参考模型；panic 兜底 |
| `tests/abi.rs` | 经 ABI 表回放宿主 `provider.rs` 的调用：导入探测、裁前缀、曲终排空、跳转时限量排空 |
| `tests/dll.rs` | 加载磁盘上的 DLL，按宿主 `NativeDspProvider::load` 的步骤走一遍，并检查导出符号    |

`tests/common/mod.rs` 是宿主 `provider.rs` 的测试侧替身，逐条对应 `ProviderOutputPadding` 与
`NativeDspProvider`，不对 Provider 内部做任何假设。

`cargo test` 只在库需要重新编译时顺带重建 DLL；如果 DLL 文件不在了，`tests/dll.rs` 会直接失败并提示先
`cargo build --release`。它还会核对 DLL 不比源码旧。

## 工作原理

ABI 要求 `process` 原地处理、进出帧数相同，而相位声码器有内部延迟、输出还是突发式的。做法是两条路径各
接一个预填了静音的环形缓冲，每次进多少帧就取多少帧：

- **直通路径**：预填 `latency` 帧静音，之后是原样的输入。
- **引擎路径**：预填 `latency + interval` 帧。引擎把当前分析窗的合成结果叠在 OLA 缓冲区下标 0 处再取走最前面
  一个步长，所以它的第 k 帧输出对应源第 `k + interval` 帧；多出的预填把这层固有延迟也抵消掉。

两条路径时间对齐，第 n 个输出槽位都对应源第 `n − latency` 帧。整段静音通过 state JSON 的
`initialPaddingFrames` 上报，宿主在输出头部裁掉，呈现延迟为 0。全程只需守住一条不变量：

> Provider 一生输出 = `latency` 帧填充 + 收到的源帧总数。

`latency = 2 × (块长 + 步长)`，在常用采样率下都是 0.3 s（48 kHz 时 14400 帧）。

音调为 0 时只走直通路径；非 0 时只走引擎路径；切换时按等功率交叉淡化，长度一个步长（30 ms）。引擎在预设
模式下始终被馈送，所以同一预设内改音调不需要重新预热，state 里的 `effect.id` 与延迟声明也保持不变
（任何一项变化都会让宿主重新裁剪前缀）。

所有入口都包了 `catch_unwind`：panic 被接住并返回 −1，之后该实例一律失败，宿主据此禁用 Provider，
播放器本身不受影响。

## 实测数据

本机 release 构建（默认基线 x86-64，未开 `target-cpu`），单核：

| 场景                          | 速度       |
| ----------------------------- | ---------- |
| 48 kHz 立体声，−3 半音        | 约 71 倍速 |
| 44.1 kHz 立体声，开共振峰保持 | 约 61 倍速 |
| 96 kHz 立体声，开共振峰保持   | 约 26 倍速 |

## 已知限制

- **每条流的开头约 100 ms 是淡入的**（仅湿路径）。新实例的引擎是冷启动的：实测前 40 ms 接近无声，约 100 ms
  达到满电平。0 半音走直通不受影响；同一实例内改音调时引擎已热，也不受影响。曲尾没有淡出。
- 相位声码器对瞬态（鼓点、击弦）天然有涂抹，降得越多越明显。
- 共振峰保持的原理已用谱包络测试验证（降一个八度后包络重心留在 800 Hz 附近），但**实际听感未经人耳验证**，
  改音调瞬间的听感、与其它音效叠加的表现、不同声卡下的表现也都还没有实听。
- 宿主不调用 ABI 的 `reset`（换曲、跳转都是重建实例），这条路径只有测试覆盖。

## 目录与同步 vendored 引擎

```
src/manifest.rs   清单常量与宿主预设 JSON 的解析
src/engine.rs     变调内核：双路径、环形缓冲、交叉淡化
src/lib.rs        ABI v2 的 C 接口
vendor/soundtouch-rs/   宿主 vendored 引擎的副本
```

`vendor/soundtouch-rs` 拷自宿主 `crates/echo-audio/vendor/soundtouch-rs`，`src/` 与宿主逐字节一致
（`ECHOMUSIC_VENDOR.md`、`README.md`、`rustfmt.toml`、`.cargo/` 也原样保留）。与宿主副本的差异只有两处：

- `Cargo.toml` 去掉了 `[dev-dependencies]` 与 `[[bench]]`。Cargo 会解析路径依赖的开发依赖，而其中的
  `ffmpeg_audio` 指向宿主工作区内部，在本仓库无法解析。
- `examples/`、`benches/` 没有拷入，它们依赖上面这些开发依赖。

同步引擎时只覆盖 `vendor/soundtouch-rs/src/`，不要动它的 `Cargo.toml`；然后对照宿主的 `Cargo.lock` 把引擎
依赖钉回同一版本（`cargo update -p realfft --precise <版本>`，`wide`、`thiserror` 同理），否则 FFT 实现会与
宿主自带的不一致。确认方法：

```bash
diff -rq vendor/soundtouch-rs/src <宿主>/crates/echo-audio/vendor/soundtouch-rs/src
```

`vendor/soundtouch-rs/.cargo/config.toml`（`target-cpu=x86-64-v3`）在宿主里也只按调用时的工作目录向上查找，
因此两边都不生效，DLL 不对用户的 CPU 提额外要求。

## 许可

- `src/`、`tests/`、`Cargo.toml`：MIT，同仓库根目录的 `LICENSE`
- `vendor/soundtouch-rs`：LGPL-2.1（上游 `apoint123/soundtouch-rs`）；其中 `src/spectral/` 改编自 MIT 许可的
  [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch)，声明见
  `src/spectral/LICENSE-SIGNALSMITH.md`，刷新上游时不要删

DLL 以静态链接方式包含了 LGPL 代码：对外发布 DLL 时必须同时公开与之对应的本目录源码（给每个发布版本打
tag 即可），并保留下述版权与许可声明。
