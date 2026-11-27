// 酷狗标准版（appid=1005 会话族）金币网关与扫码登录协议。
//
// 本插件使用**独立的**标准版会话，不复用宿主的登录态：宿主的 token 属概念版
// （appid=3116）会话族，签名 profile 与标准档互不通用（见 KugouHelper docs/helper_说明.md
// 的实测矩阵）。因此面板在未登录时提供酷狗扫码，插件自行持有标准版 token。
//
// 端点与签名口径全部对齐 KugouHelper（std/lib/_std_login.js、_std_coin.js）：
//   - 动作族（submit/signon/…）：秒级 clienttime + OIlwieks 盐 + from=client
//   - 页面读族（task/info、gift/excharge 等）：毫秒 clienttime + NVPh 盐 +
//     srcappid=2919&framework=hp&appver=1069&target_ver=2
//   - 签名 = md5(salt + 升序"k=v"拼接 + [POST 原始 JSON 体] + salt)

import {
  base64Encode,
  bytesToHex,
  decryptRegistrationBody,
  encryptRegistrationBody,
  md5Hex,
  midFromGuid,
  midFromToken,
  rsaPkcs1EncryptHex,
  SALT_STD,
  SALT_WEB,
  signature,
  utf8Bytes,
  utf8Decode,
} from './crypto.ts';

/** 标准档 appid（酷狗音乐标准版 Android） */
export const STD_APPID = '1005';
/** 登录/扫码域 clientver */
export const STD_CLIENTVER = '20489';
/** 金币网关 clientver（musicsymbol 模块） */
export const COIN_CLIENTVER = '20909';

const COIN_BASE = 'https://gateway.kugou.com';
const COIN_PREFIX = '/mstc/musicsymbol/v1';
const QR_BASE = 'https://login-user.kugou.com';
const REGISTER_BASE = 'https://userservice.kugou.com';

const UA_DEVICE = 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi';
const UA_HIPPY =
  'Android16-AndroidPhone-20909-130-0-HippyWebFragment#661004247/958959317/528178838/350369493/939954335-';
const UA_READ = UA_HIPPY + 'mobileCallProtocol-wifi';
const UA_SUBMIT = UA_HIPPY + 'MusicalNoteProtocol-wifi';

/** #2238 里程碑任务 ID */
export const VIP_TASK_ID = 2238;
/** 1 天豪华 VIP 天卡商品 ID */
export const VIP_GIFT_ID = 3518;
/** #2238 的 source 必须是 5（source=1 报「任务状态已更新」） */
export const VIP_TASK_SOURCE = '5';
/** submit 风控 ticket 盐（App d72.a.g 还原） */
const TICKET_SALT = 't6us8yan^mEtWj7P';

/** 页面读族端点：毫秒 clienttime + NVPh 盐 + srcappid 族参数 */
const H5_READ_PATHS = [
  '/system/infos',
  '/task/sign_state',
  '/system/extra_tasks',
  '/task/info',
  '/gift/excharge',
];
/** 动作写族 UA（MusicalNoteProtocol 尾缀） */
const SUBMIT_PATHS = ['/task/submit', '/task/signon', '/task/flip', '/lottery/exchange'];

/**
 * submit 的 user_label 设备能力位图（金币页 task/submit 抓包原样）。
 * 服务端只用于画像，但固定形态比空对象更接近真实客户端。
 */
