//! 加载真实的动态库，按宿主 `NativeDspProvider::load` 的步骤走一遍导入。
//!
//! 动态库由 `cargo build --release` 产出；`cargo test` 只在库需要重新编译时顺带重建它，
//! 不会因为文件缺失而补建。找不到、或它比源码旧时，测试直接失败并提示。

mod common;

use common::HostProvider;
use libloading::Library;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const RATE: u32 = 48_000;
const CHANNELS: usize = 2;

fn dll_name() -> &'static str {
    if cfg!(windows) {
        "echo_pitch_shift_dsp.dll"
    } else if cfg!(target_os = "macos") {
        "libecho_pitch_shift_dsp.dylib"
    } else {
        "libecho_pitch_shift_dsp.so"
    }
}

/// 与本次测试同 profile 的那份优先（cargo 刚替我们重建的就是它），其次是另一个 profile。
fn dll_path() -> PathBuf {
    // cargo 只在编译集成测试时把它交给 rustc，运行时环境里没有
    let tmp = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    // 通常是 <target-dir>/tmp；从它往上找含 release/ 或 debug/ 的那一层
    let target = tmp
        .ancestors()
        .skip(1)
        .find(|dir| dir.join("release").is_dir() || dir.join("debug").is_dir())
        .expect("find the target dir above CARGO_TARGET_TMPDIR");
    let (preferred, other) = if cfg!(debug_assertions) {
        ("debug", "release")
    } else {
        ("release", "debug")
    };
    let candidates =
        [target.join(preferred), target.join(other)].map(|directory| directory.join(dll_name()));
    let found = candidates
        .iter()
        .find(|path| path.is_file())
        .cloned()
        .unwrap_or_else(|| {
            panic!(
                "找不到 {}，请先运行 `cargo build {}`（查找过 {:?}）",
                dll_name(),
                if cfg!(debug_assertions) {
                    ""
                } else {
                    "--release"
                },
                candidates
            )
        });
    // 测的必须是与当前源码对应的动态库
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let built = modified(&found);
    for input in [
        crate_dir.join("Cargo.toml"),
        crate_dir.join("Cargo.lock"),
        crate_dir.join("src"),
        crate_dir.join("vendor/soundtouch-rs"),
    ] {
        assert!(
            modified(&input) <= built,
            "{} 比动态库新，请先运行 `cargo build {}`",
            input.display(),
            if cfg!(debug_assertions) {
                ""
            } else {
                "--release"
            }
        );
    }
    found
}

/// 文件的修改时间；目录取其中最新的一项。
fn modified(path: &Path) -> SystemTime {
    let own = std::fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let children: Vec<PathBuf> = std::fs::read_dir(path)
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect())
        .unwrap_or_default();
    children
        .iter()
        .map(|child| modified(child))
        .max()
        .unwrap_or(own)
        .max(own)
}

fn load(preset_json: Option<&str>, rate: u32, channels: usize) -> HostProvider {
    let library = unsafe { Library::new(dll_path()) }.expect("load the DLL");
    let api = unsafe { common::load_api(&library) }.expect("the host's load checks");
    unsafe { HostProvider::create(api, Some(library), rate, channels as u32, preset_json) }
        .expect("create an instance from the DLL")
}

fn preset(semitones: f64) -> String {
    json!({
        "presetId": "pitch-shift",
        "controls": { "semitones": { "value": semitones } }
    })
    .to_string()
}

fn source(rate: u32, frames: usize) -> Vec<f32> {
    (0..frames)
        .flat_map(|frame| {
            let t = frame as f64 / rate as f64;
            let left = 0.4 * (t * 220.0 * std::f64::consts::TAU).sin();
            let right = 0.35 * (t * 330.0 * std::f64::consts::TAU).sin() + 0.1;
            [left as f32, right as f32]
        })
        .collect()
}

