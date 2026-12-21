/** 提前量：歌曲结束前多少毫秒弹出切歌预告。 */
export const PREVIEW_LEAD_MS = 5000;
/** 旧宿主没有年费字段时，用到期时间距今的天数兜底推断年费档。 */
export const ANNUAL_THRESHOLD_DAYS = 300;
/** 会员信息缓存的刷新间隔。 */
export const VIP_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * 服务端只认四档听歌经验倍率（p_speed）：
 * 1× 非会员/免费试用；1.5× 月费普通；2× 年费普通或月费豪华/超级；2.5× 年费豪华/超级。
 * 经验 = 播放分钟数 × 倍率。
 */
export const SPEED_TIERS = ['none', 'monthly', 'annual', 'annual-super'] as const;

export type SpeedTier = (typeof SPEED_TIERS)[number];
export type SpeedSource = 'manual' | 'account' | 'membership' | 'unknown';

export const SPEED_MULTIPLIERS: Record<SpeedTier, number> = {
  none: 1,
  monthly: 1.5,
  annual: 2,
  'annual-super': 2.5,
};

export const VIP_TIER_SETTINGS = ['auto', ...SPEED_TIERS] as const;

export type VipTierSetting = (typeof VIP_TIER_SETTINGS)[number];

/** 旧版本持久化的档位名，读取时迁移到四档模型。 */
const LEGACY_TIER_SETTINGS: Record<string, SpeedTier> = {
  concept: 'monthly',
  super: 'annual',
  'annual-concept': 'annual',
};

export const DEFAULT_SETTINGS = {
  singleClick: false,
  nextPreview: false,
  completionExp: false,
  quickToBottom: false,
  speedrun: false,
  mvAudio: false,
  quickSwitch: false,
  vipTier: 'auto' as VipTierSetting,
};

export type Settings = {
  singleClick: boolean;
  nextPreview: boolean;
  completionExp: boolean;
  quickToBottom: boolean;
  speedrun: boolean;
  mvAudio: boolean;
  quickSwitch: boolean;
  vipTier: VipTierSetting;
};

const isTierSetting = (value: unknown): value is VipTierSetting =>
  typeof value === 'string' && (VIP_TIER_SETTINGS as readonly string[]).includes(value);

const normalizeTier = (value: unknown): VipTierSetting => {
  if (isTierSetting(value)) return value;
  if (typeof value === 'string' && LEGACY_TIER_SETTINGS[value]) return LEGACY_TIER_SETTINGS[value];
  return DEFAULT_SETTINGS.vipTier;
};

