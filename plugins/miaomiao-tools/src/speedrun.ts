/**
 * 速刷模式的纯决策逻辑（供单测与 entry 使用）。
 * 高潮数据来自宿主 ctx.player.climax；每行 start/end 是归一化 0–1 比例，
 * entry 乘以当前 durationMs 后交给毫秒区间判定，QML 按钮只负责开关展示。
 */

/** 一段高潮区间（毫秒）。 */
export interface SpeedInterval {
  readonly startMs: number;
  readonly endMs: number;
}

/** 宿主 read-only 模型的结构子集。 */
export interface ClimaxModel {
  readonly count: number;
  row(index: number): Record<string, unknown>;
}

const fraction = (value: unknown): number | null => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
};

/**
 * 把宿主归一化的高潮标记换算成毫秒区间。
 * `start===end` 的单点会原样保留；是否可用于速刷由 pickSpeedInterval 决定。
 */
export const climaxSegmentsFromModel = (
  model: ClimaxModel | null | undefined,
  durationMs: number,
): SpeedInterval[] => {
  if (!model || !Number.isFinite(durationMs) || durationMs <= 0) return [];
  const count = Number.isFinite(model.count) ? Math.max(0, Math.floor(model.count)) : 0;
  const result: SpeedInterval[] = [];
  for (let index = 0; index < count; index += 1) {
    const row = model.row(index) || {};
    const start = fraction(row.start);
    const end = fraction(row.end);
    if (start === null || end === null) continue;
    result.push({ startMs: start * durationMs, endMs: end * durationMs });
  }
  return result;
};

/**
 * 从候选区间中挑出本曲目使用的「高潮段」：取起点最早的一段（与宿主进度条上
 * 第一组高潮标记对齐，即通常意义的「副歌」）。判定始终使用**当前**曲目时长：
 * 宿主标记异步到达或时长变化时会重新归一化，必须按实时 durationMs 换算。
 * 与宿主 PlaybackClimaxModel 一致：start <= 0 或 start >= 时长的区间丢弃；
 * 结束点超出时长时截断到时长；没有可用区间返回 null（不跳转、不提前切歌）。
 */
export const pickSpeedInterval = (
  segments: SpeedInterval[],
  durationMs: number,
): SpeedInterval | null => {
  let best: SpeedInterval | null = null;
  for (const segment of segments) {
    if (segment.endMs <= segment.startMs) continue;
    if (segment.startMs <= 0) continue;
    if (durationMs > 0 && segment.startMs >= durationMs) continue;
    if (!best || segment.startMs < best.startMs) best = segment;
  }
  if (!best) return null;
  const endMs = durationMs > 0 ? Math.min(best.endMs, durationMs) : best.endMs;
  return endMs > best.startMs ? { startMs: best.startMs, endMs } : null;
};

/** 高潮已唱完（结束标记点之后切歌；timeupdate 采样约 250ms 一次，最多略过标记点一拍）→ 切歌。 */
export const shouldSkipClimax = (positionMs: number, interval: SpeedInterval): boolean =>
  Number.isFinite(positionMs) && positionMs >= interval.endMs;

/** 歌曲还没进高潮（容差 200ms，避免在跳转点附近来回抖动）→ 跳到高潮起点。 */
export const shouldJumpToStart = (positionMs: number, interval: SpeedInterval): boolean =>
  Number.isFinite(positionMs) && positionMs < interval.startMs - 200;

/** 起播跳转的重试次数上限；加载期 seek 可能被宿主忽略，靠 timeupdate 重试。 */
export const SPEEDRUN_SEEK_ATTEMPTS = 3;
/** 两次起播跳转尝试的最小间隔。 */
export const SPEEDRUN_SEEK_RETRY_MS = 1000;