const USER_LABEL: { [key: string]: number } = {
  val1: 0,
  val2: 1,
  val3: 0,
  val4: 0,
  val5: 0,
  val6: 131072,
  val7: 0,
  val8: 0,
  val9: 0,
  val10: 0,
  val11: 0,
  val12: 0,
  val13: 0,
  val14: 0,
  val15: 0,
  val16: 0,
  val17: 0,
  val18: 0,
  val19: 0,
  val20: 0,
  val21: 1795103972,
  val22: 0,
  val23: 1024,
  val24: 0,
  val25: 524482,
  val26: 1073741824,
  val27: 0,
  val28: 16,
  val29: 0,
  val30: 328,
  val31: 917504,
  val32: 128,
  val33: 44056576,
  val34: 19136524,
  val35: 8704,
  val36: 553648128,
  val37: 2232352,
  val38: 1024,
  val39: 196608,
  val40: 130,
  val41: 0,
  val42: 0,
  val43: 37748736,
  val44: 0,
  val45: 805441536,
  val46: 1024,
  val47: 0,
  val48: 536870912,
  val49: 393216,
};

/** 设备身份：guid 为 32 位十六进制，mid = md5(guid) 的十进制，dfid 由 register_dev 下发 */
export interface StdDevice {
  guid: string;
  mid: string;
  dfid: string;
  uuid: string;
}

/** 标准版会话凭据（仅驻插件私有存储） */
export interface StdAccount {
  token: string;
  userid: string;
  nickname: string;
  avatar: string;
}

export interface HttpRequest {
  url: string;
  method: string;
  headers: { [key: string]: string };
  body?: string;
  responseType: 'json' | 'arrayBuffer';
}

export interface HttpResponse {
  ok: boolean;
  status: number;
  data: unknown;
  error?: string;
}

// ==================== 通用工具 ====================

function asRecord(value: unknown): { [key: string]: unknown } {
  return value && typeof value === 'object' ? (value as { [key: string]: unknown }) : {};
}

function pick(obj: unknown, keys: string[], fallback: unknown): unknown {
  const record = asRecord(obj);
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}

function asString(value: unknown, fallback = ''): string {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function asNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function encodeQuery(params: { [key: string]: string | number }): string {
  const parts: string[] = [];
  for (const key of Object.keys(params)) {
    parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(params[key])));
  }
  return parts.join('&');
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** 秒级 clienttime ±3s 抖动（动作族口径） */
export function jitterSeconds(): number {
  return nowSeconds() + Math.floor(Math.random() * 7) - 3;
}

/** 随机 32 位十六进制设备 GUID */
export function generateGuid(): string {
  const alphabet = '0123456789abcdef';
  let guid = '';
  for (let i = 0; i < 32; i += 1) guid += alphabet.charAt(Math.floor(Math.random() * 16));
  return guid;
}

/** 6 位小写字母数字 seed（register_dev 的 AES 密钥派生用） */
export function generateSeed(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  let seed = '';
  for (let i = 0; i < 6; i += 1) seed += alphabet.charAt(Math.floor(Math.random() * 36));
  return seed;
}

/** submit 风控 ticket = md5(userid + taskid + clienttime秒 + 盐) */
export function makeTicket(userid: string, taskid: number, sec: number): string {
  return md5Hex(`${userid}${taskid}${sec}${TICKET_SALT}`);
}

// ==================== 设备注册（register_dev） ====================

/** 设备画像（字段顺序与官方客户端一致，参与 AES 加密前的 JSON 序列化） */
function deviceProfile(guid: string): { [key: string]: unknown } {
  return {
    availableRamSize: 4983533568,
    availableRomSize: 48114719,
    availableSDSize: 48114717,
    basebandVer: '',
    batteryLevel: 100,
    batteryStatus: 3,
    brand: 'Redmi',
    buildSerial: 'unknown',
    device: 'marble',
    imei: guid,
    imsi: '',
    manufacturer: 'Xiaomi',
    uuid: guid,
    accelerometer: false,
    accelerometerValue: '',
    gravity: false,
    gravityValue: '',
    gyroscope: false,
    gyroscopeValue: '',
    light: false,
    lightValue: '',
    magnetic: false,
    magneticValue: '',
    orientation: false,
    orientationValue: '',
    pressure: false,
    pressureValue: '',
    step_counter: false,
    step_counterValue: '',
    temperature: false,
    temperatureValue: '',
  };
}

