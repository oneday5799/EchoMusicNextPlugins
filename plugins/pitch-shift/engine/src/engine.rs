//! 变调内核：Spectral 相位声码器 + 恒定延迟的双路径混合。
//!
//! ABI 要求 `process` 原地处理、帧数不变，而相位声码器有内部延迟且输出是突发式的，
//! 所以两条路径的信号都先进入预填了静音的环形缓冲，每次进多少帧就取多少帧。
//! 这段静音通过 `latencyFrames` / `initialPaddingFrames` 上报，宿主在输出头部裁掉，
//! 呈现延迟因此为 0。整个生命周期只需守住一条不变量：
//!
//! > Provider 一生输出 = `latency` 帧填充 + 收到的源帧总数。
//!
//! 两个环都预填到「第 n 个输出槽位对应源第 `n − latency` 帧」：
//!
//! * 直通环预填 `latency` 帧静音，随后是原样的输入。
//! * 引擎环预填 `latency + interval` 帧。引擎把当前分析窗的合成结果叠在 OLA 缓冲区下标 0 处、
//!   再取走最前面的一个步长，所以它的第 k 帧输出对应源第 `k + interval` 帧；多出的预填
//!   把这层固有延迟也抵消掉。
//!
//! 音调为 0 时只走直通路径，输出比特级不变。两条路径时间对齐，切换时按等功率交叉淡化过渡；
//! 引擎在预设模式下始终被馈送，切到非 0 音调时它已经就绪。

#![forbid(unsafe_code)]

use serde_json::json;
use soundtouch_rs::{SpectralPreset, SpectralStretch};

use crate::{Error, manifest::Preset};

pub struct PitchShifter {
    channels: usize,
    sample_rate: usize,
    /// 声明的延迟帧数，同时是启动前缀帧数。
    latency: usize,
    /// 引擎固有延迟：输出第 k 帧对应源第 `k + engine_latency` 帧，等于一个步长。
    engine_latency: usize,
    /// 单次送入引擎的最大帧数；宿主一次给再多也按它分块，暂存与环形缓冲的占用因此有上界。
    sub_block: usize,
    fade_frames: usize,
    preset: Preset,
    engine: SpectralStretch,
    /// 引擎输出，容量 `2 × latency`。
    engine_ring: FrameRing,
    /// 延迟后的直通信号，容量 `2 × latency`。
    direct_ring: FrameRing,
    /// 平面布局的输入暂存（声道 × sub_block）。
    input_planar: Vec<f32>,
    /// 平面布局的引擎拉取暂存（声道 × sub_block）。
    pull_planar: Vec<f32>,
    /// 交错布局的引擎输出暂存（sub_block × 声道）。
    engine_out: Vec<f32>,
    /// 当前混合权重：0 全直通，1 全引擎。
    wet: f32,
    wet_target: f32,
    source_frames: u64,
    output_frames: u64,
    flushed: bool,
    finished: bool,
    /// 引擎环不足、被迫补零的帧数。正常为 0，只用于诊断。
    underflows: u64,
}

impl PitchShifter {
    pub fn new(sample_rate: usize, channels: usize, preset: Preset) -> Result<Self, Error> {
        if channels == 0 {
            return Err(Error::InvalidConfig("channels must be positive".into()));
        }
        if sample_rate == 0 {
            return Err(Error::InvalidConfig("sample rate must be positive".into()));
        }
        let engine = SpectralStretch::builder(channels, sample_rate)
            .preset(SpectralPreset::Default)
            .tempo(1.0)
            .pitch(1.0)
            .build()
            .map_err(engine_error)?;
        // 引擎攒够 block + interval 帧才处理，之后每进一个步长出一个步长，内部滞留不到
        // block + interval 帧。引擎环要预填 latency + interval 帧，不下溢要求它不小于最大
        // 滞留量，即 latency ≥ block；取 2 × (block + interval) 留足余量。
        let sub_block = engine.block_samples() + engine.interval_samples();
        let latency = 2 * sub_block;
        let engine_latency = engine.interval_samples();
        let mut shifter = Self {
            channels,
            sample_rate,
            latency,
            engine_latency,
            sub_block,
            fade_frames: engine.interval_samples(),
            preset,
            engine,
            engine_ring: FrameRing::new(2 * latency, channels),
            direct_ring: FrameRing::new(2 * latency, channels),
            input_planar: vec![0.0; channels * sub_block],
            pull_planar: vec![0.0; channels * sub_block],
            engine_out: vec![0.0; channels * sub_block],
            wet: 0.0,
            wet_target: 0.0,
            source_frames: 0,
            output_frames: 0,
            flushed: false,
            finished: false,
            underflows: 0,
        };
        shifter.warm_up()?;
        shifter.apply_settings();
        shifter.reset_stream()?;
        Ok(shifter)
    }

