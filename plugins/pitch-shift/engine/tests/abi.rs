//! 通过 ABI 表回放宿主的调用方式（`tests/common` 是宿主 `provider.rs` 的替身）：
//! 导入探测、启用预设、分块处理并裁掉前缀、曲终排空、跳转时的限量排空。
//! 与宿主拿到的是同一张函数表，只是没有经过动态库。

mod common;

use common::HostProvider;
use echo_pitch_shift_dsp::{EchoDspConfig, EchoDspInfo, PROVIDER_ABI_VERSION, api};
use serde_json::{Value, json};
use std::f64::consts::TAU;
use std::ffi::{CStr, CString, c_void};
use std::ptr;

const RATE: u32 = 48_000;
const CHANNELS: usize = 2;

/// 宿主 `PlaybackAudioControls::setProviderControl` 写出的预设 JSON。
fn preset(semitones: f64, formant: bool) -> String {
    json!({
        "presetId": "pitch-shift",
        "controls": {
            "semitones": { "value": semitones },
            "formant": { "value": formant },
        }
    })
    .to_string()
}

/// 左右声道内容不同，声道接错会立刻暴露。
fn source(rate: u32, frames: usize) -> Vec<f32> {
    (0..frames)
        .flat_map(|frame| {
            let t = frame as f64 / rate as f64;
            let left = 0.4 * (t * 220.0 * TAU).sin() + 0.2 * (t * 523.0 * TAU).sin();
            let right = 0.35 * (t * 330.0 * TAU).sin() + 0.1;
            [left as f32, right as f32]
        })
        .collect()
}

fn blank_info() -> EchoDspInfo {
    EchoDspInfo {
        abi_version: 0,
        latency_frames: 0,
        preferred_block_frames: 0,
        max_channels: 0,
        provider_id: ptr::null(),
        provider_version: ptr::null(),
        manifest_json: ptr::null(),
        state_json: ptr::null(),
    }
}

fn config(abi: u32, rate: u32, channels: u32, block: u32, mode: u32) -> EchoDspConfig {
    EchoDspConfig {
        abi_version: abi,
        sample_rate: rate,
        channels,
        preferred_block_frames: block,
        mode,
        resource_json: ptr::null(),
        preset_json: ptr::null(),
    }
}

fn active(preset_json: &str, rate: u32, channels: usize) -> HostProvider {
    HostProvider::in_process(api(), rate, channels as u32, Some(preset_json)).expect("create")
}

#[test]
fn api_table_matches_the_host_contract() {
    let table = api();
    assert_eq!(table.abi_version, PROVIDER_ABI_VERSION);
    assert!(table.create.is_some());
    assert!(table.process.is_some());
    assert!(table.drain.is_some());
    assert!(table.reset.is_some());
    assert!(table.configure.is_some());
    assert!(table.get_state_json.is_some());
    assert!(table.destroy.is_some());
}

#[test]
fn create_fills_the_info_block_the_way_the_host_expects() {
    let table = api();
    // 宿主固定要 512；0 表示不指定，由 Provider 自己定
    for (asked, reported) in [(0, 512), (1024, 1024)] {
        let mut info = blank_info();
        // mode = 1 是扬声器；Provider 不区分输出场景，两种都接受
        let instance = unsafe { table.create.unwrap()(&config(2, RATE, 2, asked, 1), &mut info) };
        assert!(!instance.is_null());
        unsafe {
            let string = |pointer| CStr::from_ptr(pointer).to_string_lossy().into_owned();
            assert_eq!(info.abi_version, PROVIDER_ABI_VERSION);
            assert_eq!(info.latency_frames, 0);
            assert_eq!(info.preferred_block_frames, reported);
            assert_eq!(info.max_channels, 2);
            assert_eq!(string(info.provider_id), "echo-pitch-shift");
            assert_eq!(string(info.provider_version), env!("CARGO_PKG_VERSION"));
            assert!(serde_json::from_str::<Value>(&string(info.manifest_json)).is_ok());

            // 清单与身份字符串由实例持有：宿主在 configure 之后仍会用旧指针读它们
            let provider_id = info.provider_id;
            let manifest_json = info.manifest_json;
            let before = serde_json::from_str::<Value>(&string(info.state_json)).unwrap();
            assert_eq!(before["effect"]["id"], "passthrough");
            // 宿主传的是以 NUL 结尾的 C 字符串
            let preset = CString::new(preset(-3.0, false)).unwrap();
            assert_eq!(table.configure.unwrap()(instance, preset.as_ptr()), 0);
            let after =
                serde_json::from_str::<Value>(&string(table.get_state_json.unwrap()(instance)))
                    .unwrap();
            assert_eq!(after["controls"]["semitones"]["value"], -3.0);
            assert_eq!(string(provider_id), "echo-pitch-shift");
            assert!(serde_json::from_str::<Value>(&string(manifest_json)).is_ok());
            table.destroy.unwrap()(instance);
        }
    }
}

