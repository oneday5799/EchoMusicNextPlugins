// 每日领取状态：本地记录「今天已经领过」，避免每次打开面板都重新打领取接口。
//
// 跨天判定用本地自然日（YYYYMMDD）：0 点自动失效，不需要单独的定时器清状态；
// 另外记录最近一次自动尝试的时间，失败后也要间隔一段时间才重试，避免反复打接口。

export type ClaimKind = 'concept' | 'std';

export interface DailyClaimState {
  /** 概念版：最后一次成功领取的本地自然日 */
  conceptDay: string;
  /** 豪华 VIP：最后一次成功领取的本地自然日 */
  stdDay: string;
  /** 概念版：最近一次自动尝试的时间戳（失败后用于退避） */
  conceptAttemptAt: number;
  /** 豪华 VIP：最近一次自动尝试的时间戳 */
  stdAttemptAt: number;
  /** 概念版：领取状态归属的账号 userid（换号即作废，避免 A 号的记录挡住 B 号） */
  conceptUser: string;
  /** 豪华 VIP：领取状态归属的账号 userid */
  stdUser: string;
}

/** 自动重试的最小间隔：失败后 30 分钟内不再自动尝试（手动刷新不受限） */
export const AUTO_RETRY_GAP_MS = 30 * 60 * 1000;

export function emptyDailyClaim(): DailyClaimState {
  return {
    conceptDay: '',
    stdDay: '',
    conceptAttemptAt: 0,
    stdAttemptAt: 0,
    conceptUser: '',
    stdUser: '',
  };
}

function pad2(value: number): string {
  return value < 10 ? '0' + value : String(value);
}

/** 本地自然日编码 YYYYMMDD（本地时区，与用户感知的「今天」一致） */
export function localDayCode(nowMs: number): string {
  const date = new Date(nowMs);
  return String(date.getFullYear()) + pad2(date.getMonth() + 1) + pad2(date.getDate());
}

/**
 * 今天是否已经成功领取过该类型。
 * 传入 userId 时还会校验记录归属：换号后旧账号的「已领取」不适用于新账号。
 */
export function claimedToday(
  state: DailyClaimState | null,
  kind: ClaimKind,
  nowMs: number,
  userId?: string,
): boolean {
  if (!state) return false;
  const day = kind === 'concept' ? state.conceptDay : state.stdDay;
  if (!day || day !== localDayCode(nowMs)) return false;
  if (userId === undefined) return true;
  const owner = kind === 'concept' ? state.conceptUser : state.stdUser;
  // 旧版存储没有归属字段：视为同一账号，保持向后兼容
  if (!owner) return true;
  return owner === String(userId);
}

/**
 * 是否应该自动领取：今天没领过，且距上次自动尝试已超过退避间隔。
 * 手动刷新不经过此判断。
 */
export function shouldAutoClaim(
  state: DailyClaimState | null,
  kind: ClaimKind,
  nowMs: number,
  userId?: string,
): boolean {
  if (claimedToday(state, kind, nowMs, userId)) return false;
  if (!state) return true;
  const attemptAt = kind === 'concept' ? state.conceptAttemptAt : state.stdAttemptAt;
  if (!attemptAt) return true;
  // 换号后不沿用旧账号的退避计时
  const owner = kind === 'concept' ? state.conceptUser : state.stdUser;
  if (userId !== undefined && owner && owner !== String(userId)) return true;
  return nowMs - attemptAt >= AUTO_RETRY_GAP_MS;
}

/**
 * 把 userId 归一成存储用的 owner。
 * 空串与 undefined 一样视为「无归属」：否则空串会被 claimedToday 当成「同账号」，
 * 让一条无主记录挡住所有账号的自动领取。
 */
function ownerOf(userId: string | undefined): string | undefined {
  if (userId === undefined) return undefined;
  const text = String(userId).trim();
  return text ? text : undefined;
}

/** 记录一次自动尝试（不改变「已领取」标记） */
export function markAttempt(
  state: DailyClaimState | null,
  kind: ClaimKind,
  nowMs: number,
  userId?: string,
): DailyClaimState {
  const base = state || emptyDailyClaim();
  const owner = ownerOf(userId);
  return kind === 'concept'
    ? {
        ...base,
        conceptAttemptAt: nowMs,
        conceptUser: owner === undefined ? base.conceptUser : owner,
      }
    : { ...base, stdAttemptAt: nowMs, stdUser: owner === undefined ? base.stdUser : owner };
}

/** 记录今天已成功领取（返回新对象，便于整体写回存储） */
export function markClaimed(
  state: DailyClaimState | null,
  kind: ClaimKind,
  nowMs: number,
  userId?: string,
): DailyClaimState {
  const base = state || emptyDailyClaim();
  const day = localDayCode(nowMs);
  const owner = ownerOf(userId);
  return kind === 'concept'
    ? {
        ...base,
        conceptDay: day,
        conceptAttemptAt: nowMs,
        conceptUser: owner === undefined ? base.conceptUser : owner,
      }
    : {
        ...base,
        stdDay: day,
        stdAttemptAt: nowMs,
        stdUser: owner === undefined ? base.stdUser : owner,
      };
}

/** 距下一个本地 0 点的毫秒数（跨天后立刻恢复自动领取） */
export function msUntilNextLocalMidnight(nowMs: number): number {
  const date = new Date(nowMs);
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0);
  return Math.max(1000, next.getTime() - nowMs);
}

/** 从存储值安全还原（缺失或损坏时回到空状态） */
export function parseDailyClaim(value: unknown): DailyClaimState {
  if (!value || typeof value !== 'object') return emptyDailyClaim();
  const record = value as Record<string, unknown>;
  return {
    conceptDay: String(record.conceptDay || ''),
    stdDay: String(record.stdDay || ''),
    conceptAttemptAt: Number(record.conceptAttemptAt) || 0,
    stdAttemptAt: Number(record.stdAttemptAt) || 0,
    conceptUser: String(record.conceptUser || ''),
    stdUser: String(record.stdUser || ''),
  };
}
