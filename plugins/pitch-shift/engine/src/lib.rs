//! EchoMusicNext DSP Provider ABI v2 的变调实现：按半音移调，播放速度不变。
//!
//! 三个 `#[repr(C)]` 结构的布局必须与宿主 `crates/echo-audio/src/dsp/provider.rs` 一致。
//! 缓冲与状态机在 [`engine`]，清单与预设解析在 [`manifest`]。

#![deny(unsafe_op_in_unsafe_fn)]

mod engine;
mod manifest;

use std::ffi::{CStr, CString, c_char, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr;

use engine::PitchShifter;
use manifest::{MANIFEST_JSON, parse_preset};

pub const PROVIDER_ABI_VERSION: u32 = 2;
const PROVIDER_ID: &str = "echo-pitch-shift";
const MAX_CHANNELS: u32 = 2;
/// 超出范围的采样率一律拒绝；宿主会换成 96k / 48k / 44.1k 重试，并在图外侧重采样。
const MIN_SAMPLE_RATE: u32 = 8_000;
const MAX_SAMPLE_RATE: u32 = 384_000;
const DEFAULT_BLOCK_FRAMES: u32 = 512;

#[derive(Debug, PartialEq)]
pub enum Error {
    Engine(String),
    InvalidConfig(String),
    InvalidPreset(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Engine(message) => write!(f, "engine: {message}"),
            Self::InvalidConfig(message) => write!(f, "invalid config: {message}"),
            Self::InvalidPreset(message) => write!(f, "invalid preset: {message}"),
        }
    }
}

#[repr(C)]
pub struct EchoDspConfig {
    pub abi_version: u32,
    pub sample_rate: u32,
    pub channels: u32,
    pub preferred_block_frames: u32,
    pub mode: u32,
    pub resource_json: *const c_char,
    pub preset_json: *const c_char,
}

#[repr(C)]
pub struct EchoDspInfo {
    pub abi_version: u32,
    pub latency_frames: u32,
    pub preferred_block_frames: u32,
    pub max_channels: u32,
    pub provider_id: *const c_char,
    pub provider_version: *const c_char,
    pub manifest_json: *const c_char,
    pub state_json: *const c_char,
}

#[repr(C)]
pub struct EchoDspApi {
    pub abi_version: u32,
    pub create: Option<unsafe extern "C" fn(*const EchoDspConfig, *mut EchoDspInfo) -> *mut c_void>,
    pub process: Option<unsafe extern "C" fn(*mut c_void, *mut f32, u32, u32) -> i32>,
    pub drain: Option<unsafe extern "C" fn(*mut c_void, *mut f32, u32, *mut u32) -> i32>,
    pub reset: Option<unsafe extern "C" fn(*mut c_void) -> i32>,
    pub configure: Option<unsafe extern "C" fn(*mut c_void, *const c_char) -> i32>,
    pub get_state_json: Option<unsafe extern "C" fn(*mut c_void) -> *const c_char>,
    pub destroy: Option<unsafe extern "C" fn(*mut c_void)>,
}

/// `create` 入参的普通副本：去掉裸指针，校验可以在安全代码里做。
struct Spawn {
    abi_version: u32,
    sample_rate: u32,
    channels: u32,
    preferred_block_frames: u32,
}

struct Instance {
    channels: usize,
    preferred_block_frames: u32,
    shifter: PitchShifter,
    /// `EchoDspInfo` 里的指针在实例存活期间会被宿主反复读取，所以字符串由实例持有。
    provider_id: CString,
    provider_version: CString,
    manifest_json: CString,
    /// 至少要活到下一次 `configure`，同样放在实例里。
    state_json: CString,
    /// panic 过一次之后拒绝继续处理：宿主收到负值会禁用本 Provider。
    failed: bool,
}

