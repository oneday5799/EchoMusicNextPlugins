import type { JsonValue } from 'echo:plugin-sdk';

/** 提前量：歌曲结束前多少毫秒弹出切歌预告。 */
export const PREVIEW_LEAD_MS = 5000;
/** 自动识别年费会员的剩余天数阈值（无接口直接给出「年费」标记）。 */
export const ANNUAL_THRESHOLD_DAYS = 300;
/** 年费会员缓存的刷新间隔。 */
export const VIP_CACHE_TTL_MS = 10 * 60 * 1000;

export const VIP_TIER_SETTINGS = [
  'auto',
  'none',
  'concept',
  'super',
  'annual-concept',
  'annual-super',
] as const;

export type VipTierSetting = (typeof VIP_TIER_SETTINGS)[number];
export type EffectiveTier = Exclude<VipTierSetting, 'auto'>;

/**
 * 经验倍率：无VIP/畅听 1；概念/豪华 1.5；超级 2；年概念/年豪华 2；年超级 2.5。
 * 经验 = 播放时长（分钟）× 倍率。
 */
export const VIP_MULTIPLIERS: Record<EffectiveTier, number> = {
  none: 1,
  concept: 1.5,
  super: 2,
  'annual-concept': 2,
  'annual-super': 2.5,
};

export const DEFAULT_SETTINGS = {
  singleClick: false,
  nextPreview: false,
  completionExp: false,
  quickToBottom: false,
  speedrun: false,
  vipTier: 'auto' as VipTierSetting,
};

export type Settings = {
  singleClick: boolean;
  nextPreview: boolean;
  completionExp: boolean;
  quickToBottom: boolean;
  speedrun: boolean;
  vipTier: VipTierSetting;
} & Record<string, JsonValue>;

const isTierSetting = (value: unknown): value is VipTierSetting =>
  typeof value === 'string' && (VIP_TIER_SETTINGS as readonly string[]).includes(value);

export const normalizeSettings = (value: unknown): Settings => {
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return {
    singleClick: source.singleClick === true,
    nextPreview: source.nextPreview === true,
    completionExp: source.completionExp === true,
    quickToBottom: source.quickToBottom === true,
    speedrun: source.speedrun === true,
    vipTier: isTierSetting(source.vipTier) ? source.vipTier : DEFAULT_SETTINGS.vipTier,
  };
};

/** QVariantList 在插件运行时可能是宿主序列对象而非真数组，统一转成数组。 */
export const toArray = <T>(value: unknown): T[] => {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === 'object') {
    const length = Number((value as { length?: unknown }).length);
    if (Number.isFinite(length) && length > 0) {
      const source = value as { [index: number]: T };
      const result: T[] = [];
      for (let index = 0; index < length; index += 1) result.push(source[index]);
      return result;
    }
  }
  return [];
};

export interface NextTrackHint {
  title: string;
  artist: string;
}

/** 播放器队列行的最小投影（player.queue.row 的角色）。 */
export interface QueueRow {
  title?: unknown;
  artistText?: unknown;
  resourceId?: unknown;
  isCurrent?: unknown;
  queuedNext?: unknown;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const rowHint = (row: QueueRow | null | undefined): NextTrackHint | null => {
  if (!row || typeof row !== 'object') return null;
  const title = text(row.title);
  return title ? { title, artist: text(row.artistText) } : null;
};

const sideHint = (entry: unknown): NextTrackHint | null => {
  if (!entry || typeof entry !== 'object') return null;
  const record = entry as Record<string, unknown>;
  const title = text(record.title);
  return title ? { title, artist: text(record.artist) } : null;
};

const findQueuedNext = (rows: QueueRow[], currentIndex: number): NextTrackHint | null => {
  for (let index = 0; index < rows.length; index += 1) {
    if (index === currentIndex) continue;
    const row = rows[index];
    if (!row || row.isCurrent === true || row.queuedNext !== true) continue;
    const hint = rowHint(row);
    if (hint) return hint;
  }
  return null;
};

/**
 * 预测普通队列的下一位，顺序对齐宿主 TrackTransitionController::nextIndex：
 * 单曲循环直接重复当前；其次「下一首播放」插队；随机不可预测；顺序播放在末尾停止；
 * 列表循环回绕。
 */
export function pickNextTrack(
  rows: QueueRow[],
  currentIndex: number,
  playMode: number,
): NextTrackHint | null {
  if (!rows.length) return null;
  const current = Number.isInteger(currentIndex) ? currentIndex : -1;
  if (playMode === 1) return current >= 0 && current < rows.length ? rowHint(rows[current]) : null;
  const queued = findQueuedNext(rows, current);
  if (queued) return queued;
  if (playMode === 2) return null;
  if (playMode === 3) return current + 1 < rows.length ? rowHint(rows[current + 1]) : null;
  const next = current < 0 ? 0 : (current + 1) % rows.length;
  return rowHint(rows[next]);
}

/**
 * 预测私人 FM 的下一位，顺序对齐宿主 PersonalFmController::decision：
 * 队列插队优先，其次是当前行之后的 FM 队列行，最后才从缓冲推荐里取。
 * 缓冲条目与队列行重合时无法区分，直接放弃而不是给出错误预告。
 */
export function pickFmNext(
  rows: QueueRow[],
  currentIndex: number,
  sideTracks: unknown,
): NextTrackHint | null {
  const current = Number.isInteger(currentIndex) ? currentIndex : -1;
  const queued = findQueuedNext(rows, current);
  if (queued) return queued;
  const start = current + 1;
  if (start >= 0 && start < rows.length) {
    const hint = rowHint(rows[start]);
    if (hint) return hint;
  }
  const known = new Set<string>();
  for (const row of rows) {
    const id = text(row?.resourceId);
    if (id) known.add(id);
  }
  for (const entry of toArray<unknown>(sideTracks)) {
    const hint = sideHint(entry);
    if (!hint) continue;
    const record = entry as Record<string, unknown>;
    const id = text(record.id);
    if (id && known.has(id)) continue;
    return hint;
  }
  return null;
}

/** 是否应在本次 timeupdate 弹出预告；同一首歌只弹一次由调用方去重。 */
export function shouldPreview(
  positionMs: number,
  durationMs: number,
  shown: boolean,
  leadMs = PREVIEW_LEAD_MS,
): boolean {
  if (shown) return false;
  if (!Number.isFinite(positionMs) || !Number.isFinite(durationMs)) return false;
  if (durationMs <= leadMs) return false;
  return positionMs >= durationMs - leadMs && positionMs < durationMs;
}

export const previewMessage = (hint: NextTrackHint): string =>
  hint.artist ? `即将播放：${hint.title} - ${hint.artist}` : `即将播放：${hint.title}`;

export const experienceMessage = (points: number): string => `本次播放预计增加${points}经验值`;

export const experienceMultiplier = (tier: EffectiveTier): number => VIP_MULTIPLIERS[tier];

/** 经验 = 分钟 × 倍率，四舍五入到整数。 */
export function estimateExperience(durationMs: number, tier: EffectiveTier): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  const minutes = durationMs / 60000;
  return Math.max(0, Math.round(minutes * experienceMultiplier(tier)));
}

