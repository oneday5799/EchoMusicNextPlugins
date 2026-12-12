// 传输层测试：真正起一个 node:http 服务打环回，验证 body 上限、响应形状与优雅退出。
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { startPool } from '../server.mjs';

function request(port, { method = 'POST', path = '/', headers = {}, body, chunked = false }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, body });
      });
    });
    req.on('error', reject);
    if (chunked) {
      // 不设 Content-Length → Node 走分块传输编码
      req.write(body);
      req.end();
    } else {
      req.end(body);
    }
  });
}

async function boot(options = {}) {
  return startPool({
    env: {},
    listen: { host: '127.0.0.1', port: 0 },
    dataDir: ':memory:',
    logLevel: 'silent',
    adminToken: 'test-admin',
    ...options,
  });
}

test('http：探针、业务往返与实现标识', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const ping = await request(app.port, { method: 'GET', path: '/' });
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.body, { name: 'echo-team-pool', api: 2, ok: true });
  assert.equal(ping.headers['x-pool-impl'], 'selfhost');

  const snap = await request(app.port, {
    path: '/v2/snapshot',
    headers: { 'Content-Type': 'application/json', 'X-Plugin-Version': '1.2.8' },
    body: JSON.stringify({
      period_id: 'p1',
      uid: 'cap',
      token: '',
      created: { code: 'T1', member_count: 1 },
    }),
  });
  assert.equal(snap.status, 200);
  const token = snap.body.token;

  const join = await request(app.port, {
    path: '/v2/join',
    headers: { 'Content-Type': 'application/json', 'X-Plugin-Version': '1.2.8' },
    body: JSON.stringify({ period_id: 'p1', uid: 'other', token }),
  });
  // 另一个 uid 用队长 token 属于身份不符 → 401，证明请求真的走通了账本
  assert.equal(join.status, 401);

  const health = await request(app.port, {
    path: '/v2/health',
    headers: {
      'Content-Type': 'application/json',
      'X-Plugin-Version': '1.2.8',
      'X-Admin-Token': 'test-admin',
    },
    body: JSON.stringify({ period_id: 'p1' }),
  });
  assert.equal(health.status, 200);
  assert.equal(health.body.identity_check, 'on');
  assert.equal(health.headers['access-control-allow-origin'], '*');

  // 期次校验先于路由分发（与 CF 一致）：不带 period_id 的未知路径得到的是 400 而非 404
  const unknownNoPeriod = await request(app.port, {
    path: '/v2/nope',
    headers: { 'X-Plugin-Version': '1.2.8' },
    body: '{}',
  });
  assert.equal(unknownNoPeriod.status, 400);

  const missing = await request(app.port, {
    path: '/v2/nope',
    headers: { 'X-Plugin-Version': '1.2.8' },
    body: JSON.stringify({ period_id: 'p1' }),
  });
  assert.equal(missing.status, 404);
});

test('http：分块传输超限仍被 413 挡下（CF 版会静默当空体，本版不留这个坑）', async (t) => {
  const app = await boot();
  t.after(() => app.close());
  const res = await request(app.port, {
    path: '/v2/snapshot',
    headers: { 'X-Plugin-Version': '1.2.8' },
    body: JSON.stringify({ period_id: 'p1', uid: 'x'.repeat(6000), token: '' }),
    chunked: true,
  });
  assert.equal(res.status, 413);
  assert.equal(res.body.error, 'payload_too_large');
});

test('http：缺少版本头返回 403，非法 JSON 返回 400', async (t) => {
  const app = await boot();
  t.after(() => app.close());
  const noVersion = await request(app.port, { path: '/v2/snapshot', body: '{}' });
  assert.equal(noVersion.status, 403);
  const badJson = await request(app.port, {
    path: '/v2/snapshot',
    headers: { 'X-Plugin-Version': '1.2.8' },
    body: '{',
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error, 'bad_request');
});

test('http：浏览器访问 GET / 得到欢迎页，探针仍走 JSON', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const page = await request(app.port, {
    method: 'GET',
    path: '/',
    headers: { Accept: 'text/html,application/xhtml+xml' },
  });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.ok(page.text.includes('欢迎使用EchoMusic 自动组队插件！'), page.text.slice(0, 120));
  assert.equal(page.headers['x-pool-impl'], 'selfhost');

  const probe = await request(app.port, { method: 'GET', path: '/' });
  assert.equal(probe.status, 200);
  assert.deepEqual(probe.body, { name: 'echo-team-pool', api: 2, ok: true });
});

