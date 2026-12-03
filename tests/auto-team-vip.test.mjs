import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  h5Token,
  h5TokenAsync,
  md5Hex,
  signatureWebParams,
  signatureWebParamsWithBody,
} from '../plugins/auto-team-vip/src/crypto.ts';
import {
  buildTeamRequest,
  classifyJoinError,
  classifyPeriodFailure,
  needsCaptcha,
  normalizePeriod,
  normalizeTeamInfo,
  parseAuthHeader,
  parseJoinResponse,
} from '../plugins/auto-team-vip/src/kugou.ts';
import {
  buildPoolDiag,
  createBackoff,
  isCfChallenge,
  isCfEdgeError,
  normalizePoolResponse,
  poolAvailable,
  poolDown,
  poolEmptyBackoffStart,
  poolRateLimited,
} from '../plugins/auto-team-vip/src/pool.ts';
import {
  buildErrorDetail,
  createPanelState,
  createRunner,
  HEARTBEAT_TICK_MS,
  MIN_RUN_INTERVAL_MS,
} from '../plugins/auto-team-vip/src/runner.ts';

const LITE_PEM =
  '-----BEGIN PUBLIC KEY-----\nMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO01rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTXLgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ08/q6ifSioBszvb3QiwIDAQAB\n-----END PUBLIC KEY-----';
const AUTH_HEADER =
  'token=REALTOKEN;userid=12345;t1=t1value;dfid=DFID1;KUGOU_API_MID=MID1;uuid=UUID1;KUGOU_API_GUID=GUID1;KUGOU_API_DEV=DEV1;KUGOU_API_MAC=MAC1';

// ---------- 加密与签名 ----------

test('md5 matches node crypto for empty, ascii, utf8 and long inputs', () => {
  assert.equal(md5Hex(''), crypto.createHash('md5').update('').digest('hex'));
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  const utf8 = '签名测试NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
  assert.equal(md5Hex(utf8), crypto.createHash('md5').update(utf8, 'utf8').digest('hex'));
  const long = 'x'.repeat(4096);
  assert.equal(md5Hex(long), crypto.createHash('md5').update(long).digest('hex'));
});

test('h5 token reproduces the legacy RSA NO_PADDING derivation', () => {
  const token = h5Token('TESTTOKEN123');
  assert.ok(token.startsWith('h5'));
  const message = Buffer.alloc(128);
  Buffer.from('moc.uoguk.59::TESTTOKEN123', 'utf8').copy(message);
  const expected = crypto
    .publicEncrypt({ key: LITE_PEM, padding: crypto.constants.RSA_NO_PADDING }, message)
    .toString('hex')
    .toUpperCase();
  assert.equal(token.slice(2), expected);
});

test('h5TokenAsync yields per modexp step and matches h5Token byte for byte', async () => {
  let yields = 0;
  const yielded = await h5TokenAsync('ASYNCTOKEN999', async () => {
    yields += 1;
  });
  // 指数 65537（17 位、2 个 1 位）→ 17 次平方 + 2 次乘，每次后让步
  assert.equal(yields, 19);
  // 分片结果与同步版逐位一致，且写入共享缓存（随后同步调用直接命中）
  assert.equal(h5Token('ASYNCTOKEN999'), yielded);
  // 已缓存时不再让步，纯查表返回
  yields = 0;
  const warm = await h5TokenAsync('ASYNCTOKEN999', async () => {
    yields += 1;
  });
  assert.equal(warm, yielded);
  assert.equal(yields, 0);
});

test('buildTeamRequest honors a precomputed h5token override', () => {
  const auth = parseAuthHeader(AUTH_HEADER);
  const request = buildTeamRequest(auth, 'get_period_info', {}, 'H5OVERRIDE');
  assert.equal(request.query.token, 'H5OVERRIDE');
  // 缺省回退到同步缓存版
  assert.equal(buildTeamRequest(auth, 'get_period_info', {}).query.token, h5Token('REALTOKEN'));
});

test('gateway signatures match the legacy salt/body recipe', () => {
  const params = {
    srcappid: 2919,
    clientver: 11440,
    clienttime: 1700000000000,
    mid: 'MID1',
    uuid: 'UUID1',
    dfid: 'DFID1',
    appid: 3116,
    userid: 12345,
    token: 'H5HEX',
  };
  const salt = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('');
  assert.equal(
    signatureWebParams(params),
    crypto
      .createHash('md5')
      .update(salt + sorted + salt)
      .digest('hex'),
  );
  assert.equal(
    signatureWebParamsWithBody(params, '{"period_id":"a1"}'),
    crypto
      .createHash('md5')
      .update(salt + sorted + '{"period_id":"a1"}' + salt)
      .digest('hex'),
  );
});

// ---------- 鉴权头解析 ----------

test('parseAuthHeader keeps every legacy identity field', () => {
  const auth = parseAuthHeader(AUTH_HEADER);
  assert.ok(auth);
  assert.deepEqual(auth, {
    token: 'REALTOKEN',
    userid: '12345',
    t1: 't1value',
    dfid: 'DFID1',
    mid: 'MID1',
    uuid: 'UUID1',
    guid: 'GUID1',
    serverDev: 'DEV1',
    mac: 'MAC1',
  });
});

test('parseAuthHeader rejects headers without token or userid', () => {
  assert.equal(parseAuthHeader('t1=only'), null);
  assert.equal(parseAuthHeader('token=x'), null);
  assert.equal(parseAuthHeader(''), null);
});

// ---------- 网关请求构造 ----------

test('buildTeamRequest signs GET and POST payloads like the legacy modules', () => {
  const auth = parseAuthHeader(AUTH_HEADER);
  const get = buildTeamRequest(auth, 'get_my_team_info', { periodId: 'a1' });
  assert.equal(get.method, 'GET');
  assert.equal(get.url, 'https://gateway.kugou.com/youth/v1/ut/get_my_team_info');
  assert.equal(get.query.period_id, 'a1');
  assert.equal(get.query.mid, 'MID1');
  assert.ok(get.query.token.startsWith('h5'));
  assert.ok(get.query.signature);
  assert.ok(get.headers['kg-rc']);

  const post = buildTeamRequest(auth, 'join_team', { teamCode: 'CODE7' });
  assert.equal(post.method, 'POST');
  assert.deepEqual(JSON.parse(post.body), { team_code: 'CODE7' });
  assert.notEqual(post.query.signature, get.query.signature);
});

// ---------- 响应解析 ----------

test('normalizePeriod reads the current period and active flag', () => {
  const period = normalizePeriod({
    data: {
      current_period_info: {
        id: 'a2',
        name: '第2期',
        status: 0,
        start_time: '2026-10-01',
        end_time: '2026-10-31',
        team_member_count: 3,
      },
    },
  });
  assert.equal(period.periodId, 'a2');
  assert.equal(period.active, true);
  assert.equal(period.totalMembers, 3);

  const inactive = normalizePeriod({ data: { current_period_info: { id: 'a2', status: 1 } } });
  assert.equal(inactive.active, false);
});

