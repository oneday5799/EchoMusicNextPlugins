// 时间常量与容量口径，与 Cloudflare 版逐项对齐（出处见各条注释）。
// 改动任何一条都必须同步改 CF 版，否则两套实现的租约节奏会分叉。

export const TEAM_CAPACITY = 3; // 1 队长 + 2 队员（worker.js:10）
export const MEMBER_SLOTS = TEAM_CAPACITY - 1;
export const LEASE_TTL_MS = 120_000; // pending 租约有效期（worker.js:12）
export const SUCCESS_CONFIRM_MS = 600_000; // success 等待快照确认窗口（worker.js:13）
export const FRESH_CUTOFF_MS = 6 * 3_600_000; // 无快照超过该时长 → stale（worker.js:14）
export const COOLDOWN_SUSPECT_FULL_MS = 600_000; // 可疑 full 冷却（worker.js:15）
export const COOLDOWN_INVALID_MS = 24 * 3_600_000; // 码无效冷却（worker.js:16）
export const RATE_BURST = 5; // 令牌桶突发（worker.js:17）
export const RATE_REFILL_PER_SEC = 1; // 令牌桶持续速率（worker.js:18）
export const WAITING_ACTIVE_MS = 30 * 60_000; // waiting 统计的活跃窗口（worker.js:19）
export const USER_TOUCH_MS = 10 * 60_000; // last_seen_at 最短刷新间隔（worker.js:20）
export const CLEANUP_INTERVAL_MS = 24 * 3_600_000; // 每日清理（worker.js:21）
export const DATA_RETENTION_MS = 30 * 24 * 3_600_000; // 数据保留（worker.js:22）
export const TEAM_REFRESH_MS = 3_600_000; // 队伍定期保活（worker.js:23）
export const TERMINAL_LEASE_TTL_MS = 3_600_000; // 终态租约保留时长（worker.js:24）
export const PRUNE_INTERVAL_MS = 3_600_000; // 终态租约清理周期（worker.js:25）
export const EVENTS_KEEP = 500; // 每期审计环形日志容量（worker.js:26）
export const MAX_BODY_SIZE = 4096; // 请求体字节上限（worker.js:27）
export const DEFAULT_MIN_CLIENT_VERSION = '1.2.0';
export const PERIOD_ID_RE = /^[A-Za-z0-9_-]{1,32}$/; // worker.js:1330

// 自托管新增：CF 版把这两道防线寄托在边缘（worker.js:1324 记为"残留风险"），本版在应用层补回。
export const IP_LIMIT_PER_MINUTE = 60;
export const MAX_ACTIVE_PERIODS = 64;
export const DEFAULT_PORT = 6787;
