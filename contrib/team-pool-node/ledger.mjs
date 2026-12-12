// 码池账本：身份签发、队伍观测、租约分配与结果回报。
// 逐条对应 worker.js 的 _auth / _upsertTeam / snapshot / join / joinResult / status，
// 唯一系统性差别是每条语句都带 period_id 作用域（CF 用"每期一个 DO"隔离，本版用单库列隔离）。
import crypto from 'node:crypto';
import {
  COOLDOWN_INVALID_MS,
  COOLDOWN_SUSPECT_FULL_MS,
  FRESH_CUTOFF_MS,
  LEASE_TTL_MS,
  MEMBER_SLOTS,
  SUCCESS_CONFIRM_MS,
  TEAM_CAPACITY,
  TEAM_REFRESH_MS,
  USER_TOUCH_MS,
} from './constants.mjs';
import { clampMemberCount, cleanStr, fail, failOf, sanitizeMembers } from './utils.mjs';
import { poolStats } from './views.mjs';

// 在途占用口径（三处必须一致）：pending/success 仅在未过期时占名额，confirmed 恒不占
// ——因为 confirmed 的人数已经体现在 member_count 观测值里了。
const INFLIGHT = `l.status IN ('success', 'pending') AND l.expires_at > ?`;

export function createLedger({ store, audit, limiter, identityCheck = () => true, log = null }) {
  function newToken() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * uid 已存在则 token 必须精确匹配（期内永不重签，防劫持）。
   * 只有 snapshot 允许为不存在的 uid 签发（issue=true）。
   * IDENTITY_CHECK=off 时跳过比对，且 snapshot 把 token 重绑给来者。
   */
  function auth(periodId, uid, token, { issue = false } = {}) {
    const rows = store.all(
      'SELECT token, last_joined_code FROM users WHERE period_id = ? AND uid = ?',
      [periodId, uid],
    );
    if (rows.length === 0) {
      if (!issue) return failOf('identityUnknown');
      const fresh = newToken();
      const at = Date.now();
      store.run(
        `INSERT INTO users (period_id, uid, token, last_joined_code, created_at, last_seen_at)
         VALUES (?, ?, ?, '', ?, ?)`,
        [periodId, uid, fresh, at, at],
      );
      return { ok: true, token: fresh, lastJoined: '' };
    }
    const stored = String(rows[0].token ?? '');
    const lastJoined = String(rows[0].last_joined_code ?? '');
    if (token && token === stored) return { ok: true, token: stored, lastJoined };
    if (!identityCheck()) {
      if (issue) {
        const fresh = token || newToken();
        store.run('UPDATE users SET token = ?, last_seen_at = ? WHERE period_id = ? AND uid = ?', [
          fresh,
          Date.now(),
          periodId,
          uid,
        ]);
        audit.event({ periodId, kind: 'auth', uid, detail: 'check_off_rebind' });
        return { ok: true, token: fresh, lastJoined };
      }
      audit.noteAuthEvent('check_off_accept', periodId, uid);
      return { ok: true, token: stored, lastJoined };
    }
    audit.noteAuthEvent('token_mismatch', periodId, uid);
    return failOf('identityMismatch');
  }

  /**
   * 以时间戳判定过期；所有业务查询本身都以 expires_at 为准，所以清扫只是记账——
   * 它失败绝不能把请求打成 500（对齐 worker.js:400-404 的刻意 catch）。
   */
  function sweepExpired(periodId, at = Date.now()) {
    try {
      const { changes } = store.run(
        `UPDATE leases SET status = 'expired', resolved_at = ?
         WHERE period_id = ? AND status IN ('pending', 'success') AND expires_at <= ?`,
        [at, periodId, at],
      );
      if (changes > 0) {
        audit.event({
          periodId,
          kind: 'expire',
          detail: `expired_leases=${changes}`,
          count: changes,
        });
      }
    } catch (error) {
      log?.warn?.({ msg: 'sweepExpired failed', err: String(error?.message ?? error) });
    }
  }

  function inflightCount(periodId, code, excludeLeaseId) {
    const row = store.one(
      `SELECT COUNT(*) AS c FROM leases
       WHERE period_id = ? AND code = ? AND id <> ? AND expires_at > ?
         AND (status = 'success' OR status = 'pending')`,
      [periodId, code, excludeLeaseId || '', Date.now()],
    );
    return Number(row?.c ?? 0);
  }

  /**
   * 快照 upsert 队伍：member_count 以酷狗观测值为权威。
   * 观测无变化不写；冷却只认"新证据"（成员变化 / joined 快照 / 已观测到 ≥2 人）；
   * 满员队无变化时连周期保活刷新也跳过。
   */
  function upsertTeam(periodId, { code, captain, memberCount, members, source, isJoined }, at) {
    const mc = clampMemberCount(memberCount);
    const status = mc >= TEAM_CAPACITY ? 'full' : 'open';
    const roster = sanitizeMembers(members);
    const rows = store.all(
      `SELECT captain_uid, member_count, status, members_json, snapshot_at, fail_until
       FROM teams WHERE period_id = ? AND code = ?`,
      [periodId, code],
    );
    if (rows.length === 0) {
      store.run(
        `INSERT INTO teams (period_id, code, captain_uid, member_count, members_json, status,
                            snapshot_at, fail_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [periodId, code, captain || '', mc, JSON.stringify(roster || []), status, at, at, at],
      );
      return;
    }
    const prev = rows[0];
    const prevMc = Number(prev.member_count);
    if (mc < prevMc) {
      // 本期 member_count 只增不减；照实覆盖（酷狗才是真相源），但记下异常
      audit.event({
        periodId,
        kind: 'error',
        uid: source,
        code,
        detail: `member_count_decrease ${prevMc}->${mc}`,
      });
    }
    const prevCaptain = String(prev.captain_uid ?? '');
    const newCaptain = captain || prevCaptain;
    const prevRoster = String(prev.members_json ?? '[]');
    const rosterJson = roster ? JSON.stringify(roster) : null;
    const rosterChanged = rosterJson !== null && rosterJson !== prevRoster;
    const changed =
      mc !== prevMc ||
      status !== String(prev.status) ||
      newCaptain !== prevCaptain ||
      rosterChanged;
    const failUntil = Number(prev.fail_until) || 0;
    const clearCooldown = failUntil > 0 && (changed || isJoined || mc >= 2);
    const due = at - Number(prev.snapshot_at) >= TEAM_REFRESH_MS;
    if (!changed && !clearCooldown && !(due && status !== 'full')) return;

    if (!changed && !due) {
      // 只清冷却，不动观测值与 snapshot_at（不把"没有新观测"伪装成新快照）
      store.run(
        'UPDATE teams SET fail_until = 0, updated_at = ? WHERE period_id = ? AND code = ?',
        [at, periodId, code],
      );
      return;
    }
    store.run(
      `UPDATE teams SET captain_uid = ?, member_count = ?, members_json = ?, status = ?,
              snapshot_at = ?, fail_until = ?, updated_at = ?
       WHERE period_id = ? AND code = ?`,
      [
        newCaptain,
        mc,
        rosterJson !== null ? rosterJson : prevRoster,
        status,
        at,
        changed || clearCooldown ? 0 : failUntil,
        at,
        periodId,
        code,
      ],
    );
  }

  /** 请求热路径的统一前置：限速（可选在鉴权前）+ 鉴权。 */
  function guard({ periodId, uid, token, issue, rateBeforeAuth }) {
    const at = Date.now();
    const bucketKey = `${periodId}|${uid}`;
    if (rateBeforeAuth) {
      if (!limiter.allow(bucketKey, at)) {
        if (limiter.warnSlot(periodId, at)) {
          audit.event({ periodId, kind: 'rate', uid, detail: 'rate_limited' });
        }
        return failOf('rateLimited');
      }
      return auth(periodId, uid, token, { issue });
    }
    const checked = auth(periodId, uid, token, { issue });
    if (!checked.ok) return checked;
    if (!limiter.allow(bucketKey, at)) {
      if (limiter.warnSlot(periodId, at)) {
        audit.event({ periodId, kind: 'rate', uid, detail: 'rate_limited' });
      }
      return failOf('rateLimited');
    }
    return checked;
  }

  // ---- POST /v2/snapshot ----

  function snapshot({ periodId, body }) {
    const uid = cleanStr(body?.uid, 64);
    if (!uid) return failOf('missingUid');
    return store.tx(() => {
      // 限速在鉴权前：本端点能为未知 uid 建户，先限速防洪泛
      const authed = guard({
        periodId,
        uid,
        token: cleanStr(body?.token, 128),
        issue: true,
        rateBeforeAuth: true,
      });
      if (!authed.ok) return authed;

      const at = Date.now();
      const created = body?.created && body.created.code ? body.created : null;
      const joined = body?.joined && body.joined.code ? body.joined : null;
      // joined_checked：客户端是否真的拿到了 my_join_team_list。老客户端不传 → 绝不清空
      // last_joined_code（酷狗不支持退队，误清会造成重复分配）。
      const joinedChecked = body?.joined_checked === true;

      if (created) {
        upsertTeam(
          periodId,
          {
            code: cleanStr(created.code, 64),
            captain: uid,
            memberCount: created.member_count,
            members: created.members,
            source: uid,
            isJoined: true,
          },
          at,
        );
      }

      if (joined) {
        const code = cleanStr(joined.code, 64);
        upsertTeam(
          periodId,
          {
            code,
            captain: cleanStr(joined.captain, 64),
            memberCount: joined.member_count,
            members: joined.members,
            source: uid,
            isJoined: true,
          },
          at,
        );
        store.run(
          `UPDATE users SET last_seen_at = ?, last_joined_code = ?
           WHERE period_id = ? AND uid = ? AND (last_seen_at < ? OR last_joined_code <> ?)`,
          [at, code, periodId, uid, at - USER_TOUCH_MS, code],
        );
        // 迟到成功确认：与快照 joined 相符的 pending/success/expired 租约 → confirmed
        const { changes } = store.run(
          `UPDATE leases SET status = 'confirmed', resolved_at = ?
           WHERE period_id = ? AND uid = ? AND code = ? AND status IN ('pending', 'success', 'expired')`,
          [at, periodId, uid, code],
        );
        if (changes > 0)
          audit.event({ periodId, kind: 'snapshot', uid, code, detail: 'lease_confirmed_late' });
      } else if (joinedChecked) {
        store.run(
          `UPDATE users SET last_seen_at = ?, last_joined_code = ''
           WHERE period_id = ? AND uid = ? AND (last_seen_at < ? OR last_joined_code <> '')`,
          [at, periodId, uid, at - USER_TOUCH_MS],
        );
      } else {
        store.run(
          'UPDATE users SET last_seen_at = ? WHERE period_id = ? AND uid = ? AND last_seen_at < ?',
          [at, periodId, uid, at - USER_TOUCH_MS],
        );
      }

      const result = { ok: true, token: authed.token };
      // pool 统计要扫 teams/users，只在显式 stats:true 时计算（插件热路径不传）
      if (body?.stats === true) result.pool = poolStats(store, periodId, at);
      return result;
    });
  }

  // ---- POST /v2/join ----

  function join({ periodId, body }) {
    const uid = cleanStr(body?.uid, 64);
    if (!uid) return failOf('missingUid');
    return store.tx(() => {
      const authed = guard({
        periodId,
        uid,
        token: cleanStr(body?.token, 128),
        rateBeforeAuth: false,
      });
      if (!authed.ok) return authed;

      const at = Date.now();

      // 快照观测优先于在途租约：最近快照已加入 → already_joined（附该队码供客户端校正）
      const lastJoined = String(authed.lastJoined ?? '');
      if (lastJoined) {
        const exists = store.one(
          'SELECT 1 AS x FROM teams WHERE period_id = ? AND code = ? LIMIT 1',
          [periodId, lastJoined],
        );
        if (exists) return { ok: true, code: lastJoined, reason: 'already_joined' };
        // 队伍行已被站长删除或每日清理：继续报 already_joined 会永久卡住
        store.run(
          "UPDATE users SET last_joined_code = '' WHERE period_id = ? AND uid = ? AND last_joined_code = ?",
          [periodId, uid, lastJoined],
        );
      }

      const excludeCodes = Array.isArray(body?.exclude_codes)
        ? body.exclude_codes
            .map((c) => cleanStr(c, 64))
            .filter(Boolean)
            .slice(0, 3)
        : [];

      // 幂等：已有未过期 pending/success 租约 → 原样返回
      const active = store.all(
        `SELECT id, code, status, expires_at FROM leases
         WHERE period_id = ? AND uid = ?
           AND ((status = 'pending' AND expires_at > ?) OR (status = 'success' AND expires_at > ?))
         ORDER BY assigned_at DESC LIMIT 1`,
        [periodId, uid, at, at],
      );
      if (active.length > 0) {
        const held = active[0];
        // 客户端已明确避开该队码 → 说明结果没送达，这条 pending 必须作废，
        // 否则 exclude_codes 完全失效、重试全撞在同一坏队上。
        if (String(held.status) === 'pending' && excludeCodes.includes(String(held.code))) {
          store.run(
            "UPDATE leases SET status = 'failed', resolved_at = ? WHERE period_id = ? AND id = ?",
            [at, periodId, String(held.id)],
          );
          audit.event({
            periodId,
            kind: 'result',
            uid,
            code: String(held.code),
            detail: 'stale_lease_released_by_exclude',
          });
        } else {
          return {
            ok: true,
            lease_id: String(held.id),
            code: String(held.code),
            expires_in: Math.max(1, Math.round((Number(held.expires_at) - at) / 1000)),
          };
        }
      }

      const excludeSql =
        excludeCodes.length > 0
          ? `AND t.code NOT IN (${excludeCodes.map(() => '?').join(', ')})`
          : '';
      const staleBefore = at - FRESH_CUTOFF_MS;
      // 快满优先 + FIFO；排除自己创建的队、stale、冷却中的队与已 confirmed 的队
      const candidates = store.all(
        `SELECT t.code,
                (${MEMBER_SLOTS} - (t.member_count - 1) - (SELECT COUNT(*) FROM leases l
                    WHERE l.period_id = t.period_id AND l.code = t.code AND ${INFLIGHT})) AS avail
         FROM teams t
         WHERE t.period_id = ?
           AND t.status = 'open'
           AND t.snapshot_at > ?
           AND t.fail_until < ?
           AND t.captain_uid <> ?
           ${excludeSql}
           AND (${MEMBER_SLOTS} - (t.member_count - 1) - (SELECT COUNT(*) FROM leases l
                    WHERE l.period_id = t.period_id AND l.code = t.code AND ${INFLIGHT})) > 0
           AND NOT EXISTS (SELECT 1 FROM leases l2
                    WHERE l2.period_id = t.period_id AND l2.uid = ? AND l2.code = t.code
                      AND (l2.status = 'confirmed'
                           OR (l2.status IN ('pending', 'success') AND l2.expires_at > ?)))
         ORDER BY avail ASC, t.created_at ASC
         LIMIT 1`,
        [at, periodId, staleBefore, at, uid, ...excludeCodes, at, uid, at],
      );
      if (candidates.length === 0) return { ok: true, code: null, reason: 'pool_empty' };

      const code = String(candidates[0].code);
      const leaseId = crypto.randomUUID();
      store.run(
        `INSERT INTO leases (id, period_id, uid, code, status, assigned_at, expires_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
        [leaseId, periodId, uid, code, at, at + LEASE_TTL_MS],
      );
      audit.event({ periodId, kind: 'assign', uid, code, detail: leaseId });
      return { ok: true, lease_id: leaseId, code, expires_in: Math.round(LEASE_TTL_MS / 1000) };
    });
  }

  // ---- POST /v2/join/result ----

  function joinResult({ periodId, body }) {
    const uid = cleanStr(body?.uid, 64);
    if (!uid) return failOf('missingUid');
    return store.tx(() => {
      const authed = guard({
        periodId,
        uid,
        token: cleanStr(body?.token, 128),
        rateBeforeAuth: false,
      });
      if (!authed.ok) return authed;

      const leaseId = cleanStr(body?.lease_id, 64);
      const result = String(body?.result ?? '');
      if (!leaseId || !result) {
        return fail('bad_request', '缺少 lease_id 或 result', 400);
      }

      const at = Date.now();
      const rows = store.all(
        'SELECT code, status, expires_at FROM leases WHERE period_id = ? AND id = ? AND uid = ?',
        [periodId, leaseId, uid],
      );
      if (rows.length === 0) return failOf('leaseNotFound');
      const lease = rows[0];
      if (String(lease.status) !== 'pending') return { ok: true }; // 重复回报幂等忽略
      if (Number(lease.expires_at) <= at) {
        // 过期租约归档为 expired，结果幂等忽略：否则迟到的 success/failed 会把它重新激活
        store.run(
          "UPDATE leases SET status = 'expired', resolved_at = ? WHERE period_id = ? AND id = ? AND status = 'pending'",
          [at, periodId, leaseId],
        );
        return { ok: true };
      }
      const code = String(lease.code);

      if (result === 'success') {
        store.run(
          "UPDATE leases SET status = 'success', expires_at = ?, resolved_at = NULL WHERE period_id = ? AND id = ?",
          [at + SUCCESS_CONFIRM_MS, periodId, leaseId],
        );
        audit.event({ periodId, kind: 'result', uid, code, detail: 'success' });
        return { ok: true };
      }

      if (result === 'failed') {
        store.run(
          "UPDATE leases SET status = 'failed', resolved_at = ? WHERE period_id = ? AND id = ?",
          [at, periodId, leaseId],
        );
        // 失败即纠偏：join 失败本身就是对酷狗的直接观测
        const kind = cleanStr(body?.error_kind, 32);
        if (kind === 'full' || kind === 'invalid') {
          const teamRows = store.all(
            'SELECT member_count FROM teams WHERE period_id = ? AND code = ?',
            [periodId, code],
          );
          if (teamRows.length > 0) {
            const mc = Number(teamRows[0].member_count);
            const others = inflightCount(periodId, code, leaseId);
            const availExcluding = MEMBER_SLOTS - (mc - 1) - others;
            if (kind === 'full' && availExcluding <= 0) {
              // 本租约占的是最后一个名额却报 full → 采信为真：期内终态
              store.run(
                "UPDATE teams SET member_count = ?, status = 'full', updated_at = ? WHERE period_id = ? AND code = ?",
                [TEAM_CAPACITY, at, periodId, code],
              );
              audit.event({
                periodId,
                kind: 'correct',
                uid,
                code,
                detail: `full_observed mc=${mc}->${TEAM_CAPACITY}`,
              });
            } else {
              const until =
                at + (kind === 'invalid' ? COOLDOWN_INVALID_MS : COOLDOWN_SUSPECT_FULL_MS);
              store.run('UPDATE teams SET fail_until = ? WHERE period_id = ? AND code = ?', [
                until,
                periodId,
                code,
              ]);
              audit.event({
                periodId,
                kind: 'result',
                uid,
                code,
                detail: `failed_${kind}_cooldown`,
              });
            }
          }
        } else {
          audit.event({
            periodId,
            kind: 'result',
            uid,
            code,
            detail: `failed_${kind || 'unknown'}`,
          });
        }
        return { ok: true };
      }

      return fail('unknown_result', '未知 result: ' + result, 400);
    });
  }

  // ---- POST /v2/status ----

  function status({ periodId, body }) {
    const uid = cleanStr(body?.uid, 64);
    if (!uid) return failOf('missingUid');
    return store.tx(() => {
      const authed = guard({
        periodId,
        uid,
        token: cleanStr(body?.token, 128),
        rateBeforeAuth: false,
      });
      if (!authed.ok) return authed;

      const at = Date.now();
      const createdRows = store.one(
        'SELECT code, member_count, status, snapshot_at FROM teams WHERE period_id = ? AND captain_uid = ? ORDER BY created_at DESC LIMIT 1',
        [periodId, uid],
      );
      let myTeam = null;
      if (createdRows) {
        const st =
          String(createdRows.status) === 'full'
            ? 'full'
            : Number(createdRows.snapshot_at) > at - FRESH_CUTOFF_MS
              ? 'open'
              : 'stale';
        myTeam = {
          code: String(createdRows.code),
          member_count: Number(createdRows.member_count),
          status: st,
        };
      }

      const lastJoined = String(authed.lastJoined ?? '');
      let joinedTeam = null;
      if (lastJoined) {
        const row = store.one('SELECT member_count FROM teams WHERE period_id = ? AND code = ?', [
          periodId,
          lastJoined,
        ]);
        if (row) joinedTeam = { code: lastJoined, member_count: Number(row.member_count) };
      }

      const leaseRow = store.one(
        `SELECT id, code, status, expires_at FROM leases
         WHERE period_id = ? AND uid = ? AND status IN ('pending', 'success') AND expires_at > ?
         ORDER BY assigned_at DESC LIMIT 1`,
        [periodId, uid, at],
      );
      const activeLease = leaseRow
        ? {
            lease_id: String(leaseRow.id),
            code: String(leaseRow.code),
            status: String(leaseRow.status),
            expires_in: Math.max(0, Math.round((Number(leaseRow.expires_at) - at) / 1000)),
          }
        : null;

      return {
        ok: true,
        my_team: myTeam,
        joined_team: joinedTeam,
        active_lease: activeLease,
        pool: poolStats(store, periodId, at),
      };
    });
  }

  return {
    auth,
    snapshot,
    join,
    joinResult,
    status,
    sweepExpired,
    inflightCount,
    upsertTeam,
    newToken,
  };
}
