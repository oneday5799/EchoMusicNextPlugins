// 酷狗概念版（appid=3116 会话族）VIP 领取协议 —— 复用宿主登录态，无需插件自行登录。
//
// 与 kugou.ts 的标准版（appid=1005）是两套互不通用的会话族：宿主的登录态就属于概念版，
// 因此本模块直接使用宿主 token。
//
// ⚠ 签名 profile（容易踩错，务必区分；两个维度必须成套，不能各取一半）：
//   - 组队族 /youth/v1/ut/*（auto-team-vip）：srcappid=2919 + NVPh… web 盐
//   - 领取族（本文件全部端点，KugouHelper useAxios + encryptType:'android'）：
//     无 srcappid + LnT6xpN3… lite android 盐
//   网关按「是否带 srcappid」决定校验哪一套签名：带 srcappid 只认 web 盐，不带只认
//   lite 盐。混搭（lite 盐 + srcappid）恒被拒为 20006 err signature —— 实测五个端点全灭。
//
// 端点与判定口径对齐 KugouHelper（checkin/lib/_kg_checkin.js）：
//   - POST /youth/v2/report/listen_song           听歌领取，130012 = 今日已领
//   - POST /youth/v1/ad/play_report               看广告领取 ×8，30002 = 今日次数用尽
//   - POST /youth/v1/recharge/receive_vip_listen_song 单日概念 VIP，131001 = 今日已领
//   - POST /youth/v1/listen_song/upgrade_vip_reward   畅听→概念升级，297000/51002 = 无需升级
//   - GET  https://kugouvip.kugou.com/v1/get_union_vip   四类 VIP 到期（领取前后对比）
//
// 风控要点（KugouHelper enhanced 结论）：广告领取成功间隔 25~35 秒随机；固定节奏会被画像。

import { md5Hex, sortedParamString } from './crypto.ts';
import type { HttpRequest, HttpResponse } from './kugou.ts';

/** 概念版 appid（与宿主 / 自动组队一致） */
export const CONCEPT_APPID = '3116';
/** 概念版 clientver（与自动组队一致） */
export const CONCEPT_CLIENTVER = '11440';
const GATEWAY_ORIGIN = 'https://gateway.kugou.com';
const VIP_ORIGIN = 'https://kugouvip.kugou.com';

/**
 * 概念版领取族签名盐（lite android profile）。
 * 对应 KugouHelper signatureAndroidParams 在 platform=lite 下的取值；
 * 注意不是组队族用的 NVPh web 盐。
 */
const CONCEPT_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';

/** 广告领取次数上限（kgcheckin 同款 8 次） */
export const CONCEPT_AD_MAX = 8;
/** 听歌领取算 1 步，合计 9 步 */
export const CONCEPT_TOTAL_STEPS = CONCEPT_AD_MAX + 1;

/** 听歌领取默认曲目（与 KugouHelper 默认一致，服务端只校验「有播放行为」） */
const LISTEN_MIXSONGID = '666075191';
/** 广告播放上报的 ad_id（KugouHelper 实测值） */
const AD_ID = '12307537187';
/** 广告上报的播放时长窗口（服务端据此判断是否真看了广告） */
const AD_PLAY_WINDOW_MS = 30_000;

/** 宿主导出的登录态：与 auto-team-vip 的 KugouAuth 同形（取自 authSnapshot 头） */
export interface ConceptAuth {
  token: string;
  userid: string;
  dfid: string;
  mid: string;
  uuid: string;
  guid: string;
}

/** 概念版请求（网关或 VIP 域） */
export interface ConceptRequest extends HttpRequest {
  /** 归属域，便于测试断言与日志区分 */
  origin: 'gateway' | 'vip';
}

/** 一次听歌领取的结果 */
export interface ListenClaimResult {
  ok: boolean;
  /** 今日已领过（130012），不算失败 */
  already: boolean;
  message: string;
}

/** 一次广告领取的结果 */
export interface AdClaimResult {
  ok: boolean;
  /** 今日次数用尽（30002），正常终态 */
  exhausted: boolean;
  message: string;
}

/** 单日概念 VIP 领取结果 */
export interface DayVipResult {
  ok: boolean;
  /** 今日已领（131001），不算失败 */
  already: boolean;
  message: string;
}

