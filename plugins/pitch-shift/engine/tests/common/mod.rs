//! 测试侧的宿主替身，逐条对应宿主 `crates/echo-audio/src/dsp/provider.rs`：
//! `ProviderOutputPadding` 负责裁掉启动前缀并记帧账，`NativeDspProvider` 负责按 ABI 调用。
//! 这里只回放调用顺序与裁剪规则，不对 Provider 的内部做任何假设。

#![allow(dead_code)]

use echo_pitch_shift_dsp::{EchoDspApi, EchoDspConfig, EchoDspInfo, PROVIDER_ABI_VERSION};
use libloading::Library;
use serde_json::Value;
use std::ffi::{CStr, CString, c_char, c_void};
use std::ptr::{self, NonNull};

/// 每次排空最多向 Provider 要多少帧，与宿主一致。
const DRAIN_CAPACITY: u32 = 4096;

/// 与宿主 `ProviderOutputPadding` 等价。
#[derive(Default)]
pub struct OutputPadding {
    declared: u32,
    pub remaining: usize,
    effect_id: Option<String>,
    pub epoch: u64,
    input_frames: u64,
    output_frames: u64,
}

impl OutputPadding {
    fn update(&mut self, state: &str, latency: u32) {
        let declared = initial_padding_frames(state, latency);
        let effect_id = serde_json::from_str::<Value>(state)
            .ok()
            .and_then(|value| value.get("effect")?.get("id")?.as_str().map(str::to_owned));
        if declared != self.declared || effect_id != self.effect_id {
            self.declared = declared;
            self.remaining = declared as usize;
            self.effect_id = effect_id;
            self.epoch = self.epoch.wrapping_add(1);
            self.input_frames = 0;
            self.output_frames = 0;
        }
    }

    fn trim(&mut self, samples: &mut Vec<f32>, channels: usize) {
        let channels = channels.max(1);
        let frames = self.remaining.min(samples.len() / channels);
        if frames != 0 {
            let skipped = frames * channels;
            samples.copy_within(skipped.., 0);
            samples.truncate(samples.len() - skipped);
            self.remaining -= frames;
        }
        self.output_frames = self.input_frames.min(
            self.output_frames
                .saturating_add((samples.len() / channels) as u64),
        );
    }
}

fn initial_padding_frames(state: &str, latency: u32) -> u32 {
    serde_json::from_str::<Value>(state)
        .ok()
        .and_then(|value| value.get("initialPaddingFrames")?.as_u64())
        .and_then(|value| u32::try_from(value).ok())
        .filter(|&padding| padding <= latency)
        .unwrap_or_default()
}

fn state_latency_frames(state: &str) -> Option<u32> {
    let value: Value = serde_json::from_str(state).ok()?;
    u32::try_from(value.get("latencyFrames")?.as_u64()?).ok()
}

fn provider_string(value: *const c_char) -> Option<String> {
    (!value.is_null()).then(|| {
        unsafe { CStr::from_ptr(value) }
            .to_string_lossy()
            .into_owned()
    })
}

fn c_string(value: Option<&str>) -> Result<Option<CString>, String> {
    value
        .map(|value| {
            CString::new(value).map_err(|_| "DSP provider config contains NUL".to_string())
        })
        .transpose()
}

fn optional_ptr(value: Option<&CString>) -> *const c_char {
    value.map_or(ptr::null(), |value| value.as_ptr())
}

/// 对应宿主 `load` 里从取 API 表到校验版本与函数齐全的部分。
pub unsafe fn load_api(library: &Library) -> Result<NonNull<EchoDspApi>, String> {
    let get_api: libloading::Symbol<unsafe extern "C" fn() -> *const EchoDspApi> =
        unsafe { library.get(b"echo_dsp_get_api\0") }
            .map_err(|error| format!("DSP provider has no echo_dsp_get_api: {error}"))?;
    let api = NonNull::new(unsafe { get_api() } as *mut EchoDspApi)
        .ok_or_else(|| "DSP provider returned a null API".to_string())?;
    let api_ref = unsafe { api.as_ref() };
    if api_ref.abi_version != PROVIDER_ABI_VERSION {
        return Err(format!(
            "unsupported DSP provider ABI: expected {PROVIDER_ABI_VERSION}, got {}",
            api_ref.abi_version
        ));
    }
    let complete = [
        api_ref.create.is_some(),
        api_ref.process.is_some(),
        api_ref.drain.is_some(),
        api_ref.reset.is_some(),
        api_ref.configure.is_some(),
        api_ref.get_state_json.is_some(),
        api_ref.destroy.is_some(),
    ];
    if complete.contains(&false) {
        return Err("DSP provider API is incomplete".to_string());
    }
    Ok(api)
}