export interface VipCache {
  userId: string;
  fetchedAt: number;
  detail: Record<string, unknown> | null;
}

export const normalizeVipCache = (value: unknown): VipCache => {
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const detail =
    source.detail && typeof source.detail === 'object' && !Array.isArray(source.detail)
      ? (source.detail as Record<string, unknown>)
      : null;
  return {
    userId: typeof source.userId === 'string' ? source.userId : '',
    fetchedAt: Number.isFinite(Number(source.fetchedAt)) ? Number(source.fetchedAt) : 0,
    detail,
  };
};

/** 解析 "YYYY-MM-DDTHH:mm:ss" / "YYYY-MM-DD HH:mm:ss"，无时区按本地时间。 */
const parseTime = (value: unknown): number | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = value.trim().replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const activeUntil = (value: unknown, nowMs: number): boolean => {
  const expiry = parseTime(value);
  return expiry === null ? false : expiry > nowMs;
};

const conceptExpiryMs = (products: unknown): number | null => {
  let latest: number | null = null;
  for (const entry of toArray<unknown>(products)) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (text(record.product) !== 'svip') continue;
    const active = record.active === true || Number(record.active_code) === 1;
    if (!active) continue;
    const expiry = parseTime(record.expires_at);
    if (expiry === null) continue;
    if (latest === null || expiry > latest) latest = expiry;
  }
  return latest;
};

/**
 * 把 userVipDetail 响应解析成经验倍率档位：
 * 超级 = user_type bit16；豪华 = vip_type_code 6；概念 = products 里 active 的 svip。
 * 到期时间距现在 ≥ 300 天按年费档处理（接口没有直接的年费标记）。
 * 手动档位优先于自动识别。
 */
export function resolveTier(
  detail: Record<string, unknown> | null,
  nowMs: number,
  override: VipTierSetting = 'auto',
): EffectiveTier {
  if (override !== 'auto') return override;
  if (!detail) return 'none';
  const superActive =
    (Number(detail.user_type_code) & 16) !== 0 && activeUntil(detail.super_expires_at, nowMs);
  const deluxeActive =
    Number(detail.vip_type_code) === 6 && activeUntil(detail.deluxe_expires_at, nowMs);
  const conceptExpiry = conceptExpiryMs(detail.products);
  const conceptActive = conceptExpiry !== null && conceptExpiry > nowMs;
  const base: EffectiveTier = superActive
    ? 'super'
    : deluxeActive || conceptActive
      ? 'concept'
      : 'none';
  if (base === 'none') return 'none';
  const expiry = superActive
    ? parseTime(detail.super_expires_at)
    : deluxeActive
      ? parseTime(detail.deluxe_expires_at)
      : conceptExpiry;
  const annual = expiry !== null && expiry - nowMs >= ANNUAL_THRESHOLD_DAYS * 86400000;
  if (!annual) return base;
  return base === 'super' ? 'annual-super' : 'annual-concept';
}
