// 运维端点：health / admin/data / admin/delete。
// 对应 worker.js 的 health / adminData / adminDelete，差别只有 period 作用域，
// 以及 delete_user 改为清内存令牌桶（CF 版清的是早已废弃的 rate_limit 表）。
import { FRESH_CUTOFF_MS } from './constants.mjs';
import { cleanStr, fail, failOf } from './utils.mjs';
import { summary } from './views.mjs';

const iso = (value) => (Number(value) > 0 ? new Date(Number(value)).toISOString() : null);

export function createAdmin({ store, audit, ledger, limiter, identityCheck }) {
  function health({ periodId }) {
    return store.tx(() => {
      // 时间戳在清扫之前取，与 worker.js:975 一致（清扫自身也按这一刻判定）
      const at = Date.now();
      ledger.sweepExpired(periodId, at);
      return { ok: true, ...summary(store, periodId, { identityCheck: identityCheck(), at }) };
    });
  }

  function adminData({ periodId }) {
    return store.tx(() => {
      const at = Date.now();
      ledger.sweepExpired(periodId);
      const fresh = at - FRESH_CUTOFF_MS;
      const totals = summary(store, periodId, { identityCheck: identityCheck(), at });

      const teams = store
        .all(
          `SELECT t.code, t.captain_uid, t.member_count, t.members_json, t.status,
                  t.snapshot_at, t.fail_until, t.created_at,
                  (SELECT COUNT(*) FROM leases l
                    WHERE l.period_id = t.period_id AND l.code = t.code
                      AND l.expires_at > ? AND (l.status = 'success' OR l.status = 'pending')) AS inflight
           FROM teams t WHERE t.period_id = ? ORDER BY t.created_at DESC LIMIT 1000`,
          [at, periodId],
        )
        .map((row) => {
          let members = [];
          try {
            members = JSON.parse(String(row.members_json ?? '[]'));
          } catch {
            members = [];
          }
          return {
            code: String(row.code),
            captain_uid: String(row.captain_uid ?? ''),
            member_count: Number(row.member_count),
            members,
            status:
              String(row.status) === 'full'
                ? 'full'
                : Number(row.snapshot_at) > fresh
                  ? 'open'
                  : 'stale',
            snapshot_at_iso: iso(row.snapshot_at),
            fail_until_iso: Number(row.fail_until) > at ? iso(row.fail_until) : null,
            created_at_iso: iso(row.created_at),
            inflight: Number(row.inflight ?? 0),
          };
        });

      const users = store
        .all(
          `SELECT uid, last_joined_code, created_at, last_seen_at FROM users
           WHERE period_id = ? ORDER BY last_seen_at DESC LIMIT 500`,
          [periodId],
        )
        .map((row) => ({
          uid: String(row.uid),
          last_joined_code: String(row.last_joined_code ?? '') || null,
          created_at_iso: iso(row.created_at),
          last_seen_at_iso: iso(row.last_seen_at),
        }));

      const leases = store
        .all(
          `SELECT id, uid, code, status, assigned_at, expires_at, resolved_at FROM leases
           WHERE period_id = ? ORDER BY assigned_at DESC LIMIT 200`,
          [periodId],
        )
        .map((row) => ({
          id: String(row.id),
          uid: String(row.uid),
          code: String(row.code),
          status: String(row.status),
          assigned_at_iso: iso(row.assigned_at),
          expires_at_iso: iso(row.expires_at),
          resolved_at_iso: iso(row.resolved_at),
        }));

      const events = store
        .all(
          `SELECT ts, kind, uid, code, detail FROM events
           WHERE period_id = ? ORDER BY id DESC LIMIT 100`,
          [periodId],
        )
        .map((row) => ({
          ts_iso: iso(row.ts),
          kind: String(row.kind),
          uid: row.uid ? String(row.uid) : null,
          code: row.code ? String(row.code) : null,
          detail: row.detail ? String(row.detail) : null,
        }));

      return {
        ok: true,
        now_iso: new Date(at).toISOString(),
        totals: {
          teams: totals.teams.total,
          users: totals.users.total,
          leases: Object.values(totals.leases).reduce((a, b) => a + b, 0),
          events_shown: events.length,
        },
        teams,
        users,
        leases,
        events,
        summary: totals,
      };
    });
  }

  function adminDelete({ periodId, body }) {
    const action = String(body?.action || '');
    if (!['delete_user', 'delete_team', 'expire_lease'].includes(action))
      return failOf('badAction');
    if (body?.confirm !== true) return failOf('missingConfirm');
    const target = cleanStr(body?.target, 64);
    if (!target) return failOf('missingTarget');

    return store.tx(() => {
      const at = Date.now();
      ledger.sweepExpired(periodId);

      if (action === 'delete_user') {
        const { changes: deletedLeases } = store.run(
          'DELETE FROM leases WHERE period_id = ? AND uid = ?',
          [periodId, target],
        );
        const { changes: deletedUsers } = store.run(
          'DELETE FROM users WHERE period_id = ? AND uid = ?',
          [periodId, target],
        );
        // 令牌桶是内存态，删号后不清会把新签发的同一 uid 拖进旧限速记账。
        // CF 版这里记的是 rate_limit 表的删除行数，本版的等价信息就是"是否存在过桶"。
        const hadBucket = limiter.reset(`${periodId}|${target}`);
        audit.event({
          periodId,
          kind: 'admin_delete',
          uid: deletedUsers > 0 ? target : null,
          detail: `user;leases=${deletedLeases};rate=${hadBucket ? 1 : 0}`,
        });
        return {
          ok: true,
          action,
          target,
          deleted_users: deletedUsers,
          deleted_leases: deletedLeases,
          note:
            deletedUsers === 0
              ? '用户不存在（可能已删除）'
              : '已删除；该账号下次快照将自动重签 token',
        };
      }

      if (action === 'delete_team') {
        const { changes: deletedLeases } = store.run(
          'DELETE FROM leases WHERE period_id = ? AND code = ?',
          [periodId, target],
        );
        const { changes: deletedTeams } = store.run(
          'DELETE FROM teams WHERE period_id = ? AND code = ?',
          [periodId, target],
        );
        // 老客户端不会通过快照清空 last_joined_code；删队时一并清掉，避免永久卡在 already_joined
        const { changes: clearedUsers } = store.run(
          "UPDATE users SET last_joined_code = '' WHERE period_id = ? AND last_joined_code = ?",
          [periodId, target],
        );
        audit.event({
          periodId,
          kind: 'admin_delete',
          code: deletedTeams > 0 ? target : null,
          detail: `team;leases=${deletedLeases};users=${clearedUsers}`,
        });
        return {
          ok: true,
          action,
          target,
          deleted_teams: deletedTeams,
          deleted_leases: deletedLeases,
          cleared_users: clearedUsers,
          note: deletedTeams === 0 ? '队伍不存在（可能已删除）' : '已删除；相关用户可重新申请分配',
        };
      }

      const rows = store.all(
        'SELECT uid, code, status FROM leases WHERE period_id = ? AND id = ?',
        [periodId, target],
      );
      if (rows.length === 0) return failOf('leaseNotFound');
      const state = String(rows[0].status);
      if (state !== 'pending' && state !== 'success') {
        return fail('lease_terminal', '租约已终态（' + state + '），无需强制过期', 400);
      }
      store.run(
        "UPDATE leases SET status = 'expired', resolved_at = ? WHERE period_id = ? AND id = ?",
        [at, periodId, target],
      );
      audit.event({
        periodId,
        kind: 'expire',
        uid: String(rows[0].uid),
        code: String(rows[0].code),
        detail: 'admin_force_expire',
      });
      return { ok: true, action, target, note: '租约已强制过期，在途名额即时释放' };
    });
  }

  return { health, adminData, adminDelete };
}