    /// 宿主改控件时调用：同一预设内只换参数，音频流不中断。
    pub fn configure(&mut self, preset: Preset) -> Result<(), Error> {
        let was_active = self.is_active();
        self.preset = preset;
        self.apply_settings();
        if was_active != self.is_active() {
            // 延迟声明随模式变化，宿主会重新裁剪前缀，这里必须重新预填。
            self.reset_stream()?;
        }
        Ok(())
    }

    /// 回到刚创建时的流状态；当前设置保留。
    pub fn reset(&mut self) -> Result<(), Error> {
        self.reset_stream()
    }

    /// 原地处理一块交错 PCM。没有预设时原样保留，不做任何拷贝。
    pub fn process(&mut self, samples: &mut [f32]) -> Result<(), Error> {
        if !self.is_active() {
            return Ok(());
        }
        let width = self.sub_block * self.channels;
        for block in samples.chunks_mut(width) {
            self.run_block(block)?;
        }
        Ok(())
    }

    /// 曲终排空：交出还欠的源帧。宿主每次最多要 `capacity` 帧，写不满或返回 0 即停止。
    /// `out` 必须能放 `capacity × channels` 个采样。
    pub fn drain(&mut self, out: &mut [f32], capacity: usize) -> Result<usize, Error> {
        if !self.is_active() || self.finished || capacity == 0 {
            return Ok(0);
        }
        if !self.flushed {
            self.engine.flush().map_err(engine_error)?;
            self.flushed = true;
            self.pull_engine()?;
        }
        // 直通环里只剩还没输出的源帧，湿路径欠的那部分此刻都已在引擎环里，不需要再等。
        let request = capacity.min(self.pending()).min(self.direct_ring.len);
        let mut written = 0;
        for block in out[..request * self.channels].chunks_mut(self.sub_block * self.channels) {
            let frames = block.len() / self.channels;
            self.direct_ring.pop(block);
            self.take_engine(frames);
            self.mix(block, frames);
            written += frames;
        }
        self.output_frames += written as u64;
        if self.pending() == 0 {
            self.finished = true;
        }
        Ok(written)
    }

    /// 上报给宿主的延迟。填充前缀会被宿主裁掉，所以它同时也是 `initialPaddingFrames`。
    pub fn latency_frames(&self) -> u32 {
        if self.is_active() {
            self.latency as u32
        } else {
            0
        }
    }

    /// 宿主在每次 `configure` 后重新读取。同一预设内 `effect.id` 与延迟声明必须保持不变，
    /// 其中任何一个变化都会让宿主重新裁剪前缀。
    pub fn state_json(&self) -> String {
        match self.preset {
            Preset::Bypass => json!({
                "schemaVersion": 1,
                "effect": { "id": "passthrough", "name": "直通" },
                "latencyFrames": 0,
                "controls": {},
            }),
            Preset::Pitch(settings) => json!({
                "schemaVersion": 1,
                "effect": { "id": crate::manifest::PRESET_ID, "name": crate::manifest::PRESET_LABEL },
                "latencyFrames": self.latency,
                "initialPaddingFrames": self.latency,
                "engine": "spectral",
                "sampleRate": self.sample_rate,
                "controls": {
                    "semitones": {
                        "type": "number",
                        "value": settings.semitones,
                        "unit": "半音",
                        "ownership": "provider",
                    },
                    "formant": { "type": "boolean", "value": settings.formant, "ownership": "provider" },
                },
            }),
        }
        .to_string()
    }

    fn is_active(&self) -> bool {
        matches!(self.preset, Preset::Pitch(_))
    }

    /// 还欠宿主的帧数：`latency + 源帧总数 − 已输出帧数`。
    fn pending(&self) -> usize {
        (self.latency as u64)
            .saturating_add(self.source_frames)
            .saturating_sub(self.output_frames) as usize
    }

    /// 用静音把引擎内部的缓冲撑到稳态所需的容量。`FifoSampleBuffer` 只在容量不够时扩容，
    /// `clear` 不收缩，所以之后 `process` 路径上不再有堆分配。
    fn warm_up(&mut self) -> Result<(), Error> {
        let silence = vec![vec![0.0; self.sub_block]; self.channels];
        for _ in 0..3 {
            self.engine.put_samples(&silence).map_err(engine_error)?;
            self.pull_engine()?;
        }
        self.engine.flush().map_err(engine_error)?;
        self.pull_engine()?;
        self.engine_ring.clear();
        Ok(())
    }