/** VIP 升级结果 */
export interface UpgradeResult {
  ok: boolean;
  /** 无升级奖励 / 前置不满足（297000、51002），正常终态 */
  noReward: boolean;
  message: string;
}

/** 四类 VIP 到期快照（领取前后对比用） */
export interface VipSnapshot {
  /** 概念 VIP 到期时间（秒级时间戳或日期串），空串表示未开通 */
  concept: string;
  /** 畅听 VIP 到期时间 */
  tvip: string;
  /** 豪华 VIP 到期时间 */
  luxury: string;
  /** 超级 VIP 到期时间 */
  superVip: string;
}

// ==================== 请求构造 ====================

function encodeQuery(params: Record<string, string | number>): string {
  const parts: string[] = [];
  for (const key of Object.keys(params)) {
    parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(params[key])));
  }
  return parts.join('&');
}

/**
 * 秒级 clienttime ±3s 抖动（动作族口径，避免同秒批量请求）。
 * 随机源可注入：runner 传入 deps.random，测试才能得到确定性的签名。
 */
function jitterSeconds(random: () => number = Math.random): number {
  return Math.floor(Date.now() / 1000) + Math.floor(random() * 7) - 3;
}

/**
 * 概念版领取族签名：md5(salt + 升序 k=v + [body] + salt)。
 * 与 KugouHelper signatureAndroidParams（platform=lite）逐位一致；
 * 参数值为对象时先 JSON.stringify，这里参数都是标量，无需处理。
 */
export function conceptSignature(params: Record<string, string | number>, body?: string): string {
  return md5Hex(CONCEPT_SALT + sortedParamString(params) + (body || '') + CONCEPT_SALT);
}

/**
 * 组装概念版网关请求的公共参数。
 * 刻意不带 srcappid：它是「web 盐」族字段，带上会让网关改按 web 盐校验签名，
 * 与这里的 lite android 盐冲突（20006 err signature）。其余字段对齐 KugouHelper
 * 的 createRequest 默认参数；dfid 缺失时用 '-'（部分端点放行，缺失会降低成功率）。
 */
function baseParams(auth: ConceptAuth, random?: () => number): Record<string, string | number> {
  return {
    clientver: CONCEPT_CLIENTVER,
    clienttime: jitterSeconds(random),
    mid: auth.mid || '',
    uuid: auth.uuid || '-',
    dfid: auth.dfid || '-',
    appid: CONCEPT_APPID,
    userid: Number(auth.userid) || 0,
    token: auth.token || '',
  };
}

/**
 * 协议头：KugouHelper 的 createRequest 会带上 dfid/mid/clienttime 与酷狗内部标识头，
 * 缺少这些头同样会降低放行率。clienttime 必须与查询参数里的值一致。
 */
function protocolHeaders(params: Record<string, string | number>): Record<string, string> {
  return {
    dfid: String(params.dfid || '-'),
    mid: String(params.mid || ''),
    clienttime: String(params.clienttime || ''),
    'kg-rc': '1',
    'kg-thash': '5d816a0',
    'kg-rec': '1',
    'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
  };
}

/** 构造听歌领取请求：POST /youth/v2/report/listen_song */
export function buildListenClaimRequest(auth: ConceptAuth, mixsongid?: string): ConceptRequest {
  const params = baseParams(auth);
  params.clientver = '10566'; // 该端点固定 clientver（KugouHelper youth_listen_song.js）
  const body = JSON.stringify({ mixsongid: mixsongid || LISTEN_MIXSONGID });
  params.signature = conceptSignature(params, body);
  return {
    origin: 'gateway',
    url: GATEWAY_ORIGIN + '/youth/v2/report/listen_song?' + encodeQuery(params),
    method: 'POST',
    headers: {
      ...protocolHeaders(params),
      'User-Agent': 'Android13-1070-10566-201-0-ReportPlaySongToServerProtocol-wifi',
      'Content-Type': 'application/json; charset=utf-8',
    },
    body,
    responseType: 'json',
  };
}

/** 构造广告领取请求：POST /youth/v1/ad/play_report */
export function buildAdClaimRequest(auth: ConceptAuth, nowMs?: number): ConceptRequest {
  const params = baseParams(auth);
  const end = nowMs === undefined ? Date.now() : nowMs;
  const body = JSON.stringify({
    ad_id: AD_ID,
    play_end: end,
    play_start: end - AD_PLAY_WINDOW_MS,
  });
  params.signature = conceptSignature(params, body);
  return {
    origin: 'gateway',
    url: GATEWAY_ORIGIN + '/youth/v1/ad/play_report?' + encodeQuery(params),
    method: 'POST',
    headers: {
      ...protocolHeaders(params),
      'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
      'Content-Type': 'application/json; charset=utf-8',
    },
    body,
    responseType: 'json',
  };
}

