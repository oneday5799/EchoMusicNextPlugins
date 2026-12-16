// 自托管独有的防线：IP 令牌桶、期次配额、可信代理判定、/internal/tick 门禁、备份落盘。
// 这些都不在 CF 契约里，故不进 contract.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../service.mjs';
import { startPool } from '../server.mjs';
import { ipMatches, normalizeIp, parseCidrs, resolveClientIp } from '../ip.mjs';

const ORIGIN = 'https://echo-team-pool.oneday.vip';
const VERSION = { 'X-Plugin-Version': '1.2.8' };

function call(
  service,
  route,
  body,
  { headers = VERSION, clientIp = '203.0.113.7', method = 'POST' } = {},
) {
  return service.handle({
    method,
    url: ORIGIN + route,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    clientIp,
  });
}

test('ip：规范化与可信代理判定', () => {
  // v6 必须折叠成唯一规范形：否则按写法轮换即可绕过每 IP 限速
  const canonical = '2001:0db8:0000:0000:0000:0000:0000:0001';
  assert.equal(normalizeIp('2001:db8::1'), canonical);
  assert.equal(normalizeIp('2001:db8:0::1'), canonical);
  assert.equal(normalizeIp('2001:0DB8:0:0:0:0:0:1'), canonical);
  assert.equal(normalizeIp('[2001:db8::1]'), canonical);
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIp('127.0.0.1:8080'), null, '带端口的串不是 IP');
  assert.equal(normalizeIp('999.1.1.1'), null);
  assert.equal(normalizeIp('1::2::3'), null, '多个 :: 非法');
  assert.equal(normalizeIp('2001:db8:::1'), null, '连续三个冒号非法');

  const trusted = parseCidrs('127.0.0.0/8,10.0.0.0/8');
  assert.ok(ipMatches('127.0.0.1', trusted));
  assert.ok(ipMatches('10.20.30.40', trusted));
  assert.ok(!ipMatches('172.16.0.1', trusted));
  assert.ok(!ipMatches('2001:db8::1', trusted), 'v4 网段不得匹配 v6 地址');

  const viaProxy = resolveClientIp({
    peerAddress: '::ffff:127.0.0.1',
    headers: { 'cf-connecting-ip': '198.51.100.9' },
    trusted,
  });
  assert.deepEqual(viaProxy, { ip: '198.51.100.9', source: 'proxy-header', trusted: true });

  // 对端不可信时，伪造的 cf-connecting-ip 必须被忽略
  const forged = resolveClientIp({
    peerAddress: '172.16.0.5',
    headers: { 'cf-connecting-ip': '198.51.100.9' },
    trusted,
  });
  assert.equal(forged.ip, '172.16.0.5');
  assert.equal(forged.source, 'socket');

  // 可信但对端头是垃圾 → 回退 socket，而不是把垃圾当 IP
  const garbage = resolveClientIp({
    peerAddress: '127.0.0.1',
    headers: { 'cf-connecting-ip': 'evil; DROP TABLE' },
    trusted,
  });
  assert.equal(garbage.ip, '127.0.0.1');
  assert.equal(garbage.source, 'socket');
});

test('access：IP 令牌桶到上限返回 429，且不影响其他 IP', () => {
  const service = createService({ file: ':memory:', adminToken: 't', ipLimitPerMinute: 3 });
  // snapshot 只给新 uid 签发一次 token：后续必须带回落的 token，否则撞的是 401 而不是限速
  const first = call(service, '/v2/snapshot', { uid: 'u1', token: '', period_id: 'p1' });
  assert.equal(first.status, 200);
  const token = first.body.token;
  const statuses = [first.status];
  for (let i = 0; i < 3; i += 1) {
    statuses.push(call(service, '/v2/snapshot', { uid: 'u1', token, period_id: 'p1' }).status);
  }
  assert.deepEqual(statuses, [200, 200, 200, 429]);

  const limited = call(service, '/v2/snapshot', { uid: 'u1', token, period_id: 'p1' });
  assert.deepEqual(limited.body, {
    ok: false,
    error: 'rate_limited',
    message: '请求过于频繁，请稍后再试',
  });

  const other = call(
    service,
    '/v2/snapshot',
    { uid: 'u2', token: '', period_id: 'p1' },
    { clientIp: '198.51.100.1' },
  );
  assert.equal(other.status, 200, '不同 IP 各自记账');

  // 探针路径不过限速
  for (let i = 0; i < 5; i += 1) {
    assert.equal(call(service, '/', undefined, { method: 'GET' }).status, 200);
  }
  service.close();
});