/**
 * 构造 DeviceOnly 匿名设备注册请求（uid=0 / token 为空）。
 * 每次扫码流程现场注册一个新 dfid：KugouHelper 实测「刚注册即使用」的 dfid 走真设备待遇，
 * 扫码交出账号当前活会话族；复用旧 dfid 或不带 dfid 会交出约两月过期的网页族记录（20018）。
 */
export function buildRegisterDeviceRequest(device: StdDevice, seed: string): HttpRequest {
  const profile = JSON.stringify(deviceProfile(device.guid));
  const envelope = encryptRegistrationBody(seed, profile);
  const bodyText = base64Encode(envelope.body);
  const portrait = rsaPkcs1EncryptHex(utf8Bytes(JSON.stringify({ aes: seed, uid: 0, token: '' })));
  const params: { [key: string]: string | number } = {
    dfid: '-',
    mid: device.mid,
    uuid: '-',
    appid: STD_APPID,
    clientver: STD_CLIENTVER,
    clienttime: nowSeconds(),
    part: 1,
    platid: 1,
    p: portrait,
  };
  params.signature = signature(params, SALT_STD, bodyText);
  return {
    url: REGISTER_BASE + '/risk/v3/r_register_dev?' + encodeQuery(params),
    method: 'POST',
    headers: {
      'User-Agent': UA_DEVICE,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json, text/plain, */*',
      'kg-rc': '1',
      'kg-thash': '5d816a0',
      'kg-rec': '1',
      'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
      dfid: '-',
      mid: device.mid,
      clienttime: String(params.clienttime),
    },
    body: bodyText,
    responseType: 'arrayBuffer',
  };
}

function bytesFromResponse(data: unknown): number[] {
  if (data instanceof ArrayBuffer) {
    const view = new Uint8Array(data);
    const out: number[] = [];
    for (let i = 0; i < view.length; i += 1) out.push(view[i]);
    return out;
  }
  if (Array.isArray(data)) {
    const out: number[] = [];
    for (const item of data) out.push(Number(item) & 0xff);
    return out;
  }
  if (typeof data === 'string') return utf8Bytes(data);
  return [];
}

/**
 * 解析 register_dev 响应：成功体是 AES 加密的二进制，失败体是明文 JSON。
 * @returns 下发的 dfid；失败返回空串并带上错误说明
 */
export function parseRegisterDeviceResponse(
  seed: string,
  response: HttpResponse,
): { dfid: string; message: string } {
  const bytes = bytesFromResponse(response.data);
  if (bytes.length === 0) return { dfid: '', message: response.error || '设备注册无响应' };
  let text = '';
  try {
    text = decryptRegistrationBody(seed, bytes);
  } catch {
    // 失败响应为明文 JSON：按 UTF-8 直读
    text = utf8Decode(bytes);
  }
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    return { dfid: '', message: '设备注册响应无法解析' };
  }
  const record = asRecord(body);
  const dfidValue = asString(pick(asRecord(record.data), ['dfid'], ''), '');
  if (asNumber(record.status, 0) === 1 && dfidValue && dfidValue !== '-') {
    return { dfid: dfidValue, message: '' };
  }
  const code = asNumber(pick(record, ['error_code', 'errcode'], 0), 0);
  const error = asString(pick(record, ['error', 'msg'], ''), '');
  return {
    dfid: '',
    message: '设备注册失败' + (code ? '（' + code + '）' : '') + (error ? '：' + error : ''),
  };
}

// ==================== 扫码登录 ====================

/**
 * 构造扫码取 key 请求：appid=1001 出码，qrcode_txt 绑定 appid=1005，
 * 于是手机确认后签发的是标准版（1005）会话族 token。
 */
export function buildQrCreateRequest(device: StdDevice): HttpRequest {
  const params: { [key: string]: string | number } = {
    dfid: device.dfid || '-',
    mid: device.mid,
    uuid: '-',
    appid: '1001',
    clientver: STD_CLIENTVER,
    clienttime: nowSeconds(),
    type: 1,
    plat: 4,
    qrcode_txt: 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=' + STD_APPID + '&',
    srcappid: '2919',
  };
  params.signature = signature(params, SALT_WEB);
  return {
    url: QR_BASE + '/v2/qrcode?' + encodeQuery(params),
    method: 'GET',
    headers: {
      'User-Agent': UA_DEVICE,
      dfid: String(params.dfid),
      mid: device.mid,
      clienttime: String(params.clienttime),
    },
    responseType: 'json',
  };
}

export interface QrCreateResult {
  key: string;
  image: string;
  url: string;
  message: string;
}

export function parseQrCreateResponse(response: HttpResponse): QrCreateResult {
  const body = asRecord(response.data);
  const data = asRecord(body.data);
  const key = asString(pick(data, ['qrcode', 'qrcode_key'], ''), '');
  const image = asString(pick(data, ['qrcode_img'], ''), '');
  if (asNumber(body.status, 0) === 1 && key) {
    return {
      key,
      image,
      url:
        'https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=' +
        key +
        '&appid=' +
        STD_APPID,
      message: '',
    };
  }
  const code = asNumber(pick(body, ['error_code', 'errcode'], 0), 0);
  return {
    key: '',
    image: '',
    url: '',
    message:
      (response.error ? '二维码创建失败：' + response.error : '二维码创建失败') +
      (code ? '（' + code + '）' : ''),
  };
}

/** 构造扫码状态轮询请求：必须带与 key 同一流程的 dfid */
export function buildQrCheckRequest(device: StdDevice, key: string): HttpRequest {
  const params: { [key: string]: string | number } = {
    dfid: device.dfid || '-',
    mid: device.mid,
    uuid: '-',
    appid: STD_APPID,
    clientver: STD_CLIENTVER,
    clienttime: nowSeconds(),
    plat: 4,
    srcappid: '2919',
    qrcode: key,
    dev: '-',
  };
  params.signature = signature(params, SALT_WEB);
  return {
    url: QR_BASE + '/v2/get_userinfo_qrcode?' + encodeQuery(params),
    method: 'GET',
    headers: {
      'User-Agent': UA_DEVICE,
      dfid: String(params.dfid),
      mid: device.mid,
      clienttime: String(params.clienttime),
    },
    responseType: 'json',
  };
}

export interface QrCheckResult {
  /** 0=过期 1=等待扫码 2=已扫码待确认 4=授权成功 */
  status: number;
  token: string;
  userid: string;
  nickname: string;
  avatar: string;
  message: string;
}

export function parseQrCheckResponse(response: HttpResponse): QrCheckResult {
  const body = asRecord(response.data);
  const data = asRecord(body.data);
  const status = asNumber(pick(data, ['status'], NaN), NaN);
  if (!Number.isFinite(status)) {
    const code = asNumber(pick(body, ['error_code', 'errcode'], 0), 0);
    return {
      status: -1,
      token: '',
      userid: '',
      nickname: '',
      avatar: '',
      message:
        (response.error ? '扫码状态查询失败：' + response.error : '扫码状态查询失败') +
        (code ? '（' + code + '）' : ''),
    };
  }
  const token = asString(pick(data, ['token'], ''), '');
  const userid = asString(pick(data, ['userid'], ''), '');
  if (status === 4 && (!token || !userid || userid === '0')) {
    return {
      status: -1,
      token: '',
      userid: '',
      nickname: '',
      avatar: '',
      message: '登录响应缺少有效凭证',
    };
  }
  return {
    status,
    token,
    userid,
    nickname: asString(pick(data, ['nickname'], ''), ''),
    avatar: asString(pick(data, ['pic', 'avatar'], ''), ''),
    message: '',
  };
}

// ==================== 金币网关 ====================

export interface CoinRequestInput {
  account: StdAccount;
  device: StdDevice;
  path: string;
  params?: { [key: string]: string | number };
  body?: { [key: string]: unknown };
  method?: string;
}

export function buildCoinRequest(input: CoinRequestInput): HttpRequest {
  const isH5Read = H5_READ_PATHS.indexOf(input.path) >= 0;
  const hasBody = input.body !== undefined && input.body !== null;
  const params: { [key: string]: string | number } = {
    dfid: input.device.dfid || '-',
    mid: input.device.mid || midFromToken(input.account.token),
    uuid: isH5Read && input.device.uuid ? input.device.uuid : '-',
    appid: STD_APPID,
    clientver: COIN_CLIENTVER,
    // 页面读族毫秒（含 ±2.5s 抖动），动作族秒级 ±3s
    clienttime: isH5Read
      ? String(Date.now() + Math.floor(Math.random() * 5001) - 2500)
      : String(jitterSeconds()),
    userid: String(input.account.userid || ''),
    token: input.account.token || '',
  };
  if (!isH5Read) params.from = 'client';
  if (input.path === '/user/info') params.h5 = '1';
  if (input.path === '/task/submit') {
    params.vip_user_type = '0';
    params.support_more_count = '1';
  }
  if (isH5Read) {
    params.srcappid = '2919';
    params.framework = 'hp';
    params.appver = '1069';
    params.target_ver = '2';
  }
  const extra = input.params || {};
  for (const key of Object.keys(extra)) params[key] = extra[key];
  const body = hasBody ? JSON.stringify(input.body) : '';
  params.signature = signature(params, isH5Read ? SALT_WEB : SALT_STD, body);
  const headers: { [key: string]: string } = {
    'User-Agent': SUBMIT_PATHS.indexOf(input.path) >= 0 ? UA_SUBMIT : UA_READ,
    'kg-rc': '1',
  };
  if (body) headers['Content-Type'] = 'application/json; charset=utf-8';
  const request: HttpRequest = {
    url: COIN_BASE + COIN_PREFIX + input.path + '?' + encodeQuery(params),
    method: input.method || (hasBody ? 'POST' : 'GET'),
    headers,
    responseType: 'json',
  };
  if (body) request.body = body;
  return request;
}

/** 构造 #2238 单档里程碑提交（ticket 与 URL clienttime 必须同值且为秒级） */
export function buildVipSubmitRequest(
  account: StdAccount,
  device: StdDevice,
  showCoins: number,
  sec: number,
): HttpRequest {
  return buildCoinRequest({
    account,
    device,
    path: '/task/submit',
    params: { source: VIP_TASK_SOURCE, clienttime: String(sec) },
    body: {
      taskid: VIP_TASK_ID,
      show_coins: Math.floor(showCoins) || 0,
      show_miles: 0,
      user_label: USER_LABEL,
      is_vip: 0,
      extra: {},
      framework: 'hp',
      appver: 1069,
      ticket: makeTicket(account.userid, VIP_TASK_ID, sec),
    },
  });
}

/** 构造天卡兑换请求（H5 读族形态：source=71 / appver=1070 / 毫秒 clienttime） */
export function buildGiftExchangeRequest(
  account: StdAccount,
  device: StdDevice,
  coins: number,
  giftId: number = VIP_GIFT_ID,
): HttpRequest {
  return buildCoinRequest({
    account,
    device,
    path: '/gift/excharge',
    params: { source: '71', appver: '1070' },
    body: { gift_id: giftId, coins: Math.floor(coins) || 0, ad_claim: 1, taskid: VIP_TASK_ID },
  });
}

export function buildTaskInfoRequest(account: StdAccount, device: StdDevice): HttpRequest {
  return buildCoinRequest({
    account,
    device,
    path: '/task/info',
    params: { taskid: String(VIP_TASK_ID), source: VIP_TASK_SOURCE },
  });
}

/** 礼品详情：giftId 取 /task/info 下发的商品 ID，避免服务端换商品后查错对象 */
export function buildGiftDetailRequest(
  account: StdAccount,
  device: StdDevice,
  giftId: number = VIP_GIFT_ID,
): HttpRequest {
  return buildCoinRequest({
    account,
    device,
    path: '/gift/detail',
    params: { gift_id: String(giftId) },
  });
}

// ==================== 响应解析 ====================

export interface CoinEnvelope {
  ok: boolean;
  status: number;
  errcode: number;
  error: string;
  data: { [key: string]: unknown };
}

/** 统一拆信封：HTTP 失败、status!==1、errcode 都归一为 ok=false */
export function parseCoinEnvelope(response: HttpResponse): CoinEnvelope {
  const body = asRecord(response.data);
  const status = asNumber(pick(body, ['status'], 0), 0);
  const errcode = asNumber(pick(body, ['errcode', 'error_code'], 0), 0);
  const error = asString(pick(body, ['error', 'msg', 'message'], ''), '');
  return {
    ok: Boolean(response.ok) && status === 1,
    status,
    errcode,
    error: error || (response.error ? String(response.error) : ''),
    data: asRecord(body.data),
  };
}

export interface VipTaskState {
  /** 是否有资格（未投放返回 errcode 11005） */
  eligible: boolean;
  /** 未投放/查询失败时的说明 */
  message: string;
  done: number;
  max: number;
  /** 单档标价（awards[i].coins，缺省 1000） */
  unitCoins: number;
  /** 天卡商品 ID（第 5 档 extra_gift.gift_id，缺省 3518） */
  giftId: number;
  /** 0=未达档 1=待领取 2=已领取 */
  exchangeStatus: number;
  orderNo: string;
}

/**
 * 解析 /task/info 的 #2238 状态。
 * 注意：不能把「未投放」与「查询失败」混为一谈——前者不该重试，后者值得重试。
 */
export function parseVipTaskInfo(envelope: CoinEnvelope): VipTaskState {
  const empty: VipTaskState = {
    eligible: false,
    message: '',
    done: 0,
    max: 5,
    unitCoins: 1000,
    giftId: VIP_GIFT_ID,
    exchangeStatus: 0,
    orderNo: '',
  };
  if (!envelope.ok) {
    const code = envelope.errcode;
    empty.message =
      code === 11005
        ? '该账号暂无领取资格'
        : code === 11002
          ? '标准版登录态已失效，请重新扫码登录'
          : '状态查询失败' +
            (code ? '（' + code + '）' : '') +
            (envelope.error ? '：' + envelope.error : '');
    return empty;
  }
  const state = asRecord(envelope.data.state);
  const profile = asRecord(envelope.data.profile);
  const done = Math.floor(asNumber(pick(state, ['done_count'], 0), 0));
  // 上限优先读 state（参考 _std_coin.js: `st.max_done_count ?? prof.max_done_count`）：
  // 真实响应两侧都是 5，但只认 profile 会在服务端只回 state 时回落到默认值，
  // 导致第 5 档 extra_gift（giftId/exchangeStatus）取错位置。
  const max =
    Math.floor(
      asNumber(pick(state, ['max_done_count'], pick(profile, ['max_done_count'], 5)), 5),
    ) || 5;
  const awards = Array.isArray(state.awards) ? state.awards : [];
  const unitCoins =
    Math.floor(asNumber(pick(awards[0], ['coins'], 1000), 1000)) > 0
      ? Math.floor(asNumber(pick(awards[0], ['coins'], 1000), 1000))
      : 1000;
  const lastAward = asRecord(awards[max - 1]);
  const gift = asRecord(lastAward.extra_gift);
  const giftId = Math.floor(asNumber(pick(gift, ['gift_id'], VIP_GIFT_ID), VIP_GIFT_ID));
  const exchangeStatus = Math.floor(asNumber(pick(gift, ['exchange_status'], 0), 0));
  const orderNo = asString(pick(gift, ['exchange_order_no'], ''), '');
  if (!done && awards.length === 0 && Object.keys(state).length === 0) {
    return { ...empty, message: '该账号暂无领取资格' };
  }
  return {
    eligible: true,
    message: '',
    done,
    max,
    unitCoins,
    giftId,
    exchangeStatus,
    orderNo,
  };
}

export interface VipGiftDetail {
  ok: boolean;
  canExchange: boolean;
  /** 兑换实际扣款额（务必用服务端返回值，商品可能调价） */
  coins: number;
  name: string;
  weekExceeded: boolean;
  dayLimitHit: boolean;
  userLimitHit: boolean;
  intervalExceeded: boolean;
  message: string;
}

export function parseVipGiftDetail(envelope: CoinEnvelope): VipGiftDetail {
  if (!envelope.ok) {
    return {
      ok: false,
      canExchange: false,
      coins: 0,
      name: '',
      weekExceeded: false,
      dayLimitHit: false,
      userLimitHit: false,
      intervalExceeded: false,
      message:
        '礼品详情查询失败' +
        (envelope.errcode ? '（' + envelope.errcode + '）' : '') +
        (envelope.error ? '：' + envelope.error : ''),
    };
  }
  const data = envelope.data;
  return {
    ok: true,
    canExchange: data.can_excharge !== false,
    coins: Math.floor(asNumber(pick(data, ['coins'], 0), 0)),
    name: asString(pick(data, ['name'], ''), ''),
    weekExceeded: data.week_limit_exceeded === true,
    dayLimitHit: data.day_user_limit_hit === true,
    userLimitHit: data.user_limit_hit === true,
    intervalExceeded: data.exchange_interval_exceeded === true,
    message: '',
  };
}

/** can_excharge=false 的原因文案（与 KugouHelper claimVipGift 同口径） */
export function describeGiftBlock(detail: VipGiftDetail): string {
  if (detail.dayLimitHit) return '今日已达兑换上限';
  if (detail.weekExceeded) return '本周已兑换过（每周一刷新）';
  if (detail.userLimitHit) return '已达账号兑换上限';
  if (detail.intervalExceeded) return '未到兑换间隔';
  return '不满足兑换条件';
}

export interface ExchangeResult {
  ok: boolean;
  orderNo: string;
  message: string;
  /** 本周已兑换过（服务端去重，余额零变动） */
  alreadyClaimed: boolean;
}

export function parseExchangeResponse(envelope: CoinEnvelope): ExchangeResult {
  if (envelope.ok) {
    const orderNo = asString(pick(envelope.data, ['order_no'], ''), '');
    return { ok: true, orderNo, message: '', alreadyClaimed: false };
  }
  // 61016 兑换个数限制：服务端在扣款前拦下，余额零变动，属正常终态
  if (envelope.errcode === 61016) {
    return {
      ok: false,
      orderNo: '',
      message: '今天的豪华VIP已经领取过了，不要重复领取',
      alreadyClaimed: true,
    };
  }
  return {
    ok: false,
    orderNo: '',
    message:
      '兑换失败' +
      (envelope.errcode ? '（' + envelope.errcode + '）' : '') +
      (envelope.error ? '：' + envelope.error : ''),
    alreadyClaimed: false,
  };
}

/** 解析里程碑提交响应里的到账金币 */
export function parseSubmitAward(envelope: CoinEnvelope): number {
  if (!envelope.ok) return 0;
  return Math.floor(asNumber(pick(asRecord(envelope.data.awards), ['coins'], 0), 0));
}

/** 凭据是否可用：token 与 userid 同时存在才算登录 */
export function hasCredentials(account: StdAccount | null): boolean {
  return Boolean(account && account.token && account.userid && account.userid !== '0');
}

/** 由 guid 构造完整设备身份（dfid 需注册后填入） */
export function deviceFromGuid(guid: string, dfid: string): StdDevice {
  return { guid, mid: midFromGuid(guid), dfid, uuid: guid };
}