/** 构造 VIP 明细查询：GET kugouvip.kugou.com/v1/get_union_vip?busi_type=concept */
export function buildVipDetailRequest(auth: ConceptAuth): ConceptRequest {
  const params = baseParams(auth);
  params.busi_type = 'concept';
  params.signature = conceptSignature(params);
  return {
    origin: 'vip',
    url: VIP_ORIGIN + '/v1/get_union_vip?' + encodeQuery(params),
    method: 'GET',
    headers: {
      ...protocolHeaders(params),
      'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
    },
    responseType: 'json',
  };
}

/** 本地自然日（YYYY-MM-DD），单日 VIP 领取的 receive_day 参数 */
export function todayDayString(nowMs?: number): string {
  const date = new Date(nowMs === undefined ? Date.now() : nowMs);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return (
    String(date.getFullYear()) +
    '-' +
    (month < 10 ? '0' + month : String(month)) +
    '-' +
    (day < 10 ? '0' + day : String(day))
  );
}

/**
 * 构造单日概念 VIP 领取请求：POST /youth/v1/recharge/receive_vip_listen_song
 * （KugouHelper youth_day_vip.js 为 post；131001 = 今日已领）
 */
export function buildDayVipClaimRequest(auth: ConceptAuth, nowMs?: number): ConceptRequest {
  const params = baseParams(auth);
  params.source_id = 90139;
  params.receive_day = todayDayString(nowMs);
  params.signature = conceptSignature(params);
  return {
    origin: 'gateway',
    url: GATEWAY_ORIGIN + '/youth/v1/recharge/receive_vip_listen_song?' + encodeQuery(params),
    method: 'POST',
    headers: {
      ...protocolHeaders(params),
      'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    responseType: 'json',
  };
}

/**
 * 构造 VIP 升级请求：POST /youth/v1/listen_song/upgrade_vip_reward
 * （畅听 VIP → 概念 VIP；297000/51002 = 无需升级，均属正常终态）
 */
export function buildVipUpgradeRequest(auth: ConceptAuth): ConceptRequest {
  const params = baseParams(auth);
  params.kugouid = Number(auth.userid) || 0;
  params.ad_type = 1;
  params.signature = conceptSignature(params);
  return {
    origin: 'gateway',
    url: GATEWAY_ORIGIN + '/youth/v1/listen_song/upgrade_vip_reward?' + encodeQuery(params),
    method: 'POST',
    headers: {
      ...protocolHeaders(params),
      'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
    },
    responseType: 'json',
  };
}

// ==================== 响应解析 ====================

/** 统一取出业务响应体：网关有时用非 2xx 包业务码，data 可能已是对象或字符串 */
function bodyOf(response: HttpResponse): Record<string, unknown> {
  const data = response.data as unknown;
  if (!data || typeof data !== 'object') {
    if (typeof data === 'string' && data.length) {
      try {
        return JSON.parse(data) as Record<string, unknown>;
      } catch {
        return {};
      }
    }
    return {};
  }
  if (Array.isArray(data)) return {};
  return data as Record<string, unknown>;
}

function errorCodeOf(body: Record<string, unknown>): number {
  const raw = body.error_code !== undefined ? body.error_code : body.errcode;
  const code = Number(raw);
  return Number.isFinite(code) ? code : 0;
}

/**
 * 服务端错误文案（error_msg / msg / error）。
 * 20006 既是「签名错误」也是「参数缺失」的通用码，靠文案区分——排查线上问题时
 * 这段文案比裸码有用得多（例：`err signature` vs `err appid(srcappid) or ...`）。
 */
function errorTextOf(body: Record<string, unknown>): string {
  const text = body.error_msg || body.msg || body.error || '';
  return typeof text === 'string' ? text.trim() : '';
}

/** 拼「失败（码：文案）」，无文案时只显示码 */
function failureText(prefix: string, code: number, body: Record<string, unknown>): string {
  const detail = errorTextOf(body);
  if (!detail) return prefix + '（' + code + '）';
  return prefix + '（' + code + '：' + detail + '）';
}

function isSuccess(body: Record<string, unknown>): boolean {
  return Number(body.status) === 1;
}

/** 解析听歌领取响应：130012 = 今日已领（幂等，不算失败） */
export function parseListenClaimResponse(response: HttpResponse): ListenClaimResult {
  const body = bodyOf(response);
  if (isSuccess(body)) return { ok: true, already: false, message: '听歌领取成功' };
  const code = errorCodeOf(body);
  if (code === 130012) return { ok: true, already: true, message: '听歌领取今日已完成' };
  if (!response.ok && !code) {
    return {
      ok: false,
      already: false,
      message: '听歌领取失败（' + (response.error || '网络错误') + '）',
    };
  }
  return { ok: false, already: false, message: failureText('听歌领取失败', code, body) };
}

/** 解析广告领取响应：30002 = 今日次数用尽（正常终态） */
export function parseAdClaimResponse(response: HttpResponse): AdClaimResult {
  const body = bodyOf(response);
  if (isSuccess(body)) return { ok: true, exhausted: false, message: '广告领取成功' };
  const code = errorCodeOf(body);
  if (code === 30002) return { ok: true, exhausted: true, message: '今日广告领取次数已用完' };
  if (!response.ok && !code) {
    return {
      ok: false,
      exhausted: false,
      message: '广告领取失败（' + (response.error || '网络错误') + '）',
    };
  }
  return { ok: false, exhausted: false, message: failureText('广告领取失败', code, body) };
}

/** 解析单日 VIP 领取响应：131001 = 今日已领（幂等，不算失败） */
export function parseDayVipResponse(response: HttpResponse): DayVipResult {
  const body = bodyOf(response);
  if (isSuccess(body)) return { ok: true, already: false, message: '单日概念 VIP 领取成功' };
  const code = errorCodeOf(body);
  if (code === 131001) return { ok: true, already: true, message: '单日概念 VIP 今日已领取' };
  if (!response.ok && !code) {
    return {
      ok: false,
      already: false,
      message: '单日 VIP 领取失败（' + (response.error || '网络错误') + '）',
    };
  }
  return { ok: false, already: false, message: failureText('单日 VIP 领取失败', code, body) };
}

/** 解析 VIP 升级响应：297000 / 51002 及「已领取/无需/不能升级」文案都算正常终态 */
export function parseUpgradeResponse(response: HttpResponse): UpgradeResult {
  const body = bodyOf(response);
  if (isSuccess(body)) return { ok: true, noReward: false, message: '畅听 VIP 已升级为概念 VIP' };
  const code = errorCodeOf(body);
  const text = String(body.msg || body.error_msg || body.data || '');
  if (code === 297000 || code === 51002 || /已(经)?领取|无需|不能升级/.test(text)) {
    return { ok: true, noReward: true, message: text || '无需升级' };
  }
  if (!response.ok && !code) {
    return {
      ok: false,
      noReward: false,
      message: 'VIP 升级失败（' + (response.error || '网络错误') + '）',
    };
  }
  return { ok: false, noReward: false, message: failureText('VIP 升级失败', code, body) };
}

/**
 * 把到期时间解析成毫秒：兼容秒级/毫秒级时间戳与 'YYYY-MM-DD HH:mm:ss'。
 * 无法解析返回 null（参考 KugouHelper parseVipTime 同口径）。
 */
export function parseVipExpiryMs(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (!Number.isFinite(num) || num <= 0) return null;
    // 10 位按秒、13 位按毫秒
    return text.length <= 10 ? num * 1000 : num;
  }
  const parsed = Date.parse(text.replace(' ', 'T'));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 到期时间是否仍然有效（可解析且晚于 now）。
 * 参考 vipSummary 的 isActive：`is_vip=1` 只说明「开通过」，已过期的记录不能当作
 * 当前持有 —— 否则领取前的基准快照会取到陈旧到期日，gainDays 被虚高。
 */
export function isVipActive(value: unknown, nowMs: number): boolean {
  const ms = parseVipExpiryMs(value);
  return ms !== null && ms > nowMs;
}

/** 从 busi_vip 数组里取某产品类型的到期时间（is_vip=1 且未过期才算有效） */
function expiryOf(busiVip: unknown, productType: string, nowMs: number): string {
  if (!Array.isArray(busiVip)) return '';
  for (const item of busiVip) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (String(record.product_type || '') !== productType) continue;
    if (Number(record.is_vip) !== 1) continue;
    const end = record.vip_end_time;
    if (end === undefined || end === null) continue;
    if (!isVipActive(end, nowMs)) continue;
    return String(end);
  }
  return '';
}