test('access：期次配额挡住新期次，不影响已知期次', () => {
  const service = createService({ file: ':memory:', adminToken: 't', maxActivePeriods: 2 });
  for (const period of ['p1', 'p2']) {
    assert.equal(
      call(service, '/v2/snapshot', { uid: 'u', token: '', period_id: period }).status,
      200,
      period,
    );
  }
  const overflow = call(service, '/v2/snapshot', { uid: 'u', token: '', period_id: 'p3' });
  assert.equal(overflow.status, 503);
  assert.equal(overflow.body.error, 'period_quota');
  assert.equal(
    call(service, '/v2/join', { uid: 'u', token: 'x', period_id: 'p1' }).status,
    401,
    '已知期次照常受理',
  );
  service.close();
});

test('access：/internal/tick 与运维端点同门禁，触发后返回下次巡检时刻', () => {
  const service = createService({ file: ':memory:', adminToken: 'sekret' });
  const anon = call(service, '/internal/tick', {}, { headers: { ...VERSION } });
  assert.equal(anon.status, 404, '无 token 不暴露端点存在性');

  const wrong = call(
    service,
    '/internal/tick',
    {},
    { headers: { ...VERSION, 'X-Admin-Token': 'nope' } },
  );
  assert.equal(wrong.status, 404);

  const ok = call(
    service,
    '/internal/tick',
    {},
    { headers: { ...VERSION, 'X-Admin-Token': 'sekret' } },
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.match(ok.body.next_due_iso, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(ok.headers['access-control-allow-origin'], undefined, '内部端点不开 CORS');
  service.close();

  const disabled = createService({ file: ':memory:', adminToken: '' });
  assert.equal(
    call(disabled, '/internal/tick', {}, { headers: { ...VERSION, 'X-Admin-Token': 'x' } }).status,
    404,
    '未配置 ADMIN_TOKEN 时运维端点全关',
  );
  disabled.close();
});

test('access：/internal/tick 会顺带触发备份，目录不存在时自动建好', async (t) => {
  // 这条专门守 H2：备份目录不会由 node:sqlite 自动创建，
  // 若忘记 mkdir，"备份已启用"实际等于"备份从未成功过"。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-backup-'));
  const backupDir = path.join(dir, 'backups');
  const app = await startPool({
    env: {},
    listen: { host: '127.0.0.1', port: 0 },
    dataDir: path.join(dir, 'db'),
    backupDir,
    backupKeep: 3,
    backupIntervalMs: 0,
    adminToken: 'bt',
    logLevel: 'silent',
  });
  t.after(async () => {
    await app.close();
    // 必须先关连接再删目录：Windows 上占用中的 SQLite 文件会让 rmSync 抛 EPERM
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const snap = await app.service.handle({
    method: 'POST',
    url: 'http://127.0.0.1/v2/snapshot',
    headers: { 'content-type': 'application/json', 'x-plugin-version': '1.2.8' },
    body: JSON.stringify({
      period_id: 'bk',
      uid: 'cap',
      token: '',
      created: { code: 'B1', member_count: 1 },
    }),
    clientIp: '203.0.113.9',
  });
  assert.equal(snap.status, 200, JSON.stringify(snap.body));

  const tick = await app.service.handle({
    method: 'POST',
    url: 'http://127.0.0.1/internal/tick',
    headers: {
      'content-type': 'application/json',
      'x-plugin-version': '1.2.8',
      'x-admin-token': 'bt',
    },
    body: '{}',
    clientIp: '203.0.113.9',
  });
  assert.equal(tick.status, 200, JSON.stringify(tick.body));
  // 备份走 node:sqlite 的在线备份 API，是异步完成的
  await new Promise((resolve) => setTimeout(resolve, 250));

  const files = fs.readdirSync(backupDir).filter((name) => name.endsWith('.sqlite'));
  assert.equal(files.length, 1, `备份应落在 ${backupDir}，实际 ${JSON.stringify(files)}`);
});
