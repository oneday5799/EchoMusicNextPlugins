// 清扫失败的韧性：worker.js 刻意把 sweep 包在 try/catch 里（:400-404），
// 因为所有判定都以 expires_at 为准，记账性质的清扫绝不能把请求打成 500。
// 本版必须保住这一点——包括"巡检里清扫抛错时 prune/daily 照常执行"。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createService } from '../service.mjs';

const SWEEP_SQL = /SET status = 'expired'/;

function breakSweep(service) {
  const realRun = service.store.run.bind(service.store);
  const seen = [];
  service.store.run = (sql, params) => {
    seen.push(sql);
    if (SWEEP_SQL.test(sql)) throw new Error('disk full (injected)');
    return realRun(sql, params);
  };
  return seen;
}

test('ledger：清扫失败不影响 health / adminData / adminDelete', () => {
  const service = createService({ file: ':memory:', adminToken: 't' });
  const headers = { 'X-Plugin-Version': '1.2.8', 'X-Admin-Token': 't' };
  const snapRes = service.handle({
    method: 'POST',
    url: 'https://p/v2/snapshot',
    headers,
    body: JSON.stringify({
      period_id: 'f1',
      uid: 'cap',
      token: '',
      created: { code: 'T1', member_count: 1 },
    }),
  });
  assert.equal(snapRes.status, 200, JSON.stringify(snapRes.body));

  const seen = breakSweep(service);

  for (const route of ['/v2/health', '/v2/admin/data']) {
    const res = service.handle({
      method: 'POST',
      url: 'https://p' + route,
      headers,
      body: JSON.stringify({ period_id: 'f1' }),
    });
    assert.equal(res.status, 200, `${route}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.ok, true);
  }

  const del = service.handle({
    method: 'POST',
    url: 'https://p/v2/admin/delete',
    headers,
    body: JSON.stringify({ period_id: 'f1', action: 'delete_team', target: 'T1', confirm: true }),
  });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(del.body.deleted_teams, 1, JSON.stringify(del.body));
  assert.ok(
    seen.some((sql) => SWEEP_SQL.test(sql)),
    '注入确实命中了清扫语句',
  );
  service.close();
});

test('maintenance：清扫抛错时 prune 仍执行', () => {
  const service = createService({ file: ':memory:', adminToken: 't' });
  service.handle({
    method: 'POST',
    url: 'https://p/v2/snapshot',
    headers: { 'X-Plugin-Version': '1.2.8' },
    body: JSON.stringify({
      period_id: 'f2',
      uid: 'cap',
      token: '',
      created: { code: 'T9', member_count: 1 },
    }),
  });
  // 把 prune 锚点推到一小时前，让本轮确实进入 prune 分支
  service.store.run("UPDATE meta SET value = ? WHERE key = 'last_prune_at'", [
    String(Date.now() - 3_600_000),
  ]);

  const seen = breakSweep(service);
  const done = service.maintenance.tick();

  assert.equal(done.pruned, true, JSON.stringify(done));
  assert.ok(
    seen.some((sql) => /DELETE FROM leases WHERE status IN/.test(sql)),
    '清扫抛错不得连带跳过 prune',
  );
  service.close();
});

test('db：tx() 传入异步回调必须当场报错，而不是留下"已提交但仍在写"的错觉', () => {
  const service = createService({ file: ':memory:', adminToken: 't' });
  assert.throws(
    () =>
      service.store.tx(() => {
        service.store.run(
          'INSERT INTO periods (period_id, first_seen_at, last_seen_at) VALUES (?,?,?)',
          ['async-evil', 1, 1],
        );
        return Promise.resolve('late');
      }),
    /同步/,
  );
  // 报错发生在 BEGIN 之后、COMMIT 之前 → 回滚，不留残行
  assert.equal(
    service.store.one('SELECT period_id FROM periods WHERE period_id = ?', ['async-evil']),
    null,
  );
  service.close();
});