/**
 * 解析 VIP 明细：概念/畅听看 busi_vip，豪华看顶层 vip_type=6，超级看 user_type bit16。
 * 判定规则对齐 KugouHelper vipSummary 与宿主 accountVip.ts：四类都要求「到期时间
 * 可解析且晚于 now」，已过期记录一律视为未开通（空串）。
 *
 * @param nowMs 判定「未过期」的基准时间，默认当前时间；测试可注入固定时钟
 */
export function parseVipDetailResponse(response: HttpResponse, nowMs?: number): VipSnapshot {
  const now = nowMs === undefined ? Date.now() : nowMs;
  const body = bodyOf(response);
  const data =
    body.data && typeof body.data === 'object' && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : body;
  const busiVip = data.busi_vip;
  const snapshot: VipSnapshot = {
    concept: expiryOf(busiVip, 'svip', now),
    tvip: expiryOf(busiVip, 'tvip', now),
    luxury: '',
    superVip: '',
  };
  // 豪华 VIP：顶层 vip_type=6，到期取 vip_end_time
  if (Number(data.vip_type) === 6 && isVipActive(data.vip_end_time, now)) {
    snapshot.luxury = String(data.vip_end_time);
  }
  // 超级 VIP：user_type 第 16 位置位，到期取 su_vip_end_time
  const userType = Number(data.user_type);
  if (
    Number.isFinite(userType) &&
    userType > 0 &&
    (userType & 16) !== 0 &&
    isVipActive(data.su_vip_end_time, now)
  ) {
    snapshot.superVip = String(data.su_vip_end_time);
  }
  return snapshot;
}