    fn apply_settings(&mut self) {
        let settings = self.preset.settings();
        self.engine.set_pitch_semi_tones(settings.semitones);
        // 共振峰保持：倍率为 1 并对音调做补偿，谱包络留在原位，只有基频与谐波移动。
        self.engine.set_formant_factor(1.0, settings.formant);
        let shifted = self.is_active() && settings.semitones != 0.0;
        self.wet_target = if shifted { 1.0 } else { 0.0 };
    }

    /// 引擎与两个环清空并重新预填，计数归零。
    fn reset_stream(&mut self) -> Result<(), Error> {
        self.engine.clear().map_err(engine_error)?;
        self.engine_ring.clear();
        self.direct_ring.clear();
        self.engine_ring
            .extend_zeros(self.latency + self.engine_latency);
        self.direct_ring.extend_zeros(self.latency);
        self.source_frames = 0;
        self.output_frames = 0;
        self.flushed = false;
        self.finished = false;
        self.underflows = 0;
        self.wet = self.wet_target;
        Ok(())
    }

    /// 处理一块不超过 `sub_block` 帧的交错 PCM，进出帧数相同。
    fn run_block(&mut self, io: &mut [f32]) -> Result<(), Error> {
        let width = self.channels;
        let frames = io.len() / width;
        for (index, sample) in io.iter().enumerate() {
            self.input_planar[(index % width) * self.sub_block + index / width] = *sample;
        }
        // 原始输入先入直通环；io 稍后会被延迟后的信号覆写。
        self.direct_ring.push(io);
        self.push_engine(frames)?;
        self.pull_engine()?;
        self.source_frames += frames as u64;
        self.direct_ring.pop(io);
        self.take_engine(frames);
        self.mix(io, frames);
        self.output_frames += frames as u64;
        Ok(())
    }

    /// 引擎接口是「每声道一个切片」，单声道也要包成只含一个切片的列表。
    fn push_engine(&mut self, frames: usize) -> Result<(), Error> {
        let width = self.sub_block;
        let result = match self.channels {
            1 => {
                let mono = &self.input_planar[..frames];
                self.engine.put_samples(&[mono][..])
            }
            _ => {
                let (left, right) = self.input_planar.split_at(width);
                self.engine
                    .put_samples(&[&left[..frames], &right[..frames]][..])
            }
        };
        result.map_err(engine_error)
    }

    /// 把引擎当前能给出的输出全部搬进引擎环。
    fn pull_engine(&mut self) -> Result<(), Error> {
        let width = self.sub_block;
        loop {
            let got = match self.channels {
                1 => {
                    let mono = &mut self.pull_planar[..width];
                    self.engine.receive_samples(&mut [mono][..])
                }
                _ => {
                    let (left, right) = self.pull_planar.split_at_mut(width);
                    self.engine.receive_samples(&mut [left, right][..])
                }
            }
            .map_err(engine_error)?;
            if got == 0 {
                return Ok(());
            }
            self.engine_ring.push_planar(&self.pull_planar, width, got);
        }
    }

    /// 从引擎环取 `frames` 帧进暂存；不足的部分补零。
    fn take_engine(&mut self, frames: usize) {
        let width = self.channels;
        let available = frames.min(self.engine_ring.len);
        let (head, tail) = self.engine_out[..frames * width].split_at_mut(available * width);
        self.engine_ring.pop(head);
        tail.fill(0.0);
        self.underflows += (frames - available) as u64;
    }

    /// 把 `io` 里的直通信号与暂存里的引擎信号按当前权重混合，权重逐帧趋向目标值。
    fn mix(&mut self, io: &mut [f32], frames: usize) {
        let width = self.channels;
        let samples = &mut io[..frames * width];
        if self.wet == self.wet_target {
            match self.wet {
                // io 已经是延迟后的直通信号。
                0.0 => return,
                1.0 => {
                    samples.copy_from_slice(&self.engine_out[..samples.len()]);
                    return;
                }
                _ => {}
            }
        }
        let step = 1.0 / self.fade_frames as f32;
        let mut wet = self.wet;
        for (out, engine) in samples
            .chunks_exact_mut(width)
            .zip(self.engine_out.chunks_exact(width))
        {
            let angle = wet * std::f32::consts::FRAC_PI_2;
            let (dry_gain, wet_gain) = (angle.cos(), angle.sin());
            for (sample, shifted) in out.iter_mut().zip(engine) {
                *sample = *sample * dry_gain + *shifted * wet_gain;
            }
            if wet != self.wet_target {
                wet = if self.wet_target > wet {
                    (wet + step).min(self.wet_target)
                } else {
                    (wet - step).max(self.wet_target)
                };
            }
        }
        self.wet = wet;
    }
}

