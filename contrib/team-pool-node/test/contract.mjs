// 码池协议契约套件：与实现无关，只描述"插件端能观察到的行为"。
// 每条用例对应服务端深读结论里的一条不变式（见 contrib/team-pool-node/README.md 的映射表）。
//
// 用例先挂到 Cloudflare 版 worker.js（test/reference.mjs）上跑绿——它是 oracle；
// 重写版（ledger.mjs / router.mjs，经 test/selfhost.mjs 适配）必须给出**同样**的结果。
// 因此本文件只允许断言 CF 版真实行为，不得写入重写版才有的扩展
// （X-Pool-Impl 响应头、/internal/tick、IP 限速、期次配额——那些在 access.test.mjs）。
//
// 适配器约定（factory(options) → pool）：
//   pool.post(route, body, { method, headers, raw, omitPeriod, period_id }) → {status, body, headers}
//   pool.advance(ms) / pool.tick() / pool.writes() / pool.resetWrites() / pool.setIdentityCheck(v)
//   pool.close()
import assert from 'node:assert/strict';
import test from 'node:test';

const LEASE_TTL_MS = 120_000;
const CONFIRM_WINDOW_MS = 600_000;
const STALE_MS = 6 * 3_600_000;
const COOLDOWN_FULL_MS = 600_000; // full 可疑冷却；invalid 为 24h（见对应用例的实测结论）
const TERMINAL_LEASE_MS = 3_600_000;
const RETENTION_MS = 30 * 24 * 3_600_000;
const DAY_MS = 86_400_000;
const BURST = 5;
const REST_MS = 1050; // 令牌桶 1 次/秒，推进 1050ms 恰好回满 1 个令牌
const TOKEN_RE = /^[0-9a-f]{64}$/;
const UNAUTHORIZED_ACTIVE = '身份校验失败，本期码池功能停用（下期自动恢复）';
const UNAUTHORIZED_UNKNOWN = '身份不存在或已过期，请先上报状态';

const show = (res) => `${res.status} ${JSON.stringify(res.body)}`;

/**
 * 新建身份：snapshot 是唯一能签发 token 的入口。
 * 所有业务助手默认在调用后推进 1050ms（正好回满 1 个令牌）：码池的令牌桶是
 * 突发 5、1 次/秒，同一 uid 在一个用例里很容易超额，一旦 429 就会把
 * "分配策略对不对"变成"限速对不对"。限速本身由专门用例覆盖（传 noRelax）。
 */
async function enroll(pool, uid, extra, opts = {}) {
  const res = await pool.post('/v2/snapshot', { uid, token: '', ...extra }, opts);
  assert.equal(res.status, 200, `enroll ${uid}: ${show(res)}`);
  assert.match(res.body.token, TOKEN_RE, `token 形状: ${show(res)}`);
  await afterCall(pool, opts);
  return res.body.token;
}

async function afterCall(pool, opts) {
  if (opts.noRelax) return;
  await pool.advance(REST_MS);
}

async function snap(pool, uid, token, extra = {}, opts = {}) {
  const res = await pool.post('/v2/snapshot', { uid, token, ...extra }, opts);
  await afterCall(pool, opts);
  return res;
}

/** 队长视角：本期建队并上报（created 分支，captain 即该 uid）。 */
const createdTeam = (code, memberCount, members) => ({
  created: { code, member_count: memberCount, ...(members ? { members } : {}) },
});

/** 队员视角：已加入某队（joined 分支，captain 需显式给出）。 */
const joinedTeam = (code, memberCount, captain, members) => ({
  joined: { code, member_count: memberCount, captain, ...(members ? { members } : {}) },
});

async function askJoin(pool, uid, token, extra = {}, opts = {}) {
  const res = await pool.post('/v2/join', { uid, token, ...extra }, opts);
  await afterCall(pool, opts);
  return res;
}

async function report(pool, uid, token, lease_id, result, error_kind, opts = {}) {
  const res = await pool.post(
    '/v2/join/result',
    { uid, token, lease_id, result, ...(error_kind ? { error_kind } : {}) },
    opts,
  );
  await afterCall(pool, opts);
  return res;
}

async function poolStatus(pool, uid, token, opts = {}) {
  const res = await pool.post('/v2/status', { uid, token }, opts);
  await afterCall(pool, opts);
  return res;
}

async function health(pool, adminToken) {
  return pool.post('/v2/health', {}, { headers: { 'X-Admin-Token': adminToken } });
}

/** 造一个"已观测到 memberCount 人"的队，返回队长 token。 */
async function makeTeam(pool, uid, code, memberCount) {
  const token = await enroll(pool, uid);
  const res = await snap(pool, uid, token, createdTeam(code, memberCount));
  assert.equal(res.status, 200, `makeTeam ${code}: ${show(res)}`);
  return token;
}

/** 令牌桶解锁用（助手已默认推进，只有刻意制造 429 的用例才需要显式调用）。 */
const relax = async (pool, times = 1) => pool.advance(REST_MS * times);