impl Instance {
    fn new(spawn: Spawn, preset_json: Option<&str>) -> Result<Self, Error> {
        if spawn.abi_version != PROVIDER_ABI_VERSION {
            return Err(Error::InvalidConfig(format!(
                "unsupported ABI {}",
                spawn.abi_version
            )));
        }
        if spawn.channels == 0 || spawn.channels > MAX_CHANNELS {
            return Err(Error::InvalidConfig(format!(
                "unsupported channel count {}",
                spawn.channels
            )));
        }
        if !(MIN_SAMPLE_RATE..=MAX_SAMPLE_RATE).contains(&spawn.sample_rate) {
            return Err(Error::InvalidConfig(format!(
                "unsupported sample rate {}",
                spawn.sample_rate
            )));
        }
        let preset = parse_preset(preset_json)?;
        let shifter =
            PitchShifter::new(spawn.sample_rate as usize, spawn.channels as usize, preset)?;
        let state_json = CString::new(shifter.state_json()).expect("state JSON contains no NUL");
        Ok(Self {
            channels: spawn.channels as usize,
            preferred_block_frames: if spawn.preferred_block_frames == 0 {
                DEFAULT_BLOCK_FRAMES
            } else {
                spawn.preferred_block_frames
            },
            shifter,
            provider_id: CString::new(PROVIDER_ID).expect("provider id contains no NUL"),
            provider_version: CString::new(env!("CARGO_PKG_VERSION"))
                .expect("version contains no NUL"),
            manifest_json: CString::new(MANIFEST_JSON).expect("manifest contains no NUL"),
            state_json,
            failed: false,
        })
    }

    fn configure(&mut self, preset_json: Option<&str>) -> Result<(), Error> {
        let preset = parse_preset(preset_json)?;
        self.shifter.configure(preset)?;
        self.state_json =
            CString::new(self.shifter.state_json()).expect("state JSON contains no NUL");
        Ok(())
    }

    fn fill_info(&self, info: &mut EchoDspInfo) {
        info.abi_version = PROVIDER_ABI_VERSION;
        info.latency_frames = self.shifter.latency_frames();
        info.preferred_block_frames = self.preferred_block_frames;
        info.max_channels = MAX_CHANNELS;
        info.provider_id = self.provider_id.as_ptr();
        info.provider_version = self.provider_version.as_ptr();
        info.manifest_json = self.manifest_json.as_ptr();
        info.state_json = self.state_json.as_ptr();
    }
}

unsafe extern "C" fn create(config: *const EchoDspConfig, info: *mut EchoDspInfo) -> *mut c_void {
    if config.is_null() || info.is_null() {
        return ptr::null_mut();
    }
    let spawn = unsafe {
        Spawn {
            abi_version: (*config).abi_version,
            sample_rate: (*config).sample_rate,
            channels: (*config).channels,
            preferred_block_frames: (*config).preferred_block_frames,
        }
    };
    let preset_json = unsafe { read_cstr((*config).preset_json) };
    // 宿主协商采样率时会连续 create 多个候选，失败只表示「这个采样率不行」。
    let instance = catch_unwind(AssertUnwindSafe(|| {
        Instance::new(spawn, preset_json.as_deref())
    }))
    .ok()
    .and_then(Result::ok);
    let Some(instance) = instance else {
        return ptr::null_mut();
    };
    unsafe { instance.fill_info(&mut *info) };
    Box::into_raw(Box::new(instance)) as *mut c_void
}

unsafe extern "C" fn process(
    instance: *mut c_void,
    samples: *mut f32,
    frames: u32,
    channels: u32,
) -> i32 {
    if frames == 0 {
        return 0;
    }
    guarded(instance, |state| {
        if samples.is_null() || channels as usize != state.channels {
            return Err(Error::InvalidConfig(
                "process arguments do not match the instance".into(),
            ));
        }
        let buffer =
            unsafe { std::slice::from_raw_parts_mut(samples, frames as usize * state.channels) };
        state.shifter.process(buffer)
    })
    .map_or(-1, |()| 0)
}

unsafe extern "C" fn drain(
    instance: *mut c_void,
    out: *mut f32,
    capacity: u32,
    written_frames: *mut u32,
) -> i32 {
    if !written_frames.is_null() {
        unsafe { *written_frames = 0 };
    }
    guarded(instance, |state| {
        if out.is_null() || written_frames.is_null() {
            return Err(Error::InvalidConfig(
                "drain arguments must not be null".into(),
            ));
        }
        let frames = if capacity == 0 {
            0
        } else {
            let buffer =
                unsafe { std::slice::from_raw_parts_mut(out, capacity as usize * state.channels) };
            state.shifter.drain(buffer, capacity as usize)?
        };
        unsafe { *written_frames = frames as u32 };
        Ok(())
    })
    .map_or(-1, |()| 0)
}