fn engine_error(error: impl std::fmt::Display) -> Error {
    Error::Engine(error.to_string())
}

/// 等长帧的交错环形缓冲。容量在创建时定死，之后不再增长。
struct FrameRing {
    data: Vec<f32>,
    /// 容量（帧）。
    capacity: usize,
    channels: usize,
    /// 读位置（帧）。
    pos: usize,
    /// 已存帧数。
    len: usize,
}

impl FrameRing {
    fn new(capacity: usize, channels: usize) -> Self {
        Self {
            data: vec![0.0; capacity * channels],
            capacity,
            channels,
            pos: 0,
            len: 0,
        }
    }

    fn clear(&mut self) {
        self.pos = 0;
        self.len = 0;
    }

    /// 追加静音帧。
    fn extend_zeros(&mut self, frames: usize) {
        let width = self.channels;
        let start = (self.pos + self.len) % self.capacity;
        let first = frames.min(self.capacity - start);
        self.data[start * width..(start + first) * width].fill(0.0);
        self.data[..(frames - first) * width].fill(0.0);
        self.len += frames;
    }

    /// 追加交错布局的 `frames` 帧。
    fn push(&mut self, source: &[f32]) {
        let width = self.channels;
        let frames = source.len() / width;
        debug_assert!(self.len + frames <= self.capacity, "ring overflow");
        let start = (self.pos + self.len) % self.capacity;
        let first = frames.min(self.capacity - start);
        let (head, tail) = source.split_at(first * width);
        self.data[start * width..start * width + head.len()].copy_from_slice(head);
        self.data[..tail.len()].copy_from_slice(tail);
        self.len += frames;
    }

    /// 追加平面布局的 `frames` 帧：声道 c 的第 f 帧在 `source[c × stride + f]`。
    fn push_planar(&mut self, source: &[f32], stride: usize, frames: usize) {
        debug_assert!(self.len + frames <= self.capacity, "ring overflow");
        let width = self.channels;
        for frame in 0..frames {
            let index = (self.pos + self.len + frame) % self.capacity;
            for channel in 0..width {
                self.data[index * width + channel] = source[channel * stride + frame];
            }
        }
        self.len += frames;
    }

