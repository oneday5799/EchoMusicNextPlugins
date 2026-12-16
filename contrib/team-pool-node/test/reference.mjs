// Cloudflare 版码池（contrib/team-pool-worker/worker.js）的 Node 侧替身运行时。
// 只桥接它对 Cloudflare 的 6 处依赖，业务逻辑一行不改：
//   1. import { DurableObject } from 'cloudflare:workers'  → resolve hook + 替身基类
//   2. ctx.blockConcurrencyWhile(fn)                        → 直接执行（单线程本就串行）
//   3. ctx.storage.sql.exec(q, ...p) → cursor.toArray()/.rowsWritten → node:sqlite
//   4. ctx.storage.getAlarm()/setAlarm()                    → 内存时刻（由 tick() 手动触发）
//   5. ctx.storage.deleteAll()                              → 换一个全新 :memory: 库（并清 alarm）
//   6. env.PERIOD_POOL.getByName(name)                      → 每 period 一个实例
// 它是契约套件的**参照实现（oracle）**：用例先要在它身上跑绿，才约束重写版。
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClock } from './clock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKER_FILE = path.resolve(here, '..', '..', 'team-pool-worker', 'worker.js');
const ORIGIN = 'https://echo-team-pool.oneday.vip';

register('./cf-workers-hooks.mjs', import.meta.url);

let workerPromise = null;
function loadWorker() {
  if (!workerPromise) workerPromise = import(pathToFileURL(WORKER_FILE).href);
  return workerPromise;
}

// node:sqlite 的 prepare 对多语句串只编译第一条且不报错，DDL 块必须走 db.exec()。
const stripSql = (sql) =>
  sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''");

function isMultiStatement(sql) {
  const cleaned = stripSql(sql);
  const index = cleaned.indexOf(';');
  return index >= 0 && /\S/.test(cleaned.slice(index + 1));
}

function makeCursor(rows, rowsWritten) {
  return {
    toArray: () => rows,
    rowsWritten,
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  };
}

export async function createReferencePool(options = {}) {
  const {
    period = 'p1',
    identityCheck = 'on',
    minClientVersion = '1.2.0',
    adminToken = 'test-admin-token',
    pluginVersion = '1.2.8',
    now = Date.parse('2026-12-01T00:00:00.000Z'),
  } = options;

  const worker = await loadWorker();
  const clock = createClock(now);
  const instances = new Map();
  const stats = { writes: 0 };
  let identity = identityCheck;

  const env = {
    MIN_CLIENT_VERSION: minClientVersion,
    get IDENTITY_CHECK() {
      return identity;
    },
    ADMIN_TOKEN: adminToken,
    PERIOD_POOL: { getByName: (name) => instanceFor(name).obj },
  };

  function instanceFor(name) {
    const existing = instances.get(name);
    if (existing) return existing;

    let db = new DatabaseSync(':memory:');
    let alarmAt = null;
    const storage = {
      get sql() {
        return {
          exec(sql, ...params) {
            if (params.length === 0 && isMultiStatement(sql)) {
              db.exec(sql);
              return makeCursor([], 0);
            }
            const stmt = db.prepare(sql);
            // columns() 非空 ⇔ 语句返回行：node:sqlite 没有 reader 属性，
            // 而对 SELECT 误调 run() 会静默返回 changes=1（不报错），必须显式分流。
            if (stmt.columns().length > 0) {
              return makeCursor(stmt.all(...params), 0);
            }
            const run = stmt.run(...params);
            stats.writes += Number(run.changes) || 0;
            return makeCursor([], Number(run.changes) || 0);
          },
        };
      },
      getAlarm: async () => alarmAt,
      setAlarm: async (at) => {
        alarmAt = at;
      },
      // DO 在 compatibility_date ≥ 2026-02-24 后 deleteAll 会连带清除 alarm；
      // worker.js 随后立刻 _init()，所以这里换库并保持 alarm 为空即可。
      deleteAll: async () => {
        db.close();
        db = new DatabaseSync(':memory:');
        alarmAt = null;
      },
    };
    const state = {
      id: { toString: () => `reference-${name}` },
      storage,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: () => {},
    };
    const obj = new worker.PeriodPool(state, env);
    const inst = {
      name,
      obj,
      tick: async () => {
        // alarm 体内大量使用 Date.now()/new Date()，必须在受控时钟下执行，
        // 否则保留期/冷却判定会拿真实墙上时间与假想数据比较（曾因此静默跳过每日清理）。
        clock.install();
        try {
          await obj._ready;
          await obj.alarm();
        } finally {
          clock.restore();
        }
      },
      close: () => db.close(),
    };
    instances.set(name, inst);
    return inst;
  }

  // 最小 Request 替身：worker.js 只读 url / method / headers.get / text()。
  // 不用 undici 的 Request——它不带 content-length，而入口层正是用
  // `Number(headers.get('content-length') || 0) > 0` 决定是否解析 body
  // （worker.js:1305），换成真实 Request 会让所有请求体被当成空。
  function makeRequest(url, { method, headers, body }) {
    const map = new Map();
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null && v !== '') map.set(k.toLowerCase(), String(v));
    }
    if (body !== undefined) map.set('content-length', String(Buffer.byteLength(body)));
    return {
      url,
      method,
      headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null },
      text: async () => body ?? '',
    };
  }

  async function post(route, body, opts = {}) {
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
    const request = makeRequest(origin + route, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Plugin-Version': pluginVersion,
        ...headers,
      },
      body: sendBody,
    });
    clock.install();
    try {
      const response = await worker.default.fetch(request, env);
      const text = await response.text();
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        headers: Object.fromEntries(response.headers.entries()),
      };
    } finally {
      clock.restore();
    }
  }

  return {
    name: 'reference（Cloudflare 版 worker.js）',
    post,
    clock,
    advance: async (ms) => {
      clock.advance(ms);
    },
    // alarm 在真 DO 上到点自动触发；这里由用例显式推进时钟后调用。
    tick: async (name = period) => instanceFor(name).tick(),
    writes: () => stats.writes,
    resetWrites: () => {
      stats.writes = 0;
    },
    setIdentityCheck: (value) => {
      identity = value;
      for (const inst of instances.values()) {
        inst.obj.identityCheck = String(value).toLowerCase() !== 'off';
      }
    },
    adminToken: () => adminToken,
    close: () => {
      for (const inst of instances.values()) inst.close();
      instances.clear();
      clock.restore();
    },
  };
}
