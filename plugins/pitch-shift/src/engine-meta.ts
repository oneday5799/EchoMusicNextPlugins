export type EngineMeta = {
  file: string;
  sha256: string;
  target: string;
  engineVersion: string;
};

// 仓库内永远是占位：真实 file/sha256/target 由 scripts/build-pitch-shift.mjs
// 在打包暂存副本里覆写（占位包过不了宿主摘要核对，不会静默装错库）。
export const ENGINE_META: EngineMeta = {
  file: 'engines/echo_pitch_shift_dsp.dll',
  sha256: '0'.repeat(64),
  target: 'unknown',
  engineVersion: '1.0.0',
};
