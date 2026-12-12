/**
 * 「MV音频」的纯决策逻辑：从 songMv / videoUrl 响应中挑选可播放的 MV 音轨。
 * 选择规则与宿主 MvAudioSourcePlan 对齐（工程简化版，供单测与 entry 使用）。
 */

/** songMv 响应里的单个片源（MV 视频编码档）。 */
export interface MvSource {
  readonly hash?: unknown;
  readonly quality?: unknown;
  readonly codec?: unknown;
  readonly width?: unknown;
  readonly height?: unknown;
  readonly size_bytes?: unknown;
}

/** songMv 响应的条目。 */
export interface MvVideo {
  readonly id?: unknown;
  readonly song_id?: unknown;
  readonly duration_ms?: unknown;
  readonly audio_fallback_eligible?: unknown;
  readonly recommendation_code?: unknown;
  readonly sources?: unknown;
}

/** videoUrl 响应。 */
export interface MvUrl {
  readonly url?: unknown;
  readonly backup_urls?: unknown;
}

const toNumber = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
};

const resolutionOf = (source: MvSource): number => {
  const width = toNumber(source.width);
  const height = toNumber(source.height);
  if (width > 0 && height > 0) return Math.min(width, height);
  if (height > 0) return height;
  const heights: Record<string, number> = { fhd: 1080, hd: 720, qhd: 540, sd: 432, ld: 270 };
  return heights[String(source.quality ?? '')] ?? 0;
};

const sizeOf = (source: MvSource): number => {
  const size = toNumber(source.size_bytes);
  return size > 0 ? size : Number.MAX_SAFE_INTEGER;
};

const codecOrder = (codec: string): number =>
  codec === 'H.264' ? 0 : codec === 'H.265' ? 1 : codec === 'MKV' ? 2 : 3;

/**
 * 选候选 MV：只接受可兜底（audio_fallback_eligible）、有时长且带片源的条目，
 * 推荐码最高者优先（与宿主 mvAudioCandidates 一致）。
 */
export const pickMvVideo = (videos: readonly MvVideo[] | null | undefined): MvVideo | null => {
  if (!Array.isArray(videos)) return null;
  let best: MvVideo | null = null;
  let bestRank = Number.NEGATIVE_INFINITY;
  for (const video of videos) {
    if (!video || video.audio_fallback_eligible !== true) continue;
    if (!(toNumber(video.duration_ms) > 0)) continue;
    if (!Array.isArray(video.sources) || video.sources.length === 0) continue;
    const rank = toNumber(video.recommendation_code);
    if (!best || rank > bestRank) {
      best = video;
      bestRank = rank;
    }
  }
  return best;
};

/**
 * 候选哈希：编码优先 H.264 → H.265 → MKV，同编码内分辨率高者先、体积小者先；
 * 先比较每种编码的两端分辨率，再补齐中间档；大小写不敏感去重并截断。
 */
export const collectMvHashes = (video: MvVideo | null | undefined, limit = 12): string[] => {
  if (!video || !Array.isArray(video.sources)) return [];
  const groups = new Map<string, MvSource[]>();
  for (const value of video.sources) {
    if (!value || typeof value !== 'object') continue;
    const source = value as MvSource;
    const hash = String(source.hash ?? '').trim();
    if (!hash) continue;
    const codec = String(source.codec ?? '');
    const list = groups.get(codec);
    if (list) list.push(source);
    else groups.set(codec, [source]);
  }
  const codecs = [...groups.keys()].sort((a, b) => codecOrder(a) - codecOrder(b));
  for (const codec of codecs) {
    const list = groups.get(codec);
    if (!list) continue;
    list.sort((a, b) => resolutionOf(b) - resolutionOf(a) || sizeOf(a) - sizeOf(b));
  }
  const result: string[] = [];
  const seen = new Set<string>();
  const append = (source: MvSource): void => {
    const hash = String(source.hash ?? '').trim();
    const key = hash.toUpperCase();
    if (!hash || result.length >= limit || seen.has(key)) return;
    seen.add(key);
    result.push(hash);
  };
  for (const codec of codecs) {
    const list = groups.get(codec);
    if (!list || list.length === 0) continue;
    append(list[0]);
    if (list.length > 1) append(list[list.length - 1]);
  }
  for (let index = 1; result.length < limit; index += 1) {
    let remaining = false;
    for (const codec of codecs) {
      const list = groups.get(codec);
      if (!list || index >= list.length - 1) continue;
      append(list[index]);
      remaining = true;
    }
    if (!remaining) break;
  }
  return result;
};

/** videoUrl 响应 → 可播放 URL（http/https，去重，主地址在前、备用地址在后）。 */
export const usableMvUrls = (response: MvUrl | null | undefined): string[] => {
  if (!response || typeof response !== 'object') return [];
  const result: string[] = [];
  const append = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const url = value.trim();
    if (!/^https?:\/\//i.test(url) || result.includes(url)) return;
    result.push(url);
  };
  append(response.url);
  const backups = Array.isArray(response.backup_urls)
    ? response.backup_urls
    : typeof response.backup_urls === 'object' && response.backup_urls
      ? Array.from(response.backup_urls as ArrayLike<unknown>)
      : [];
  for (const backup of backups) append(backup);
  return result;
};