#[test]
fn create_rejects_unsupported_configs_and_presets() {
    let table = api();
    let create = table.create.unwrap();
    for (abi, rate, channels) in [
        (1, RATE, 2),
        (3, RATE, 2),
        (2, 0, 2),
        (2, 7_999, 2),
        (2, 384_001, 2),
        (2, RATE, 0),
        (2, RATE, 3),
    ] {
        let mut info = blank_info();
        let instance = unsafe { create(&config(abi, rate, channels, 512, 0), &mut info) };
        assert!(instance.is_null(), "abi {abi}, {rate} Hz, {channels} ch");
    }
    for preset in [
        "not json",
        "[]",
        r#"{"presetId":"other"}"#,
        r#"{"presetId":"pitch-shift","controls":{"formant":{"value":1}}}"#,
    ] {
        assert!(
            HostProvider::in_process(api(), RATE, 2, Some(preset)).is_err(),
            "{preset}"
        );
    }
    // 边界上的采样率可用
    for rate in [8_000u32, 384_000] {
        assert!(
            HostProvider::in_process(api(), rate, 2, None).is_ok(),
            "{rate} Hz"
        );
    }
}

#[test]
fn probe_without_preset_passes_audio_untouched() {
    // 导入时宿主用 48k、双声道、空指针调一次 create 做探测
    let mut host = HostProvider::in_process(api(), RATE, CHANNELS as u32, None).expect("probe");
    assert_eq!(host.provider_id, "echo-pitch-shift");
    assert_eq!(host.provider_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(host.max_channels, CHANNELS as u32);
    assert_eq!(host.preferred_block_frames, 512);
    assert_eq!(host.latency_frames, 0);
    assert_eq!(host.presentation_latency_frames(), 0);
    assert_eq!(host.state()["effect"]["id"], "passthrough");
    assert_eq!(host.state()["latencyFrames"], 0);

    let input = source(RATE, 10_000);
    let mut buffer = input.clone();
    host.process(&mut buffer, CHANNELS).expect("process");
    assert_eq!(buffer, input);
    let mut tail = Vec::new();
    host.drain(&mut tail, CHANNELS).expect("drain");
    assert!(tail.is_empty());
}

#[test]
fn manifest_passes_the_hosts_import_and_control_checks() {
    let host = HostProvider::in_process(api(), RATE, CHANNELS as u32, None).expect("probe");
    assert!(host.provider_id.len() <= 256);
    let manifest = host.manifest();
    assert_eq!(manifest["schemaVersion"], 1);
    assert!(
        manifest["displayName"]
            .as_str()
            .is_some_and(|name| !name.is_empty())
    );
    assert_eq!(manifest["resources"], json!([]));
    let presets = manifest["presets"].as_array().expect("presets");
    assert_eq!(presets.len(), 1);
    assert_eq!(presets[0]["id"], "pitch-shift");
    assert!(
        presets[0]["label"]
            .as_str()
            .is_some_and(|label| !label.is_empty())
    );

    let controls = presets[0]["controls"].as_array().expect("controls");
    assert_eq!(controls.len(), 2);
    for control in controls {
        assert_eq!(control["ownership"], "provider", "{control}");
        for key in ["id", "label", "type"] {
            assert!(
                control[key].as_str().is_some_and(|value| !value.is_empty()),
                "{key}"
            );
        }
        match control["type"].as_str().expect("type") {
            "number" => {
                let range = &control["range"];
                let (min, max, step) = (
                    range["min"].as_f64().expect("min"),
                    range["max"].as_f64().expect("max"),
                    range["step"].as_f64().expect("step"),
                );
                let default = control["defaultValue"].as_f64().expect("defaultValue");
                assert!(min < max && step > 0.0);
                // 默认值必须在范围内且落在步进网格上，否则宿主拒绝下发
                assert!((min..=max).contains(&default));
                let ticks = (default - min) / step;
                assert!((ticks - ticks.round()).abs() < 1e-8);
                assert_eq!(range["minLabel"], "-12");
                assert_eq!(range["maxLabel"], "+12");
            }
            "boolean" => {
                assert!(control["defaultValue"].is_boolean());
                assert!(
                    control.get("options").is_none(),
                    "boolean 控件不能带 options"
                );
            }
            other => panic!("unexpected control type {other}"),
        }
    }
}

#[test]
fn host_hears_the_source_at_zero_semitones() {
    for (channels, chunk) in [
        (CHANNELS, 1),
        (CHANNELS, 61),
        (CHANNELS, 512),
        (CHANNELS, 4096),
        (CHANNELS, 30_000),
        (1, 3307),
    ] {
        let mut host = active(&preset(0.0, false), RATE, channels);
        assert!(host.latency_frames > 0, "the preset declares its padding");
        assert_eq!(host.presentation_latency_frames(), 0);
        let input = source(RATE, RATE as usize);
        let heard = host.play_to_end(&input, channels, chunk).expect("play");
        assert_eq!(heard, input, "{channels} ch, chunk {chunk}");
    }
}

#[test]
fn short_track_shorter_than_the_padding_survives() {
    let mut host = active(&preset(0.0, false), RATE, CHANNELS);
    assert!(host.latency_frames > 100);
    let input = source(RATE, 100);
    assert_eq!(
        host.play_to_end(&input, CHANNELS, 100).expect("play"),
        input
    );
}

#[test]
fn every_pitch_delivers_the_source_length_with_no_presentation_delay() {
    for semitones in [-12.0, -5.0, 12.0] {
        for formant in [false, true] {
            for chunk in [7, 9999] {
                let mut host = active(&preset(semitones, formant), RATE, CHANNELS);
                let state = host.state();
                assert_eq!(state["latencyFrames"], host.latency_frames);
                assert_eq!(state["initialPaddingFrames"], host.latency_frames);
                assert_eq!(state["effect"]["id"], "pitch-shift");
                assert_eq!(state["controls"]["semitones"]["value"], semitones);
                assert_eq!(state["controls"]["formant"]["value"], formant);
                assert_eq!(host.presentation_latency_frames(), 0);

                let input = source(RATE, RATE as usize);
                let heard = host.play_to_end(&input, CHANNELS, chunk).expect("play");
                assert_eq!(heard.len(), input.len(), "{semitones} st, chunk {chunk}");
                assert!(heard.iter().all(|sample| sample.is_finite()));
                // 左右声道仍然不同：没有把声道接错或混成一个
                let distinct = heard
                    .chunks_exact(CHANNELS)
                    .filter(|pair| pair[0] != pair[1])
                    .count();
                assert!(distinct > input.len() / 4, "{semitones} st");
            }
        }
    }
}

#[test]
fn control_changes_keep_the_delay_declaration_and_the_epoch() {
    let mut host = active(&preset(0.0, false), RATE, CHANNELS);
    let (latency, epoch) = (host.latency_frames, host.padding_epoch());
    let input = source(RATE, 2 * RATE as usize);
    let mut heard = Vec::new();
    let third = input.len() / 3 / CHANNELS * CHANNELS;
    for (block, next) in [
        &input[..third],
        &input[third..2 * third],
        &input[2 * third..],
    ]
    .into_iter()
    .zip([-4.0, 0.0, -12.0])
    {
        let mut buffer = block.to_vec();
        host.process(&mut buffer, CHANNELS).expect("process");
        host.trim_output_padding(&mut buffer, CHANNELS);
        heard.extend_from_slice(&buffer);
        host.configure(&preset(next, false)).expect("configure");
        // 任何一项变化都会让宿主重新裁剪前缀，输出就会缺一段
        assert_eq!(host.state()["effect"]["id"], "pitch-shift");
        assert_eq!(host.state()["initialPaddingFrames"], latency);
        assert_eq!(host.latency_frames, latency);
        assert_eq!(host.padding_epoch(), epoch);
    }
    let mut tail = Vec::new();
    host.drain(&mut tail, CHANNELS).expect("drain");
    host.trim_output_padding(&mut tail, CHANNELS);
    heard.extend_from_slice(&tail);
    assert_eq!(heard.len(), input.len());
    assert!(heard.iter().all(|sample| sample.is_finite()));
}

#[test]
fn rejected_configure_leaves_the_instance_usable() {
    let mut host = active(&preset(0.0, false), RATE, CHANNELS);
    for bad in [
        "not json",
        r#"{"presetId":"other"}"#,
        r#"{"presetId":"pitch-shift","controls":{"formant":{"value":1}}}"#,
    ] {
        assert!(host.configure(bad).is_err(), "{bad}");
        assert_eq!(host.state()["controls"]["semitones"]["value"], 0.0);
    }
    let input = source(RATE, RATE as usize);
    let (head, rest) = input.split_at(5000 * CHANNELS);
    let mut heard = Vec::new();
    for block in [head, rest] {
        let mut buffer = block.to_vec();
        host.process(&mut buffer, CHANNELS).expect("process");
        host.trim_output_padding(&mut buffer, CHANNELS);
        heard.extend_from_slice(&buffer);
    }
    let mut tail = Vec::new();
    host.drain(&mut tail, CHANNELS).expect("drain");
    host.trim_output_padding(&mut tail, CHANNELS);
    heard.extend_from_slice(&tail);
    assert_eq!(heard, input);
}

#[test]
fn reset_rearms_the_padding() {
    let mut host = active(&preset(0.0, false), RATE, CHANNELS);
    let input = source(RATE, RATE as usize);
    assert_eq!(
        host.play_to_end(&input, CHANNELS, 4096).expect("play"),
        input
    );
    assert_eq!(host.padding_remaining(), 0);
    host.reset().expect("reset");
    assert_eq!(host.padding_remaining(), host.latency_frames as usize);
    assert_eq!(host.play_to_end(&input, CHANNELS, 61).expect("play"), input);
}

#[test]
fn seek_hands_the_host_the_frames_it_is_owed() {
    // 填充已裁完时跳转：宿主用 drain_pending_source 取回还欠着的最后一段
    let mut host = active(&preset(0.0, false), RATE, CHANNELS);
    let padding = host.padding_remaining();
    let input = source(RATE, RATE as usize);
    let delivered = input.len() - padding * CHANNELS;

    let mut buffer = input.clone();
    host.process(&mut buffer, CHANNELS).expect("process");
    host.trim_output_padding(&mut buffer, CHANNELS);
    assert_eq!(buffer, input[..delivered]);

    let mut tail = Vec::new();
    host.drain_pending_source(&mut tail, CHANNELS)
        .expect("drain");
    assert_eq!(tail.len(), padding * CHANNELS);
    host.trim_output_padding(&mut tail, CHANNELS);
    assert_eq!(tail, input[delivered..]);

    let mut more = Vec::new();
    host.drain_pending_source(&mut more, CHANNELS)
        .expect("drain");
    assert!(more.is_empty());
}

#[test]
fn seek_before_the_padding_is_gone_drains_padding_plus_owed_frames() {
    // 曲目比填充还短：处理过的帧全被当作填充裁掉，跳转时要把它们连同剩余填充一起取回
    let mut host = active(&preset(-5.0, false), RATE, CHANNELS);
    let padding = host.padding_remaining();
    let input = source(RATE, 100);

    let mut buffer = input.clone();
    host.process(&mut buffer, CHANNELS).expect("process");
    host.trim_output_padding(&mut buffer, CHANNELS);
    assert!(buffer.is_empty());
    assert_eq!(host.padding_remaining(), padding - 100);

    let mut tail = Vec::new();
    host.drain_pending_source(&mut tail, CHANNELS)
        .expect("drain");
    assert_eq!(tail.len(), padding * CHANNELS);
    host.trim_output_padding(&mut tail, CHANNELS);
    assert_eq!(tail.len(), input.len());
    assert!(tail.iter().all(|sample| sample.is_finite()));

    let mut more = Vec::new();
    host.drain_pending_source(&mut more, CHANNELS)
        .expect("drain");
    assert!(more.is_empty());
}

#[test]
fn low_sample_rates_survive_the_hosts_drain_calls() {
    // 宿主每次排空要 4096 帧；采样率越低内部块越小，Provider 必须自己分块
    for rate in [8_000u32, 16_000, 22_050, 32_000] {
        for semitones in [0.0, -5.0] {
            let mut host = active(&preset(semitones, false), rate, CHANNELS);
            let input = source(rate, rate as usize);
            let heard = host.play_to_end(&input, CHANNELS, 9999).expect("play");
            assert_eq!(heard.len(), input.len(), "{rate} Hz, {semitones} st");
            assert!(heard.iter().all(|sample| sample.is_finite()));
            if semitones == 0.0 {
                assert_eq!(heard, input, "{rate} Hz");
            }
        }
    }
}

#[test]
fn bad_calls_fail_without_breaking_the_instance() {
    let mut host = active(&preset(0.0, false), RATE, CHANNELS);
    let instance = host.instance_ptr();
    let table = api();
    let (process, drain) = (table.process.unwrap(), table.drain.unwrap());
    let mut buffer = source(RATE, 16);

    // 帧数为 0：无事发生
    assert_eq!(
        unsafe { process(instance, buffer.as_mut_ptr(), 0, CHANNELS as u32) },
        0
    );
    // 声道数与实例不符
    assert_eq!(unsafe { process(instance, buffer.as_mut_ptr(), 16, 1) }, -1);
    // 排空的输出指针与帧数指针都不能为空；失败时帧数被清零
    let mut written = 99u32;
    assert_eq!(
        unsafe { drain(instance, ptr::null_mut(), 16, &mut written) },
        -1
    );
    assert_eq!(written, 0);
    assert_eq!(
        unsafe { drain(instance, buffer.as_mut_ptr(), 8, ptr::null_mut()) },
        -1
    );

    // 空实例指针：每个入口都返回失败，不能崩溃
    let null: *mut c_void = ptr::null_mut();
    assert_eq!(
        unsafe { process(null, buffer.as_mut_ptr(), 16, CHANNELS as u32) },
        -1
    );
    assert_eq!(
        unsafe { drain(null, buffer.as_mut_ptr(), 8, &mut written) },
        -1
    );
    assert_eq!(unsafe { table.reset.unwrap()(null) }, -1);
    assert_eq!(unsafe { table.configure.unwrap()(null, ptr::null()) }, -1);
    assert!(unsafe { table.get_state_json.unwrap()(null) }.is_null());
    unsafe { table.destroy.unwrap()(null) };

    // 实例照常工作
    let input = source(RATE, 1000);
    assert_eq!(
        host.play_to_end(&input, CHANNELS, 128).expect("play"),
        input
    );
}