test('normalizeTeamInfo distinguishes an empty join list from a missing one', () => {
  const empty = normalizeTeamInfo({ data: { my_create_team_list: [], my_join_team_list: [] } });
  assert.equal(empty.created, null);
  assert.equal(empty.joined, null);
  assert.equal(empty.joinedChecked, true);

  const missing = normalizeTeamInfo({ data: { my_create_team_list: [] } });
  assert.equal(missing.joinedChecked, false);

  const joined = normalizeTeamInfo({
    data: {
      my_join_team_list: [
        {
          team_code: 'JOIN1',
          member_count: 2,
          vip_desc: '1天VIP',
          member_list: [{ userid: '9', nick_name: '队友', role: 1, vip_desc: '1天' }],
        },
      ],
    },
  });
  // 成员名单长度优先于 member_count（旧插件行为）
  assert.equal(joined.joined.code, 'JOIN1');
  assert.equal(joined.joined.memberCount, 1);
  assert.equal(joined.joined.members.length, 1);
  assert.equal(joined.joined.members[0].role, 1);

  const counted = normalizeTeamInfo({
    data: { my_join_team_list: [{ team_code: 'JOIN2', member_count: 2 }] },
  });
  assert.equal(counted.joined.memberCount, 2);
});

test('classifyJoinError separates terminal kinds from transient noise', () => {
  assert.equal(classifyJoinError({ error_code: 143004 }).kind, 'full');
  assert.equal(classifyJoinError({ error_code: 143010 }).kind, 'already_joined');
  assert.equal(
    classifyJoinError({ error_code: 143005, error_msg: '每台设备只能加入一个队伍~~' }).kind,
    'already_joined',
  );
  assert.equal(classifyJoinError({ error_code: 143001, error_msg: '队伍不存在' }).kind, 'invalid');
  assert.equal(classifyJoinError({ error_msg: '队伍已满' }).kind, 'full');
  assert.equal(classifyJoinError({ error_msg: '未知故障' }).kind, 'transient');
});

test('parseJoinResponse fails closed without an explicit success status', () => {
  assert.equal(
    parseJoinResponse({ ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} })
      .bizOk,
    true,
  );
  assert.equal(
    parseJoinResponse({ ok: true, status: 200, body: { status: 1 }, headers: {} }).bizOk,
    true,
  );
  assert.equal(parseJoinResponse({ ok: true, status: 200, body: {}, headers: {} }).bizOk, false);
  assert.equal(parseJoinResponse({ ok: true, status: 200, body: null, headers: {} }).bizOk, false);
  assert.equal(
    parseJoinResponse({
      ok: true,
      status: 502,
      body: { error_code: 143001, status: 0 },
      headers: {},
    }).bizOk,
    false,
  );
});

test('needsCaptcha honors 20028 and skips known terminal codes', () => {
  assert.equal(
    needsCaptcha({
      ok: true,
      status: 200,
      body: { ssaCode: 'EV1', status: 0, error_code: 20028 },
      headers: {},
    }),
    'EV1',
  );
  assert.equal(
    needsCaptcha({
      ok: true,
      status: 200,
      body: { status: 0, error_code: 143004 },
      headers: { 'ssa-code': 'EV2' },
    }),
    '',
  );
  assert.equal(
    needsCaptcha({ ok: true, status: 200, body: { status: 0 }, headers: { 'SSA-CODE': 'EV3' } }),
    'EV3',
  );
});

test('classifyPeriodFailure separates transport, http, business and missing period', () => {
  assert.equal(
    classifyPeriodFailure({ ok: false, status: 0, body: null, headers: {} }).code,
    'period_transport',
  );
  assert.equal(
    classifyPeriodFailure({ ok: true, status: 502, body: {}, headers: {} }).code,
    'period_http_error',
  );
  assert.equal(
    classifyPeriodFailure({
      ok: true,
      status: 200,
      body: { status: 0, error_code: 7 },
      headers: {},
    }).code,
    'period_biz_error',
  );
  assert.equal(
    classifyPeriodFailure({ ok: true, status: 200, body: { status: 1, data: {} }, headers: {} })
      .code,
    'no_period',
  );
});

// ---------- 码池侧 ----------

test('cloudflare challenge and edge errors are recognized without misreading worker bodies', () => {
  const challenge = {
    status: 403,
    data: '<html>Attention Required! | Cloudflare</html>',
    headers: { 'cf-ray': 'r1-SIN' },
  };
  assert.equal(isCfChallenge(challenge), true);
  assert.equal(isCfEdgeError(challenge), false);

  const workerError = { status: 404, data: { ok: false, error: 'lease_not_found' }, headers: {} };
  assert.equal(isCfEdgeError(workerError), false);

  const edge = { status: 404, data: { error_code: 1042, cloudflare_error: true }, headers: {} };
  assert.equal(isCfEdgeError(edge), true);
});

test('normalizePoolResponse flags version gating and attaches challenge traces', () => {
  const mismatch = normalizePoolResponse({
    status: 403,
    data: { ok: false, error: 'version_mismatch', message: '请更新' },
    headers: {},
  });
  assert.equal(mismatch.needUpdate, true);

  const challenged = normalizePoolResponse({
    status: 403,
    data: '<html>Just a moment...</html>',
    headers: { 'CF-RAY': 'abc-SIN' },
  });
  assert.equal(challenged.cfChallenge, true);
  assert.equal(challenged.cfRay, 'abc-SIN');
});

test('pool backoff ladder, transport short backoff and rate limit share one window', () => {
  const backoff = createBackoff();
  assert.equal(poolAvailable(backoff, 1000), true);
  poolDown(backoff, 1000);
  assert.equal(backoff.step, 1);
  assert.equal(backoff.nextAttemptAt, 1000 + 5 * 60_000);
  poolDown(backoff, 1000 + 5 * 60_000);
  assert.equal(backoff.nextAttemptAt, 1000 + 5 * 60_000 + 15 * 60_000);
  // 传输层失败只给 60s 短退避，且在阶梯之上取较晚者
  poolDown(backoff, 1000 + 6 * 60_000, true);
  assert.equal(backoff.nextAttemptAt, 1000 + 6 * 60_000 + 60_000);
  poolRateLimited(backoff, 1000 + 6 * 60_000);
  assert.equal(backoff.nextAttemptAt, 1000 + 6 * 60_000 + 60_000);
  assert.equal(backoff.step, 2);
});

test('pool-empty backoff escalates 20/30/60 and ignores overlaps while active', () => {
  const empty = createBackoff();
  poolEmptyBackoffStart(empty, 0);
  assert.equal(empty.nextAttemptAt, 20 * 60_000);
  poolEmptyBackoffStart(empty, 60_000); // 窗口内不加档
  assert.equal(empty.step, 1);
  assert.equal(empty.nextAttemptAt, 20 * 60_000);
  poolEmptyBackoffStart(empty, 21 * 60_000);
  assert.equal(empty.nextAttemptAt, 21 * 60_000 + 30 * 60_000);
  assert.equal(empty.step, 2);
});

test('buildPoolDiag keeps the ray id in front of a truncated body', () => {
  const diag = buildPoolDiag('/v2/join', {
    ok: false,
    status: 403,
    data: '<html>' + 'y'.repeat(2000) + '</html>',
    error: 'challenge',
    cfRay: 'RAY1',
    cfMitigated: 'challenge',
    headers: {},
  });
  assert.equal(diag.cfRay, 'RAY1');
  assert.ok(String(diag.body).includes('…(已截断)'));
  assert.equal(diag.httpStatus, 403);
});

