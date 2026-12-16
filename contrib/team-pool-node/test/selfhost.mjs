// 契约套件的自托管版适配器：与 reference.mjs 暴露完全相同的接口，
// 只是背后跑的是本版服务（service.mjs → router.mjs → ledger.mjs）。
// 两个适配器跑同一套 contract.mjs，就是重写版与 CF 版的行为对齐证明。
import { createService } from '../service.mjs';
import { createClock } from './clock.mjs';

const ORIGIN = 'https://echo-team-pool.oneday.vip';

export async function createSelfhostPool(options = {}) {
  const {
    period = 'p1',
    identityCheck = 'on',
    minClientVersion = '1.2.0',
    adminToken = 'test-admin-token',
    pluginVersion = '1.2.8',
    now = Date.parse('2026-12-01T00:00:00.000Z'),
  } = options;

  const clock = createClock(now);
  const service = createService({
    file: ':memory:',
    identityCheck: String(identityCheck).toLowerCase() !== 'off',
    minClientVersion,
    adminToken,
  });
  clock.install();
  try {
    service.maintenance.initAnchors();
  } finally {
    clock.restore();
  }

  function post(route, body, opts = {}) {
    const {
      method = 'POST',
      headers = {},
      period_id = period,
      raw,
      omitPeriod = false,
      origin = ORIGIN,
    } = opts;
    let payload = body;
    if (!omitPeriod && payload && typeof payload === 'object' && payload.period_id === undefined) {
      payload = { ...payload, period_id };
    }
    const sendBody =
      method === 'POST' || method === 'PUT' || method === 'PATCH'
        ? (raw ?? JSON.stringify(payload ?? {}))
        : undefined;
    clock.install();
    try {
      const response = service.handle({
        method,
        url: origin + route,
        headers: {
          'Content-Type': 'application/json',
          'X-Plugin-Version': pluginVersion,
          ...headers,
        },
        body: sendBody,
      });
      // HTTP 头名不区分大小写；参照实现的 Headers 会把键规范化为小写，
      // 这里同样规范化，契约断言才能用同一套键名比较两侧。
      return {
        status: response.status,
        body: response.body ?? null,
        headers: Object.fromEntries(
          Object.entries(response.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
        ),
      };
    } finally {
      clock.restore();
    }
  }

  return {
    name: 'selfhost（本版服务）',
    post,
    clock,
    advance: async (ms) => {
      clock.advance(ms);
    },
    tick: async () => {
      clock.install();
      try {
        service.maintenance.tick();
      } finally {
        clock.restore();
      }
    },
    writes: () => service.writes(),
    resetWrites: () => service.resetWrites(),
    setIdentityCheck: (value) => service.setIdentityCheck(value),
    adminToken: () => adminToken,
    close: () => {
      clock.restore();
      service.close();
    },
  };
}
