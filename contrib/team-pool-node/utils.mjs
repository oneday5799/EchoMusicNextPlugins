// 输入净化与纯计算工具（与 worker.js 的 utils 段一一对应）。
import { RATE_BURST, RATE_REFILL_PER_SEC, TEAM_CAPACITY } from './constants.mjs';

export function cleanStr(value, maxLen) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

export function clampMemberCount(value) {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return 1;
  return Math.min(TEAM_CAPACITY, Math.max(1, num));
}

/** 成员观测名单净化：至多容量人数，字段白名单，role 1=队长 / 2=队员。 */
export function sanitizeMembers(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list.slice(0, TEAM_CAPACITY)) {
    if (!item || typeof item !== 'object') continue;
    const userid = cleanStr(item.userid ?? item.u, 32);
    if (!userid) continue;
    out.push({
      userid,
      nick: cleanStr(item.nick ?? item.nickname, 48),
      role: Number(item.role) === 1 ? 1 : 2,
      reward: cleanStr(item.reward ?? item.vip_desc, 48),
    });
  }
  return out.length > 0 ? out : null;
}

function parseVersion(value) {
  const parts = String(value).split('.').map(Number);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

export function versionGte(a, b) {
  const [a1, a2, a3] = parseVersion(a);
  const [b1, b2, b3] = parseVersion(b);
  if (a1 !== b1) return a1 > b1;
  if (a2 !== b2) return a2 > b2;
  return a3 >= b3;
}

export function refillTokens(
  tokens,
  lastMs,
  nowMs,
  burst = RATE_BURST,
  perSec = RATE_REFILL_PER_SEC,
) {
  return Math.min(burst, tokens + ((nowMs - lastMs) / 1000) * perSec);
}

/** 服务端失败响应的统一形状：插件端据此与 Cloudflare 边缘错误（数字 error_code）区分。 */
export function fail(error, message, status = 400) {
  return { ok: false, status, error, message };
}

// 情形 → 响应三元组。注意 error 码是与插件端的契约（插件只区分
// unauthorized / rate_limited / lease_not_found / version_* 等，其余按状态码处理），
// 键名描述触发情形，二者不必同名。
export const ERRORS = {
  missingUid: { error: 'missing_uid', message: '缺少 uid', status: 400 },
  missingPeriod: { error: 'missing_period_id', message: '缺少 period_id', status: 400 },
  badPeriod: { error: 'bad_period_id', message: 'period_id 格式不合法', status: 400 },
  badJson: { error: 'bad_request', message: '请求体不是合法 JSON', status: 400 },
  tooLarge: { error: 'payload_too_large', message: '请求体超过 4KB', status: 413 },
  badMethod: { error: 'method_not_allowed', message: '仅支持 POST', status: 405 },
  notFound: { error: 'not_found', message: '路径不存在', status: 404 },
  versionMissing: {
    error: 'version_missing',
    message: '缺少插件版本信息，请更新插件后重试',
    status: 403,
  },
  rateLimited: { error: 'rate_limited', message: '请求过于频繁，请稍后再试', status: 429 },
  identityUnknown: {
    error: 'unauthorized',
    message: '身份不存在或已过期，请先上报状态',
    status: 401,
  },
  identityMismatch: {
    error: 'unauthorized',
    message: '身份校验失败，本期码池功能停用（下期自动恢复）',
    status: 401,
  },
  leaseNotFound: { error: 'lease_not_found', message: '租约不存在', status: 404 },
  badAction: {
    error: 'bad_action',
    message: '未知操作，支持 delete_user / delete_team / expire_lease',
    status: 400,
  },
  missingConfirm: {
    error: 'missing_confirm',
    message: '缺少 confirm:true，拒绝执行破坏性操作',
    status: 400,
  },
  missingTarget: {
    error: 'missing_target',
    message: '缺少目标（uid / 队伍码 / 租约 ID）',
    status: 400,
  },
};

/** 取固定错误表；动态消息（版本门禁、未知 result）用 fail()。 */
export function failOf(key) {
  return { ok: false, ...ERRORS[key] };
}