test('buildPoolDiag reports which implementation answered (self-host vs worker)', () => {
  const diag = buildPoolDiag('/v2/snapshot', {
    ok: false,
    status: 401,
    data: { ok: false, error: 'unauthorized' },
    error: '',
    cfRay: 'RAY2',
    cfMitigated: '',
    headers: { 'X-Pool-Impl': 'selfhost' },
  });
  assert.equal(diag.poolImpl, 'selfhost');
  assert.equal(diag.cfRay, 'RAY2');
  assert.equal(diag.httpStatus, 401);
});

test('buildErrorDetail redacts token-shaped values before they reach the clipboard', () => {
  const detail = buildErrorDetail(
    {
      code: 'pool_error',
      message: 'http 400',
      detail: {
        url: 'https://gateway.kugou.com/x?token=SECRETVALUE&dfid=DFID9',
        nested: { params: 'token=SECRETVALUE;userid=42' },
        list: ['h5token=SECRETVALUE', { token: 'SECRETVALUE' }],
        plain: 'no secrets here',
      },
      at: 0,
    },
    0,
  );
  assert.ok(!detail.includes('SECRETVALUE'), detail);
  assert.ok(detail.includes('token=[已脱敏]'), detail);
  assert.ok(detail.includes('"token":"[已脱敏]"'), detail);
  assert.ok(detail.includes('no secrets here'), '普通文本必须原样保留');
});

// ---------- Runner 状态机 ----------

function periodBody(active = true) {
  return {
    status: 1,
    error_code: 0,
    data: {
      current_period_info: {
        id: 'a1',
        name: '第1期',
        status: active ? 0 : 1,
        start_time: '10-01',
        end_time: '10-31',
        team_member_count: 3,
      },
    },
  };
}

function teamInfoBody(created, joinedList) {
  return {
    status: 1,
    error_code: 0,
    data: {
      my_create_team_list: created ? [created] : [],
      my_join_team_list: joinedList || [],
    },
  };
}

function mockServices(overrides = {}) {
  const state = createPanelState();
  const store = { poolTokens: {}, poolAuthDisabled: {}, settings: {} };
  const calls = { gateway: [], pool: [], toasts: [] };
  let clock = 1_000_000;
  let authHeader = overrides.authHeader === undefined ? AUTH_HEADER : overrides.authHeader;
  let autoEnabled = overrides.autoEnabled ?? true;
  let panelOpen = overrides.panelOpen ?? false;
  const gatewayRoutes = overrides.gatewayRoutes ?? {};
  const poolRoutes = overrides.poolRoutes ?? {};
  let verifyCalls = 0;

  const services = {
    now: () => clock,
    active: () => true,
    log() {},
    toastWarning(message) {
      calls.toasts.push(message);
    },
    sleep(ms) {
      clock += ms;
      return Promise.resolve();
    },
    async readValue(key) {
      return store[key];
    },
    async writeValue(key, value) {
      store[key] = value;
    },
    auth: () => (authHeader ? parseAuthHeader(authHeader) : null),
    loggedIn: () => Boolean(authHeader),
    async gatewaySend(request) {
      calls.gateway.push(request);
      const route = gatewayRoutes[new URL(request.url).pathname];
      if (route) return route(request);
      return { ok: true, status: 200, body: {}, headers: {} };
    },
    async verifyCaptcha(eventId) {
      verifyCalls += 1;
      if (overrides.verifyCaptcha) return overrides.verifyCaptcha(eventId);
      return true;
    },
    async poolSend(path, payload) {
      calls.pool.push({ path, payload });
      const route = poolRoutes[path];
      if (route) return route(payload);
      return { ok: true, status: 200, data: {}, headers: {} };
    },
    publish() {},
    state,
    get autoEnabled() {
      return autoEnabled;
    },
    get panelOpen() {
      return panelOpen;
    },
  };
  return {
    services,
    state,
    calls,
    store,
    clock: () => clock,
    advance(ms) {
      clock += ms;
    },
    setAuth(value) {
      authHeader = value;
    },
    setAuto(value) {
      autoEnabled = value;
    },
    setPanelOpen(value) {
      panelOpen = value;
    },
    verifyCalls: () => verifyCalls,
  };
}