export function runContractSuite(label, factory) {
  const title = (name) => `${label} · ${name}`;

  async function withPool(t, options, fn) {
    const pool = await factory(options);
    t.after(() => pool.close());
    await fn(pool);
  }

  // ---- 契约形状：状态码、错误体、门禁顺序 ----
  test(title('形状与门禁：版本门先于 body，错误体恒为 {ok:false,error,message}'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const root = await pool.post('/', undefined, { method: 'GET' });
      assert.equal(root.status, 200);
      assert.deepEqual(root.body, { name: 'echo-team-pool', api: 2, ok: true });

      const wrongMethod = await pool.post('/v2/join', {}, { method: 'GET' });
      assert.equal(wrongMethod.status, 405);
      assert.equal(wrongMethod.body.error, 'method_not_allowed');

      const unknownPath = await pool.post('/v2/nope', {});
      assert.equal(unknownPath.status, 404);
      assert.equal(unknownPath.body.error, 'not_found');

      const badJson = await pool.post('/v2/snapshot', undefined, { raw: '{' });
      assert.equal(badJson.status, 400);
      assert.equal(badJson.body.error, 'bad_request');

      const oversize = await pool.post('/v2/snapshot', undefined, { raw: 'x'.repeat(5000) });
      assert.equal(oversize.status, 413);
      assert.equal(oversize.body.error, 'payload_too_large');

      const noPeriod = await pool.post('/v2/snapshot', { uid: 'x' }, { omitPeriod: true });
      assert.equal(noPeriod.status, 400);
      assert.equal(noPeriod.body.error, 'missing_period_id');

      for (const bad of ['a b!', 'p/1', 'é'.repeat(4), 'x'.repeat(33)]) {
        const res = await pool.post('/v2/snapshot', { uid: 'x' }, { period_id: bad });
        assert.equal(res.status, 400, bad);
        assert.equal(res.body.error, 'bad_period_id');
      }

      // F13 残留风险的现状记录：格式合法但未知的期次照样受理（真 DO 会即时实例化），
      // 自托管版必须靠期次配额补上这道防线，此处只钉住"当前行为"不作改善断言。
      const unknownButValid = await pool.post(
        '/v2/snapshot',
        { uid: 'x', token: '' },
        { period_id: 'zz9' },
      );
      assert.equal(unknownButValid.status, 200, show(unknownButValid));
    });

    await withPool(t, { pluginVersion: '' }, async (pool) => {
      const res = await pool.post('/v2/snapshot', undefined, { raw: '{' });
      assert.equal(res.status, 403);
      assert.equal(res.body.error, 'version_missing');
      assert.equal(typeof res.body.message, 'string');
    });

    await withPool(t, { pluginVersion: '1.1.9' }, async (pool) => {
      const res = await pool.post('/v2/snapshot', { uid: 'x' });
      assert.equal(res.status, 403);
      assert.equal(res.body.error, 'version_mismatch');
    });

    await withPool(t, { pluginVersion: '1.2.0' }, async (pool) => {
      await enroll(pool, 'x');
    });
  });

  // ---- 不变式 6：身份只在 snapshot 签发，期内永不重签 ----
  test(title('身份：仅 snapshot 可签发；token 不符即 401 且账号数据不被改动'), async (t) => {
    await withPool(t, {}, async (pool) => {
      for (const route of ['/v2/join', '/v2/join/result', '/v2/status']) {
        const res = await pool.post(route, { uid: 'ghost', lease_id: 'l', result: 'success' });
        assert.equal(res.status, 401, route);
        assert.equal(res.body.error, 'unauthorized');
        assert.equal(res.body.message, UNAUTHORIZED_UNKNOWN);
      }

      const token = await enroll(pool, 'cap');
      const again = await snap(pool, 'cap', token, createdTeam('T1', 1));
      assert.equal(again.body.token, token, '同一期内 token 必须稳定');

      const hijack = await snap(pool, 'cap', 'f'.repeat(64), createdTeam('T1', 1));
      assert.equal(hijack.status, 401);
      assert.equal(hijack.body.message, UNAUTHORIZED_ACTIVE);

      const hijackJoin = await askJoin(pool, 'cap', 'f'.repeat(64));
      assert.equal(hijackJoin.status, 401);
      assert.equal(hijackJoin.body.message, UNAUTHORIZED_ACTIVE);

      // 失败尝试不得破坏原绑定：正确 token 仍然可用
      const ok = await poolStatus(pool, 'cap', token);
      assert.equal(ok.status, 200, show(ok));
      assert.equal(ok.body.my_team.code, 'T1');
    });
  });

  // ---- 不变式 6：限速与鉴权的先后次序（两个端点刻意相反） ----
  test(title('限速：snapshot 先限速后鉴权（防建户洪泛），其余先鉴权后限速'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const noRelax = { noRelax: true };
      const token = await enroll(pool, 'u1', undefined, noRelax); // 第 1 次消耗
      for (let i = 0; i < BURST - 1; i += 1) {
        const res = await snap(pool, 'u1', token, {}, noRelax);
        assert.equal(res.status, 200, `第 ${i + 2} 次仍应放行: ${show(res)}`);
      }
      // 桶已空：坏 token 的 snapshot 依旧是 429，说明限速在鉴权之前
      const flooded = await snap(pool, 'u1', 'x'.repeat(64), {}, noRelax);
      assert.equal(flooded.status, 429, show(flooded));
      assert.equal(flooded.body.error, 'rate_limited');

      // 同一只空桶下，join 先鉴权 → 伪 token 得到 401 而不是 429
      const impersonated = await askJoin(pool, 'u1', 'x'.repeat(64), {}, noRelax);
      assert.equal(impersonated.status, 401, show(impersonated));
      assert.equal(impersonated.body.error, 'unauthorized');

      await relax(pool);
      const revived = await poolStatus(pool, 'u1', token);
      assert.equal(revived.status, 200, show(revived));
    });
  });

  // ---- 不变式 1：名额 = 队员槽位 - (观测人数-1) - 在途，过期按时间戳判定 ----
  test(title('名额账本：在途占用与过期释放只看时间戳，不依赖清扫是否跑过'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 1); // 2 个队员名额
      const a = await enroll(pool, 'a');
      const b = await enroll(pool, 'b');
      const d = await enroll(pool, 'd');

      const first = await askJoin(pool, 'a', a);
      assert.equal(first.body.code, 'T1', show(first));
      assert.match(first.body.lease_id, /^[0-9a-f-]{36}$/);
      assert.ok(first.body.expires_in > 0 && first.body.expires_in <= LEASE_TTL_MS / 1000);

      const second = await askJoin(pool, 'b', b);
      assert.equal(second.body.code, 'T1', show(second));

      const third = await askJoin(pool, 'd', d);
      assert.equal(third.body.code, null, show(third));
      assert.equal(third.body.reason, 'pool_empty');

      // 租约自然过期（未回报）→ 名额即时释放，无需 alarm
      await pool.advance(LEASE_TTL_MS + 1000);
      const afterExpiry = await askJoin(pool, 'd', d);
      assert.equal(afterExpiry.body.code, 'T1', show(afterExpiry));
    });
  });

  // ---- 不变式 1（续）：满员即终态，staleness 不复活 ----
  test(
    title('满员终态：member_count 达容量后，即使全部过期或已过 staleness 也不参与匹配'),
    async (t) => {
      await withPool(t, {}, async (pool) => {
        const cap = await makeTeam(pool, 'cap', 'T1', 2);
        const a = await enroll(pool, 'a');
        const fullFromObservation = await snap(pool, 'cap', cap, createdTeam('T1', 3));
        assert.equal(fullFromObservation.status, 200);

        const res = await askJoin(pool, 'a', a);
        assert.equal(res.body.reason, 'pool_empty', show(res));

        await pool.advance(STALE_MS + DAY_MS);
        const still = await askJoin(pool, 'a', a);
        assert.equal(still.body.reason, 'pool_empty');

        const h = await health(pool, pool.adminToken());
        assert.ok(h.body.teams.full >= 1, show(h));
      });
    },
  );

  // ---- 不变式 2：快照事实优先于在途租约 ----
  test(title('已加入优先：快照带 joined 时，join 返回 already_joined 且不再发租约'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 1);
      const a = await enroll(pool, 'a');
      const lease = await askJoin(pool, 'a', a);
      assert.equal(lease.body.code, 'T1', show(lease));

      const confirmed = await snap(pool, 'a', a, joinedTeam('T1', 2, 'cap'));
      assert.equal(confirmed.status, 200);

      const again = await askJoin(pool, 'a', a);
      assert.equal(again.body.code, 'T1', show(again));
      assert.equal(again.body.reason, 'already_joined');
      assert.equal(again.body.lease_id, undefined, 'already_joined 不得附带新租约');

      const st = await poolStatus(pool, 'a', a);
      assert.equal(st.body.joined_team.code, 'T1');
      assert.equal(st.body.active_lease, null);
    });
  });

  // ---- 不变式 3：exclude_codes 必须能挣脱没回报成功的陈旧 pending ----
  test(title('exclude_codes：本轮失败过的队会释放其 pending 租约，名额交还他人'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 2); // 只剩 1 个名额
      const a = await enroll(pool, 'a');
      const b = await enroll(pool, 'b');

      const held = await askJoin(pool, 'a', a);
      assert.equal(held.body.code, 'T1', show(held));

      // 名额已被 a 占住 → b 空池
      const blocked = await askJoin(pool, 'b', b);
      assert.equal(blocked.body.reason, 'pool_empty', show(blocked));

      // a 的租约结果没送达，本轮避开 T1 → 旧 pending 必须作废，且幂等分支不得绕过 exclude
      const retried = await askJoin(pool, 'a', a, { exclude_codes: [held.body.code] });
      assert.equal(retried.body.reason, 'pool_empty', show(retried));

      const released = await askJoin(pool, 'b', b);
      assert.equal(released.body.code, 'T1', show(released));
    });
  });

  // ---- 不变式 4a：非末位名额报 full → 10 分钟可疑冷却 ----
  test(title('失败纠偏：非末位名额报 full 记 10min 冷却，过后恢复可分配'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 1);
      const a = await enroll(pool, 'a');
      const b = await enroll(pool, 'b');
      const lease = await askJoin(pool, 'a', a);
      const reported = await report(pool, 'a', a, lease.body.lease_id, 'failed', 'full');
      assert.equal(reported.status, 200, show(reported));

      const cooling = await askJoin(pool, 'b', b);
      assert.equal(cooling.body.reason, 'pool_empty', show(cooling));

      await pool.advance(COOLDOWN_FULL_MS + 1000);
      const after = await askJoin(pool, 'b', b);
      assert.equal(after.body.code, 'T1', show(after));
    });
  });

  // ---- 不变式 4b：报 invalid → 冷却长于 full 的 10min，但会被该队的后续快照提前解除 ----
  test(title('失败纠偏：invalid 冷却长于 full 冷却，且由该队快照这一"新证据"解除'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const cap = await makeTeam(pool, 'cap', 'T1', 1);
      const a = await enroll(pool, 'a');
      const b = await enroll(pool, 'b');
      const lease = await askJoin(pool, 'a', a);
      await report(pool, 'a', a, lease.body.lease_id, 'failed', 'invalid');

      // 与 full 的 10min 冷却区分：越过 10min 后仍在冷却
      await pool.advance(COOLDOWN_FULL_MS + 60_000);
      const stillCooling = await askJoin(pool, 'b', b);
      assert.equal(stillCooling.body.reason, 'pool_empty', show(stillCooling));

      // oracle 实测结论：created 分支恒传 isJoined:true（worker.js:546），
      // 因此队长的**任意**一次快照（哪怕观测值完全没变）都会清除 24h 冷却。
      // 结合插件端"未入队每 10min 完整流程"的心跳，invalid 冷却实际很少跑满 24h。
      // 重写版必须保持这一行为，否则坏码的复活节奏会变。
      await snap(pool, 'cap', cap, createdTeam('T1', 1));
      const revived = await askJoin(pool, 'b', b);
      assert.equal(revived.body.code, 'T1', show(revived));
    });
  });

  // ---- 不变式 4c：占用最后名额却报 full → 采信为期内终态 ----
  test(title('失败纠偏：租约占的是最后一个名额时报 full，直接采信为满员终态'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const cap = await makeTeam(pool, 'cap', 'T1', 1); // 2 名额
      const a = await enroll(pool, 'a');
      const b = await enroll(pool, 'b');
      const leaseA = await askJoin(pool, 'a', a);
      const leaseB = await askJoin(pool, 'b', b);
      assert.equal(leaseA.body.code, 'T1', show(leaseA));
      assert.equal(leaseB.body.code, 'T1', show(leaseB));

      // 酷狗侧观测到又多了一人 → mc=2，此时 b 的租约占的就是最后一个名额
      await snap(pool, 'cap', cap, createdTeam('T1', 2));
      const reported = await report(pool, 'b', b, leaseB.body.lease_id, 'failed', 'full');
      assert.equal(reported.status, 200, show(reported));

      const h = await health(pool, pool.adminToken());
      assert.ok(h.body.teams.full >= 1, `应被采信为 full: ${show(h)}`);

      // 越过 10min 冷却窗口后依旧不可分配 → 是终态而非冷却
      await pool.advance(COOLDOWN_FULL_MS + TERMINAL_LEASE_MS);
      const c = await enroll(pool, 'c');
      const res = await askJoin(pool, 'c', c);
      assert.equal(res.body.reason, 'pool_empty', show(res));
    });
  });

  // ---- 不变式 5：confirmed 恒占名额，且不得被 prune 删掉 ----
  test(title('confirmed 账目：清扫与 prune 都不动它，同一用户不会被重复分配同一队'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 2); // 2 人已用掉 1 个名额，仍留 1
      const a = await enroll(pool, 'a');
      const lease = await askJoin(pool, 'a', a);
      await report(pool, 'a', a, lease.body.lease_id, 'success');
      const confirmed = await snap(pool, 'a', a, joinedTeam('T1', 2, 'cap'));
      assert.equal(confirmed.status, 200);

      await pool.advance(TERMINAL_LEASE_MS + 1000);
      await pool.tick();

      const h = await health(pool, pool.adminToken());
      assert.equal(h.body.leases.confirmed, 1, `confirmed 租约必须留存: ${show(h)}`);

      // 把 a 的 last_joined_code 清空（joined_checked 路径），若 confirmed 行被误删，
      // a 会被再次分到同一队 —— 这正是不变式 5 的防线所在
      await snap(pool, 'a', a, { joined_checked: true });
      const again = await askJoin(pool, 'a', a);
      assert.equal(again.body.code, null, show(again));
      assert.equal(again.body.reason, 'pool_empty');
    });
  });

  // ---- 不变式 8：joined_checked 缺失时绝不清空 last_joined_code ----
  test(title('joined_checked：字段缺失不清空（老客户端保护），显式 true 才清空'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 1);
      const a = await enroll(pool, 'a');
      await snap(pool, 'a', a, joinedTeam('T1', 2, 'cap'));

      const withoutField = await snap(pool, 'a', a);
      assert.equal(withoutField.status, 200);
      const stillJoined = await askJoin(pool, 'a', a);
      assert.equal(stillJoined.body.reason, 'already_joined', show(stillJoined));

      await snap(pool, 'a', a, { joined_checked: true });
      const cleared = await askJoin(pool, 'a', a);
      assert.equal(cleared.body.reason, undefined, show(cleared));
      assert.equal(cleared.body.code, 'T1');
    });
  });

  // ---- 不变式 7：无变化不写；冷却只认新证据 ----
  test(title('写放大与冷却：观测无变化的周期上报 0 行写入，且不复活 invalid 冷却'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const cap = await makeTeam(pool, 'cap', 'T1', 1);
      await relax(pool);
      pool.resetWrites();
      for (let i = 0; i < 3; i += 1) {
        const res = await snap(pool, 'cap', cap, createdTeam('T1', 1));
        assert.equal(res.status, 200, show(res));
        await relax(pool);
      }
      assert.equal(pool.writes(), 0, `相同观测值不得产生写入，实际 ${pool.writes()} 行`);
    });

    await withPool(t, {}, async (pool) => {
      const cap = await makeTeam(pool, 'cap', 'T1', 1);
      const other = await makeTeam(pool, 'other', 'T2', 1);
      const a = await enroll(pool, 'a');
      const lease = await askJoin(pool, 'a', a);
      assert.equal(lease.body.code, 'T1', show(lease));
      await report(pool, 'a', a, lease.body.lease_id, 'failed', 'invalid');

      // 无关用户的周期保活不得清除 T1 的冷却
      for (let i = 0; i < 2; i += 1) {
        await snap(pool, 'other', other, createdTeam('T2', 1));
        await relax(pool);
      }
      const b = await enroll(pool, 'b');
      const cooling = await askJoin(pool, 'b', b);
      assert.equal(cooling.body.code, 'T2', show(cooling));

      // 新证据（成员变化）才清冷却
      await snap(pool, 'cap', cap, createdTeam('T1', 2, [{ userid: 'cap', role: 1 }]));
      const c = await enroll(pool, 'c');
      const revived = await askJoin(pool, 'c', c);
      assert.equal(revived.body.code, 'T1', show(revived));
    });
  });

  // ---- 不变式 9：alarm 的过期回收、prune、每日清理与全空重建 ----
  test(title('alarm：懒清扫按时间戳生效，prune 只删终态，每日清理后空库自动重建'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 2);
      const a = await enroll(pool, 'a');
      const b = await enroll(pool, 'b');
      const lease = await askJoin(pool, 'a', a);
      assert.equal(lease.body.code, 'T1', show(lease));
      assert.equal((await askJoin(pool, 'b', b)).body.reason, 'pool_empty');

      await pool.advance(LEASE_TTL_MS + 1000);
      await pool.tick();
      const after = await askJoin(pool, 'b', b);
      assert.equal(after.body.code, 'T1', `过期即释放（无需清扫先跑）: ${show(after)}`);

      // 全部行超出保留期 → 每日清理 → 判空后 deleteAll + 重建，后续请求不得 500
      await pool.advance(RETENTION_MS + DAY_MS);
      await pool.tick();
      const h = await health(pool, pool.adminToken());
      assert.equal(h.status, 200, show(h));
      assert.equal(h.body.teams.total, 0, show(h));
      assert.equal(h.body.users.total, 0, show(h));
      assert.equal(h.body.leases.confirmed, 0, show(h));

      const fresh = await makeTeam(pool, 'cap2', 'T9', 1);
      assert.equal(fresh.length, 64);
      const z = await enroll(pool, 'z');
      const got = await askJoin(pool, 'z', z);
      assert.equal(got.body.code, 'T9', `重建后应正常分配: ${show(got)}`);
    });
  });

  // ---- IDENTITY_CHECK=off：恢复模式的重绑语义 ----
  test(title('IDENTITY_CHECK=off：snapshot 重绑来者 token，但绝不签发新身份'), async (t) => {
    await withPool(t, { identityCheck: 'off' }, async (pool) => {
      const token = await enroll(pool, 'a');
      const h = await health(pool, pool.adminToken());
      assert.equal(h.body.identity_check, 'off', show(h));

      const rebound = await snap(pool, 'a', 'e'.repeat(64), createdTeam('T1', 1));
      assert.equal(rebound.status, 200, show(rebound));
      assert.equal(rebound.body.token, 'e'.repeat(64), '重绑后以新 token 为权威');

      const joined = await askJoin(pool, 'a', 'e'.repeat(64));
      assert.equal(joined.status, 200, show(joined));

      // off 只放宽比对，不放宽签发：未知 uid 直接 join 仍是 401
      const ghost = await askJoin(pool, 'ghost', 'e'.repeat(64));
      assert.equal(ghost.status, 401, show(ghost));

      assert.notEqual(token, 'e'.repeat(64), '原始签发 token 与重绑 token 必须是两个值');
    });
  });

  // ---- 运维端点：门禁、CORS、删除语义 ----
  test(title('运维端点：Admin 门禁（失败 404）、CORS 覆盖失败路径、删除与强制过期'), async (t) => {
    await withPool(t, {}, async (pool) => {
      for (const route of ['/v2/health', '/v2/admin/data', '/v2/admin/delete']) {
        const anon = await pool.post(route, {});
        assert.equal(anon.status, 404, route);
        assert.equal(anon.body.error, 'not_found');
        assert.equal(anon.headers['access-control-allow-origin'], '*', `${route} 失败也须补 CORS`);
      }
      const options = await pool.post('/v2/health', undefined, { method: 'OPTIONS' });
      assert.equal(options.status, 204);
      const notAdmin = await pool.post('/v2/join', undefined, { method: 'OPTIONS' });
      assert.equal(notAdmin.status, 405);
      assert.equal(notAdmin.headers['access-control-allow-origin'], undefined);

      await makeTeam(pool, 'cap', 'T1', 2);
      const a = await enroll(pool, 'a');
      const lease = await askJoin(pool, 'a', a);
      assert.equal(lease.body.code, 'T1', show(lease));

      const badAction = await pool.post(
        '/v2/admin/delete',
        { action: 'drop_all', target: 'T1', confirm: true },
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.equal(badAction.body.error, 'bad_action', show(badAction));

      const noConfirm = await pool.post(
        '/v2/admin/delete',
        { action: 'delete_team', target: 'T1' },
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.equal(noConfirm.body.error, 'missing_confirm', show(noConfirm));

      const noTarget = await pool.post(
        '/v2/admin/delete',
        { action: 'delete_team', confirm: true },
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.equal(noTarget.body.error, 'missing_target', show(noTarget));

      // expire_lease：立即释放在途名额
      const expired = await pool.post(
        '/v2/admin/delete',
        { action: 'expire_lease', target: lease.body.lease_id, confirm: true },
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.equal(expired.body.ok, true, show(expired));
      const b = await enroll(pool, 'b');
      const freed = await askJoin(pool, 'b', b);
      assert.equal(freed.body.code, 'T1', `强制过期后名额即时可用: ${show(freed)}`);

      // delete_team：清掉引用该队用户的 last_joined_code（老客户端保护）
      await snap(pool, 'b', b, joinedTeam('T1', 3, 'cap'));
      const deleted = await pool.post(
        '/v2/admin/delete',
        { action: 'delete_team', target: 'T1', confirm: true },
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.equal(deleted.body.cleared_users, 1, show(deleted));
      const afterDelete = await askJoin(pool, 'b', b);
      assert.notEqual(afterDelete.body.reason, 'already_joined', show(afterDelete));
    });

    await withPool(t, { adminToken: '' }, async (pool) => {
      const res = await pool.post('/v2/health', {}, { headers: { 'X-Admin-Token': 'whatever' } });
      assert.equal(res.status, 404, show(res));
    });

    await withPool(t, { minClientVersion: '9.9.9' }, async (pool) => {
      const res = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.equal(res.status, 403, show(res));
      assert.equal(res.body.error, 'version_mismatch', '版本门禁先于 Admin 门禁');
    });
  });

  // ---- 迟到回报与幂等 ----
  test(title('回报幂等：重复 result 忽略、过期租约不复活、未知 result 拒绝'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 1);
      const a = await enroll(pool, 'a');
      const lease = await askJoin(pool, 'a', a);

      // 未知 result 拒绝，且租约保持 pending（顺序敏感：一旦离开 pending 就走幂等忽略）
      const unknown = await report(pool, 'a', a, lease.body.lease_id, 'maybe');
      assert.equal(unknown.status, 400);
      assert.equal(unknown.body.error, 'unknown_result');

      const missing = await report(pool, 'a', a, 'no-such-lease', 'success');
      assert.equal(missing.status, 404, show(missing));
      assert.equal(missing.body.error, 'lease_not_found');

      const ok = await report(pool, 'a', a, lease.body.lease_id, 'success');
      assert.equal(ok.status, 200, show(ok));

      const repeated = await report(pool, 'a', a, lease.body.lease_id, 'failed', 'full');
      assert.equal(repeated.status, 200, `非 pending 的重复回报应幂等忽略: ${show(repeated)}`);

      const b = await enroll(pool, 'b');
      const held = await askJoin(pool, 'b', b);
      await pool.advance(LEASE_TTL_MS + CONFIRM_WINDOW_MS + 1000);
      const late = await report(pool, 'b', b, held.body.lease_id, 'success');
      assert.equal(late.status, 200, `迟到回报不得复活过期租约: ${show(late)}`);
      const lateAgain = await report(pool, 'b', b, held.body.lease_id, 'failed', 'invalid');
      assert.equal(lateAgain.status, 200, `过期后不得触发冷却误判: ${show(lateAgain)}`);
    });
  });

  // ---- 不变式 1（续）：success 的 10min 确认窗口占名额，窗口到期即释放 ----
  test(title('确认窗口：回报 success 后租约在窗口内占名额，超时未确认则自动释放'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 1); // 2 个队员名额
      const a = await enroll(pool, 'a');
      const b = await enroll(pool, 'b');
      const lease = await askJoin(pool, 'a', a);
      await report(pool, 'a', a, lease.body.lease_id, 'success');

      const second = await askJoin(pool, 'b', b);
      assert.equal(second.body.code, 'T1', show(second));
      const third = await enroll(pool, 'c');
      const blocked = await askJoin(pool, 'c', third);
      assert.equal(blocked.body.reason, 'pool_empty', show(blocked));

      // b 的租约过期、a 一直没来确认 → 清扫回收 a 的 success → 名额交还
      await pool.advance(LEASE_TTL_MS + CONFIRM_WINDOW_MS + 1000);
      await pool.tick();
      const freed = await askJoin(pool, 'c', third);
      assert.equal(freed.body.code, 'T1', show(freed));
    });
  });

  // ---- /v2/status 的聚合语义（插件不调用，admin 与运维依赖） ----
  test(title('status 自查：只返回请求者自己的数据，pool 统计按活跃窗口'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const cap = await makeTeam(pool, 'cap', 'T1', 1);
      await makeTeam(pool, 'other', 'T2', 3); // 满员队：只作 full_teams 计数，不参与匹配

      const st = await poolStatus(pool, 'cap', cap);
      assert.equal(st.body.my_team.code, 'T1');
      assert.equal(st.body.my_team.status, 'open');
      assert.equal(st.body.joined_team, null);
      assert.equal(st.body.pool.open_teams, 1, show(st));
      assert.equal(st.body.pool.full_teams, 1, show(st));
      assert.ok(st.body.pool.waiting >= 1);

      // 期次内没活动过的用户不应出现在他人 status 里
      const z = await enroll(pool, 'z');
      const lease = await askJoin(pool, 'z', z);
      assert.equal(lease.body.code, 'T1', show(lease));
      const zs = await poolStatus(pool, 'z', z);
      assert.equal(zs.body.my_team, null);
      assert.equal(zs.body.active_lease.code, 'T1');
      assert.ok(zs.body.active_lease.expires_in > 0);

      // 队长不会被分配到自己建的队；本期另一队已满员 → 空池
      const capAgain = await askJoin(pool, 'cap', cap);
      assert.equal(capAgain.body.code, null, show(capAgain));
      assert.equal(capAgain.body.reason, 'pool_empty');
    });
  });

  // ---- /v2/admin/data 的明细形状（admin.html 的唯一数据源，此前完全没被断言） ----
  test(title('admin/data：明细字段、成员观测名单与在途计数'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const admin = (route, body = {}) =>
        pool.post(route, body, { headers: { 'X-Admin-Token': pool.adminToken() } });

      const cap = await snap(
        pool,
        'cap',
        '',
        createdTeam('T1', 2, [
          {
            userid: 'cap',
            nickname: '队长很长很长'.repeat(12),
            role: 1,
            vip_desc: '畅听VIP'.repeat(20),
          },
          { u: 'm1', nick: 'M1', role: 2 },
          { nick: '无 userid 应被丢弃' },
        ]),
      );
      assert.equal(cap.status, 200, show(cap));
      const member = await enroll(pool, 'm1');
      const lease = await askJoin(pool, 'm1', member);
      assert.equal(lease.body.code, 'T1', show(lease));

      const data = await admin('/v2/admin/data');
      assert.equal(data.status, 200, show(data));
      assert.equal(data.body.ok, true);
      assert.match(data.body.now_iso, /Z$/);
      assert.deepEqual(Object.keys(data.body.totals).sort(), [
        'events_shown',
        'leases',
        'teams',
        'users',
      ]);
      assert.equal(data.body.totals.teams, 1, show(data));
      assert.ok(data.body.totals.events_shown <= 100, '明细最多 100 条');

      const team = data.body.teams[0];
      assert.equal(team.code, 'T1');
      assert.equal(team.captain_uid, 'cap');
      assert.equal(team.member_count, 2);
      assert.equal(team.status, 'open');
      assert.equal(team.inflight, 1, '一条未过期租约占位');
      assert.ok(team.snapshot_at_iso && team.created_at_iso && team.fail_until_iso === null);
      // 成员名单：白名单字段 + 截断 + 无 userid 的条目丢弃
      assert.equal(team.members.length, 2, JSON.stringify(team.members));
      assert.equal(team.members[0].userid, 'cap');
      assert.equal(team.members[0].role, 1);
      assert.equal(team.members[0].nick.length, 48, 'nick 截断到 48');
      assert.equal(team.members[0].reward.length, 48, 'reward 截断到 48');
      assert.equal(team.members[1].role, 2);

      // users 明细不含 token
      assert.equal(data.body.users.length, 2, show(data));
      for (const row of data.body.users) {
        assert.equal(row.token, undefined, 'token 绝不出现在运维明细里');
        assert.ok(typeof row.uid === 'string');
      }
      const u1 = data.body.users.find((row) => row.uid === 'm1');
      assert.equal(u1.last_joined_code, null);

      assert.equal(data.body.leases.length, 1);
      assert.equal(data.body.leases[0].code, 'T1');
      assert.equal(data.body.leases[0].status, 'pending');
      assert.ok(data.body.leases[0].assigned_at_iso);

      // 事件里能看到这次分配
      assert.ok(data.body.events.some((e) => e.kind === 'assign' && e.code === 'T1'));

      // 报 full 但占的不是最后一个名额 → 可疑 full，进入冷却（终态采信见纠偏用例）
      await report(pool, 'm1', member, lease.body.lease_id, 'failed', 'full');
      const after = await admin('/v2/admin/data');
      assert.equal(after.body.teams[0].status, 'open', show(after.body.teams[0]));
      assert.ok(after.body.teams[0].fail_until_iso, '可疑 full 应落冷却时刻');
      assert.equal(after.body.summary.teams.cooldown, 1, show(after.body.summary));
    });
  });

  // ---- 审计与统计：小时桶是 24h 数字的唯一来源 ----
  test(title('审计：expire 计数聚合进小时桶，rate/auth 事件 60s 至多一条'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const capA = await makeTeam(pool, 'cap-a', 'TA', 2);
      await makeTeam(pool, 'cap-b', 'TB', 2);
      const u1 = await enroll(pool, 'u1');
      const u2 = await enroll(pool, 'u2');
      const l1 = await askJoin(pool, 'u1', u1);
      const l2 = await askJoin(pool, 'u2', u2);
      assert.equal(l1.body.code, 'TA', show(l1));
      assert.equal(l2.body.code, 'TB', show(l2));

      // 两条租约同时过期 → 一条 expire 事件带 count=2，小时桶加 2
      await pool.advance(LEASE_TTL_MS + 1000);
      await pool.tick();
      const h = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.equal(h.body.events_24h.expired_leases, 2, show(h));
      assert.ok(h.body.leases.expired >= 2, show(h));

      // 成员数倒退属于异常观测，必须进 anomalies（errors）
      const grew = await snap(pool, 'cap-a', capA, createdTeam('TA', 3));
      assert.equal(grew.status, 200, show(grew));
      const shrank = await snap(pool, 'cap-a', capA, createdTeam('TA', 1));
      assert.equal(shrank.status, 200, show(shrank));
      const h2 = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.ok(h2.body.events_24h.anomalies >= 1, show(h2));
    });

    await withPool(t, {}, async (pool) => {
      // rate 事件 60s 全局一条：把两个 uid 都打进限速，统计仍应为 1
      const noRelax = { noRelax: true };
      const a = await enroll(pool, 'a', undefined, noRelax);
      const b = await enroll(pool, 'b', undefined, noRelax);
      for (let i = 0; i < BURST; i += 1) {
        await pool.post('/v2/status', { uid: 'a', token: a }, noRelax);
      }
      const limitedA = await pool.post('/v2/status', { uid: 'a', token: a }, noRelax);
      assert.equal(limitedA.status, 429, show(limitedA));
      for (let i = 0; i < BURST; i += 1) {
        await pool.post('/v2/status', { uid: 'b', token: b }, noRelax);
      }
      const limitedB = await pool.post('/v2/status', { uid: 'b', token: b }, noRelax);
      assert.equal(limitedB.status, 429, show(limitedB));

      const h = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() } },
      );
      assert.equal(h.body.events_24h.rate_limited, 1, show(h));
    });
  });

  // ---- snapshot 的 pool 聚合是 opt-in ----
  test(title('snapshot stats：默认不返回聚合，显式 stats:true 才带 pool'), async (t) => {
    await withPool(t, {}, async (pool) => {
      await makeTeam(pool, 'cap', 'T1', 1);
      const token = await enroll(pool, 'u1');
      const plain = await snap(pool, 'u1', token);
      assert.equal(plain.body.pool, undefined, show(plain));
      const withStats = await snap(pool, 'u1', token, { stats: true });
      assert.deepEqual(Object.keys(withStats.body.pool).sort(), [
        'full_teams',
        'open_teams',
        'waiting',
      ]);
      assert.equal(withStats.body.pool.open_teams, 1, show(withStats));
    });
  });

  // ---- 输入净化：越界的 member_count 与畸形字段 ----
  test(title('输入净化：member_count 归一到 1..3，非法 uid/码值不致命'), async (t) => {
    await withPool(t, {}, async (pool) => {
      const cases = [
        ['TC0', 0, 1],
        ['TC9', 9, 3],
        ['TCX', 'not-a-number', 1],
        ['TC26', 2.6, 3],
        ['TCN', null, 1],
      ];
      for (const [code, raw, expected] of cases) {
        const cap = await snap(pool, `cap-${code}`, '', createdTeam(code, raw));
        assert.equal(cap.status, 200, `${code}: ${show(cap)}`);
        const st = await poolStatus(pool, `cap-${code}`, cap.body.token);
        assert.equal(st.body.my_team.member_count, expected, `${code} ← ${raw}`);
        assert.equal(st.body.my_team.status, expected >= 3 ? 'full' : 'open', code);
      }

      // 超长码值被截断而不是拒绝；空 created 等于没报
      const longCode = await snap(pool, 'cap-long', '', createdTeam('C'.repeat(80), 1));
      assert.equal(longCode.status, 200, show(longCode));
      const truncated = await poolStatus(pool, 'cap-long', longCode.body.token);
      assert.equal(truncated.body.my_team.code.length, 64);

      const emptyCreated = await snap(pool, 'cap-empty', '', { created: { member_count: 2 } });
      assert.equal(emptyCreated.status, 200, show(emptyCreated));

      // 非法 result 与缺字段都有明确形状，绝不 500
      const badUid = await snap(pool, 'x'.repeat(80), '');
      assert.equal(badUid.status, 200, show(badUid));
      const missingFields = await pool.post('/v2/join/result', {}, { omitPeriod: false });
      assert.equal(missingFields.status, 400, show(missingFields));
    });
  });
}