/// 对应宿主 `NativeDspProvider`。
pub struct HostProvider {
    /// 从 DLL 加载时持有动态库，让实例存活期间库不会被卸载。
    pub library: Option<Library>,
    api: NonNull<EchoDspApi>,
    instance: NonNull<c_void>,
    pub latency_frames: u32,
    pub preferred_block_frames: u32,
    pub max_channels: u32,
    pub provider_id: String,
    pub provider_version: String,
    pub manifest_json: String,
    pub state_json: String,
    padding: OutputPadding,
}

impl HostProvider {
    /// 对应宿主 `load` 里 `create` 及其后的校验。`library` 仅在从 DLL 加载时传入。
    pub unsafe fn create(
        api: NonNull<EchoDspApi>,
        library: Option<Library>,
        sample_rate: u32,
        channels: u32,
        preset_json: Option<&str>,
    ) -> Result<Self, String> {
        let api_ref = unsafe { api.as_ref() };
        let preset = c_string(preset_json)?;
        let config = EchoDspConfig {
            abi_version: PROVIDER_ABI_VERSION,
            sample_rate,
            channels,
            preferred_block_frames: 512,
            mode: 0,
            resource_json: ptr::null(),
            preset_json: optional_ptr(preset.as_ref()),
        };
        let mut info = EchoDspInfo {
            abi_version: 0,
            latency_frames: 0,
            preferred_block_frames: 0,
            max_channels: 0,
            provider_id: ptr::null(),
            provider_version: ptr::null(),
            manifest_json: ptr::null(),
            state_json: ptr::null(),
        };
        let instance = unsafe { api_ref.create.expect("validated create")(&config, &mut info) };
        let instance = NonNull::new(instance).ok_or("DSP provider create failed")?;
        if info.abi_version != 0 && info.abi_version != PROVIDER_ABI_VERSION {
            unsafe { api_ref.destroy.expect("validated destroy")(instance.as_ptr()) };
            return Err("DSP provider returned an incompatible instance ABI".to_string());
        }
        if info.max_channels != 0 && channels > info.max_channels {
            unsafe { api_ref.destroy.expect("validated destroy")(instance.as_ptr()) };
            return Err(format!(
                "DSP provider supports at most {} channels, requested {channels}",
                info.max_channels
            ));
        }
        let mut padding = OutputPadding::default();
        let state_json = provider_string(info.state_json).unwrap_or_default();
        padding.update(&state_json, info.latency_frames);
        Ok(Self {
            library,
            api,
            instance,
            latency_frames: info.latency_frames,
            preferred_block_frames: info.preferred_block_frames,
            max_channels: info.max_channels,
            provider_id: provider_string(info.provider_id).unwrap_or_default(),
            provider_version: provider_string(info.provider_version).unwrap_or_default(),
            manifest_json: provider_string(info.manifest_json).unwrap_or_default(),
            state_json,
            padding,
        })
    }

    /// 用进程内的 API 表建实例：`tests/abi.rs` 走这条路，`tests/dll.rs` 走 DLL。
    pub fn in_process(
        api: &'static EchoDspApi,
        sample_rate: u32,
        channels: u32,
        preset_json: Option<&str>,
    ) -> Result<Self, String> {
        let pointer = NonNull::from(api);
        unsafe { Self::create(pointer, None, sample_rate, channels, preset_json) }
    }

    pub fn process(&mut self, samples: &mut [f32], channels: usize) -> Result<(), String> {
        let api = unsafe { self.api.as_ref() };
        let process = api.process.expect("validated process");
        let frames = samples.len() / channels.max(1);
        let result = unsafe {
            process(
                self.instance.as_ptr(),
                samples.as_mut_ptr(),
                frames as u32,
                channels as u32,
            )
        };
        if result < 0 {
            return Err(format!("DSP provider process failed: {result}"));
        }
        self.padding.input_frames = self.padding.input_frames.saturating_add(frames as u64);
        Ok(())
    }

    pub fn reset(&mut self) -> Result<(), String> {
        let api = unsafe { self.api.as_ref() };
        let result = unsafe { api.reset.expect("validated reset")(self.instance.as_ptr()) };
        if result < 0 {
            return Err(format!("DSP provider reset failed: {result}"));
        }
        self.padding.remaining = self.padding.declared as usize;
        self.padding.epoch = self.padding.epoch.wrapping_add(1);
        self.padding.input_frames = 0;
        self.padding.output_frames = 0;
        Ok(())
    }

    pub fn configure(&mut self, preset_json: &str) -> Result<(), String> {
        let value = c_string(Some(preset_json))?;
        let api = unsafe { self.api.as_ref() };
        let result = unsafe {
            api.configure.expect("validated configure")(
                self.instance.as_ptr(),
                value
                    .as_ref()
                    .expect("configure JSON must be present")
                    .as_ptr(),
            )
        };
        if result < 0 {
            return Err(format!("DSP provider configure failed: {result}"));
        }
        self.refresh_state()
    }