#[test]
fn dll_loads_the_way_the_host_imports_it() {
    let mut host = load(None, RATE, CHANNELS);
    assert_eq!(host.provider_id, "echo-pitch-shift");
    assert_eq!(host.provider_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(host.max_channels, CHANNELS as u32);
    assert_eq!(host.latency_frames, 0);
    assert_eq!(host.state()["effect"]["id"], "passthrough");
    assert_eq!(host.manifest()["schemaVersion"], 1);
    assert_eq!(host.manifest()["displayName"], "简易升降调");
    assert_eq!(host.manifest()["presets"][0]["label"], "变调");

    let input = source(RATE, 10_000);
    let mut buffer = input.clone();
    host.process(&mut buffer, CHANNELS).expect("process");
    assert_eq!(buffer, input);

    // 导入探测时用的实例没有预设；启用预设后延迟声明出现，呈现延迟仍为 0
    host.configure(&preset(-5.0)).expect("configure");
    assert!(host.latency_frames > 0);
    assert_eq!(host.presentation_latency_frames(), 0);
    assert_eq!(host.state()["effect"]["id"], "pitch-shift");
}

#[test]
fn dll_instance_plays_a_whole_track() {
    for (semitones, chunk) in [(0.0, 512), (0.0, 9999), (-5.0, 9999), (12.0, 61)] {
        let mut host = load(Some(&preset(semitones)), RATE, CHANNELS);
        let input = source(RATE, RATE as usize);
        let heard = host.play_to_end(&input, CHANNELS, chunk).expect("play");
        assert_eq!(heard.len(), input.len(), "{semitones} st, chunk {chunk}");
        assert!(heard.iter().all(|sample| sample.is_finite()));
        if semitones == 0.0 {
            assert_eq!(heard, input, "chunk {chunk}");
        } else {
            assert_ne!(heard, input, "the pitch shift must change the audio");
        }
    }
}

#[test]
fn dll_instance_can_be_recreated_after_the_library_is_gone() {
    // 宿主换预设时会新建整张图：旧实例与旧动态库一起释放，再从磁盘重新加载
    let first = load(Some(&preset(-2.0)), RATE, CHANNELS);
    let latency = first.latency_frames;
    drop(first);
    let mut second = load(Some(&preset(-2.0)), RATE, CHANNELS);
    assert_eq!(second.latency_frames, latency);
    let input = source(RATE, RATE as usize / 2);
    let heard = second.play_to_end(&input, CHANNELS, 4096).expect("play");
    assert_eq!(heard.len(), input.len());
}

fn u16_at(data: &[u8], at: usize) -> usize {
    u16::from_le_bytes(data[at..at + 2].try_into().unwrap()) as usize
}

fn u32_at(data: &[u8], at: usize) -> usize {
    u32::from_le_bytes(data[at..at + 4].try_into().unwrap()) as usize
}

/// 读出 PE 导出表里的名字。
fn pe_exports(data: &[u8]) -> Vec<String> {
    let pe = u32_at(data, 0x3c);
    let sections = u16_at(data, pe + 6);
    let optional = pe + 24;
    let magic = u16_at(data, optional);
    let directories = optional + if magic == 0x20b { 112 } else { 96 };
    let table = optional + u16_at(data, pe + 20);
    let export = u32_at(data, directories);
    assert_ne!(export, 0, "the DLL has no export table");
    // RVA → 文件偏移；落在节之前（头部里）的原样返回
    let to_offset = |rva: usize| {
        for index in 0..sections {
            let header = table + 40 * index;
            let size = u32_at(data, header + 8).max(u32_at(data, header + 16));
            let base = u32_at(data, header + 12);
            if base <= rva && rva < base + size {
                return rva - base + u32_at(data, header + 20);
            }
        }
        rva
    };
    let directory = to_offset(export);
    let names = to_offset(u32_at(data, directory + 32));
    (0..u32_at(data, directory + 24))
        .map(|index| {
            let start = to_offset(u32_at(data, names + 4 * index));
            let end = start + data[start..].iter().position(|&byte| byte == 0).unwrap();
            String::from_utf8_lossy(&data[start..end]).into_owned()
        })
        .collect()
}

/// 动态库只导出宿主要找的入口；多余的导出只会增加加载器的负担与符号冲突面。
#[cfg(windows)]
#[test]
fn dll_exports_only_the_entry_point() {
    let path = dll_path();
    let exports = pe_exports(&std::fs::read(&path).expect("read the DLL"));
    assert_eq!(exports, ["echo_dsp_get_api"], "path: {}", path.display());
}
