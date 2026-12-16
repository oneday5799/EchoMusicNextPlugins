// 审计：环形日志（每期 500 条）+ 小时桶（24h 统计的唯一可信来源）。
// CF 版用 meta 单行兜底跨 DO 驱逐的节流（worker.js:287）；常驻进程不会被驱逐，
// 因此节流只放内存——重启后最多多记一条 auth 事件，不影响判定。
import { EVENTS_KEEP } from './constants.mjs';

const AUTH_THROTTLE_MS = 60_000;

export function createAudit(store) {
  const authAt = new Map();

  function event({ periodId, kind, uid = null, code = null, detail = null, count = 1, now }) {
    try {
      const ts = now ?? Date.now();
      store.run(
        'INSERT INTO events (period_id, ts, kind, uid, code, detail) VALUES (?, ?, ?, ?, ?, ?)',
        [
          periodId,
          ts,
          kind,
          uid || null,
          code || null,
          detail ? String(detail).slice(0, 500) : null,
        ],
      );
      store.run(
        `DELETE FROM events
         WHERE period_id = ? AND id <= (SELECT MAX(id) FROM events WHERE period_id = ?) - ?`,
        [periodId, periodId, EVENTS_KEEP],
      );
      // 环形日志只覆盖几十分钟，24h 统计必须另记小时桶（worker.js:252）
      const bucket = new Date(ts).toISOString().slice(0, 13);
      store.run(
        `INSERT INTO event_hourly (period_id, kind, bucket, n) VALUES (?, ?, ?, ?)
         ON CONFLICT(period_id, kind, bucket) DO UPDATE SET n = n + excluded.n`,
        [periodId, kind, bucket, Math.max(1, Number(count) || 1)],
      );
    } catch {
      // 审计失败不影响主流程
    }
  }

  /** 鉴权类事件每期 60s 至多一条：join/result/status 先鉴权后限速，异常请求会绕过限速。 */
  function noteAuthEvent(kind, periodId, uid, now = Date.now()) {
    const last = authAt.get(periodId) ?? 0;
    if (now - last < AUTH_THROTTLE_MS) return;
    authAt.set(periodId, now);
    event({ periodId, kind: 'auth', uid, detail: kind, now });
  }

  return { event, noteAuthEvent };
}
