// 只读聚合：pool 概览与 health/adminData 共用的摘要。
// 与 worker.js 的 _poolStats / _summary 逐条对应，差别只有 period 作用域。
import { FRESH_CUTOFF_MS, WAITING_ACTIVE_MS } from './constants.mjs';

export function poolStats(store, periodId, at = Date.now()) {
  const open = store.one(
    `SELECT COUNT(*) AS c FROM teams
     WHERE period_id = ? AND status = 'open' AND snapshot_at > ? AND fail_until < ?`,
    [periodId, at - FRESH_CUTOFF_MS, at],
  );
  const full = store.one(
    `SELECT COUNT(*) AS c FROM teams WHERE period_id = ? AND status = 'full'`,
    [periodId],
  );
  const waiting = store.one(
    `SELECT COUNT(*) AS c FROM users
     WHERE period_id = ? AND last_joined_code = '' AND last_seen_at > ?`,
    [periodId, at - WAITING_ACTIVE_MS],
  );
  return {
    open_teams: Number(open?.c ?? 0),
    full_teams: Number(full?.c ?? 0),
    waiting: Number(waiting?.c ?? 0),
  };
}

/**
 * 每期聚合摘要。teams 的 stale/cooldown 是查询时推导的虚拟态，与 status 列无关；
 * 24h 事件统计只认 event_hourly（环形日志窗口太短，用它统计会恒为 0）。
 */
export function summary(store, periodId, { identityCheck, at = Date.now() } = {}) {
  const fresh = at - FRESH_CUTOFF_MS;
  const teamRow = store.one(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'open' AND snapshot_at > ? AND fail_until < ? THEN 1 ELSE 0 END) AS open,
            SUM(CASE WHEN status = 'full' THEN 1 ELSE 0 END) AS full,
            SUM(CASE WHEN status = 'open' AND snapshot_at <= ? THEN 1 ELSE 0 END) AS stale,
            SUM(CASE WHEN fail_until >= ? THEN 1 ELSE 0 END) AS cooldown
     FROM teams WHERE period_id = ?`,
    [fresh, at, fresh, at, periodId],
  );
  const leaseCounts = { pending: 0, success: 0, confirmed: 0, failed: 0, expired: 0 };
  for (const row of store.all(
    'SELECT status, COUNT(*) AS c FROM leases WHERE period_id = ? GROUP BY status',
    [periodId],
  )) {
    const key = String(row.status);
    if (Object.prototype.hasOwnProperty.call(leaseCounts, key))
      leaseCounts[key] = Number(row.c ?? 0);
  }
  const userRow = store.one(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN last_joined_code = '' AND last_seen_at > ? THEN 1 ELSE 0 END) AS waiting
     FROM users WHERE period_id = ?`,
    [at - WAITING_ACTIVE_MS, periodId],
  );
  const since = new Date(at - 24 * 3_600_000).toISOString().slice(0, 13);
  const hourly = new Map(
    store
      .all(
        'SELECT kind, SUM(n) AS c FROM event_hourly WHERE period_id = ? AND bucket >= ? GROUP BY kind',
        [periodId, since],
      )
      .map((row) => [String(row.kind), Number(row.c ?? 0)]),
  );
  return {
    identity_check: identityCheck === false ? 'off' : 'on',
    teams: {
      total: Number(teamRow?.total ?? 0),
      open: Number(teamRow?.open ?? 0),
      full: Number(teamRow?.full ?? 0),
      stale: Number(teamRow?.stale ?? 0),
      cooldown: Number(teamRow?.cooldown ?? 0),
    },
    leases: leaseCounts,
    users: { total: Number(userRow?.total ?? 0), waiting: Number(userRow?.waiting ?? 0) },
    events_24h: {
      auth_fail: hourly.get('auth') ?? 0,
      rate_limited: hourly.get('rate') ?? 0,
      expired_leases: hourly.get('expire') ?? 0,
      anomalies: hourly.get('error') ?? 0,
    },
  };
}
