// 入口层：把请求映射到期次与业务方法，并守住与插件端约定的响应形状。
// 路由表、门禁顺序（版本门先于 body 解析与 Admin 门）、CORS 覆盖面都与 worker.js 的 fetch 一致。
// 本版独有的扩展（X-Pool-Impl 标识、IP 限速、期次配额、/internal/tick）一律放在契约之外，
// 由 test/access.test.mjs 单独约束，不混进 test/contract.mjs 的 CF 对齐断言。
import crypto from 'node:crypto';
import {
  DEFAULT_MIN_CLIENT_VERSION,
  MAX_BODY_SIZE,
  PERIOD_ID_RE,
  USER_TOUCH_MS,
} from './constants.mjs';
import { ERRORS, versionGte } from './utils.mjs';

const ADMIN_PATHS = new Set(['/v2/health', '/v2/admin/data', '/v2/admin/delete']);
const INTERNAL_PATHS = new Set(['/internal/tick']);
const CLIENT_ROUTES = new Map([
  ['/v2/snapshot', 'snapshot'],
  ['/v2/join', 'join'],
  ['/v2/join/result', 'joinResult'],
  ['/v2/status', 'status'],
]);
// 仅三个管理端点开放 CORS，供本地看板 admin.html 跨域调用；不涉及 Cookie 凭证，ACAO=* 不额外引入风险。
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token, X-Plugin-Version',
  'Access-Control-Max-Age': '86400',
};
const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
const ADMIN_PANEL_URL = 'https://team-manage.oneday.vip/';
// 浏览器直访的欢迎页（GET / 且 Accept 含 text/html）。不引任何外部资源，
// 板上断网也能正常渲染；探针与脚本仍走 JSON，契约断言不变。
const WELCOME_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>EchoMusic 自动组队插件</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
         background: #0f1115; color: #e8eaed;
         font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  .card { max-width: 560px; width: 100%; padding: 40px 32px; text-align: center;
          background: #171a21; border: 1px solid #262b36; border-radius: 16px;
          box-shadow: 0 12px 40px rgba(0, 0, 0, .35); }
  h1 { margin: 0 0 14px; font-size: 24px; letter-spacing: .5px; }
  p { margin: 0; color: #9aa4b2; font-size: 14px; line-height: 1.8; }
  .dot { display: inline-block; width: 8px; height: 8px; margin-right: 8px;
         border-radius: 50%; background: #34d399; vertical-align: middle; }
  code { padding: 2px 6px; border-radius: 6px; background: #0f1115; color: #cbd5e1; }
</style>
</head>
<body>
  <main class="card">
    <h1>欢迎使用EchoMusic 自动组队插件！</h1>
    <p><span class="dot"></span>码池服务运行中</p>
    <p style="margin-top:16px">本页面仅用于确认服务在线。</p>
  </main>
</body>
</html>`;

/** 期次登记：CF 版由"getByName 即时创建 DO"隐式承担，本版需要显式行来支撑配额与回收。 */
function touchPeriod(store, periodId, at) {
  store.run(
    `INSERT INTO periods (period_id, first_seen_at, last_seen_at) VALUES (?, ?, ?)
     ON CONFLICT(period_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
     WHERE periods.last_seen_at < ?`,
    [periodId, at, at, at - USER_TOUCH_MS],
  );
}

function tokenMatches(given, expected) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(String(expected));
  // 长度不等时也要走一次等长比较，避免按时序泄露密钥长度
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function createRouter({
  ledger,
  admin,
  store,
  access = null,
  maintenance = null,
  minClientVersion = DEFAULT_MIN_CLIENT_VERSION,
  adminToken = '',
  serviceName = 'echo-team-pool',
  implTag = '',
  log = null,
}) {
  // 内部错误只对外给类别，细节进日志：CF 版直接透出 e.message，
  // 而本版跑在用户自己的盘上，磁盘写满 / 库损坏的原文会成为探测面。
  const onError = (where, error) =>
    log?.error?.({ msg: 'internal error', where, err: String(error?.message ?? error) });

  function handle(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = String(request.method || 'GET').toUpperCase();
    const isCorsPath = ADMIN_PATHS.has(path);
    const isGatedPath = isCorsPath || INTERNAL_PATHS.has(path);

    const headers = { ...JSON_HEADERS };
    if (implTag) headers['X-Pool-Impl'] = implTag;
    if (isCorsPath) Object.assign(headers, CORS_HEADERS);

    const send = (body, status = 200) => ({ status, body, headers });
    const failKey = (key) => {
      const { error, message, status } = ERRORS[key];
      return send({ ok: false, error, message }, status);
    };
    const failWith = (error, message, status) => send({ ok: false, error, message }, status);
    // 业务/护栏返回的是"结果对象"（{ok:false,status,error,message}），
    // 必须转成统一的"响应对象"（{status, body, headers}）；直接透出会让 HTTP 层写出空 body。
    const toResponse = (result) => {
      const status = result && result.ok === false && result.status ? result.status : 200;
      const payload = { ...result };
      delete payload.status;
      return send(payload, status);
    };

    const header = (name) => {
      const key = String(name).toLowerCase();
      for (const [k, v] of Object.entries(request.headers || {})) {
        if (String(k).toLowerCase() === key) return v == null ? null : String(v);
      }
      return null;
    };

    // 面板入口：固定跳转到托管看板。目标写死、不接受任何查询参数，避免变成开放重定向。
    if (path === '/admin') {
      return {
        status: 302,
        body: null,
        headers: { ...headers, Location: ADMIN_PANEL_URL },
      };
    }

    // 探针路径：不带任何业务语义，但要做一次存储探活——SD 卡写满 / 库文件损坏时，
    // 容器必须变成 unhealthy，而不是"HTTP 通、业务全 500"。
    if (path === '/') {
      try {
        store.one('SELECT 1 AS ok_probe');
      } catch (error) {
        onError('health probe', error);
        return failWith('db_unavailable', '存储不可用', 503);
      }
      // 浏览器直接访问给欢迎页；探针/脚本（Accept 不含 text/html）仍拿到与 CF 版一致的 JSON，
      // 契约套件对 GET / 的断言因此不受影响。
      if (/text\/html/i.test(String(header('Accept') || ''))) {
        return {
          status: 200,
          body: WELCOME_HTML,
          headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
        };
      }
      return send({ name: serviceName, api: 2, ok: true });
    }

    // IP 限速放在最前面：CF 版这道防线本来就在代码之前（WAF），
    // 放在版本门之后会让不带版本头的洪水完全绕过限速。
    if (access) {
      const ipCheck = access.checkIp({ ip: request.clientIp });
      if (!ipCheck.ok) return toResponse(ipCheck);
    }

    if (isCorsPath && method === 'OPTIONS')
      return { status: 204, body: null, headers: CORS_HEADERS };
    if (method !== 'POST') return failKey('badMethod');

    const version = header('X-Plugin-Version') || '';
    if (!version) return failKey('versionMissing');
    if (!versionGte(version, minClientVersion)) {
      return failWith(
        'version_mismatch',
        `插件版本过低（${version}），请更新至 ${minClientVersion} 或更高版本`,
        403,
      );
    }

    // 内部运维端点与期次无关，且必须在期次校验之前判定密钥（否则漏密钥时露出 400 而非 404）
    if (INTERNAL_PATHS.has(path)) {
      if (!adminToken || !tokenMatches(header('X-Admin-Token'), adminToken))
        return failKey('notFound');
      try {
        return send({
          ok: true,
          tick: maintenance ? maintenance.tick() : null,
          next_due_iso: maintenance ? new Date(maintenance.nextDue()).toISOString() : null,
        });
      } catch (error) {
        onError(path, error);
        return failWith('internal_error', '服务内部错误', 500);
      }
    }

    // bodyOverflow 由传输层置位（流式读取超 4KB 即中断，不把大 body 收进内存）；
    // 判定位置仍在这里，保持与 worker.js 相同的门禁顺序：版本门 → 体积 → 解析。
    const text = request.body === undefined || request.body === null ? '' : String(request.body);
    if (request.bodyOverflow || Buffer.byteLength(text) > MAX_BODY_SIZE) return failKey('tooLarge');
    let body = {};
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        return failKey('badJson');
      }
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) body = {};

    const periodId = String(body?.period_id || url.searchParams.get('period_id') || '');
    if (!periodId) return failKey('missingPeriod');
    if (!PERIOD_ID_RE.test(periodId)) return failKey('badPeriod');

    let result;
    try {
      // 期次配额与期次登记都要落在 try 内：它们会碰存储，而存储报错必须走统一出口
      // （带 CORS 与 X-Pool-Impl），否则看板只会显示"网络错误"，与 worker.js:1279 的教训同理。
      if (access) {
        const quota = access.checkPeriod({ periodId });
        if (!quota.ok) return toResponse(quota);
      }
      touchPeriod(store, periodId, Date.now());

      if (CLIENT_ROUTES.has(path)) {
        result = ledger[CLIENT_ROUTES.get(path)]({ periodId, body });
      } else if (isGatedPath) {
        // 未配置或密钥不匹配一律 404：不暴露端点存在性
        if (!adminToken || !tokenMatches(header('X-Admin-Token'), adminToken)) {
          return failKey('notFound');
        }
        if (path === '/v2/health') result = admin.health({ periodId });
        else if (path === '/v2/admin/data') result = admin.adminData({ periodId });
        else result = admin.adminDelete({ periodId, body });
      } else {
        return failKey('notFound');
      }
    } catch (error) {
      onError(path, error);
      return failWith('internal_error', '服务内部错误', 500);
    }

    return toResponse(result);
  }

  return { handle };
}