    pub fn refresh_state(&mut self) -> Result<(), String> {
        let api = unsafe { self.api.as_ref() };
        let state = unsafe {
            api.get_state_json.expect("validated get_state_json")(self.instance.as_ptr())
        };
        if state.is_null() {
            return Err("DSP provider returned a null state JSON".to_string());
        }
        let state = provider_string(state).unwrap_or_default();
        if let Some(latency) = state_latency_frames(&state) {
            self.latency_frames = latency;
        }
        self.padding.update(&state, self.latency_frames);
        self.state_json = state;
        Ok(())
    }

    /// 曲终排空：不限量，直到 Provider 写不满或交出 0 帧。
    pub fn drain(&mut self, output: &mut Vec<f32>, channels: usize) -> Result<(), String> {
        self.drain_limited(output, channels, None)
    }

    /// 换曲或跳转前排空：只要还欠的源帧与尚未裁掉的填充，与宿主 `drain_pending_source` 一致。
    pub fn drain_pending_source(
        &mut self,
        output: &mut Vec<f32>,
        channels: usize,
    ) -> Result<(), String> {
        let pending = self
            .padding
            .input_frames
            .saturating_sub(self.padding.output_frames);
        let limit = pending.saturating_add(self.padding.remaining as u64);
        self.drain_limited(output, channels, Some(limit))
    }

    fn drain_limited(
        &mut self,
        output: &mut Vec<f32>,
        channels: usize,
        mut limit: Option<u64>,
    ) -> Result<(), String> {
        let api = unsafe { self.api.as_ref() };
        let drain = api.drain.expect("validated drain");
        let channels = channels.max(1);
        let mut buffer = vec![0.0f32; DRAIN_CAPACITY as usize * channels];
        loop {
            let capacity = limit
                .map(|remaining| remaining.min(DRAIN_CAPACITY as u64) as u32)
                .unwrap_or(DRAIN_CAPACITY);
            if capacity == 0 {
                return Ok(());
            }
            let mut written = 0u32;
            let result = unsafe {
                drain(
                    self.instance.as_ptr(),
                    buffer.as_mut_ptr(),
                    capacity,
                    &mut written,
                )
            };
            if result < 0 {
                return Err(format!("DSP provider drain failed: {result}"));
            }
            if written == 0 {
                return Ok(());
            }
            output.extend_from_slice(&buffer[..written as usize * channels]);
            if let Some(remaining) = limit.as_mut() {
                *remaining = remaining.saturating_sub(written as u64);
            }
            if written < capacity {
                return Ok(());
            }
        }
    }

    pub fn trim_output_padding(&mut self, samples: &mut Vec<f32>, channels: usize) {
        self.padding.trim(samples, channels);
    }

    /// 扣掉会被裁掉的填充之后，实际呈现给用户的延迟。
    pub fn presentation_latency_frames(&self) -> u32 {
        self.latency_frames.saturating_sub(self.padding.declared)
    }

    pub fn padding_epoch(&self) -> u64 {
        self.padding.epoch
    }

    pub fn padding_remaining(&self) -> usize {
        self.padding.remaining
    }

    /// 需要绕过替身直接调 ABI 时用。
    pub fn instance_ptr(&mut self) -> *mut c_void {
        self.instance.as_ptr()
    }

    pub fn state(&self) -> Value {
        serde_json::from_str(&self.state_json).expect("state JSON parses")
    }

    pub fn manifest(&self) -> Value {
        serde_json::from_str(&self.manifest_json).expect("manifest JSON parses")
    }

    /// 像宿主播到曲终：按 `chunk` 分块处理并裁掉前缀，然后无限排空（同样裁剪）。
    pub fn play_to_end(
        &mut self,
        source: &[f32],
        channels: usize,
        chunk: usize,
    ) -> Result<Vec<f32>, String> {
        let mut heard = Vec::new();
        for block in source.chunks(chunk * channels) {
            let mut buffer = block.to_vec();
            self.process(&mut buffer, channels)?;
            self.trim_output_padding(&mut buffer, channels);
            heard.extend_from_slice(&buffer);
        }
        let mut tail = Vec::new();
        self.drain(&mut tail, channels)?;
        self.trim_output_padding(&mut tail, channels);
        heard.extend_from_slice(&tail);
        Ok(heard)
    }
}

impl Drop for HostProvider {
    fn drop(&mut self) {
        let api = unsafe { self.api.as_ref() };
        unsafe { api.destroy.expect("validated destroy")(self.instance.as_ptr()) };
    }
}