test('manual mode never touches the pool and only refreshes kugou state', async () => {
  const m = mockServices({
    autoEnabled: false,
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody({ team_code: 'MINE', member_count: 1 }, [
          { team_code: 'OTHERS', member_count: 2 },
        ]),
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  assert.deepEqual(
    m.calls.pool.map((call) => call.path),
    [],
  );
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.joined, true);
  assert.equal(m.state.lastError, null);
});

test('manual mode auto-creates a kugou team while keeping the pool untouched', async () => {
  let created = false;
  const m = mockServices({
    autoEnabled: false,
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(created ? { team_code: 'MINE', member_count: 1 } : null, []),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        created = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  // 码池零交流：不上报快照、不申请组队码
  assert.deepEqual(
    m.calls.pool.map((call) => call.path),
    [],
  );
  // 建队仅经酷狗网关且恰好一次，建队后重查展示队伍码
  assert.equal(
    m.calls.gateway.filter((r) => new URL(r.url).pathname === '/youth/v1/ut/create_team').length,
    1,
  );
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.lastError, null);
});

test('manual mode also creates its own team when the account already joined one', async () => {
  let created = false;
  const m = mockServices({
    autoEnabled: false,
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(created ? { team_code: 'MINE', member_count: 1 } : null, [
          { team_code: 'OTHERS', member_count: 2 },
        ]),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        created = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  // 建队与加入相互独立：已加入他人队伍也不妨碍建自己的队，面板两维度都展示
  assert.equal(
    m.calls.gateway.filter((r) => new URL(r.url).pathname === '/youth/v1/ut/create_team').length,
    1,
  );
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.joinedCode, 'OTHERS');
  assert.equal(m.state.lastError, null);
  assert.deepEqual(
    m.calls.pool.map((call) => call.path),
    [],
  );
});

test('device-created marker skips doomed create retries and recovers when kugou catches up', async () => {
  let myInfoCalls = 0;
  let createdVisible = false;
  let createCalls = 0;
  const m = mockServices({
    autoEnabled: false,
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => {
        myInfoCalls += 1;
        return {
          ok: true,
          status: 200,
          body: teamInfoBody(createdVisible ? { team_code: 'LATE', member_count: 1 } : null, []),
          headers: {},
        };
      },
      '/youth/v1/ut/create_team': () => {
        createCalls += 1;
        return {
          ok: true,
          status: 200,
          body: { status: 0, error_code: 143002, error_msg: '当前设备已经创建过队伍~~' },
          headers: {},
        };
      },
    },
  });
  const runner = createRunner(m.services);
  // 第一轮：create 被拒（设备已建队），耐心重查仍空 → 终态诊断 + 持久化设备标记
  await runner.requestRun('startup', { force: true });
  assert.equal(createCalls, 1);
  assert.equal(myInfoCalls, 1 + 1 + 4); // ② MYINFO + 拒建后重查 + 4 次重试
  assert.equal(m.state.lastError && m.state.lastError.code, 'created_team_unreadable');
  assert.equal(m.store.deviceCreatedPeriods && m.store.deviceCreatedPeriods.a1, true);

  // 第二轮：标记生效，免拒建重查循环；直查仍未同步 → 轻提示（组队无法解散，
  // 再次 create 只会得到同样的拒绝，不再探测）
  myInfoCalls = 0;
  await runner.requestRun('manual', { force: true });
  assert.equal(createCalls, 1); // 首轮 1 次，本轮不再 create
  assert.equal(myInfoCalls, 2); // ② MYINFO + 标记分支直查
  assert.equal(m.state.lastError && m.state.lastError.code, 'created_code_pending');

  // 第三轮：酷狗同步完成 → 取回队伍码展示，错误清除，全程码池零交流
  myInfoCalls = 0;
  createdVisible = true;
  await runner.requestRun('manual', { force: true });
  assert.equal(createCalls, 1);
  assert.equal(myInfoCalls, 1); // ② MYINFO 已带队伍，无需再查
  assert.equal(m.state.myCode, 'LATE');
  assert.equal(m.state.lastError, null);
  assert.deepEqual(
    m.calls.pool.map((call) => call.path),
    [],
  );
});

test('applyKnownPoolDisable surfaces the persisted disable marker immediately', async () => {
  const m = mockServices();
  m.store.poolAuthDisabled = { '152:12345': true };
  const runner = createRunner(m.services);
  await runner.loadDisabled();
  m.state.periodId = '152';
  await runner.applyKnownPoolDisable();
  assert.equal(m.state.poolDisabled, true);
});

test('applyKnownPoolDisable falls back to persisted period/uid before any flow runs', async () => {
  const m = mockServices();
  // 重装/重启后的真实场景：鉴权头未捕获、完整流程被门控挡在期次查询之前，
  // state.periodId 与 runUid 都为空，只能靠激活时载入的 lastPeriodId/lastUid 判读
  m.store.poolAuthDisabled = { '152:12345': true };
  m.store.lastPeriodId = '152';
  m.store.lastUid = '12345';
  const runner = createRunner(m.services);
  await runner.loadDisabled();
  await runner.applyKnownPoolDisable();
  assert.equal(m.state.periodId, '');
  assert.equal(m.state.poolDisabled, true);
});

test('applyKnownPoolDisable falls back to the created-team uid when lastUid is absent', async () => {
  const m = mockServices();
  m.store.poolAuthDisabled = { '152:12345': true };
  m.store.lastPeriodId = '152';
  m.store.lastCreatedTeam = { code: 'ABC123', memberCount: 3, periodId: '152', uid: '12345' };
  const runner = createRunner(m.services);
  await runner.loadDisabled();
  await runner.applyKnownPoolDisable();
  assert.equal(m.state.poolDisabled, true);
});

test('applyKnownPoolDisable clears a stale flag when no marker exists', async () => {
  const m = mockServices();
  const runner = createRunner(m.services);
  await runner.loadDisabled();
  m.state.periodId = '152';
  m.state.poolDisabled = true;
  await runner.applyKnownPoolDisable();
  assert.equal(m.state.poolDisabled, false);
});

test('applyKnownPoolDisable waits for a reload started by account reset', async () => {
  // 会话重建/切号会清空内存停用表并异步回读；此时拨开关若不等回读落定，
  // 就会在空集合上判定并把已有停用标记**主动清掉**（DEVNOTES 里"拨开关不显示状态行"的根因）。
  const m = mockServices();
  m.store.poolAuthDisabled = { '152:12345': true };
  m.store.lastPeriodId = '152';
  m.store.lastUid = '12345';
  let released = false;
  const realRead = m.services.readValue;
  m.services.readValue = async (key) => {
    if (key === 'poolAuthDisabled' && !released) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      released = true;
    }
    return realRead(key);
  };

  const runner = createRunner(m.services);
  await runner.loadDisabled();
  m.state.periodId = '152';
  m.state.poolDisabled = true;
  runner.resetForAccountChange(); // 清空 + 启动一次未等待的回读
  assert.equal(m.state.poolDisabled, false, '重置本身会把标记清掉（等回读落定再补）');

  await runner.applyKnownPoolDisable();
  assert.equal(m.state.poolDisabled, true, '必须等回读落定后再判定，而不是按空集合清除');
  m.services.readValue = realRead;
});

test('applyKnownPoolDisable does nothing before the period is known', async () => {
  const m = mockServices();
  m.store.poolAuthDisabled = { '152:12345': true };
  const runner = createRunner(m.services);
  await runner.loadDisabled();
  m.state.poolDisabled = false;
  await runner.applyKnownPoolDisable();
  assert.equal(m.state.poolDisabled, false);
});

test('clearPoolDisable removes the current period marker and keeps other periods', async () => {
  const m = mockServices();
  m.store.poolAuthDisabled = { '152:12345': true, '152:67890': true, '999:12345': true };
  const runner = createRunner(m.services);
  await runner.loadDisabled();
  m.state.periodId = '152';
  m.state.poolDisabled = true;
  const result = await runner.clearPoolDisable();
  assert.equal(result.ok, true);
  assert.equal(m.state.poolDisabled, false);
  // 期次内其他账号的标记一并放行（误放行只会换来一次 401），跨期记录原样保留
  assert.deepEqual(m.store.poolAuthDisabled, { '999:12345': true });
});

test('clearPoolDisable falls back to the persisted uid while auth is not captured', async () => {
  const m = mockServices({ authHeader: '' });
  m.store.poolAuthDisabled = { '152:12345': true };
  m.store.lastPeriodId = '152';
  m.store.lastUid = '12345';
  const runner = createRunner(m.services);
  await runner.loadDisabled();
  const result = await runner.clearPoolDisable();
  assert.equal(result.ok, true);
  assert.deepEqual(m.store.poolAuthDisabled, {});
});

test('clearPoolDisable refuses while the period or uid is unknown', async () => {
  const m = mockServices();
  m.store.poolAuthDisabled = { '152:12345': true };
  const runner = createRunner(m.services);
  await runner.loadDisabled();
  // 期次未知：本期标记动不了
  const noPeriod = await runner.clearPoolDisable();
  assert.equal(noPeriod.ok, false);
  assert.deepEqual(m.store.poolAuthDisabled, { '152:12345': true });
  // 期次已知但鉴权未捕获、又没有 lastUid/建队码兜底
  m.state.periodId = '152';
  m.setAuth('');
  const noUid = await runner.clearPoolDisable();
  assert.equal(noUid.ok, false);
  assert.deepEqual(m.store.poolAuthDisabled, { '152:12345': true });
});

test('a flow after clearPoolDisable reports to the pool again', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody({ team_code: 'MINE', member_count: 2 }, []),
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({ ok: true, status: 200, data: { reason: 'pool_empty' }, headers: {} }),
    },
  });
  m.store.poolAuthDisabled = { 'a1:12345': true };
  const runner = createRunner(m.services);
  await runner.loadDisabled();

  // 停用标记在快照发出前就地拦截：整个流程碰不到码池
  await runner.requestRun('manual', { force: true });
  assert.equal(m.calls.pool.length, 0);
  assert.equal(m.state.poolDisabled, true);

  const result = await runner.clearPoolDisable();
  assert.equal(result.ok, true);
  await runner.requestRun('manual', { force: true });
  assert.ok(m.calls.pool.some((call) => call.path === '/v2/snapshot'));
});