/**
 * 跨期次隔离套件。
 * CF 版靠"每期一个 Durable Object"天然隔离；本版用单库 + period_id 列复现同一语义。
 * 这套用例是本方案唯一能证明"没有串期次"的手段，必须在两个适配器上都跑绿：
 * 参照侧按构造成立，本版按过滤条件成立。少一个 period_id 过滤就会在这里暴露。
 */
export function runPeriodIsolationSuite(label, factory) {
  const title = (name) => `${label} · 期次隔离 · ${name}`;
  const A = { period_id: 'iso-a' };
  const B = { period_id: 'iso-b' };

  async function withPool(t, fn) {
    const pool = await factory({ pluginVersion: '1.2.8' });
    t.after(() => pool.close());
    await fn(pool);
  }

  test(title('身份按期次签发，token 跨期次无效'), async (t) => {
    await withPool(t, async (pool) => {
      const tokenA = await enroll(pool, 'shared-uid', undefined, A);
      const tokenB = await enroll(pool, 'shared-uid', undefined, B);
      assert.notEqual(tokenA, tokenB, '同一 uid 在两期各签发一个 token');
      assert.match(tokenB, TOKEN_RE);

      // 用 A 期 token 打 B 期：B 期该 uid 已有**另一个**绑定 → token 不符（停用级 401）
      const crossed = await snap(pool, 'shared-uid', tokenA, {}, B);
      assert.equal(crossed.status, 401, show(crossed));
      assert.equal(crossed.body.message, UNAUTHORIZED_ACTIVE);

      // 而一个只在 A 期出现过的 uid，在 B 期是彻底的陌生人
      const ghost = await askJoin(pool, 'shared-uid', 'f'.repeat(64), { period_id: 'iso-never' });
      assert.equal(ghost.status, 401, show(ghost));
      assert.equal(ghost.body.message, UNAUTHORIZED_UNKNOWN);

      // 各自本期仍可用
      const okA = await snap(pool, 'shared-uid', tokenA, createdTeam('SH1', 1), A);
      assert.equal(okA.status, 200, show(okA));
      const okB = await snap(pool, 'shared-uid', tokenB, createdTeam('SH1', 1), B);
      assert.equal(okB.status, 200, show(okB));
    });
  });

  test(title('同码不同期互不可见，名额各自计'), async (t) => {
    await withPool(t, async (pool) => {
      const capA = await snap(pool, 'cap-a', '', createdTeam('SAME', 1), A);
      const capB = await snap(pool, 'cap-b', '', createdTeam('SAME', 1), B);
      assert.equal(capA.status, 200, show(capA));
      assert.equal(capB.status, 200, show(capB));

      const uA = await enroll(pool, 'u-a', undefined, A);
      const uB = await enroll(pool, 'u-b', undefined, B);
      const leaseA = await askJoin(pool, 'u-a', uA, {}, A);
      const leaseB = await askJoin(pool, 'u-b', uB, {}, B);
      assert.equal(leaseA.body.code, 'SAME', show(leaseA));
      assert.equal(leaseB.body.code, 'SAME', show(leaseB));
      assert.notEqual(leaseA.body.lease_id, leaseB.body.lease_id);

      // A 期的两个名额占满后，B 期不受影响
      const uA2 = await enroll(pool, 'u-a2', undefined, A);
      const uA3 = await enroll(pool, 'u-a3', undefined, A);
      await askJoin(pool, 'u-a2', uA2, {}, A);
      const starved = await askJoin(pool, 'u-a3', uA3, {}, A);
      assert.equal(starved.body.reason, 'pool_empty', show(starved));
      const uB2 = await enroll(pool, 'u-b2', undefined, B);
      const stillFree = await askJoin(pool, 'u-b2', uB2, {}, B);
      assert.equal(stillFree.body.code, 'SAME', show(stillFree));

      const hA = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() }, ...A },
      );
      const hB = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() }, ...B },
      );
      assert.equal(hA.body.teams.total, 1, show(hA));
      assert.equal(hB.body.teams.total, 1, show(hB));
      assert.equal(hA.body.users.total, 4, show(hA));
      assert.equal(hB.body.users.total, 3, show(hB));
    });
  });

  test(title('joined 与 confirmed 不跨期生效'), async (t) => {
    await withPool(t, async (pool) => {
      const capA = await snap(pool, 'cap', '', createdTeam('TJ', 2), A);
      const capB = await snap(pool, 'cap', '', createdTeam('TJ', 2), B);
      assert.equal(capA.status, 200, show(capA));
      assert.equal(capB.status, 200, show(capB));

      const member = await enroll(pool, 'member', undefined, A);
      await snap(pool, 'member', member, joinedTeam('TJ', 2, 'cap'), A);
      const inA = await askJoin(pool, 'member', member, {}, A);
      assert.equal(inA.body.reason, 'already_joined', show(inA));

      // 同一 uid 的 joined 事实在 B 期不存在
      const memberB = await enroll(pool, 'member', undefined, B);
      const inB = await askJoin(pool, 'member', memberB, {}, B);
      assert.equal(inB.body.code, 'TJ', show(inB));
      assert.notEqual(inB.body.reason, 'already_joined');

      // B 期把 TJ 观测成满员，不影响 A 期仍可按 A 期观测分配
      await snap(
        pool,
        'other-b',
        '',
        {
          joined: { code: 'TJ', member_count: 3, captain: 'cap' },
        },
        B,
      );
      const hA = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() }, ...A },
      );
      const hB = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() }, ...B },
      );
      assert.equal(hA.body.teams.full, 0, show(hA));
      assert.equal(hB.body.teams.full, 1, show(hB));
    });
  });

  test(title('运维操作按期次生效'), async (t) => {
    await withPool(t, async (pool) => {
      const capA = await snap(pool, 'cap', '', createdTeam('T1', 1), A);
      const capB = await snap(pool, 'cap', '', createdTeam('T1', 1), B);
      const uA = await enroll(pool, 'u1', undefined, A);
      const uB = await enroll(pool, 'u1', undefined, B);
      const leaseA = await askJoin(pool, 'u1', uA, {}, A);
      const leaseB = await askJoin(pool, 'u1', uB, {}, B);
      assert.equal(leaseA.body.code, 'T1', show(leaseA));
      assert.equal(leaseB.body.code, 'T1', show(leaseB));

      const admin = (body, period) =>
        pool.post('/v2/admin/delete', body, {
          headers: { 'X-Admin-Token': pool.adminToken() },
          ...period,
        });

      const expired = await admin(
        { action: 'expire_lease', target: leaseA.body.lease_id, confirm: true },
        A,
      );
      assert.equal(expired.body.ok, true, show(expired));
      // B 期那条租约仍在途：占用的是它自己的名额
      const hB1 = await pool.post(
        '/v2/health',
        {},
        { headers: { 'X-Admin-Token': pool.adminToken() }, ...B },
      );
      assert.equal(hB1.body.leases.pending, 1, show(hB1));

      const delTeam = await admin({ action: 'delete_team', target: 'T1', confirm: true }, A);
      assert.equal(delTeam.body.deleted_teams, 1, show(delTeam));
      const inB = await poolStatus(pool, 'cap', capB.body.token, B);
      assert.equal(inB.body.my_team.code, 'T1', show(inB));
      const inA = await poolStatus(pool, 'cap', capA.body.token, A);
      assert.equal(inA.body.my_team, null, show(inA));

      const delUser = await admin({ action: 'delete_user', target: 'u1', confirm: true }, A);
      assert.equal(delUser.body.deleted_users, 1, show(delUser));
      // 删号后 snapshot 会重新签发（这正是换设备/重装后的唯一恢复手段），
      // 旧 token 只在非签发端点上失效——两条都要按期次隔离。
      const aReissue = await snap(pool, 'u1', uA, {}, A);
      assert.equal(aReissue.status, 200, show(aReissue));
      assert.notEqual(aReissue.body.token, uA, 'A 期必须换发新 token');
      const aOldTokenJoin = await askJoin(pool, 'u1', uA, {}, A);
      assert.equal(aOldTokenJoin.status, 401, show(aOldTokenJoin));
      const bAgain = await snap(pool, 'u1', uB, {}, B);
      assert.equal(bAgain.status, 200, 'B 期身份不受影响');
      assert.equal(bAgain.body.token, uB, 'B 期 token 保持原绑定');
    });
  });

  test(title('巡检按期次独立回收，清完仍可服务'), async (t) => {
    await withPool(t, async (pool) => {
      const capA = await snap(pool, 'cap', '', createdTeam('TA', 1), A);
      const capB = await snap(pool, 'cap', '', createdTeam('TB', 1), B);
      assert.equal(capA.status, 200, show(capA));
      assert.equal(capB.status, 200, show(capB));

      await pool.advance(RETENTION_MS + DAY_MS);
      // 参照侧的 alarm 是"每 DO 各排各的"，必须逐期触发；本版 tick 是全局巡检，忽略入参。
      await pool.tick(A.period_id);
      await pool.tick(B.period_id);

      for (const period of [A, B]) {
        const h = await pool.post(
          '/v2/health',
          {},
          { headers: { 'X-Admin-Token': pool.adminToken() }, ...period },
        );
        assert.equal(h.body.teams.total, 0, show(h));
        assert.equal(h.body.users.total, 0, show(h));
      }

      // 结构未被破坏：两期都能重新签发与分配
      const freshA = await snap(pool, 'cap-a2', '', createdTeam('TA2', 1), A);
      assert.equal(freshA.status, 200, show(freshA));
      const userB = await enroll(pool, 'user-b2', undefined, B);
      const freshB = await snap(pool, 'cap-b2', '', createdTeam('TB2', 1), B);
      assert.equal(freshB.status, 200, show(freshB));
      const gotB = await askJoin(pool, 'user-b2', userB, {}, B);
      assert.equal(gotB.body.code, 'TB2', show(gotB));
    });
  });
}