// ==================== 风控节奏 ====================

/**
 * 广告领取之间的等待时长（毫秒）。
 * KugouHelper enhanced 实测：成功间隔 25~35 秒随机；固定节奏容易形成可识别画像。
 * 额外叠加一次「偶发长停顿」，让节奏分布更接近真人。
 */
export function adClaimDelayMs(random: () => number = Math.random): number {
  const base = 25_000 + Math.floor(random() * 10_000); // 25~35s
  // 12% 概率追加 8~20 秒长停顿（模拟中途切走/走神）
  if (random() < 0.12) return base + 8_000 + Math.floor(random() * 12_000);
  return base;
}

/** 首次领取前的预热等待（毫秒）：避免「刚启动就立刻打领取接口」的机器特征 */
export function warmupDelayMs(random: () => number = Math.random): number {
  return 3_000 + Math.floor(random() * 4_000); // 3~7s
}

/** 供 entry 判断宿主 token 是否可用：token 与 userid 都必须存在 */
export function hasConceptAuth(auth: ConceptAuth | null): boolean {
  return !!auth && !!auth.token && !!auth.userid;
}

/**
 * 解析宿主的逻辑 Authorization 头（`token=…;userid=…;KUGOU_API_MID=…`）。
 * 与 auto-team-vip 的 parseAuthHeader 同口径；未登录时头里只有设备字段，返回 null。
 */
export function parseConceptAuthHeader(header: string): ConceptAuth | null {
  if (!header || header.indexOf('=') < 0) return null;
  const fields: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    fields[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  const token = fields.token || '';
  const userid = fields.userid || '';
  if (!token || !userid) return null;
  return {
    token,
    userid,
    dfid: fields.dfid || '',
    mid: fields.KUGOU_API_MID || fields.mid || '',
    uuid: fields.uuid || '',
    guid: fields.KUGOU_API_GUID || fields.guid || '',
  };
}

/** 从任意字符串安全转成概念版鉴权对象（宿主 authSnapshot 头解析结果可能缺字段） */
export function normalizeConceptAuth(input: Partial<ConceptAuth> | null): ConceptAuth | null {
  if (!input) return null;
  const token = String(input.token || '');
  const userid = String(input.userid || '');
  if (!token || !userid) return null;
  return {
    token,
    userid,
    dfid: String(input.dfid || ''),
    mid: String(input.mid || ''),
    uuid: String(input.uuid || ''),
    guid: String(input.guid || ''),
  };
}