test('the first successful flow persists lastUid for later offline marker checks', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(null),
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  assert.equal(m.store.lastUid, '12345');
});

test('a create_team rejected as already-created surfaces the existing team without an error', async () => {
  let createAttempts = 0;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(createAttempts ? { team_code: 'MINE', member_count: 2 } : null, []),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        createAttempts += 1;
        // 服务端对重复建队的拒绝（2026-11-01 实测文案）：重查应取回已有队伍码，而不是报“自动创建队伍失败”
        return {
          ok: true,
          status: 200,
          body: { status: 0, error_code: 143002, error_msg: '你已经创建过队伍啦~' },
          headers: {},
        };
      },
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({ ok: true, status: 200, data: { reason: 'pool_empty' }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  assert.equal(m.state.myCode, 'MINE');
  assert.ok(m.calls.gateway.some((call) => call.url.endsWith('/create_team')));
  // 前置建队取回已有队伍码后照常租码：池空仅武装退避并提示等待，不消耗租约
  assert.equal(m.state.lastError.code, 'pool_empty');
  assert.equal(runner.poolEmptyBackoff.step, 1);
  assert.equal(
    m.calls.pool.some((call) => call.path === '/v2/join/result'),
    false,
  );
});

test('a non-full created team captain leases a code and joins another team', async () => {
  let joined = false;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(
          { team_code: 'MINE', member_count: 1 },
          joined ? [{ team_code: 'X', member_count: 2 }] : [],
        ),
        headers: {},
      }),
      '/youth/v1/ut/join_team': () => {
        joined = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L', code: 'X' },
        headers: {},
      }),
      '/v2/join/result': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  // 2026-11-03 用户更正：143005 样本实为"账号从未组过队"的资格问题，并非创建队占用
  // 设备——未满员队长默认仍可租码加入他人；自身队伍码照常在池中供他人加入
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.joined, true);
  assert.equal(m.state.joinedCode, 'X');
  assert.equal(m.state.lastError, null);
});

test('a captain rejected by 143005 stops leasing for the period', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody({ team_code: 'MINE', member_count: 1 }, []),
        headers: {},
      }),
      '/youth/v1/ut/join_team': () => ({
        ok: true,
        status: 200,
        body: { status: 0, error_code: 143005, error_msg: '每台设备只能加入一个队伍~~' },
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L', code: 'X' },
        headers: {},
      }),
      '/v2/join/result': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  // 首轮：队长 join 被 143005 拒（创建队可见）→ 报错并落期次级加入被拒标记；
  // toast 只报酷狗原文，完整补救指引进面板状态区
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.lastError && m.state.lastError.code, 'device_already_bound');
  assert.match(m.state.lastError.message, /手动加入一次其他人的队伍/);
  assert.deepEqual(m.calls.toasts, ['每台设备只能加入一个队伍~~']);
  const firstJoins = m.calls.pool.filter((call) => call.path === '/v2/join').length;
  assert.equal(firstJoins, 1);

  // 次轮：标记生效，不再申请租约，安静等待队员加入自己的队伍
  m.calls.pool.length = 0;
  await runner.requestRun('again', { force: true });
  assert.equal(
    m.calls.pool.some((call) => call.path === '/v2/join'),
    false,
  );
  assert.equal(m.state.lastError, null);

  // 账号切换：143005 是账号资格问题，新账号不应继承本设备上的退回状态
  await runner.resetForAccountChange();
  m.calls.pool.length = 0;
  await runner.requestRun('third', { force: true });
  assert.equal(
    m.calls.pool.some((call) => call.path === '/v2/join'),
    true,
  );
});

test('a full created team alone is terminal: no pool join, no error', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody({ team_code: 'MINE', member_count: 3 }, []),
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L', code: 'X' },
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  assert.equal(m.state.myCode, 'MINE');
  // 满员的创建队＝队伍已完整，无需再加入他人：不申请他人队伍码、不报错
  assert.equal(
    m.calls.gateway.some((call) => call.url.endsWith('/create_team')),
    false,
  );
  assert.equal(
    m.calls.pool.some((call) => call.path === '/v2/join'),
    false,
  );
  assert.equal(m.state.lastError, null);
});

test('a host-shaped myinfo body with non-array lists still resolves the created code', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: {
          status: 1,
          error_code: 0,
          data: {
            // 宿主 QVariant 转换异常形态（2026-11-01 实测）：嵌套数组直读为类数组对象，
            // Array.isArray 为 false，但序列化输出完整真实结构
            my_create_team_list: { 0: { team_code: 'HOST', member_count: 3 }, length: 1 },
            my_join_team_list: [],
            toJSON() {
              return {
                my_create_team_list: [{ team_code: 'HOST', member_count: 3 }],
                my_join_team_list: [],
              };
            },
          },
        },
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L', code: 'X' },
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  // JSON 文本往返后按真实结构解析：队伍码可见，满员创建队为终态
  assert.equal(m.state.myCode, 'HOST');
  assert.equal(m.state.lastError, null);
  assert.equal(
    m.calls.pool.some((call) => call.path === '/v2/join'),
    false,
  );
});

test('an unreadable created code is retried before surfacing created_team_unreadable', async () => {
  let myInfoCalls = 0;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => {
        myInfoCalls += 1;
        // ① 空 → create 被拒 → ② 空 → 重试1 空 → 重试2 取回满员队伍（酷狗连续快查返回不一致）
        const created = myInfoCalls >= 4 ? { team_code: 'LATE', member_count: 3 } : null;
        return {
          ok: true,
          status: 200,
          body: teamInfoBody(created, []),
          headers: {},
        };
      },
      '/youth/v1/ut/create_team': () => ({
        ok: true,
        status: 200,
        body: { status: 0, error_code: 143002, error_msg: '你已经创建过队伍啦~' },
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, reason: 'pool_empty' },
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  // 重试取回队伍码：不报错、不消耗租约、不在酷狗侧发起 join
  assert.equal(myInfoCalls, 4);
  assert.equal(m.state.myCode, 'LATE');
  assert.equal(m.state.lastError, null);
  assert.equal(
    m.calls.gateway.some((call) => call.url.endsWith('/join_team')),
    false,
  );
  assert.equal(
    m.calls.pool.some((call) => call.path === '/v2/join/result'),
    false,
  );
});

test('a persistently unreadable created code stops without joining the pool', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(null, []),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => ({
        ok: true,
        status: 200,
        body: { status: 0, error_code: 143002, error_msg: '你已经创建过队伍啦~' },
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, reason: 'pool_empty' },
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  assert.equal(m.state.lastError && m.state.lastError.code, 'created_team_unreadable');
  // 本期已有创建队但酷狗查不到码：报错后终止本轮，不消耗租约、不在酷狗侧发起 join
  assert.equal(
    m.calls.pool.some((call) => call.path === '/v2/join/result'),
    false,
  );
  assert.equal(
    m.calls.gateway.some((call) => call.url.endsWith('/join_team')),
    false,
  );
  const detail = m.state.lastError && m.state.lastError.detail;
  assert.ok(detail && typeof detail.myTeamInfoBody === 'string');
});

test('kugou already-created rejection with unreadable myinfo reports diagnostics instead of create failure', async () => {
  let createAttempts = 0;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      // 两轮查询都读不到已建队伍（真实响应可能缺少可解析的队伍码字段）
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(null, []),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        createAttempts += 1;
        return {
          ok: true,
          status: 502,
          body: { status: 0, error_code: 143002, error_msg: '你已经创建过队伍啦~' },
          headers: {},
        };
      },
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, reason: 'pool_empty' },
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  // 完整流程经 pool_empty 转入建队：建队被拒后重查/重试仍读不到码 → 终态诊断，
  // 错误不被后续分配覆盖（stop 即终止本轮）
  await runner.requestRun('startup', { force: true });

  assert.ok(m.calls.gateway.some((call) => call.url.endsWith('/create_team')));
  assert.equal(m.state.lastError && m.state.lastError.code, 'created_team_unreadable');
  assert.equal(m.state.lastError.detail.createError, '你已经创建过队伍啦~');
  // 复制错误详情应能拿到 myinfo 原始响应结构，用于定位解析缺口
  assert.ok(String(m.state.lastError.detail.myTeamInfoBody).includes('my_create_team_list'));
  assert.equal(m.state.myCode, '');
});