    /// 从头部取帧覆写 `dst`；调用方保证 `dst` 不长于已存帧数。
    fn pop(&mut self, dst: &mut [f32]) {
        let width = self.channels;
        let frames = dst.len() / width;
        debug_assert!(frames <= self.len, "ring underflow");
        let first = frames.min(self.capacity - self.pos);
        let (head, tail) = dst.split_at_mut(first * width);
        head.copy_from_slice(&self.data[self.pos * width..self.pos * width + head.len()]);
        tail.copy_from_slice(&self.data[..tail.len()]);
        self.pos = (self.pos + frames) % self.capacity;
        self.len -= frames;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{Preset, Settings};
    use std::f64::consts::TAU;

    const RATE: usize = 22_050;
    const CHANNELS: usize = 2;

    fn pitch(semitones: f64) -> Preset {
        Preset::Pitch(Settings {
            semitones,
            formant: false,
        })
    }

    /// 确定性测试信号：三个不同频率的正弦叠加，带 0.3 的直流偏置。
    fn source(frames: usize, channels: usize, rate: usize) -> Vec<f32> {
        (0..frames)
            .flat_map(|frame| {
                let t = frame as f64 / rate as f64;
                let sample = (0.3
                    + 0.5 * (t * 220.0 * TAU).sin()
                    + 0.3 * (t * 347.0 * TAU).sin()
                    + 0.2 * (t * 523.0 * TAU).sin()) as f32;
                std::iter::repeat_n(sample, channels)
            })
            .collect()
    }

    /// 纯正弦，幅度 0.4。
    fn sine(frames: usize, channels: usize, rate: usize, hz: f64) -> Vec<f32> {
        (0..frames)
            .flat_map(|frame| {
                let sample = (0.4 * (frame as f64 * hz / rate as f64 * TAU).sin()) as f32;
                std::iter::repeat_n(sample, channels)
            })
            .collect()
    }

    /// 跑完一整条流（含排空），返回去掉填充前缀后的输出。
    fn render(
        shifter: &mut PitchShifter,
        input: &[f32],
        channels: usize,
        chunk: usize,
    ) -> Vec<f32> {
        let latency = shifter.latency;
        let mut output = Vec::new();
        for block in input.chunks(chunk * channels) {
            let mut buffer = block.to_vec();
            shifter.process(&mut buffer).expect("process");
            output.extend_from_slice(&buffer);
        }
        let mut tail = vec![0.0; 4096 * channels];
        loop {
            let written = shifter.drain(&mut tail, 4096).expect("drain");
            if written == 0 {
                break;
            }
            output.extend_from_slice(&tail[..written * channels]);
        }
        assert!(
            output[..latency * channels]
                .iter()
                .all(|sample| *sample == 0.0),
            "the padding prefix must be silence"
        );
        output.split_off(latency * channels)
    }

    /// 比较两段采样；失配时报告首个失配位置，而不是打印整段数组。
    fn assert_same(actual: &[f32], expected: &[f32], label: &str) {
        let first = actual
            .iter()
            .zip(expected)
            .position(|(actual, expected)| actual != expected);
        if actual.len() == expected.len() && first.is_none() {
            return;
        }
        let at = first.unwrap_or(actual.len().min(expected.len()));
        fn around(at: usize, samples: &[f32]) -> &[f32] {
            &samples[at.saturating_sub(4)..(at + 6).min(samples.len())]
        }
        panic!(
            "{label}: lengths {} vs {}, first mismatch at sample {at} (frame {}): actual {:?}, expected {:?}",
            actual.len(),
            expected.len(),
            at / CHANNELS,
            around(at, actual),
            around(at, expected),
        );
    }

    /// 逐帧递增的交错测试信号，两个声道同值。
    fn ramp(frames: usize, first: usize) -> Vec<f32> {
        (0..frames)
            .flat_map(|frame| [(frame + first) as f32; CHANNELS])
            .collect()
    }

    #[test]
    fn ring_wraps_and_keeps_order() {
        let mut ring = FrameRing::new(6, 2);
        ring.extend_zeros(3);
        let mut out = vec![0.0; 12];
        ring.pop(&mut out[..4]); // 取走 2 帧静音，剩 1 帧
        assert_eq!(out[..4], [0.0; 4]);
        ring.push(&[1.0, 1.0, 2.0, 2.0, 3.0, 3.0]); // 3 帧跨过尾部绕回
        ring.push_planar(&[10.0, 20.0, 11.0, 21.0], 2, 2); // 2 帧平面布局再次绕回到头部
        assert_eq!(ring.len, 6);
        ring.pop(&mut out);
        assert_eq!(
            out,
            [
                0.0, 0.0, 1.0, 1.0, 2.0, 2.0, 3.0, 3.0, 10.0, 11.0, 20.0, 21.0
            ]
        );
        assert_eq!(ring.len, 0);
        ring.clear();
        ring.extend_zeros(2);
        ring.pop(&mut out[..4]);
        assert_eq!(out[..4], [0.0; 4]);
    }

    #[test]
    fn ring_is_a_delay_line_for_every_chunk_size() {
        let latency = 6614;
        // 足够绕回五圈以上，各种跨界位置都会遇到
        for chunk in [1usize, 61, 512, 3307, 4096, 30_000] {
            let frames = chunk.min(latency);
            let mut ring = FrameRing::new(2 * latency, CHANNELS);
            ring.extend_zeros(latency);
            let mut model = vec![0.0; latency * CHANNELS];
            let mut next = 0;
            for _ in 0..(10 * latency).div_ceil(frames) {
                let input = ramp(frames, next);
                next += frames;
                ring.push(&input);
                model.extend_from_slice(&input);
                let mut out = vec![0.0; input.len()];
                ring.pop(&mut out);
                let expected: Vec<f32> = model.drain(..frames * CHANNELS).collect();
                assert_same(&out, &expected, &format!("chunk {chunk}"));
            }
        }
    }

    /// 引擎环的用法：平面布局推入，取出块长与推入块长无关。
    #[test]
    fn ring_planar_push_and_unequal_pops_match_a_reference() {
        let (capacity, prefill) = (1024, 300);
        let mut ring = FrameRing::new(capacity, CHANNELS);
        ring.extend_zeros(prefill);
        let mut model = vec![0.0; prefill * CHANNELS];
        let mut next = 0;
        let (mut push, mut pop) = (137, 61);
        for _ in 0..400 {
            // 步长互质，块长不断变化并反复跨过尾部
            push = ((push * 7 % 240) + 1).min(capacity - ring.len);
            pop = pop * 13 % 200;
            let input = ramp(push, next);
            next += push;
            let mut planar = vec![0.0; push * CHANNELS];
            for frame in 0..push {
                for channel in 0..CHANNELS {
                    planar[channel * push + frame] = input[frame * CHANNELS + channel];
                }
            }
            ring.push_planar(&planar, push, push);
            model.extend_from_slice(&input);
            let take = pop.min(ring.len);
            let mut out = vec![0.0; take * CHANNELS];
            ring.pop(&mut out);
            let expected: Vec<f32> = model.drain(..take * CHANNELS).collect();
            assert_same(&out, &expected, &format!("push {push}, pop {pop}"));
        }
    }

    #[test]
    fn zero_semitones_reproduces_input_bit_for_bit() {
        let input = source(3 * RATE, CHANNELS, RATE);
        for chunk in [1, 61, 512, 4096, 30_000] {
            let mut shifter = PitchShifter::new(RATE, CHANNELS, pitch(0.0)).expect("shifter");
            let output = render(&mut shifter, &input, CHANNELS, chunk);
            assert_same(&output, &input, &format!("chunk {chunk}"));
            assert_eq!(shifter.underflows, 0, "chunk {chunk}");
        }
    }

    #[test]
    fn output_is_padding_plus_source_for_every_pitch_and_chunking() {
        let input = source(2 * RATE, CHANNELS, RATE);
        for semitones in [-12.0, -5.0, 1.0, 7.0, 12.0] {
            for chunk in [1, 7, 1024, 9999] {
                let mut shifter =
                    PitchShifter::new(RATE, CHANNELS, pitch(semitones)).expect("shifter");
                let output = render(&mut shifter, &input, CHANNELS, chunk);
                assert_eq!(output.len(), input.len(), "{semitones} st, chunk {chunk}");
                assert!(output.iter().all(|sample| sample.is_finite()));
                assert_eq!(shifter.underflows, 0, "{semitones} st, chunk {chunk}");
            }
        }
    }

    #[test]
    fn short_source_shorter_than_padding_survives() {
        let input = source(100, CHANNELS, RATE);
        let mut shifter = PitchShifter::new(RATE, CHANNELS, pitch(0.0)).expect("shifter");
        assert_same(
            &render(&mut shifter, &input, CHANNELS, 100),
            &input,
            "100 frames",
        );
    }

    #[test]
    fn chunking_does_not_change_output() {
        let input = source(2 * RATE, CHANNELS, RATE);
        let reference = {
            let mut shifter = PitchShifter::new(RATE, CHANNELS, pitch(-3.0)).expect("shifter");
            render(&mut shifter, &input, CHANNELS, 1)
        };
        for chunk in [61, 1024, 3307, 9999, 50_000] {
            let mut shifter = PitchShifter::new(RATE, CHANNELS, pitch(-3.0)).expect("shifter");
            let output = render(&mut shifter, &input, CHANNELS, chunk);
            assert_same(&output, &reference, &format!("chunk {chunk}"));
        }
    }

    fn estimate_hz(samples: &[f32], rate: usize) -> f64 {
        let crossings = samples
            .windows(2)
            .filter(|pair| pair[0] <= 0.0 && pair[1] > 0.0)
            .count();
        crossings as f64 * rate as f64 / (samples.len() as f64 - 1.0)
    }

    #[test]
    fn pitch_follows_semitones() {
        let input = sine(2 * RATE, 1, RATE, 440.0);
        let mut measured = Vec::new();
        for semitones in [0.0, -12.0, -5.0, 5.0, 12.0] {
            let mut shifter = PitchShifter::new(RATE, 1, pitch(semitones)).expect("shifter");
            let output = render(&mut shifter, &input, 1, 4096);
            // 跳过开头 0.3 s 的过渡，取 1.5 s 稳态；过零计数的误差远小于 1%
            let steady = &output[3 * RATE / 10..9 * RATE / 5];
            let hz = estimate_hz(steady, RATE);
            let expected = 440.0 * 2f64.powf(semitones / 12.0);
            assert!(
                (hz - expected).abs() < expected * 0.01,
                "{semitones} st: measured {hz}, expected {expected}"
            );
            measured.push(hz);
        }
        // 升降对称：+5 与 −5 相对 0 的比值互为倒数
        let up = measured[3] / measured[0];
        let down = measured[2] / measured[0];
        assert!((up * down - 1.0).abs() < 0.02, "up {up}, down {down}");
    }

    /// 高斯包络单音的输出能量重心相对输入位置的偏移（帧），正值表示输出滞后。
    ///
    /// 单采样冲激会被相位声码器抹掉，不能当时间探针；载波稳定、包络较窄的短音才可以。
    fn burst_offset(rate: usize, semitones: f64, chunk: usize) -> f64 {
        let at = rate / 2;
        let sigma = rate / 50;
        let input: Vec<f32> = (0..2 * rate)
            .map(|frame| {
                let distance = (frame as f64 - at as f64) / sigma as f64;
                let envelope = (-0.5 * distance * distance).exp();
                (0.5 * envelope * (frame as f64 * 1000.0 / rate as f64 * TAU).sin()) as f32
            })
            .collect();
        // 按载波整周期平滑出能量包络，再取重心
        let period = rate / 1000;
        let centroid = |samples: &[f32]| {
            let energy: Vec<f64> = samples
                .windows(period)
                .map(|window| window.iter().map(|sample| f64::from(*sample).powi(2)).sum())
                .collect();
            let total: f64 = energy.iter().sum();
            energy
                .iter()
                .enumerate()
                .map(|(index, value)| value * index as f64)
                .sum::<f64>()
                / total
        };
        let mut shifter = PitchShifter::new(rate, 1, pitch(semitones)).expect("shifter");
        let output = render(&mut shifter, &input, 1, chunk);
        assert_eq!(shifter.underflows, 0);
        let half = rate / 5;
        centroid(&output[at - half..at + half]) - centroid(&input[at - half..at + half])
    }

    #[test]
    fn engine_path_is_time_aligned_with_the_direct_path() {
        let interval = PitchShifter::new(RATE, 1, pitch(0.0))
            .expect("shifter")
            .fade_frames;
        for semitones in [-12.0, -5.0, 5.0, 12.0] {
            for chunk in [1, 3307, 9999] {
                let offset = burst_offset(RATE, semitones, chunk);
                // 少预填一个步长会偏出 661 帧；这里只容忍探针自身的测量误差（实测 ≤ 19 帧）。
                assert!(
                    offset.abs() < interval as f64 / 8.0,
                    "{semitones} st, chunk {chunk}: output is {offset} frames off"
                );
            }
        }
    }

    /// 宿主实际协商到的是 48k / 44.1k / 96k；其余测试为了快用的是 22.05k。
    #[test]
    fn invariants_hold_at_48k() {
        let rate = 48_000;
        let input = source(rate, CHANNELS, rate);
        let mut shifter = PitchShifter::new(rate, CHANNELS, pitch(0.0)).expect("shifter");
        let output = render(&mut shifter, &input, CHANNELS, 4096);
        assert_same(&output, &input, "0 st at 48k");
        assert_eq!(shifter.underflows, 0);

        let mut shifter = PitchShifter::new(rate, CHANNELS, pitch(-7.0)).expect("shifter");
        let output = render(&mut shifter, &input, CHANNELS, 9999);
        assert_eq!(output.len(), input.len());
        assert!(output.iter().all(|sample| sample.is_finite()));
        assert_eq!(shifter.underflows, 0);

        let interval = shifter.fade_frames;
        for semitones in [-12.0, 12.0] {
            let offset = burst_offset(rate, semitones, 4096);
            assert!(
                offset.abs() < interval as f64 / 8.0,
                "{semitones} st: output is {offset} frames off"
            );
        }
    }

    /// 基频 110 Hz 的谐波串，谱包络是中心 800 Hz 的高斯，外加少量底噪让每个谐波都在。
    fn harmonic_source(frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|frame| {
                let t = frame as f64 / RATE as f64;
                let mut sample = 0.0;
                for harmonic in 1..=28 {
                    let hz = 110.0 * f64::from(harmonic);
                    let amplitude = 0.08 * (-((hz - 800.0) / 250.0).powi(2)).exp() + 0.002;
                    sample += amplitude * (t * hz * TAU).sin();
                }
                sample as f32
            })
            .collect()
    }

