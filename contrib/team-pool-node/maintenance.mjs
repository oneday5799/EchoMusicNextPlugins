// 维护调度：取代 CF 版 Durable Object 的 alarm()。
// 常驻进程没有"驱逐"，所以不需要 getAlarm/setAlarm 的自排程，只要：
//   (a) 每个请求路径仍按时间戳懒判定（正确性不依赖这里）；
//   (b) 这里负责终态租约清理、超保留期清理、死期次回收；
//   (c) nextDue() 告诉 server 层下一次该醒的时刻（等价 _scheduleNextAlarm）。
import {
  CLEANUP_INTERVAL_MS,
  DATA_RETENTION_MS,
  PRUNE_INTERVAL_MS,
  TERMINAL_LEASE_TTL_MS,
} from './constants.mjs';

const GLOBAL = '';

export function createMaintenance({ store, ledger }) {
  const readMeta = (key) => {
    const row = store.one('SELECT value FROM meta WHERE period_id = ? AND key = ?', [GLOBAL, key]);
    return row ? Number(row.value) : 0;
  };
  const writeMeta = (key, value) =>
    store.run(
      `INSERT INTO meta (period_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT(period_id, key) DO UPDATE SET value = excluded.value`,
      [GLOBAL, key, String(value)],
    );

  // 锚点必须在启动时就落盘：若只在内存里记，进程每次重启都会把每日清理无限顺延。
  function initAnchors(at = Date.now()) {
    for (const key of ['last_daily_at', 'last_prune_at']) {
      if (!readMeta(key)) writeMeta(key, at);
    }
  }
  initAnchors();

  /** 一次完整巡检；单库下全局执行，等价于 CF 版对所有 DO 各跑一次的并集。 */
  function tick(at = Date.now()) {
    const done = { swept: 0, pruned: false, daily: false, periodsDropped: 0 };
    return store.tx(() => {
      for (const row of store.all(
        `SELECT DISTINCT period_id FROM leases WHERE status IN ('pending', 'success')`,
      )) {
        const before = store.writes();
        ledger.sweepExpired(row.period_id, at);
        done.swept += store.writes() - before;
      }

      if (at - readMeta('last_prune_at') >= PRUNE_INTERVAL_MS) {
        // 只删 failed/expired：confirmed 必须保留，join 的 NOT EXISTS 靠它防重复分配同一队
        store.run("DELETE FROM leases WHERE status IN ('failed', 'expired') AND expires_at < ?", [
          at - TERMINAL_LEASE_TTL_MS,
        ]);
        writeMeta('last_prune_at', at);
        done.pruned = true;
      }

      if (at - readMeta('last_daily_at') >= CLEANUP_INTERVAL_MS) {
        const cutoff = at - DATA_RETENTION_MS;
        store.run('DELETE FROM teams WHERE snapshot_at < ?', [cutoff]);
        store.run('DELETE FROM users WHERE last_seen_at < ?', [cutoff]);
        store.run('DELETE FROM leases WHERE assigned_at < ?', [cutoff]);
        store.run('DELETE FROM events WHERE ts < ?', [cutoff]);
        store.run('DELETE FROM event_hourly WHERE bucket < ?', [
          new Date(cutoff).toISOString().slice(0, 13),
        ]);
        // 空期次回收：取代 CF 版"判空后 deleteAll + 重建"的每期分支
        const before = store.writes();
        store.run(
          `DELETE FROM periods
           WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.period_id = periods.period_id)
             AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.period_id = periods.period_id)
             AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.period_id = periods.period_id)
             AND NOT EXISTS (SELECT 1 FROM events e WHERE e.period_id = periods.period_id)`,
        );
        done.periodsDropped = store.writes() - before;
        writeMeta('last_daily_at', at);
        done.daily = true;
      }
      return done;
    });
  }

  /** 下一次该醒的时刻：巡检锚点与最早到期租约取最小值。 */
  function nextDue(at = Date.now()) {
    const row = store.one(
      `SELECT MIN(expires_at) AS next FROM leases
       WHERE status IN ('pending', 'success') AND expires_at > ?`,
      [at],
    );
    const candidates = [
      (readMeta('last_daily_at') || at) + CLEANUP_INTERVAL_MS,
      (readMeta('last_prune_at') || at) + PRUNE_INTERVAL_MS,
    ];
    if (row && row.next != null) candidates.push(Number(row.next));
    const next = Math.min(...candidates);
    return next <= at ? at + 1_000 : next;
  }

  return { tick, nextDue, initAnchors };
}