test('an explicit business failure from my_team_info counts as a query failure and falls back to cache', async () => {
  const m = mockServices({
    autoEnabled: false,
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: { status: 0, error_code: 143002, error_msg: '你已经创建过队伍啦~' },
        headers: {},
      }),
    },
  });
  m.store.lastCreatedTeam = {
    uid: '12345',
    periodId: 'a1',
    code: 'MINE',
    memberCount: 1,
    vipDesc: '豪华VIP',
  };
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  // status≠1 的成功传输响应不再被静默解析成“没有任何队伍”，并按查询失败回退建队码缓存
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.myVipDesc, '豪华VIP');
  assert.equal(m.state.lastError && m.state.lastError.code, 'myinfo_failed');
});

test('a failed my-team query falls back to the cached created code of the same period', async () => {
  let teamInfoFails = false;
  const m = mockServices({
    autoEnabled: false,
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => {
        if (teamInfoFails)
          return { ok: false, status: 0, error: 'network down', body: null, headers: {} };
        return {
          ok: true,
          status: 200,
          body: teamInfoBody({ team_code: 'MINE', member_count: 1, vip_desc: '豪华VIP' }, []),
          headers: {},
        };
      },
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  assert.equal(m.state.myCode, 'MINE');
  assert.deepEqual(m.store.lastCreatedTeam, {
    uid: '12345',
    periodId: 'a1',
    code: 'MINE',
    memberCount: 1,
    vipDesc: '豪华VIP',
  });

  // 模拟重启（新 runner、同一存储）后首次酷狗查询失败：面板直接回退展示本期已建队伍码
  teamInfoFails = true;
  const restarted = createRunner(m.services);
  await restarted.requestRun('startup', { force: true });
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.myMemberCount, 1);
  assert.equal(m.state.myVipDesc, '豪华VIP');
  assert.equal(m.state.lastError && m.state.lastError.code, 'myinfo_failed');
});

test('a cached created code from another account or period is not shown', async () => {
  const m = mockServices({
    autoEnabled: false,
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: false,
        status: 0,
        error: 'network down',
        body: null,
        headers: {},
      }),
    },
  });
  m.store.lastCreatedTeam = {
    uid: '99999',
    periodId: 'a1',
    code: 'OTHER-ACCOUNT',
    memberCount: 1,
    vipDesc: '',
  };
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  assert.equal(m.state.myCode, '');
  assert.equal(m.state.lastError && m.state.lastError.code, 'myinfo_failed');

  m.store.lastCreatedTeam = {
    uid: '12345',
    periodId: 'a0',
    code: 'OLD-PERIOD',
    memberCount: 1,
    vipDesc: '',
  };
  const restarted = createRunner(m.services);
  await restarted.requestRun('startup', { force: true });
  assert.equal(m.state.myCode, '');
});

test('a fresh device creates its team upfront, then leases a code and joins another team', async () => {
  let created = false;
  let joinedCode = '';
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(
          created ? { team_code: 'MINE', member_count: 1 } : null,
          joinedCode ? [{ team_code: joinedCode, member_count: 2 }] : [],
        ),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        created = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
      '/youth/v1/ut/join_team': () => {
        joinedCode = 'JOINCODE';
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
    poolRoutes: {
      '/v2/snapshot': () => ({
        ok: true,
        status: 200,
        data: { ok: true, token: 'POOL-TOKEN' },
        headers: {},
      }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L1', code: 'JOINCODE' },
        headers: {},
      }),
      '/v2/join/result': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  const paths = m.calls.pool.map((call) => call.path);
  assert.deepEqual(paths, ['/v2/snapshot', '/v2/join', '/v2/join/result', '/v2/snapshot']);
  assert.deepEqual(m.calls.pool[1].payload.exclude_codes, []);
  const report = m.calls.pool[2].payload;
  assert.equal(report.lease_id, 'L1');
  assert.equal(report.result, 'success');
  const confirmSnapshot = m.calls.pool[3].payload;
  assert.equal(confirmSnapshot.joined.code, 'JOINCODE');
  assert.equal(confirmSnapshot.created.code, 'MINE');
  assert.equal(confirmSnapshot.token, 'POOL-TOKEN');
  assert.equal(m.store.poolTokens['12345'], 'POOL-TOKEN');
  assert.equal(m.state.joined, true);
  assert.equal(m.state.joinedCode, 'JOINCODE');
  // 前置建队：无队伍即创建并把码供入码池；建队与加入相互独立，建完照常租码加入他人
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.lastError, null);
  assert.equal(m.calls.gateway.filter((call) => call.url.endsWith('/create_team')).length, 1);
});

test('a captcha-protected join is verified through the host and retried once', async () => {
  let joinAttempts = 0;
  let created = false;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(
          created ? { team_code: 'MINE', member_count: 1 } : null,
          joinAttempts >= 2 ? [{ team_code: 'JOINCODE', member_count: 2 }] : [],
        ),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        created = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
      '/youth/v1/ut/join_team': () => {
        joinAttempts += 1;
        if (joinAttempts === 1)
          return {
            ok: true,
            status: 200,
            body: { status: 0, error_code: 20028, ssaCode: 'EV-1' },
            headers: {},
          };
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L1', code: 'JOINCODE' },
        headers: {},
      }),
      '/v2/join/result': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  assert.equal(m.verifyCalls(), 1);
  assert.equal(joinAttempts, 2);
  assert.equal(m.state.joined, true);
});

test('pool_empty after the upfront create only arms the wait and reports the empty pool', async () => {
  let created = false;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(created ? { team_code: 'MINE', member_count: 1 } : null, []),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        created = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, reason: 'pool_empty' },
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  // 前置建队的码经首次快照入池；池空不再补建队，仅武装退避并如实提示
  const snapshots = m.calls.pool.filter((call) => call.path === '/v2/snapshot');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].payload.created.code, 'MINE');
  assert.equal(m.state.myCode, 'MINE');
  assert.equal(m.state.lastError.code, 'pool_empty');
  assert.match(m.state.lastError.message, /耐心等待/);
  assert.equal(runner.poolEmptyBackoff.step, 1);
  assert.equal(m.calls.gateway.filter((call) => call.url.endsWith('/create_team')).length, 1);
});