export const normalizeSettings = (value: unknown): Settings => {
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return {
    singleClick: source.singleClick === true,
    nextPreview: source.nextPreview === true,
    completionExp: source.completionExp === true,
    quickToBottom: source.quickToBottom === true,
    speedrun: source.speedrun === true,
    mvAudio: source.mvAudio === true,
    quickSwitch: source.quickSwitch === true,
    vipTier: normalizeTier(source.vipTier),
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

/** 只认字符串；非字符串（含 null/数字/对象）一律当成空串。展示文案用它。 */
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** 标识类字段（安装 id、状态码）顺带去首尾空白；展示文案不要用，以免改动用户可见文本。 */
export const trimText = (value: unknown): string => text(value).trim();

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
 * 预测普通队列的下一位，主序与宿主 TrackTransitionController::nextIndex 一致：
 * 单曲循环直接重复当前；其次「下一首播放」插队；随机不可预测；顺序播放在末尾停止；
 * 列表循环回绕。
 *
 * 已知偏差（0.1.16 SDK 拿不到判定依据，无法在插件侧闭合）：
 * - 多个「下一首播放」时宿主按入队顺序（peekNextPriority 遍历 m_next），插件按行索引顺序；
 * - 当前曲归属发现队列时宿主强制顺序播放（TrackTransitionController.cpp:225），
 *   插件只能读 snapshot.playMode，会多给一个回绕预告；
 * - 宿主会跳过不可播放行（playable()），行角色没暴露该字段；
 * - 宿主用「最后一个同 id 行」当 current，插件用 playlist.snapshot.currentIndex；
 * - 一起听抑制自动切歌时宿主根本不切，插件仍给预告。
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
 * 队列行 resourceId 里能代表这条曲目的键。宿主给的是 PlaybackTrack::key()
 * （PlaybackQueueModel.cpp:208-209 取值、:220-225 暴露角色），形态是 `id + "/" + hash`
 * 或整条本地路径（PlaybackTrack.h:49-52）；缓冲条目给的是裸 track.id
 * （PersonalFmController.cpp:160）。所以除了原值（前瞻：宿主哪天把两侧键统一），
 * 只在明显是复合键时补 id 段——路径含反斜杠或多个斜杠，拆出的前缀不是 id，记进去会误杀候选。
 */
const rowKeyIds = (resourceId: string): string[] => {
  if (!resourceId) return [];
  const slash = resourceId.indexOf('/');
  if (slash <= 0) return [resourceId];
  if (resourceId.includes('\\') || resourceId.indexOf('/', slash + 1) !== -1) return [resourceId];
  return [resourceId, resourceId.slice(0, slash)];
};

/**
 * 预测私人 FM 的下一位，主序对齐宿主 PersonalFmController::decision：
 * 队列插队优先，其次是当前行之后的 FM 队列行，最后才从缓冲推荐里取。
 *
 * 兜底扫描的语义是「缓冲条目已经在队列行里出现就宁可不预告」：宿主提交时会把播过的
 * 条目从缓冲里摘掉再入队（PersonalFmController.cpp:663-677），两侧平时不重合，只有在
 * 保留队列的重置（同文件 :469-476 的 preserveQueue 分支）等场合才会撞上；撞上时按
 * rowKeyIds 认出的 id 段跳过该条，看下一条缓冲候选，全被跳过就不预告。已知偏差：
 * 宿主还会跨队列查插队、跳过不可播放的缓冲条目（PersonalFmController.cpp:547-570），
 * 插件都拿不到那些字段。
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
  for (const row of rows) for (const id of rowKeyIds(text(row?.resourceId))) known.add(id);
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

/** 是否应在本次 timeupdate 弹出预告；「同一首歌只弹一次」由调用方用曲目状态去重。 */
export function shouldPreview(
  positionMs: number,
  durationMs: number,
  leadMs = PREVIEW_LEAD_MS,
): boolean {
  if (!Number.isFinite(positionMs) || !Number.isFinite(durationMs)) return false;
  if (durationMs <= leadMs) return false;
  return positionMs >= durationMs - leadMs && positionMs < durationMs;
}

export const previewMessage = (hint: NextTrackHint): string =>
  hint.artist ? `即将播放：${hint.title} - ${hint.artist}` : `即将播放：${hint.title}`;

export const experienceMessage = (points: number): string => `本次播放预计增加${points}经验值`;

/** 经验 = 分钟 × 倍率，四舍五入到整数。倍率未知时按 1× 保守估算。 */
export function estimateExperience(durationMs: number, multiplier: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  const safe = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  return Math.max(0, Math.round((durationMs / 60000) * safe));
}

/** 会员缓存：结构详情用于兜底，listening_speed 是服务端直接下发的 p_speed。 */
export interface VipCache {
  userId: string;
  fetchedAt: number;
  detail: Record<string, unknown> | null;
  listeningSpeed: number | null;
}

/** 只接受能转成有限数字的 number/数字字符串，其余（含 null、空串、NaN）返回 null。 */
export const finiteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

export const normalizeListeningSpeed = (value: unknown): number | null => {
  const speed = finiteNumber(value);
  return speed !== null && speed > 0 ? speed : null;
};

export const normalizeVipCache = (value: unknown): VipCache => {
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const detail =
    source.detail && typeof source.detail === 'object' && !Array.isArray(source.detail)
      ? (source.detail as Record<string, unknown>)
      : null;
  return {
    userId: typeof source.userId === 'string' ? source.userId : '',
    fetchedAt: finiteNumber(source.fetchedAt) ?? 0,
    detail,
    listeningSpeed: normalizeListeningSpeed(source.listeningSpeed),
  };
};

/** 解析 "YYYY-MM-DDTHH:mm:ss" / "YYYY-MM-DD HH:mm:ss"，无时区按本地时间。 */
const parseTime = (value: unknown): number | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = value.trim().replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

/** true 已过期，false 未过期，null 没有可用到期时间（不要据此判定失效）。 */
const expired = (value: unknown, nowMs: number): boolean | null => {
  const expiry = parseTime(value);
  return expiry === null ? null : expiry <= nowMs;
};

const annualByExpiry = (value: unknown, nowMs: number): boolean => {
  const expiry = parseTime(value);
  return expiry !== null && expiry - nowMs >= ANNUAL_THRESHOLD_DAYS * 86400000;
};

/** 兼容旧宿主的 active/active_code、paid/paid_code 两套标记。 */
const flag = (value: unknown, code: unknown): boolean | null => {
  if (typeof value === 'boolean') return value;
  const numeric = finiteNumber(code);
  if (numeric === 1) return true;
  if (numeric === 0) return false;
  return null;
};

/** 服务端 p_speed → 四档；未知倍率保留原始数值，档位取最近的已知档。 */
export const tierFromListeningSpeed = (speed: number | null): SpeedTier | null => {
  if (speed === null || !Number.isFinite(speed) || speed <= 0) return null;
  if (speed >= SPEED_MULTIPLIERS['annual-super']) return 'annual-super';
  if (speed >= SPEED_MULTIPLIERS.annual) return 'annual';
  if (speed >= SPEED_MULTIPLIERS.monthly) return 'monthly';
  return 'none';
};

const maxTier = (left: SpeedTier | null, right: SpeedTier | null): SpeedTier | null => {
  if (!left) return right;
  if (!right) return left;
  return SPEED_MULTIPLIERS[left] >= SPEED_MULTIPLIERS[right] ? left : right;
};

/**
 * 主站会员档位（对齐抓包归纳）：
 * user_type 的 bit16 / vip_type 6 = 豪华或超级，月费 2×、年费 2.5×；
 * user_type 13 等普通会员，月费 1.5×、年费 2×。
 */
const mainTier = (detail: Record<string, unknown>, nowMs: number): SpeedTier | null => {
  const userType = finiteNumber(detail.user_type_code);
  const vipType = finiteNumber(detail.vip_type_code);
  const annualType = finiteNumber(detail.annual_type_code);
  const superCode = userType !== null && (userType & 16) !== 0;
  const deluxeCode = vipType === 6;
  const superActive = superCode && expired(detail.super_expires_at, nowMs) !== true;
  const deluxeActive = deluxeCode && expired(detail.deluxe_expires_at, nowMs) !== true;
  // 64 是「仅概念版付费」的观测编码，不算主站会员。
  const regularCode =
    userType !== null && userType !== 0 && userType !== 64 && !superCode && !deluxeCode;
  const regularActive = regularCode && expired(detail.deluxe_expires_at, nowMs) !== true;
  if (!superActive && !deluxeActive && !regularActive) return null;
  const annualSuper =
    annualType === 21 ||
    (annualType === null && superCode && annualByExpiry(detail.super_expires_at, nowMs));
  const annualRegular =
    annualType === 5 ||
    annualType === 13 ||
    (annualType === null && annualByExpiry(detail.deluxe_expires_at, nowMs));
  if (annualSuper && (superActive || deluxeActive)) return 'annual-super';
  if (superActive || deluxeActive) return 'annual';
  if (annualType === 21 || annualRegular) return 'annual';
  return 'monthly';
};

/**
 * 概念版会员档位：只认 svip；免费/试用（paid=false）不加速。
 * 付费月费 1.5×，付费年费 2×；旧宿主没有 paid/year_code 时按到期时间兜底。
 */
const conceptTier = (detail: Record<string, unknown>, nowMs: number): SpeedTier | null => {
  const products = toArray<Record<string, unknown>>(detail.products);
  let tier: SpeedTier | null = null;
  for (const svip of products) {
    if (!svip || svip.product !== 'svip' || (svip.business && svip.business !== 'concept'))
      continue;
    const active = flag(svip.active, svip.active_code);
    if (active === false || expired(svip.expires_at, nowMs) === true) continue;
    const paid = flag(svip.paid, svip.paid_code);
    if (paid === false) continue;
    const year = finiteNumber(svip.year_code);
    const candidate =
      year === 1
        ? 'annual'
        : year === 0
          ? 'monthly'
          : annualByExpiry(svip.expires_at, nowMs)
            ? 'annual'
            : 'monthly';
    tier = maxTier(tier, candidate);
  }
  return tier;
};

/** 从 userVipDetail 推断四档；主站与概念版同时存在时取更高倍率。 */
export const tierFromVipDetail = (
  detail: Record<string, unknown> | null,
  nowMs: number,
): SpeedTier => {
  if (!detail) return 'none';
  const tier = maxTier(mainTier(detail, nowMs), conceptTier(detail, nowMs));
  return tier ?? 'none';
};

const hasMembershipFacts = (detail: Record<string, unknown>): boolean =>
  'user_type_code' in detail ||
  'vip_type_code' in detail ||
  'annual_type_code' in detail ||
  'products' in detail;

export interface SpeedResolution {
  tier: SpeedTier;
  multiplier: number;
  /** false 表示尚未取得任何账号会员数据，multiplier 只是保守的 1× 兜底。 */
  known: boolean;
  source: SpeedSource;
}

export const UNKNOWN_SPEED: SpeedResolution = {
  tier: 'none',
  multiplier: 1,
  known: false,
  source: 'unknown',
};

/**
 * 解析当前听歌经验倍率：
 * 手动档位 > userGradeInfo.listening_speed（服务端 p_speed）> userVipDetail 结构推断。
 */
export function resolveSpeed(
  detail: Record<string, unknown> | null,
  listeningSpeed: number | null,
  nowMs: number,
  override: VipTierSetting = 'auto',
): SpeedResolution {
  if (override !== 'auto')
    return {
      tier: override,
      multiplier: SPEED_MULTIPLIERS[override],
      known: true,
      source: 'manual',
    };
  const speed = normalizeListeningSpeed(listeningSpeed);
  const accountTier = tierFromListeningSpeed(speed);
  if (speed !== null && accountTier)
    return { tier: accountTier, multiplier: speed, known: true, source: 'account' };
  if (detail && hasMembershipFacts(detail)) {
    const tier = tierFromVipDetail(detail, nowMs);
    return {
      tier,
      multiplier: SPEED_MULTIPLIERS[tier],
      known: true,
      source: 'membership',
    };
  }
  return UNKNOWN_SPEED;
}