test('http：/admin 固定跳转到托管看板，不要求版本头', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await request(app.port, { method: 'GET', path: '/admin' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, 'https://team-manage.oneday.vip/');
  assert.equal(res.headers['x-pool-impl'], 'selfhost');

  const trailing = await request(app.port, { method: 'GET', path: '/admin/' });
  assert.equal(trailing.status, 302);
  assert.equal(trailing.headers.location, 'https://team-manage.oneday.vip/');
});

test('http：close 幂等且不留悬挂连接', async (t) => {
  const app = await boot();
  t.after(() => app.close());
  const port = app.port;
  await request(port, { method: 'GET', path: '/' });
  const started = Date.now();
  await app.close();
  assert.ok(Date.now() - started < 5_000, '优雅退出应在宽限期内完成');
  await assert.rejects(() => request(port, { method: 'GET', path: '/' }));
});

// 门禁顺序必须与 worker.js 一致：版本门 → 体积 → 解析 → 期次 → 分发。
// 传输层抢先回 413 会让老客户端收到误导性的错误（插件按 version_* 才提示升级）。
test('http：门禁顺序 —— 大 body + 缺版本头应得 403 version_*，不是 413', async (t) => {
  const app = await boot();
  t.after(() => app.close());
  const big = JSON.stringify({ period_id: 'p1', uid: 'x'.repeat(6000), token: '' });
  const res = await request(app.port, { path: '/v2/snapshot', body: big });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'version_missing');
});

test('http：admin 路径上的 413 也必须带 CORS（否则看板只会说"网络错误"）', async (t) => {
  const app = await boot();
  t.after(() => app.close());
  const res = await request(app.port, {
    path: '/v2/admin/data',
    headers: { 'X-Plugin-Version': '1.2.8', 'X-Admin-Token': 'wrong' },
    body: JSON.stringify({ period_id: 'p1', pad: 'y'.repeat(6000) }),
  });
  assert.equal(res.status, 413);
  assert.equal(res.headers['access-control-allow-origin'], '*');
});

test('http：非法 Host 头不得变成 500', async (t) => {
  const app = await boot();
  t.after(() => app.close());
  const res = await request(app.port, {
    path: '/v2/snapshot',
    headers: { 'X-Plugin-Version': '1.2.8', Host: ']bad$(x)' },
    body: JSON.stringify({ period_id: 'p1', uid: 'u', token: '' }),
  });
  assert.ok(res.status === 200 || res.status === 400, `实际 ${res.status}`);
  assert.notEqual(res.status, 500);
});

// 每 IP 限速必须在真实传输层也可用：曾因为 startPool 的扁平覆盖被静默丢弃而测不到。
test('http：每 IP 限速在真实请求路径上生效', async (t) => {
  const app = await boot({ ipLimitPerMinute: 3 });
  t.after(() => app.close());
  const statuses = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await request(app.port, {
      path: '/v2/snapshot',
      headers: { 'X-Plugin-Version': '1.2.8' },
      body: JSON.stringify({ period_id: 'ip1', uid: 'u' + i, token: '' }),
    });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [200, 200, 200, 429]);
});

test('http：存储报错仍走统一出口（500 带 CORS 与 X-Pool-Impl）', async (t) => {
  const app = await boot();
  t.after(() => app.close());
  // 期次登记 touchPeriod 在 try 内才拿得到完整响应头——这里注入它抛错
  const realRun = app.service.store.run;
  app.service.store.run = (sql, params) => {
    if (/INSERT INTO periods/.test(sql)) throw new Error('disk full (injected)');
    return realRun(sql, params);
  };
  const res = await request(app.port, {
    path: '/v2/health',
    headers: { 'X-Plugin-Version': '1.2.8', 'X-Admin-Token': 'test-admin' },
    body: JSON.stringify({ period_id: 'boom' }),
  });
  assert.equal(res.status, 500);
  assert.equal(res.body.error, 'internal_error');
  assert.equal(res.headers['access-control-allow-origin'], '*', '失败响应也必须补 CORS');
  assert.equal(res.headers['x-pool-impl'], 'selfhost');
  app.service.store.run = realRun;
});

test('http：探针在存储不可用时转 503，容器才会变 unhealthy', async (t) => {
  const app = await boot();
  t.after(() => app.close());
  const realOne = app.service.store.one;
  app.service.store.one = (sql, params) => {
    if (/SELECT 1 AS ok_probe/.test(sql)) throw new Error('database is corrupted (injected)');
    return realOne(sql, params);
  };
  const res = await request(app.port, { method: 'GET', path: '/' });
  assert.equal(res.status, 503);
  assert.equal(res.body.error, 'db_unavailable');
  app.service.store.one = realOne;
  const back = await request(app.port, { method: 'GET', path: '/' });
  assert.equal(back.status, 200);
});