test('a failed upfront create does not block leasing; the empty pool still arms its backoff', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(null, []),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => ({
        ok: true,
        status: 200,
        body: { status: 0, error_code: 143010, error_msg: '活动未开始' },
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, reason: 'pool_empty' },
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  // 建队失败不阻断本轮：快照与租码照常进行；池空退避武装，下轮自动重试建队
  assert.ok(m.calls.pool.some((call) => call.path === '/v2/snapshot'));
  assert.ok(m.calls.pool.some((call) => call.path === '/v2/join'));
  assert.equal(m.state.lastError.code, 'pool_empty');
  assert.equal(runner.poolEmptyBackoff.step, 1);
  assert.equal(runner.poolEmptyBackoff.nextAttemptAt, m.clock() + 20 * 60_000);
});

test('full/invalid join failures exclude the code and retry within the round', async () => {
  let joinAttempts = 0;
  let created = false;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(
          created ? { team_code: 'MINE', member_count: 1 } : null,
          joinAttempts >= 2 ? [{ team_code: 'C1', member_count: 2 }] : [],
        ),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        created = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
      '/youth/v1/ut/join_team': () => {
        joinAttempts += 1;
        if (joinAttempts === 1)
          return {
            ok: true,
            status: 502,
            body: { status: 0, error_code: 143004, error_msg: '队伍已满' },
            headers: {},
          };
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': (payload) => ({
        ok: true,
        status: 200,
        data: {
          ok: true,
          lease_id: 'L' + payload.exclude_codes.length,
          code: 'C' + payload.exclude_codes.length,
        },
        headers: {},
      }),
      '/v2/join/result': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  const joinCalls = m.calls.pool.filter((call) => call.path === '/v2/join');
  assert.equal(joinCalls.length, 2);
  assert.deepEqual(joinCalls[1].payload.exclude_codes, ['C0']);
  const failedReport = m.calls.pool.find((call) => call.path === '/v2/join/result');
  assert.equal(failedReport.payload.result, 'failed');
  assert.equal(failedReport.payload.error_kind, 'full');
  assert.equal(m.state.joined, true);
});

test('a device-bound 143005 with no visible team stops with a plain-language error', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(null, []),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => ({
        ok: true,
        status: 200,
        body: { status: 1, error_code: 0 },
        headers: {},
      }),
      '/youth/v1/ut/join_team': () => ({
        ok: true,
        status: 502,
        body: { status: 0, error_code: 143005, error_msg: '每台设备只能加入一个队伍~~' },
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L1', code: 'JOINCODE' },
        headers: {},
      }),
      '/v2/join/result': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  assert.equal(m.state.lastError.code, 'device_already_bound');
  // 详情携带原始 myinfo 响应：酷狗声称设备已绑定而查询侧看不到队伍时可复制定位
  assert.ok(
    typeof m.state.lastError.detail.myTeamInfoBody === 'string' &&
      m.state.lastError.detail.myTeamInfoBody.length > 0,
  );
  assert.equal(m.calls.toasts.length, 1);
  // toast 只报酷狗原文（完整补救指引进面板状态区）
  assert.deepEqual(m.calls.toasts, ['每台设备只能加入一个队伍~~']);
  // 设备级终态只提示一次
  await runner.requestRun('retry', { force: true });
  assert.equal(m.calls.toasts.length, 1);
});

test('transient pool failures retry once on every pool call, not just join', async () => {
  let snapshotCalls = 0;
  let resultCalls = 0;
  let joined = false;
  let created = false;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(
          created ? { team_code: 'MINE', member_count: 1 } : null,
          joined ? [{ team_code: 'JOINCODE', member_count: 2 }] : [],
        ),
        headers: {},
      }),
      '/youth/v1/ut/create_team': () => {
        created = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
      '/youth/v1/ut/join_team': () => {
        joined = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
    poolRoutes: {
      // 首次 500（服务端瞬时故障），补射一次成功——与旧 poolRequest 语义一致
      '/v2/snapshot': () => {
        snapshotCalls += 1;
        if (snapshotCalls % 2 === 1) return { ok: false, status: 500, data: 'boom', headers: {} };
        return { ok: true, status: 200, data: { ok: true }, headers: {} };
      },
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L1', code: 'JOINCODE' },
        headers: {},
      }),
      '/v2/join/result': () => {
        resultCalls += 1;
        if (resultCalls === 1) return { ok: false, status: 0, data: null, headers: {} };
        return { ok: true, status: 200, data: { ok: true }, headers: {} };
      },
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  const snapshotPathCalls = m.calls.pool.filter((call) => call.path === '/v2/snapshot');
  const resultPathCalls = m.calls.pool.filter((call) => call.path === '/v2/join/result');
  assert.ok(snapshotPathCalls.length >= 4); // 首轮快照(2) + 入队成功确认快照(2)
  assert.ok(resultPathCalls.length >= 2); // 失败补射 + 成功回报
  assert.equal(m.state.joined, true);
});

test('the snapshot reports the creator as captain when kugou omits the field', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody({ team_code: 'MINE', member_count: 1 }),
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  const snapshot = m.calls.pool[0];
  assert.equal(snapshot.path, '/v2/snapshot');
  assert.equal(snapshot.payload.created.captain, '12345');
  assert.equal(snapshot.payload.joined, null);
  assert.equal(snapshot.payload.joined_checked, true);
});

test('a 401 from the pool disables the current period permanently', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody({ team_code: 'MINE', member_count: 1 }),
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({
        ok: false,
        status: 401,
        data: { ok: false, error: 'unauthorized' },
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  assert.equal(m.state.poolDisabled, true);
  assert.equal(m.state.lastError.code, 'pool_unauthorized');
  assert.equal(m.store.poolAuthDisabled['a1:12345'], true);
  // 下一次流程在快照前直接短路，不再发出任何码池请求
  await runner.requestRun('again', { force: true });
  assert.deepEqual(
    m.calls.pool.map((call) => call.path),
    ['/v2/snapshot'],
  );
});

test('a 401 disable merges into stored records instead of overwriting them', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody({ team_code: 'MINE', member_count: 1 }),
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({
        ok: false,
        status: 401,
        data: { ok: false, error: 'unauthorized' },
        headers: {},
      }),
    },
  });
  // 其他账号已落库的停用记录：本会话内存里没有，401 写入不能把它抹掉（旧 disablePool 语义）
  m.store.poolAuthDisabled = { 'a0:999': true };
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });

  assert.equal(m.store.poolAuthDisabled['a1:12345'], true);
  assert.equal(m.store.poolAuthDisabled['a0:999'], true);
});

test('the run merge window collapses triggers inside ten seconds', async () => {
  let periodCalls = 0;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => {
        periodCalls += 1;
        return { ok: true, status: 200, body: periodBody(), headers: {} };
      },
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(null),
        headers: {},
      }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup');
  await runner.requestRun('panel_open');
  assert.equal(periodCalls, 1);
  m.advance(MIN_RUN_INTERVAL_MS);
  await runner.requestRun('panel_open');
  assert.equal(periodCalls, 2);
});

