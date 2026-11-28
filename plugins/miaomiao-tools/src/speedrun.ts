/**
 * 速刷模式的纯决策逻辑（供单测与 entry 使用）。
 * 高潮数据来自 kugou.request('songClimax', { hash })，返回毫秒区间数组；
 * entry 据此决定起播跳转点与切歌时机，QML 按钮只负责开关展示。
 */

/** 一段高潮区间（毫秒）。 */
export interface SpeedInterval {
  readonly startMs: number;
  readonly endMs: number;
}

/** 高潮缓存条数上限；按 hash 缓存，够覆盖一次连续听歌的曲目量。 */
export const SPEEDRUN_CACHE_LIMIT = 32;

const toMs = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && value.trim() !== '' && /^\d+$/.test(value.trim()))
    return Number(value.trim());
  return null;
};

const readItem = (item: unknown): SpeedInterval | null => {
  if (!item || typeof item !== 'object') return null;
  const record = item as Record<string, unknown>;
  const start = toMs(record.start_ms ?? record.startMs ?? record.start_time);
  const end = toMs(record.end_ms ?? record.endMs ?? record.end_time);
  if (start === null || end === null || end <= start) return null;
  return { startMs: start, endMs: end };
};

/**
 * 解析 songClimax 响应：裸数组或 { data: [...] } 皆可，字段兼容
 * start_ms/end_ms 与 start_time/end_time，毫秒数字或纯数字字符串。
 * 无法解析或没有有效区间时返回空数组（该曲目按无高潮处理）。
 */
export const parseClimaxSegments = (response: unknown): SpeedInterval[] => {
  let list: unknown[] = [];
  if (Array.isArray(response)) {
    list = response;
  } else if (response && typeof response === 'object') {
    const data = (response as Record<string, unknown>).data;
    if (Array.isArray(data)) list = data;
  }
  const result: SpeedInterval[] = [];
  for (const item of list) {
    const interval = readItem(item);
    if (interval) result.push(interval);
  }
  return result;
};

/**
 * 从候选区间中挑出本曲目使用的「高潮段」：取起点最早的一段（与宿主进度条上
 * 第一组高潮标记对齐，即通常意义的「副歌」）。判定始终使用**当前**曲目时长：
 * 拉取响应时曲目可能尚未加载完，时长还不可信。
 * 与宿主 PlaybackClimaxModel 一致：start <= 0 或 start >= 时长的区间丢弃；
 * 结束点超出时长时截断到时长；没有可用区间返回 null（不跳转、不提前切歌）。
 */
export const pickSpeedInterval = (
  segments: SpeedInterval[],
  durationMs: number,
): SpeedInterval | null => {
  let best: SpeedInterval | null = null;
  for (const segment of segments) {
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