    /// 谐波幅度谱的包络重心：各谐波处 DFT 功率的加权平均频率。
    fn harmonic_centroid(samples: &[f32], fundamental: f64) -> f64 {
        let mut energy = 0.0;
        let mut moment = 0.0;
        for harmonic in 1..64 {
            let hz = fundamental * f64::from(harmonic);
            if hz >= RATE as f64 / 2.0 {
                break;
            }
            let (mut re, mut im) = (0.0, 0.0);
            for (index, sample) in samples.iter().enumerate() {
                let angle = index as f64 * hz / RATE as f64 * TAU;
                re += f64::from(*sample) * angle.cos();
                im -= f64::from(*sample) * angle.sin();
            }
            let power = re * re + im * im;
            energy += power;
            moment += power * hz;
        }
        moment / energy
    }

    /// 跳过开头 0.3 s 的过渡，取 1.5 s 稳态。
    fn steady(samples: &[f32]) -> &[f32] {
        &samples[3 * RATE / 10..9 * RATE / 5]
    }

    #[test]
    fn formant_option_keeps_the_spectral_envelope_in_place() {
        let input = harmonic_source(2 * RATE);
        let original = harmonic_centroid(steady(&input), 110.0);
        let centroid = |formant: bool| {
            let mut shifter = PitchShifter::new(
                RATE,
                1,
                Preset::Pitch(Settings {
                    semitones: -12.0,
                    formant,
                }),
            )
            .expect("shifter");
            let output = render(&mut shifter, &input, 1, 4096);
            assert_eq!(shifter.underflows, 0);
            harmonic_centroid(steady(&output), 55.0)
        };
        let shifted = centroid(false);
        let preserved = centroid(true);
        // 实测：输入 805 Hz，普通移调 391 Hz（跟着降了一个八度），保留共振峰 844 Hz。
        assert!(
            (shifted - original / 2.0).abs() < original * 0.15,
            "{shifted} Hz"
        );
        assert!(
            (preserved - original).abs() < original * 0.2,
            "{preserved} Hz"
        );
    }