test('heartbeat schedules full flows, keepalive snapshots and inactive probes', async () => {
  let joined = false;
  const m = mockServices({
    panelOpen: true,
    autoEnabled: true,
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(true),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(null, joined ? [{ team_code: 'C1', member_count: 3 }] : []),
        headers: {},
      }),
      '/youth/v1/ut/join_team': () => {
        joined = true;
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
      '/v2/join': () => ({
        ok: true,
        status: 200,
        data: { ok: true, lease_id: 'L1', code: 'C1' },
        headers: {},
      }),
      '/v2/join/result': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  assert.equal(m.state.joined, true); // 首轮完整流程即入队
  const paths = () => m.calls.pool.map((call) => call.path);
  const joins = () => paths().filter((path) => path === '/v2/join').length;

  // 已入队 + 面板打开：心跳只做 5 分钟保活快照，不再发起 join
  m.calls.pool.length = 0;
  m.advance(5 * 60_000);
  runner.heartbeatTick();
  await runner.idle();
  assert.deepEqual(paths(), ['/v2/snapshot']);

  // 面板关闭 + 已入队：保活间隔放宽到 30 分钟，5 分钟时不应有请求
  m.calls.pool.length = 0;
  m.setPanelOpen(false);
  m.advance(5 * 60_000);
  runner.heartbeatTick();
  await runner.idle();
  assert.deepEqual(paths(), []);
  m.advance(25 * 60_000);
  runner.heartbeatTick();
  await runner.idle();
  assert.deepEqual(paths(), ['/v2/snapshot']);
  assert.equal(joins(), 0);

  // 期次未开启：30 分钟低频探测，下一期自动开始
  const inactive = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(false),
        headers: {},
      }),
    },
  });
  const inactiveRunner = createRunner(inactive.services);
  await inactiveRunner.requestRun('startup', { force: true });
  assert.equal(inactive.calls.gateway.length, 1);
  inactive.advance(29 * 60_000);
  inactiveRunner.heartbeatTick();
  await inactiveRunner.idle();
  assert.equal(inactive.calls.gateway.length, 2);
  inactive.advance(2 * 60_000);
  inactiveRunner.heartbeatTick();
  await inactiveRunner.idle();
  assert.equal(inactive.calls.gateway.length, 2); // 距上次探测仅 2 分钟
  inactive.advance(28 * 60_000);
  inactiveRunner.heartbeatTick();
  await inactiveRunner.idle();
  assert.equal(inactive.calls.gateway.length, 3);
});

test('account change clears the captured state without crashing the chain', async () => {
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody({ team_code: 'MINE', member_count: 1 }),
        headers: {},
      }),
    },
    poolRoutes: {
      '/v2/snapshot': () => ({ ok: true, status: 200, data: { ok: true }, headers: {} }),
    },
  });
  const runner = createRunner(m.services);
  await runner.requestRun('startup', { force: true });
  m.setAuth(null);
  runner.resetForAccountChange();
  assert.equal(m.state.myCode, '');
  assert.equal(m.state.periodId, '');
  await runner.requestRun('after_change', { force: true });
  assert.equal(m.state.lastError.code, 'not_logged_in');
});

test('manual join reports failures verbatim and success refreshes once', async () => {
  let joined = false;
  const m = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/get_period_info': () => ({
        ok: true,
        status: 200,
        body: periodBody(),
        headers: {},
      }),
      '/youth/v1/ut/get_my_team_info': () => ({
        ok: true,
        status: 200,
        body: teamInfoBody(null, joined ? [{ team_code: 'TARGET', member_count: 1 }] : []),
        headers: {},
      }),
      '/youth/v1/ut/join_team': () => {
        if (!joined)
          return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
        return { ok: true, status: 200, body: { status: 1, error_code: 0 }, headers: {} };
      },
    },
  });
  const runner = createRunner(m.services);
  const ok = await runner.manualJoin('TARGET');
  assert.equal(ok.ok, true);
  assert.equal(ok.message, '已提交加入');
  joined = true;

  const failing = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/join_team': () => ({
        ok: true,
        status: 502,
        body: { status: 0, error_code: 143001, error_msg: '队伍不存在' },
        headers: {},
      }),
    },
  });
  const failingRunner = createRunner(failing.services);
  const bad = await failingRunner.manualJoin('WRONG');
  assert.equal(bad.ok, false);
  assert.equal(bad.message, '队伍不存在');
  assert.equal(failing.state.lastError.code, 'manual_join_failed');

  // 143005（从未组过队的账号）：返回/toast 只报酷狗原文，完整补救指引进面板状态区
  const blocked = mockServices({
    gatewayRoutes: {
      '/youth/v1/ut/join_team': () => ({
        ok: true,
        status: 200,
        body: { status: 0, error_code: 143005, error_msg: '每台设备只能加入一个队伍~~' },
        headers: {},
      }),
    },
  });
  const blockedRunner = createRunner(blocked.services);
  const denied = await blockedRunner.manualJoin('ANY');
  assert.equal(denied.ok, false);
  assert.equal(denied.message, '每台设备只能加入一个队伍~~');
  assert.equal(blocked.state.lastError.code, 'manual_join_failed');
  assert.match(blocked.state.lastError.message, /手动加入一次其他人的队伍/);
});

test('error detail copies preserve arrays and diagnostics for feedback', () => {
  const detail = buildErrorDetail(
    {
      code: 'join_exhausted',
      message: '加入队伍未成功',
      detail: { attempts: [{ 尝试: 1, 队伍码: 'C1', 类别: 'full' }], httpStatus: 502 },
      at: 1_700_000_000_000,
    },
    1_700_000_000_000,
  );
  assert.ok(detail.includes('错误码: join_exhausted'));
  assert.ok(detail.includes('#1 {"尝试":1,"队伍码":"C1","类别":"full"}'));
});

test('the heartbeat tick stays silent when the panel is closed and auto is off', () => {
  const m = mockServices({ panelOpen: false, autoEnabled: false });
  const runner = createRunner(m.services);
  m.advance(HEARTBEAT_TICK_MS * 100);
  runner.heartbeatTick();
  assert.deepEqual(m.calls.pool, []);
  assert.deepEqual(m.calls.gateway, []);
});

// ---------- 版本防漂移 ----------

const pluginDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'plugins',
  'auto-team-vip',
);

// manifest.version 是码池版本门禁（X-Plugin-Version）的声明来源；entry.ts 内的同名常量靠人工同步，
// 这里把源码与已构建 bundle 一起锁死，防止只改 manifest 忘记同步（或反之）。
test('PLUGIN_VERSION stays in sync with manifest.version across source and bundle', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8'));
  assert.ok(manifest.version, 'manifest.json must declare version');
  const source = fs.readFileSync(path.join(pluginDir, 'src', 'entry.ts'), 'utf8');
  const declared = /const PLUGIN_VERSION = '([^']+)';/.exec(source);
  assert.ok(declared, 'entry.ts must declare PLUGIN_VERSION');
  assert.equal(declared[1], manifest.version);
  const bundle = fs.readFileSync(path.join(pluginDir, 'entry.mjs'), 'utf8');
  const bundled = /PLUGIN_VERSION\s*=\s*["']([^"']+)["']/.exec(bundle);
  assert.ok(bundled, 'entry.mjs must carry PLUGIN_VERSION');
  assert.equal(bundled[1], manifest.version);
});