unsafe extern "C" fn reset(instance: *mut c_void) -> i32 {
    guarded(instance, |state| state.shifter.reset()).map_or(-1, |()| 0)
}

unsafe extern "C" fn configure(instance: *mut c_void, preset_json: *const c_char) -> i32 {
    let preset_json = unsafe { read_cstr(preset_json) };
    guarded(instance, |state| state.configure(preset_json.as_deref())).map_or(-1, |()| 0)
}

unsafe extern "C" fn get_state_json(instance: *mut c_void) -> *const c_char {
    guarded(instance, |state| Ok(state.state_json.as_ptr())).unwrap_or(ptr::null())
}

unsafe extern "C" fn destroy(instance: *mut c_void) {
    if instance.is_null() {
        return;
    }
    unsafe { drop(Box::from_raw(instance as *mut Instance)) };
}

/// 调用实例方法并兜住 panic。实例为空、曾 panic 或调用失败都返回 `Err(-1)`：
/// 宿主据此禁用 Provider 并报错，而不是被异常带走整个播放器。
///
/// # Safety
///
/// `instance` 必须是 `create` 返回、且尚未传给 `destroy` 的指针。
fn guarded<T>(
    instance: *mut c_void,
    body: impl FnOnce(&mut Instance) -> Result<T, Error>,
) -> Result<T, i32> {
    unsafe {
        if instance.is_null() {
            return Err(-1);
        }
        let state = instance as *mut Instance;
        if (*state).failed {
            return Err(-1);
        }
        match catch_unwind(AssertUnwindSafe(|| body(&mut *state))) {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(_)) => Err(-1),
            Err(_) => {
                (*state).failed = true;
                Err(-1)
            }
        }
    }
}

/// # Safety
///
/// `pointer` 为空或指向以 NUL 结尾的字符串。
unsafe fn read_cstr(pointer: *const c_char) -> Option<String> {
    if pointer.is_null() {
        return None;
    }
    Some(
        unsafe { CStr::from_ptr(pointer) }
            .to_string_lossy()
            .into_owned(),
    )
}

static API: EchoDspApi = EchoDspApi {
    abi_version: PROVIDER_ABI_VERSION,
    create: Some(create),
    process: Some(process),
    drain: Some(drain),
    reset: Some(reset),
    configure: Some(configure),
    get_state_json: Some(get_state_json),
    destroy: Some(destroy),
};

/// ABI 表。集成测试经它调用，与宿主经 `echo_dsp_get_api()` 拿到的是同一份。
pub fn api() -> &'static EchoDspApi {
    &API
}

#[unsafe(no_mangle)]
pub extern "C" fn echo_dsp_get_api() -> *const EchoDspApi {
    &API
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 「Provider 出错不能带崩播放器」全靠 panic 兜底：接住、返回 −1、之后一律失败。
    /// 这条路径只能在 crate 内测，而且必须在 release（带 LTO）下也成立。
    #[test]
    fn panics_are_contained_and_poison_the_instance() {
        let spawn = Spawn {
            abi_version: PROVIDER_ABI_VERSION,
            sample_rate: 48_000,
            channels: 2,
            preferred_block_frames: 512,
        };
        let instance =
            Box::into_raw(Box::new(Instance::new(spawn, None).expect("instance"))) as *mut c_void;
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let results = std::panic::catch_unwind(AssertUnwindSafe(|| {
            let poisoned = guarded(instance, |_| -> Result<(), Error> { panic!("boom") });
            let mut samples = [0.0; 8];
            let process = API.process.expect("process");
            let after = unsafe { process(instance, samples.as_mut_ptr(), 4, 2) };
            let still_failing = guarded(instance, |_| Ok(1));
            (poisoned, after, still_failing)
        }));
        std::panic::set_hook(hook);
        // 兜底本身不能 panic；一旦 panic，上面的 hook 已恢复，这里直接失败
        let (poisoned, after, still_failing) = results.expect("catch_unwind must contain panics");
        assert_eq!(poisoned, Err(-1));
        assert_eq!(after, -1);
        assert_eq!(still_failing, Err(-1));
        unsafe { destroy(instance) };
    }
}