    #[test]
    fn configure_mid_stream_keeps_the_frame_budget() {
        let input = source(2 * RATE, CHANNELS, RATE);
        let latency = PitchShifter::new(RATE, CHANNELS, pitch(0.0))
            .expect("shifter")
            .latency;
        let mut shifter = PitchShifter::new(RATE, CHANNELS, pitch(0.0)).expect("shifter");
        let mut output = Vec::new();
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
            shifter.process(&mut buffer).expect("process");
            output.extend_from_slice(&buffer);
            shifter.configure(pitch(next)).expect("configure");
            assert_eq!(shifter.underflows, 0);
        }
        let mut tail = vec![0.0; 4096 * CHANNELS];
        loop {
            let written = shifter.drain(&mut tail, 4096).expect("drain");
            if written == 0 {
                break;
            }
            output.extend_from_slice(&tail[..written * CHANNELS]);
        }
        assert_eq!(output.len(), latency * CHANNELS + input.len());
        assert!(output.iter().all(|sample| sample.is_finite()));
    }

    /// 切换音调只是干湿交叉淡化，不能出现爆音或电平失控。
    #[test]
    fn configure_mid_stream_stays_bounded() {
        let input = source(2 * RATE, CHANNELS, RATE);
        let peak = input
            .iter()
            .fold(0.0f32, |peak, sample| peak.max(sample.abs()));
        let half = &input[..input.len() / 2];
        let mut shifter = PitchShifter::new(RATE, CHANNELS, pitch(0.0)).expect("shifter");
        let mut buffer = half.to_vec();
        shifter.process(&mut buffer).expect("process");
        for semitones in [-7.0, -12.0, 3.0, 0.0, 12.0] {
            shifter.configure(pitch(semitones)).expect("configure");
            let mut buffer = half.to_vec();
            shifter.process(&mut buffer).expect("process");
            let local_peak = buffer
                .iter()
                .fold(0.0f32, |peak, sample| peak.max(sample.abs()));
            assert!(
                local_peak <= peak * 1.5,
                "{semitones} st: peak {local_peak} vs input {peak}"
            );
        }
    }

    #[test]
    fn reset_restarts_the_padding() {
        let input = source(RATE, CHANNELS, RATE);
        let mut shifter = PitchShifter::new(RATE, CHANNELS, pitch(0.0)).expect("shifter");
        let first = render(&mut shifter, &input, CHANNELS, 1024);
        shifter.reset().expect("reset");
        let second = render(&mut shifter, &input, CHANNELS, 7);
        assert_same(&second, &first, "after reset");
        assert_same(&first, &input, "first pass");
    }

    #[test]
    fn bypass_touches_nothing() {
        let mut samples = source(5000, CHANNELS, RATE);
        let original = samples.clone();
        let mut shifter = PitchShifter::new(RATE, CHANNELS, Preset::Bypass).expect("shifter");
        shifter.process(&mut samples).expect("process");
        assert_eq!(samples, original);
        assert_eq!(shifter.latency_frames(), 0);
        let mut tail = vec![0.0; 4096 * CHANNELS];
        assert_eq!(shifter.drain(&mut tail, 4096).expect("drain"), 0);
        // 切到预设后成为活动模式，延迟声明随之出现
        shifter.configure(pitch(-2.0)).expect("configure");
        assert!(shifter.latency_frames() > 0);
    }

    #[test]
    fn latency_is_two_engine_blocks_at_common_rates() {
        for (rate, block, interval) in [
            (44_100, 5292, 1323),
            (48_000, 5760, 1440),
            (96_000, 11_520, 2880),
        ] {
            let shifter = PitchShifter::new(rate, CHANNELS, pitch(0.0)).expect("shifter");
            assert_eq!(shifter.latency, 2 * (block + interval), "{rate} Hz");
        }
    }
}
