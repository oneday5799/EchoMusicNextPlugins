import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  base64Decode,
  base64Encode,
  bytesToHex,
  decryptRegistrationBody,
  encryptRegistrationBody,
  hexToDecimal,
  md5Hex,
  midFromGuid,
  midFromToken,
  rsaPkcs1EncryptHex,
  SALT_STD,
  SALT_WEB,
  signature,
  sortedParamString,
  utf8Bytes,
  utf8Decode,
} from '../plugins/std-vip-gift/src/crypto.ts';
import {
  buildCoinRequest,
  buildGiftDetailRequest,
  buildGiftExchangeRequest,
  buildQrCheckRequest,
  buildQrCreateRequest,
  buildRegisterDeviceRequest,
  buildTaskInfoRequest,
  buildVipSubmitRequest,
  COIN_CLIENTVER,
  describeGiftBlock,
  deviceFromGuid,
  generateGuid,
  generateSeed,
  hasCredentials,
  makeTicket,
  parseCoinEnvelope,
  parseExchangeResponse,
  parseQrCheckResponse,
  parseQrCreateResponse,
  parseRegisterDeviceResponse,
  parseSubmitAward,
  parseVipGiftDetail,
  parseVipTaskInfo,
  STD_APPID,
  VIP_GIFT_ID,
  VIP_TASK_ID,
} from '../plugins/std-vip-gift/src/kugou.ts';
import {
  createRunner,
  INSTANT_PACING,
  PHASE_LABEL,
  parseRunResult,
} from '../plugins/std-vip-gift/src/runner.ts';
import {
  adClaimDelayMs,
  buildAdClaimRequest,
  buildDayVipClaimRequest,
  buildListenClaimRequest,
  buildVipDetailRequest,
  buildVipUpgradeRequest,
  conceptSignature,
  CONCEPT_AD_MAX,
  CONCEPT_TOTAL_STEPS,
  hasConceptAuth,
  isVipActive,
  normalizeConceptAuth,
  parseAdClaimResponse,
  parseConceptAuthHeader,
  parseDayVipResponse,
  parseListenClaimResponse,
  parseUpgradeResponse,
  parseVipDetailResponse,
  parseVipExpiryMs,
  todayDayString,
  warmupDelayMs,
} from '../plugins/std-vip-gift/src/concept.ts';
import {
  CONCEPT_PHASE_LABEL,
  createConceptRunner,
  INSTANT_CONCEPT_PACING,
} from '../plugins/std-vip-gift/src/concept-runner.ts';
import {
  createLoginSession,
  QR_POLL_INTERVAL_MS,
  QR_TTL_MS,
} from '../plugins/std-vip-gift/src/login.ts';
import {
  AUTO_RETRY_GAP_MS,
  claimedToday,
  emptyDailyClaim,
  localDayCode,
  markAttempt,
  markClaimed,
  msUntilNextLocalMidnight,
  parseDailyClaim,
  shouldAutoClaim,
} from '../plugins/std-vip-gift/src/daily.ts';

const STD_MODULUS = BigInt(
  '0x' +
    'c8006ed03842d2628209bd314984ca5ed6cfe06e30c95f9d4704d9c49791d7a935ba950ecb0bc8ebf5f5994f0bac927a7eb151b3c1de343303fa539c83136eccfd7d7e511e2dbce18eaa9f784c9b50d443e75865979e0a5e216e46c684066a8d6b998580bbaa22d73f5790286bb14742e83244e44db6d707ffe162c5c7002d45',
);

// ==================== 密码学原语 ====================

test('md5 matches node crypto across padding boundaries and utf8', () => {
  const samples = [
    '',
    'abc',
    'x'.repeat(55),
    'x'.repeat(56),
    'x'.repeat(64),
    'x'.repeat(5000),
    '签名测试NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt',
    '😀 emoji 与中文',
  ];
  for (const sample of samples) {
    assert.equal(md5Hex(sample), crypto.createHash('md5').update(sample, 'utf8').digest('hex'));
  }
});

test('AES-128-CBC encrypt/decrypt round-trips and matches node crypto', () => {
  for (const length of [0, 1, 15, 16, 17, 32, 100]) {
    const key = Array.from({ length: 16 }, (_, i) => (i * 7) & 0xff);
    const iv = Array.from({ length: 16 }, (_, i) => (i * 11) & 0xff);
    const plain = Array.from({ length }, (_, i) => (i * 13 + 5) & 0xff);
    const ours = aesCbcEncrypt(key, iv, plain);
    const nodeCipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
    const nodeEnc = Buffer.concat([nodeCipher.update(Buffer.from(plain)), nodeCipher.final()]);
    assert.equal(
      Buffer.from(ours).toString('hex'),
      nodeEnc.toString('hex'),
      `encrypt len ${length}`,
    );
    assert.deepEqual(aesCbcDecrypt(key, iv, ours), plain, `decrypt len ${length}`);
  }
});

test('AES decrypt rejects malformed ciphertext lengths', () => {
  const key = new Array(16).fill(1);
  const iv = new Array(16).fill(2);
  assert.throws(() => aesCbcDecrypt(key, iv, []), /AES 密文长度无效/);
  assert.throws(() => aesCbcDecrypt(key, iv, [1, 2, 3]), /AES 密文长度无效/);
});

test('base64 encode/decode matches Buffer and round-trips', () => {
  for (const length of [0, 1, 2, 3, 4, 5, 100]) {
    const bytes = Array.from({ length }, (_, i) => (i * 37 + 11) & 0xff);
    const encoded = base64Encode(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString('base64'));
    assert.deepEqual(base64Decode(encoded), bytes);
  }
});

test('base64 decode tolerates data URL prefix and padding variants', () => {
  const bytes = utf8Bytes('hello 世界');
  const encoded = base64Encode(bytes);
  assert.deepEqual(base64Decode('data:image/png;base64,' + encoded), bytes);
});

test('utf8 encode/decode round-trips surrogate pairs', () => {
  const text = 'a😀中\u0000z';
  assert.equal(utf8Decode(utf8Bytes(text)), text);
  assert.deepEqual(utf8Bytes('A'), [65]);
});

test('hex to decimal conversion handles leading zeros and long values', () => {
  assert.equal(hexToDecimal('ff'), '255');
  assert.equal(hexToDecimal('0f'), '15');
  assert.equal(hexToDecimal('00'), '0');
  const hex = crypto.createHash('md5').update('guid').digest('hex');
  assert.equal(hexToDecimal(hex), BigInt('0x' + hex).toString());
});

test('mid derivation matches the decimal form of md5', () => {
  const guid = '550e8400e29b41d4a716446655440000';
  const expected = BigInt('0x' + crypto.createHash('md5').update(guid).digest('hex')).toString();
  assert.equal(midFromGuid(guid), expected);
  const tokenMid = BigInt(
    '0x' +
      crypto
        .createHash('md5')
        .update('kg-mid:' + 'TOKEN')
        .digest('hex'),
  ).toString();
  assert.equal(midFromToken('TOKEN'), tokenMid);
});

test('RSA PKCS#1 v1.5 output is a well-formed block below the modulus', () => {
  const plain = utf8Bytes(JSON.stringify({ aes: 'abc123', uid: 0, token: '' }));
  const hex = rsaPkcs1EncryptHex(plain);
  assert.equal(hex.length, 256);
  assert.match(hex, /^[0-9a-f]{256}$/);
  assert.ok(BigInt('0x' + hex) < STD_MODULUS, 'ciphertext must be smaller than the modulus');
  // 同一明文两次加密必须不同（随机填充），且每次都可用私钥还原出同一明文
  assert.notEqual(rsaPkcs1EncryptHex(plain), hex);
});

test('RSA rejects plaintext longer than the block allows', () => {
  assert.throws(() => rsaPkcs1EncryptHex(new Array(118).fill(0x41)), /RSA 明文过长/);
});

test('registration envelope round-trips with md5-derived key and iv', () => {
  const seed = 'a1b2c3';
  const json = JSON.stringify({ brand: 'Redmi', imei: 'x' });
  const envelope = encryptRegistrationBody(seed, json);
  const hash = md5Hex(seed);
  assert.deepEqual(envelope.key, utf8Bytes(hash.substring(0, 16)));
  assert.deepEqual(envelope.iv, utf8Bytes(hash.substring(16, 32)));
  assert.equal(decryptRegistrationBody(seed, envelope.body), json);
});

test('signature is md5(salt + sorted params + body + salt)', () => {
  const params = { b: '2', a: '1', c: 3 };
  assert.equal(sortedParamString(params), 'a=1b=2c=3');
  const expected = crypto
    .createHash('md5')
    .update(SALT_STD + 'a=1b=2c=3' + '' + SALT_STD)
    .digest('hex');
  assert.equal(signature(params, SALT_STD), expected);
  const withBody = crypto
    .createHash('md5')
    .update(SALT_WEB + 'a=1b=2c=3' + '{"x":1}' + SALT_WEB)
    .digest('hex');
  assert.equal(signature(params, SALT_WEB, '{"x":1}'), withBody);
});

// ==================== 请求构造 ====================

function queryOf(url) {
  return new URL(url).searchParams;
}

test('device identity derives mid from guid and keeps uuid aligned', () => {
  const guid = generateGuid();
  assert.match(guid, /^[0-9a-f]{32}$/);
  const device = deviceFromGuid(guid, 'DFID');
  assert.equal(device.guid, guid);
  assert.equal(device.uuid, guid);
  assert.equal(device.mid, midFromGuid(guid));
  assert.equal(device.dfid, 'DFID');
  const seed = generateSeed();
  assert.match(seed, /^[0-9a-z]{6}$/);
});

test('register_dev request signs the base64 body and posts it raw', () => {
  const device = deviceFromGuid(generateGuid(), '');
  const request = buildRegisterDeviceRequest(device, 'abc123');
  assert.equal(request.method, 'POST');
  assert.ok(request.url.startsWith('https://userservice.kugou.com/risk/v3/r_register_dev?'));
  assert.equal(request.responseType, 'arrayBuffer');
  assert.ok(request.body, 'body must be present');
  const query = queryOf(request.url);
  assert.equal(query.get('dfid'), '-');
  assert.equal(query.get('appid'), STD_APPID);
  assert.equal(query.get('part'), '1');
  assert.equal(query.get('platid'), '1');
  assert.equal(query.get('uuid'), '-');
  // 签名必须覆盖 base64 请求体，否则服务端返回 20006
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), signature(signed, SALT_STD, String(request.body)));
});

test('QR create request uses appid=1001 and binds appid=1005 in qrcode_txt', () => {
  const device = deviceFromGuid(generateGuid(), 'DFID1');
  const request = buildQrCreateRequest(device);
  const query = queryOf(request.url);
  assert.equal(query.get('appid'), '1001');
  assert.equal(query.get('plat'), '4');
  assert.equal(query.get('type'), '1');
  assert.ok(String(query.get('qrcode_txt')).indexOf('appid=' + STD_APPID) >= 0);
  assert.equal(request.headers.dfid, 'DFID1');
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), signature(signed, SALT_WEB));
});

test('QR check request carries the same dfid as the create flow', () => {
  const device = deviceFromGuid(generateGuid(), 'DFID1');
  const request = buildQrCheckRequest(device, 'KEY123');
  const query = queryOf(request.url);
  assert.equal(query.get('qrcode'), 'KEY123');
  assert.equal(query.get('dfid'), 'DFID1');
  assert.equal(query.get('appid'), STD_APPID);
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), signature(signed, SALT_WEB));
});

test('coin read requests use the H5 profile and millisecond clienttime', () => {
  const device = deviceFromGuid(generateGuid(), 'DFID1');
  const account = { token: 'TOKEN', userid: '42', nickname: 'n', avatar: '' };
  const request = buildTaskInfoRequest(account, device);
  const query = queryOf(request.url);
  assert.equal(query.get('srcappid'), '2919');
  assert.equal(query.get('framework'), 'hp');
  assert.equal(query.get('appver'), '1069');
  assert.equal(query.get('target_ver'), '2');
  assert.equal(query.get('clientver'), COIN_CLIENTVER);
  assert.equal(query.get('token'), 'TOKEN');
  assert.equal(query.get('userid'), '42');
  // 毫秒级 clienttime：13 位
  assert.ok(String(query.get('clienttime')).length >= 13);
  assert.equal(request.method, 'GET');
  assert.equal(request.body, undefined);
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), signature(signed, SALT_WEB));
});

test('milestone submit uses source=5, second-level clienttime and matching ticket', () => {
  const device = deviceFromGuid(generateGuid(), 'DFID1');
  const account = { token: 'TOKEN', userid: '42', nickname: 'n', avatar: '' };
  const sec = 1_700_000_000;
  const request = buildVipSubmitRequest(account, device, 1000, sec);
  const query = queryOf(request.url);
  assert.equal(query.get('source'), '5');
  assert.equal(query.get('from'), 'client');
  assert.equal(query.get('clienttime'), String(sec));
  assert.equal(query.get('vip_user_type'), '0');
  assert.equal(query.get('support_more_count'), '1');
  const body = JSON.parse(String(request.body));
  assert.equal(body.taskid, VIP_TASK_ID);
  assert.equal(body.show_coins, 1000);
  assert.equal(body.ticket, makeTicket('42', VIP_TASK_ID, sec));
  assert.equal(body.user_label.val25, 524482);
  // 动作族：签名覆盖原始 JSON 体，盐为 SALT_STD
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), signature(signed, SALT_STD, String(request.body)));
});

test('gift exchange posts source=71 with the server-quoted coin price', () => {
  const device = deviceFromGuid(generateGuid(), 'DFID1');
  const account = { token: 'TOKEN', userid: '42', nickname: 'n', avatar: '' };
  const request = buildGiftExchangeRequest(account, device, 5000);
  const query = queryOf(request.url);
  assert.equal(query.get('source'), '71');
  assert.equal(query.get('appver'), '1070');
  assert.equal(query.get('srcappid'), '2919');
  const body = JSON.parse(String(request.body));
  assert.equal(body.gift_id, VIP_GIFT_ID);
  assert.equal(body.coins, 5000);
  assert.equal(body.ad_claim, 1);
  assert.equal(body.taskid, VIP_TASK_ID);
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), signature(signed, SALT_WEB, String(request.body)));
});

test('gift detail request queries the configured gift id', () => {
  const device = deviceFromGuid(generateGuid(), 'DFID1');
  const account = { token: 'TOKEN', userid: '42', nickname: 'n', avatar: '' };
  const query = queryOf(buildGiftDetailRequest(account, device).url);
  assert.equal(query.get('gift_id'), String(VIP_GIFT_ID));
  // 服务端换商品时，查询与兑换都必须跟随 /task/info 下发的 gift_id
  assert.equal(queryOf(buildGiftDetailRequest(account, device, 9999).url).get('gift_id'), '9999');
  assert.equal(
    JSON.parse(buildGiftExchangeRequest(account, device, 5000, 9999).body).gift_id,
    9999,
  );
});

test('submit and read families use distinct user agents', () => {
  const device = deviceFromGuid(generateGuid(), 'DFID1');
  const account = { token: 'TOKEN', userid: '42', nickname: 'n', avatar: '' };
  const submit = buildCoinRequest({
    account,
    device,
    path: '/task/submit',
    params: { source: '5' },
    body: { taskid: VIP_TASK_ID },
  });
  const read = buildTaskInfoRequest(account, device);
  assert.match(submit.headers['User-Agent'], /MusicalNoteProtocol/);
  assert.match(read.headers['User-Agent'], /mobileCallProtocol/);
  assert.equal(submit.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(read.headers['Content-Type'], undefined);
});

// ==================== 响应解析 ====================

test('QR create parsing accepts a key with or without an image', () => {
  const parsed = parseQrCreateResponse({
    ok: true,
    status: 200,
    data: { status: 1, data: { qrcode: 'KEY1', qrcode_img: 'AAA' } },
  });
  assert.equal(parsed.key, 'KEY1');
  assert.equal(parsed.image, 'AAA');
  assert.match(parsed.url, /qrcode=KEY1/);
  const failed = parseQrCreateResponse({
    ok: true,
    status: 200,
    data: { status: 0, error_code: 20006 },
  });
  assert.equal(failed.key, '');
  assert.match(failed.message, /20006/);
});

test('QR check parsing maps statuses and rejects incomplete credentials', () => {
  const waiting = parseQrCheckResponse({ ok: true, status: 200, data: { data: { status: 1 } } });
  assert.equal(waiting.status, 1);
  const authorized = parseQrCheckResponse({
    ok: true,
    status: 200,
    data: { data: { status: 4, token: 'T', userid: 7, nickname: 'n', pic: 'p' } },
  });
  assert.equal(authorized.status, 4);
  assert.equal(authorized.token, 'T');
  assert.equal(authorized.userid, '7');
  assert.equal(authorized.avatar, 'p');
  // status=4 但缺 token：视为失败，避免存下半截凭据
  const broken = parseQrCheckResponse({
    ok: true,
    status: 200,
    data: { data: { status: 4, userid: 7 } },
  });
  assert.equal(broken.status, -1);
  const bad = parseQrCheckResponse({ ok: false, status: 0, data: null, error: 'boom' });
  assert.equal(bad.status, -1);
  assert.match(bad.message, /boom/);
});

test('register_dev parsing decrypts a success body and reads plaintext failures', () => {
  const seed = 'seed12';
  const envelope = encryptRegistrationBody(
    seed,
    JSON.stringify({ status: 1, data: { dfid: 'NEWDFID' } }),
  );
  const ok = parseRegisterDeviceResponse(seed, {
    ok: true,
    status: 200,
    data: new Uint8Array(envelope.body).buffer,
  });
  assert.equal(ok.dfid, 'NEWDFID');
  const failed = parseRegisterDeviceResponse(seed, {
    ok: true,
    status: 200,
    data: utf8Bytes(JSON.stringify({ status: 0, error_code: 20006 })),
  });
  assert.equal(failed.dfid, '');
  assert.match(failed.message, /20006/);
});

test('coin envelope treats non-1 status as failure and keeps errcode', () => {
  const ok = parseCoinEnvelope({ ok: true, status: 200, data: { status: 1, data: { a: 1 } } });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.a, 1);
  const failed = parseCoinEnvelope({
    ok: true,
    status: 200,
    data: { status: 0, errcode: 11005, error: '未投放' },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.errcode, 11005);
  assert.equal(failed.error, '未投放');
  const transport = parseCoinEnvelope({ ok: false, status: 0, data: null, error: 'timeout' });
  assert.equal(transport.ok, false);
  assert.equal(transport.error, 'timeout');
});

test('task info parsing distinguishes "not targeted" from "query failed"', () => {
  const notTargeted = parseVipTaskInfo({
    ok: false,
    status: 200,
    errcode: 11005,
    error: '',
    data: {},
  });
  assert.equal(notTargeted.eligible, false);
  assert.equal(notTargeted.message, '该账号暂无领取资格');
  const expired = parseVipTaskInfo({ ok: false, status: 200, errcode: 11002, error: '', data: {} });
  assert.match(expired.message, /重新扫码登录/);
  const eligible = parseVipTaskInfo({
    ok: true,
    status: 200,
    errcode: 0,
    error: '',
    data: {
      state: { done_count: 3, awards: [{ coins: 1000 }, {}, {}, {}, { extra_gift: {} }] },
      profile: { max_done_count: 5 },
    },
  });
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.done, 3);
  assert.equal(eligible.max, 5);
  assert.equal(eligible.unitCoins, 1000);
});

test('task info parsing reads gift exchange status and order number', () => {
  const state = parseVipTaskInfo({
    ok: true,
    status: 200,
    errcode: 0,
    error: '',
    data: {
      state: {
        done_count: 5,
        awards: [
          { coins: 1000 },
          { coins: 1000 },
          { coins: 1000 },
          { coins: 1000 },
          { extra_gift: { gift_id: 3518, exchange_status: 2, exchange_order_no: 'ORD1' } },
        ],
      },
      profile: { max_done_count: 5 },
    },
  });
  assert.equal(state.exchangeStatus, 2);
  assert.equal(state.orderNo, 'ORD1');
  assert.equal(state.giftId, 3518);
});

test('task info parsing prefers the state-side max_done_count', () => {
  // 参考 _std_coin.js 读的是 state.max_done_count ?? profile.max_done_count；
  // 只回 state 时不能回落到默认 5 而取错第 5 档 extra_gift。
  const fromState = parseVipTaskInfo({
    ok: true,
    status: 200,
    errcode: 0,
    error: '',
    data: {
      state: {
        done_count: 5,
        max_done_count: 6,
        awards: [
          { coins: 1000 },
          { coins: 1000 },
          { coins: 1000 },
          { coins: 1000 },
          { coins: 1000 },
          { extra_gift: { gift_id: 4242, exchange_status: 1, exchange_order_no: 'ORD6' } },
        ],
      },
      profile: {},
    },
  });
  assert.equal(fromState.max, 6);
  assert.equal(fromState.giftId, 4242);
  assert.equal(fromState.exchangeStatus, 1);
  assert.equal(fromState.orderNo, 'ORD6');

  // 两侧都缺省时仍回落到 5
  const fallback = parseVipTaskInfo({
    ok: true,
    status: 200,
    errcode: 0,
    error: '',
    data: { state: { done_count: 1, awards: [{ coins: 1000 }] }, profile: {} },
  });
  assert.equal(fallback.max, 5);
});

test('gift detail parsing surfaces every documented block reason', () => {
  const blocked = parseVipGiftDetail({
    ok: true,
    status: 200,
    errcode: 0,
    error: '',
    data: { can_excharge: false, coins: 5000, week_limit_exceeded: true },
  });
  assert.equal(blocked.ok, true);
  assert.equal(blocked.canExchange, false);
  assert.equal(blocked.weekExceeded, true);
  assert.equal(describeGiftBlock(blocked), '本周已兑换过（每周一刷新）');
  assert.equal(
    describeGiftBlock({ ...blocked, weekExceeded: false, dayLimitHit: true }),
    '今日已达兑换上限',
  );
  assert.equal(
    describeGiftBlock({ ...blocked, weekExceeded: false, userLimitHit: true }),
    '已达账号兑换上限',
  );
  assert.equal(
    describeGiftBlock({ ...blocked, weekExceeded: false, intervalExceeded: true }),
    '未到兑换间隔',
  );
  const available = parseVipGiftDetail({
    ok: true,
    status: 200,
    errcode: 0,
    error: '',
    data: { can_excharge: true, coins: 4800, name: '1天豪华VIP' },
  });
  assert.equal(available.canExchange, true);
  assert.equal(available.coins, 4800);
});

test('exchange parsing treats 61016 as already claimed rather than a failure', () => {
  const claimed = parseExchangeResponse({
    ok: false,
    status: 200,
    errcode: 61016,
    error: '',
    data: {},
  });
  assert.equal(claimed.ok, false);
  assert.equal(claimed.alreadyClaimed, true);
  assert.equal(claimed.message, '今天的豪华VIP已经领取过了，不要重复领取');
  const failed = parseExchangeResponse({
    ok: false,
    status: 200,
    errcode: 50000,
    error: 'boom',
    data: {},
  });
  assert.equal(failed.alreadyClaimed, false);
  assert.match(failed.message, /50000/);
  const ok = parseExchangeResponse({
    ok: true,
    status: 200,
    errcode: 0,
    error: '',
    data: { order_no: 'ORD2' },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.orderNo, 'ORD2');
});

test('submit award parsing returns zero on failure', () => {
  assert.equal(
    parseSubmitAward({
      ok: true,
      status: 200,
      errcode: 0,
      error: '',
      data: { awards: { coins: 1000 } },
    }),
    1000,
  );
  assert.equal(parseSubmitAward({ ok: false, status: 200, errcode: 0, error: '', data: {} }), 0);
});

test('credential check requires token, userid and a non-zero id', () => {
  assert.equal(hasCredentials(null), false);
  assert.equal(hasCredentials({ token: '', userid: '1', nickname: '', avatar: '' }), false);
  assert.equal(hasCredentials({ token: 'T', userid: '0', nickname: '', avatar: '' }), false);
  assert.equal(hasCredentials({ token: 'T', userid: '1', nickname: '', avatar: '' }), true);
});

// ==================== 状态机 ====================

function createHarness(responses) {
  const scripted = { requests: [], bodies: [] };
  let index = 0;
  let clock = 1_700_000_000_000;
  const runner = createRunner({
    send: async (request) => {
      scripted.requests.push(request.url);
      scripted.bodies.push(String(request.body || ''));
      const handler = responses[Math.min(index, responses.length - 1)];
      index += 1;
      const data = handler(request.url, String(request.body || ''));
      return { ok: true, status: 200, data };
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    active: () => true,
    log: () => {},
    publish: () => {},
    pacing: INSTANT_PACING,
  });
  return { runner, scripted };
}

const ACCOUNT = { token: 'TOKEN', userid: '42', nickname: 'n', avatar: '' };
const DEVICE = deviceFromGuid('550e8400e29b41d4a716446655440000', 'DFID1');

function taskState(done, exchangeStatus = 0, orderNo = '') {
  const awards = [0, 1, 2, 3, 4].map((tier) => ({
    coins: 1000,
    extra_gift:
      tier === 4
        ? { gift_id: VIP_GIFT_ID, exchange_status: exchangeStatus, exchange_order_no: orderNo }
        : undefined,
  }));
  return {
    status: 1,
    data: { state: { done_count: done, awards }, profile: { max_done_count: 5 } },
  };
}

function giftDetail(canExchange, coins = 5000, extra = {}) {
  return { status: 1, data: { can_excharge: canExchange, coins, name: '1天豪华VIP', ...extra } };
}

test('runner stops immediately when the account is not targeted (11005)', async () => {
  const { runner, scripted } = createHarness([
    () => ({ status: 0, errcode: 11005, error: '未投放' }),
  ]);
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(result.phase, 'skipped');
  assert.equal(result.claimed, false);
  assert.equal(result.message, '该账号暂无领取资格');
  assert.equal(scripted.requests.length, 1, 'must not retry or continue');
});

test('std runner drops an in-flight run after sign-out and frees the run slot', async () => {
  // 退出登录会调用 runner.reset()：在途流程必须立刻收口，
  // 且运行标记要就地释放，否则重新登录后永远卡在 running。
  const scripted = { requests: [] };
  let runner = null;
  runner = createRunner({
    send: async (request) => {
      scripted.requests.push(request.url);
      if (scripted.requests.length === 1) runner.reset();
      return { ok: true, status: 200, data: taskState(5, 2, 'ORD1') };
    },
    sleep: async () => {},
    now: () => 1_700_000_000_000,
    random: () => 0.5,
    active: () => true,
    log: () => {},
    publish: () => {},
    pacing: INSTANT_PACING,
  });
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.ok(scripted.requests.length <= 1, 'must stop after the stale session is reset');
  assert.equal(result.claimed, false);
  assert.equal(runner.running, false, 'reset() must release the run slot');
  // 新会话可以立即开始自己的领取
  const again = await runner.runWith(ACCOUNT, DEVICE, 'login');
  assert.equal(again.phase, 'done');
  assert.equal(again.alreadyClaimed, true);
});

test('runner reports an already-claimed week without touching milestones', async () => {
  const { runner, scripted } = createHarness([() => taskState(5, 2, 'ORD9')]);
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(result.phase, 'done');
  assert.equal(result.claimed, true);
  assert.equal(result.alreadyClaimed, true, 'toast must say it was already claimed');
  assert.equal(result.orderNo, 'ORD9');
  assert.equal(result.message, '今天的豪华VIP已经领取过了，不要重复领取');
  // 兑换已完成 = 6 步全亮（5 档里程碑 + 兑换）
  assert.equal(result.totalSteps, 6);
  assert.equal(result.steps, 6);
  assert.equal(scripted.requests.length, 1);
});

test('runner skips milestones when the gift is already blocked this week', async () => {
  const { runner, scripted } = createHarness([
    () => taskState(0),
    () => giftDetail(false, 5000, { week_limit_exceeded: true }),
  ]);
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(result.phase, 'skipped');
  assert.equal(result.claimed, false);
  assert.equal(result.message, '当前不可领取（本周已兑换过（每周一刷新））');
  assert.equal(scripted.requests.length, 2, 'no milestone submits may be issued');
});

test('runner submits every remaining tier, exchanges and verifies', async () => {
  const { runner, scripted } = createHarness([
    () => taskState(0),
    () => giftDetail(true, 5000),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => taskState(5),
    () => giftDetail(true, 5000),
    () => ({ status: 1, data: { order_no: 'ORD5' } }),
    () => taskState(5, 2, 'ORD5'),
  ]);
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(result.phase, 'done');
  assert.equal(result.claimed, true);
  assert.equal(result.coins, 5000);
  assert.equal(result.orderNo, 'ORD5');
  assert.equal(result.totalSteps, 6, '5 milestone tiers + the exchange step');
  assert.equal(result.steps, 6, 'a successful exchange fills the final step');
  const submits = scripted.requests.filter((url) => url.indexOf('/task/submit') >= 0);
  assert.equal(submits.length, 5);
  // 每档 submit 的 ticket 必须与同一请求 URL 上的 clienttime 同值（服务端 50054 校验）
  for (let i = 0; i < scripted.requests.length; i += 1) {
    const url = scripted.requests[i];
    if (url.indexOf('/task/submit') < 0) continue;
    const clienttime = queryOf(url).get('clienttime');
    const parsed = JSON.parse(scripted.bodies[i]);
    assert.equal(parsed.ticket, makeTicket('42', VIP_TASK_ID, Number(clienttime)));
  }
  assert.ok(scripted.requests.some((url) => url.indexOf('/gift/excharge') >= 0));
});

test('runner resumes from a partially completed day', async () => {
  const { runner, scripted } = createHarness([
    () => taskState(3),
    () => giftDetail(true, 5000),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => taskState(5),
    () => giftDetail(true, 5000),
    () => ({ status: 1, data: { order_no: 'ORD6' } }),
    () => taskState(5, 2, 'ORD6'),
  ]);
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(result.phase, 'done');
  assert.equal(result.coins, 2000);
  assert.equal(scripted.requests.filter((url) => url.indexOf('/task/submit') >= 0).length, 2);
});

test('runner fails fast when a milestone submit is rejected', async () => {
  const { runner, scripted } = createHarness([
    () => taskState(0),
    () => giftDetail(true, 5000),
    () => ({ status: 0, errcode: 20006, error: '签名错误' }),
  ]);
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(result.phase, 'failed');
  assert.match(result.message, /进度 1 执行失败/);
  assert.match(result.message, /20006/);
  assert.equal(scripted.requests.filter((url) => url.indexOf('/gift/excharge') >= 0).length, 0);
});

test('runner reports an exchange blocked after milestones without claiming', async () => {
  const { runner } = createHarness([
    () => taskState(0),
    () => giftDetail(true, 5000),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => taskState(5),
    () => giftDetail(false, 5000, { day_user_limit_hit: true }),
  ]);
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(result.phase, 'skipped');
  assert.equal(result.claimed, false);
  assert.equal(result.coins, 5000);
  assert.equal(result.steps, 5, '5 tiers done but the exchange step stays empty');
  assert.equal(result.message, '当前不可领取（今日已达兑换上限）');
});

test('runner treats a 61016 dedupe as claimed with zero coin change', async () => {
  const { runner } = createHarness([
    () => taskState(0),
    () => giftDetail(true, 5000),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => ({ status: 1, data: { awards: { coins: 1000 } } }),
    () => taskState(5),
    () => giftDetail(true, 5000),
    () => ({ status: 0, errcode: 61016, error: '兑换个数限制' }),
  ]);
  const result = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(result.phase, 'done');
  assert.equal(result.claimed, true);
  assert.equal(result.alreadyClaimed, true);
  assert.equal(result.steps, 6, 'a deduped exchange still counts as the final step');
  assert.equal(result.message, '今天的豪华VIP已经领取过了，不要重复领取');
});

test('runner short-circuits without credentials and issues no request', async () => {
  const { runner, scripted } = createHarness([() => taskState(0)]);
  const result = await runner.runWith(null, DEVICE, 'startup');
  assert.equal(result.phase, 'skipped');
  assert.equal(scripted.requests.length, 0);
  assert.equal(result.message, '标准版尚未登录，请点击「立即登录」扫码');
  // 未登录必须把上一次的结果清空，否则面板会残留旧进度与金币
  assert.equal(result.claimed, false);
  assert.equal(result.alreadyClaimed, false);
  assert.equal(result.coins, 0);
  assert.equal(result.done, 0);
  assert.equal(result.steps, 0);
});

test('a later skip clears the claimed flags left by a previous run', async () => {
  const { runner } = createHarness([
    () => taskState(5, 2, 'ORD9'),
    () => ({ status: 0, errcode: 11005, error: '' }),
  ]);
  const first = await runner.runWith(ACCOUNT, DEVICE, 'startup');
  assert.equal(first.claimed, true);
  assert.equal(first.steps, 6);
  const second = await runner.runWith(ACCOUNT, DEVICE, 'manual');
  assert.equal(second.phase, 'skipped');
  assert.equal(second.claimed, false, 'stale claimed flag must not survive a skip');
  assert.equal(second.alreadyClaimed, false);
  assert.equal(second.steps, 0);
  assert.equal(second.done, 0);
});

test('runner serializes concurrent runs into one flow', async () => {
  const { runner, scripted } = createHarness([() => taskState(5, 2, 'ORD9')]);
  const [first, second] = await Promise.all([
    runner.runWith(ACCOUNT, DEVICE, 'startup'),
    runner.runWith(ACCOUNT, DEVICE, 'panel_open'),
  ]);
  assert.equal(first.phase, 'done');
  assert.equal(second.phase, 'done');
  assert.equal(scripted.requests.length, 1, 'second run must not duplicate requests');
});

test('every phase has a Chinese label', () => {
  for (const phase of [
    'idle',
    'checking',
    'milestones',
    'exchanging',
    'done',
    'skipped',
    'failed',
  ]) {
    assert.ok(PHASE_LABEL[phase], 'missing label for ' + phase);
  }
});

// ==================== 扫码登录会话 ====================

function createLoginHarness(qrStatuses) {
  const requests = [];
  const timers = [];
  let statusIndex = 0;
  let authorized = null;
  const seed = 'seed12';
  let login = null;
  login = createLoginSession({
    send: async (request) => {
      requests.push(request.url);
      if (request.url.indexOf('/r_register_dev') >= 0) {
        const envelope = encryptRegistrationBody(
          seed,
          JSON.stringify({ status: 1, data: { dfid: 'DFIDNEW' } }),
        );
        return { ok: true, status: 200, data: new Uint8Array(envelope.body).buffer };
      }
      if (request.url.indexOf('/v2/qrcode') >= 0) {
        return {
          ok: true,
          status: 200,
          data: { status: 1, data: { qrcode: 'KEY1', qrcode_img: 'IMG1' } },
        };
      }
      const status = qrStatuses[Math.min(statusIndex, qrStatuses.length - 1)];
      statusIndex += 1;
      if (status === 4) {
        return {
          ok: true,
          status: 200,
          data: {
            data: { status: 4, token: 'NEWTOKEN', userid: 99, nickname: 'nick', pic: 'pic' },
          },
        };
      }
      return { ok: true, status: 200, data: { data: { status } } };
    },
    setTimer: (id, ms, callback) => {
      timers.push({ id, ms, callback });
    },
    now: () => 1_700_000_000_000,
    active: () => true,
    log: () => {},
    publish: () => {},
    onAuthorized: (account, device) => {
      authorized = { account, device };
    },
    newGuid: () => 'a'.repeat(32),
    newSeed: () => seed,
  });
  return {
    login,
    requests,
    timers,
    get authorized() {
      return authorized;
    },
    flushTimers: () => {
      while (timers.length > 0) {
        const timer = timers.shift();
        if (timer) timer.callback();
      }
    },
  };
}

test('login session registers a device, creates a QR and publishes it', async () => {
  const harness = createLoginHarness([1]);
  harness.login.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.requests.length, 2);
  assert.ok(harness.requests[0].indexOf('/r_register_dev') >= 0);
  assert.ok(harness.requests[1].indexOf('/v2/qrcode') >= 0);
  assert.equal(harness.login.state.phase, 'waiting');
  assert.equal(harness.login.state.image, 'IMG1');
  assert.equal(harness.login.state.dfid, 'DFIDNEW');
  assert.equal(harness.timers.length, 1);
  assert.equal(harness.timers[0].ms, QR_POLL_INTERVAL_MS);
});

test('login session polls until the phone confirms and then hands over credentials', async () => {
  const harness = createLoginHarness([1, 2, 4]);
  harness.login.start();
  await new Promise((resolve) => setImmediate(resolve));
  for (let round = 0; round < 3; round += 1) {
    harness.flushTimers();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(harness.authorized, 'onAuthorized must fire');
  const account = harness.authorized.account;
  assert.equal(account.token, 'NEWTOKEN');
  assert.equal(account.userid, '99');
  const device = harness.authorized.device;
  assert.equal(device.dfid, 'DFIDNEW');
  assert.equal(device.guid, 'a'.repeat(32));
  assert.equal(harness.login.state.phase, 'done');
});

test('login session stops polling after an expired QR', async () => {
  const harness = createLoginHarness([0]);
  harness.login.start();
  await new Promise((resolve) => setImmediate(resolve));
  harness.flushTimers();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.login.state.phase, 'expired');
  assert.equal(harness.timers.length, 0, 'no further polling may be scheduled');
  assert.equal(harness.authorized, null);
});

test('login session expires the QR locally after the TTL', async () => {
  const requests = [];
  let clock = 1_700_000_000_000;
  const timers = [];
  const login = createLoginSession({
    send: async (request) => {
      requests.push(request.url);
      if (request.url.indexOf('/r_register_dev') >= 0) {
        const envelope = encryptRegistrationBody(
          'seed12',
          JSON.stringify({ status: 1, data: { dfid: 'D1' } }),
        );
        return { ok: true, status: 200, data: new Uint8Array(envelope.body).buffer };
      }
      if (request.url.indexOf('/v2/qrcode') >= 0) {
        return { ok: true, status: 200, data: { status: 1, data: { qrcode: 'K' } } };
      }
      return { ok: true, status: 200, data: { data: { status: 1 } } };
    },
    setTimer: (id, ms, callback) => {
      timers.push(callback);
    },
    now: () => clock,
    active: () => true,
    log: () => {},
    publish: () => {},
    onAuthorized: () => {},
    newGuid: () => 'b'.repeat(32),
    newSeed: () => 'seed12',
  });
  login.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(login.state.phase, 'waiting');
  clock += QR_TTL_MS + 1;
  const pending = timers.shift();
  if (pending) pending();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(login.state.phase, 'expired');
  // 过期后不应再发轮询请求（register + qrcode 之后无 check）
  assert.equal(requests.filter((url) => url.indexOf('get_userinfo_qrcode') >= 0).length, 0);
});

test('login session stop clears the QR without forgetting the account', async () => {
  const harness = createLoginHarness([1]);
  harness.login.start();
  await new Promise((resolve) => setImmediate(resolve));
  harness.login.stop();
  assert.equal(harness.login.state.image, '');
  assert.equal(harness.login.state.phase, 'idle');
});

test('login restore puts the session into the logged-in state', () => {
  const harness = createLoginHarness([1]);
  harness.login.restore(
    { token: 'T', userid: '7', nickname: 'n', avatar: 'a' },
    deviceFromGuid('c'.repeat(32), 'D7'),
  );
  assert.equal(harness.login.state.phase, 'done');
  assert.equal(harness.login.state.dfid, 'D7');
  assert.equal(harness.login.state.nickname, 'n');
});

test('login signOut wipes the session and the device', async () => {
  const harness = createLoginHarness([1]);
  harness.login.start();
  await new Promise((resolve) => setImmediate(resolve));
  harness.login.signOut();
  assert.equal(harness.login.state.phase, 'idle');
  assert.equal(harness.login.state.image, '');
  assert.equal(harness.login.state.dfid, '');
});

test('a stale QR poll never publishes after a new flow starts', async () => {
  const harness = createLoginHarness([1]);
  harness.login.start();
  await new Promise((resolve) => setImmediate(resolve));
  const stalePoll = harness.timers.shift();
  harness.login.start();
  await new Promise((resolve) => setImmediate(resolve));
  // 旧流程的轮询回调此刻应被 generation 挡住，不产生请求
  const before = harness.requests.length;
  if (stalePoll) stalePoll.callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.requests.length, before);
});
// ==================== 概念版 VIP（复用宿主登录态） ====================

const CONCEPT_HEADER =
  'token=CTOKEN;userid=88;KUGOU_API_MID=MID8;dfid=DFID8;uuid=UUID8;KUGOU_API_GUID=GUID8';

test('concept auth header parsing mirrors the host Authorization format', () => {
  const auth = parseConceptAuthHeader(CONCEPT_HEADER);
  assert.ok(auth);
  assert.equal(auth.token, 'CTOKEN');
  assert.equal(auth.userid, '88');
  assert.equal(auth.mid, 'MID8');
  assert.equal(auth.dfid, 'DFID8');
  assert.equal(auth.uuid, 'UUID8');
  assert.equal(auth.guid, 'GUID8');
  // 未登录时宿主头里只有设备字段，必须判为不可用
  assert.equal(parseConceptAuthHeader('dfid=DFID8;mid=MID8'), null);
  assert.equal(parseConceptAuthHeader(''), null);
  assert.equal(parseConceptAuthHeader('token=;userid=88'), null);
  assert.equal(hasConceptAuth(auth), true);
  assert.equal(hasConceptAuth(null), false);
});

test('normalizeConceptAuth keeps device fields but requires token and userid', () => {
  const auth = normalizeConceptAuth({ token: 'T', userid: 9, dfid: 'D', mid: 'M' });
  assert.equal(auth.token, 'T');
  assert.equal(auth.userid, '9');
  assert.equal(auth.dfid, 'D');
  assert.equal(auth.uuid, '');
  assert.equal(normalizeConceptAuth({ token: '', userid: '9' }), null);
  assert.equal(normalizeConceptAuth(null), null);
});

const CONCEPT_AUTH = {
  token: 'CTOKEN',
  userid: '88',
  dfid: 'DFID8',
  mid: 'MID8',
  uuid: 'UUID8',
  guid: 'GUID8',
};

test('concept listen request targets the youth endpoint with clientver 10566', () => {
  const request = buildListenClaimRequest(CONCEPT_AUTH);
  assert.equal(request.method, 'POST');
  assert.equal(request.origin, 'gateway');
  assert.ok(request.url.startsWith('https://gateway.kugou.com/youth/v2/report/listen_song?'));
  const query = queryOf(request.url);
  assert.equal(query.get('appid'), '3116');
  // srcappid 属 web 盐族字段：带上会让网关改按 web 盐校验签名，与本请求的 lite 盐冲突（20006）
  assert.equal(query.get('srcappid'), null);
  assert.equal(query.get('clientver'), '10566');
  assert.equal(query.get('token'), 'CTOKEN');
  assert.equal(query.get('userid'), '88');
  assert.equal(query.get('mid'), 'MID8');
  assert.equal(query.get('dfid'), 'DFID8');
  // clienttime 为秒级（10 位），概念版动作族不用毫秒
  assert.match(String(query.get('clienttime')), /^\d{10}$/);
  assert.equal(JSON.parse(String(request.body)).mixsongid, '666075191');
  assert.match(request.headers['User-Agent'], /ReportPlaySongToServerProtocol/);
  // 签名必须覆盖原始 JSON 体（服务端按 md5(salt+params+body+salt) 校验）
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), conceptSignature(signed, String(request.body)));
});

test('concept ad request reports a 30s play window ending now', () => {
  const nowMs = 1_700_000_000_000;
  const request = buildAdClaimRequest(CONCEPT_AUTH, nowMs);
  assert.equal(request.method, 'POST');
  assert.ok(request.url.startsWith('https://gateway.kugou.com/youth/v1/ad/play_report?'));
  const query = queryOf(request.url);
  assert.equal(query.get('appid'), '3116');
  assert.equal(query.get('clientver'), '11440');
  const body = JSON.parse(String(request.body));
  assert.equal(body.ad_id, '12307537187');
  assert.equal(body.play_end, nowMs);
  assert.equal(body.play_start, nowMs - 30_000);
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), conceptSignature(signed, String(request.body)));
});

test('concept vip detail request reads the concept business line', () => {
  const request = buildVipDetailRequest(CONCEPT_AUTH);
  assert.equal(request.method, 'GET');
  assert.equal(request.origin, 'vip');
  assert.ok(request.url.startsWith('https://kugouvip.kugou.com/v1/get_union_vip?'));
  const query = queryOf(request.url);
  assert.equal(query.get('busi_type'), 'concept');
  assert.equal(query.get('appid'), '3116');
  const signed = {};
  for (const [key, value] of query.entries()) {
    if (key !== 'signature') signed[key] = value;
  }
  assert.equal(query.get('signature'), conceptSignature(signed));
});

test('concept listen parsing treats 130012 as already claimed, not a failure', () => {
  assert.deepEqual(parseListenClaimResponse({ ok: true, status: 200, data: { status: 1 } }), {
    ok: true,
    already: false,
    message: '听歌领取成功',
  });
  const already = parseListenClaimResponse({
    ok: true,
    status: 200,
    data: { status: 0, error_code: 130012 },
  });
  assert.equal(already.ok, true);
  assert.equal(already.already, true);
  const failed = parseListenClaimResponse({
    ok: true,
    status: 200,
    data: { status: 0, error_code: 20006 },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /20006/);
  const transport = parseListenClaimResponse({
    ok: false,
    status: 0,
    data: null,
    error: 'timeout',
  });
  assert.equal(transport.ok, false);
  assert.match(transport.message, /timeout/);
});

test('concept ad parsing treats 30002 as an exhausted daily quota', () => {
  const ok = parseAdClaimResponse({ ok: true, status: 200, data: { status: 1 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.exhausted, false);
  const exhausted = parseAdClaimResponse({
    ok: true,
    status: 200,
    data: { status: 0, error_code: 30002 },
  });
  assert.equal(exhausted.ok, true);
  assert.equal(exhausted.exhausted, true);
  assert.match(exhausted.message, /次数已用完/);
  const failed = parseAdClaimResponse({
    ok: true,
    status: 200,
    data: { status: 0, error_code: 50000 },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.exhausted, false);
});

test('concept vip detail ignores records that already expired', () => {
  const now = new Date(2026, 4, 20, 12, 0, 0).getTime();
  // is_vip=1 但到期时间已过：不能当作当前持有（参考 vipSummary 的 isActive 口径）
  const snapshot = parseVipDetailResponse(
    {
      ok: true,
      status: 200,
      data: {
        status: 1,
        data: {
          busi_vip: [
            { product_type: 'svip', is_vip: 1, vip_end_time: '2026-01-01 00:00:00' },
            { product_type: 'tvip', is_vip: 1, vip_end_time: '2026-05-19 00:00:00' },
          ],
          vip_type: 6,
          vip_end_time: '2026-02-01 00:00:00',
          user_type: 16,
          su_vip_end_time: '2026-03-01 00:00:00',
        },
      },
    },
    now,
  );
  assert.deepEqual(snapshot, { concept: '', tvip: '', luxury: '', superVip: '' });

  // 同一份数据在「到期时间还没到」的时钟下仍然有效
  const early = parseVipDetailResponse(
    {
      ok: true,
      status: 200,
      data: {
        data: {
          busi_vip: [{ product_type: 'svip', is_vip: 1, vip_end_time: '2026-01-01 00:00:00' }],
          vip_type: 6,
          vip_end_time: '2026-02-01 00:00:00',
          user_type: 16,
          su_vip_end_time: '2026-03-01 00:00:00',
        },
      },
    },
    new Date(2025, 11, 1, 0, 0, 0).getTime(),
  );
  assert.equal(early.concept, '2026-01-01 00:00:00');
  assert.equal(early.luxury, '2026-02-01 00:00:00');
  assert.equal(early.superVip, '2026-03-01 00:00:00');
});

test('vip expiry helpers accept seconds, milliseconds and text dates', () => {
  assert.equal(parseVipExpiryMs('1767225600'), 1_767_225_600_000);
  assert.equal(parseVipExpiryMs('1767225600000'), 1_767_225_600_000);
  assert.equal(parseVipExpiryMs('2026-01-01 00:00:00'), Date.parse('2026-01-01T00:00:00'));
  assert.equal(parseVipExpiryMs(''), null);
  assert.equal(parseVipExpiryMs('not-a-date'), null);
  assert.equal(parseVipExpiryMs(undefined), null);

  const now = 1_767_225_600_000;
  assert.equal(isVipActive('1767225601', now), true);
  assert.equal(isVipActive('1767225599', now), false);
  assert.equal(isVipActive('', now), false);
});

test('concept gain treats an expired baseline as "start from now"', async () => {
  // 基准快照是一条已过期的 is_vip=1 记录：基准必须被视为空，增量按当前时间算，
  // 而不是拿陈旧的过期日当起点把 gainDays 算成几百天。
  const now = 1_700_000_000_000; // 2023-11-14
  const expiredBase = {
    status: 1,
    data: { busi_vip: [{ product_type: 'svip', is_vip: 1, vip_end_time: '2023-01-01 00:00:00' }] },
  };
  const after = new Date(now + 86_400_000);
  const pad = (n) => String(n).padStart(2, '0');
  const afterText =
    after.getFullYear() +
    '-' +
    pad(after.getMonth() + 1) +
    '-' +
    pad(after.getDate()) +
    ' ' +
    pad(after.getHours()) +
    ':' +
    pad(after.getMinutes()) +
    ':' +
    pad(after.getSeconds());
  const afterVip = {
    status: 1,
    data: { busi_vip: [{ product_type: 'svip', is_vip: 1, vip_end_time: afterText }] },
  };
  const { runner } = createConceptHarness([
    () => expiredBase,
    () => ({ status: 1 }),
    () => afterVip,
  ]);
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.equal(result.claimed, true);
  assert.equal(result.gainDays, 1, 'expired baseline must not inflate the gain');
});

test('concept vip detail parsing reads all four product types', () => {
  // 固定时钟：默认 nowMs=Date.now() 会让夹具里的未来日期随时间推移变成「已过期」
  const now = new Date(2026, 0, 1, 0, 0, 0).getTime();
  const snapshot = parseVipDetailResponse(
    {
      ok: true,
      status: 200,
      data: {
        status: 1,
        data: {
          busi_vip: [
            { product_type: 'svip', is_vip: 1, vip_end_time: '2026-12-31 23:59:59' },
            { product_type: 'tvip', is_vip: 1, vip_end_time: '2026-12-10 00:00:00' },
            { product_type: 'svip', is_vip: 0, vip_end_time: '2020-01-01 00:00:00' },
          ],
          vip_type: 6,
          vip_end_time: '2026-12-20 00:00:00',
          user_type: 16,
          su_vip_end_time: '2027-01-20 00:00:00',
        },
      },
    },
    now,
  );
  assert.equal(snapshot.concept, '2026-12-31 23:59:59');
  assert.equal(snapshot.tvip, '2026-12-10 00:00:00');
  assert.equal(snapshot.luxury, '2026-12-20 00:00:00');
  assert.equal(snapshot.superVip, '2027-01-20 00:00:00');
  // 未开通：全部为空串
  const empty = parseVipDetailResponse(
    { ok: true, status: 200, data: { status: 1, data: {} } },
    now,
  );
  assert.deepEqual(empty, { concept: '', tvip: '', luxury: '', superVip: '' });
  // user_type 不含 bit16 时不判超级 VIP
  const noSuper = parseVipDetailResponse(
    {
      ok: true,
      status: 200,
      data: { data: { user_type: 8, su_vip_end_time: '2027-01-20 00:00:00' } },
    },
    now,
  );
  assert.equal(noSuper.superVip, '');
});

test('concept pacing keeps ad gaps inside the documented 25~35s window', () => {
  for (let i = 0; i < 200; i += 1) {
    const delay = adClaimDelayMs(() => Math.random());
    assert.ok(delay >= 25_000, 'gap below the documented floor: ' + delay);
    assert.ok(delay <= 35_000 + 20_000, 'gap above the documented ceiling: ' + delay);
  }

  // 依次喂入固定序列，逐位验证三次抽取的分工：
  //   第 1 次抽基础区间、第 2 次抽是否长停顿、第 3 次抽长停顿长度
  const sequence = (values) => {
    let index = 0;
    return () => values[index++ % values.length];
  };
  // 两端：无长停顿（第 2 次抽 0.99 ≥ 0.12）
  assert.equal(adClaimDelayMs(sequence([0, 0.99])), 25_000);
  assert.equal(adClaimDelayMs(sequence([0.999, 0.99])), 25_000 + Math.floor(0.999 * 10_000));
  // 有长停顿（第 2 次抽 0 < 0.12）：基础 + 8~20s
  assert.equal(adClaimDelayMs(sequence([0, 0, 0])), 25_000 + 8_000);
  assert.equal(
    adClaimDelayMs(sequence([0.999, 0, 0.999])),
    25_000 + Math.floor(0.999 * 10_000) + 8_000 + Math.floor(0.999 * 12_000),
  );
  // 长停顿只在第 2 次抽取命中时发生，且恰好消耗 3 次随机数
  let calls = 0;
  adClaimDelayMs(() => {
    calls += 1;
    return 0;
  });
  assert.equal(calls, 3, 'a long pause must consume a third random draw');

  for (let i = 0; i < 100; i += 1) {
    const warm = warmupDelayMs(() => Math.random());
    assert.ok(warm >= 3_000 && warm <= 6_999);
  }
  assert.equal(warmupDelayMs(sequence([0])), 3_000);
  assert.equal(warmupDelayMs(sequence([0.999])), 3_000 + Math.floor(0.999 * 4_000));
});

test('concept step count is 1 listen + 8 ads', () => {
  assert.equal(CONCEPT_AD_MAX, 8);
  assert.equal(CONCEPT_TOTAL_STEPS, 9);
});

function createConceptHarness(responses) {
  const scripted = { requests: [], bodies: [] };
  let index = 0;
  let clock = 1_700_000_000_000;
  const runner = createConceptRunner({
    send: async (request) => {
      scripted.requests.push(request.url);
      scripted.bodies.push(String(request.body || ''));
      const handler = responses[Math.min(index, responses.length - 1)];
      index += 1;
      return { ok: true, status: 200, data: handler(request.url, String(request.body || '')) };
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    random: () => 0.5,
    active: () => true,
    log: () => {},
    publish: () => {},
    pacing: INSTANT_CONCEPT_PACING,
  });
  return { runner, scripted };
}

const CONCEPT_BASE_VIP = {
  status: 1,
  data: { busi_vip: [{ product_type: 'svip', is_vip: 1, vip_end_time: '2026-12-01 00:00:00' }] },
};

function conceptVipAfter(days) {
  const base = Date.parse('2026-12-01T00:00:00');
  const end = new Date(base + days * 86_400_000);
  const pad = (n) => String(n).padStart(2, '0');
  const text =
    end.getFullYear() +
    '-' +
    pad(end.getMonth() + 1) +
    '-' +
    pad(end.getDate()) +
    ' ' +
    pad(end.getHours()) +
    ':' +
    pad(end.getMinutes()) +
    ':' +
    pad(end.getSeconds());
  return {
    status: 1,
    data: { busi_vip: [{ product_type: 'svip', is_vip: 1, vip_end_time: text }] },
  };
}

test('concept runner short-circuits without host credentials', async () => {
  const { runner, scripted } = createConceptHarness([() => CONCEPT_BASE_VIP]);
  const result = await runner.runWith(null, 'startup');
  assert.equal(result.phase, 'skipped');
  assert.equal(scripted.requests.length, 0, 'no request may be issued without host login');
  assert.equal(result.claimed, false);
  assert.equal(result.steps, 0);
});

test('concept runner claims the listen step and all eight ads', async () => {
  const { runner, scripted } = createConceptHarness([
    () => CONCEPT_BASE_VIP, // 基准快照
    () => ({ status: 1 }), // 听歌
    () => ({ status: 1 }), // 广告 ×8
    () => CONCEPT_BASE_VIP, // 收尾快照
  ]);
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.equal(result.phase, 'done');
  assert.equal(result.claimed, true);
  assert.equal(result.steps, CONCEPT_TOTAL_STEPS);
  assert.equal(result.totalSteps, CONCEPT_TOTAL_STEPS);
  const listens = scripted.requests.filter(
    (url) => url.indexOf('/youth/v2/report/listen_song') >= 0,
  );
  const ads = scripted.requests.filter((url) => url.indexOf('/youth/v1/ad/play_report') >= 0);
  assert.equal(listens.length, 1);
  assert.equal(ads.length, 8);
});

test('concept runner stops the ad loop once the quota is exhausted', async () => {
  const { runner, scripted } = createConceptHarness([
    () => CONCEPT_BASE_VIP,
    () => ({ status: 1 }),
    () => ({ status: 1 }), // 第 1 次广告成功
    () => ({ status: 0, error_code: 30002 }), // 第 2 次即用尽
    () => CONCEPT_BASE_VIP,
  ]);
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.equal(result.phase, 'done');
  assert.equal(result.claimed, true);
  assert.equal(scripted.requests.filter((url) => url.indexOf('/ad/play_report') >= 0).length, 2);
});

test('concept runner abandons an in-flight run after an account switch', async () => {
  // 换号时 entry 会调用 conceptRunner.reset()：在途流程必须立刻收口，
  // 不能继续用旧账号 token 把剩余 8 次广告领完，也不能把旧进度写回面板。
  const scripted = { requests: [] };
  let runner = null;
  let publishCount = 0;
  runner = createConceptRunner({
    send: async (request) => {
      scripted.requests.push(request.url);
      if (scripted.requests.length === 2) {
        // 第二次请求（听歌领取）返回前模拟「宿主账号已切换」
        runner.reset();
      }
      return { ok: true, status: 200, data: { status: 1 } };
    },
    sleep: async () => {},
    now: () => 1_700_000_000_000,
    random: () => 0.5,
    active: () => true,
    log: () => {},
    publish: () => {
      publishCount += 1;
    },
    pacing: INSTANT_CONCEPT_PACING,
  });
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.ok(scripted.requests.length <= 2, 'must stop issuing requests with the stale token');
  assert.equal(result.claimed, false);
  assert.equal(result.phase, 'idle', 'stale run must not publish a result');
  // reset() 释放了运行标记：新账号可以立即开始自己的领取
  assert.equal(runner.running, false);
  assert.ok(publishCount > 0, 'reset() itself still publishes the cleared state');
});

test('concept runner reports a fully completed day as already claimed', async () => {
  const { runner } = createConceptHarness([
    () => CONCEPT_BASE_VIP,
    () => ({ status: 0, error_code: 130012 }), // 听歌已领
    () => ({ status: 0, error_code: 30002 }), // 广告用尽
    () => ({ status: 0, error_code: 131001 }), // 单日 VIP 今日已领
    () => ({ status: 0, error_code: 297000 }), // 升级无奖励
    () => CONCEPT_BASE_VIP,
  ]);
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.equal(result.phase, 'done');
  assert.equal(result.claimed, false);
  assert.equal(result.alreadyClaimed, true);
  assert.equal(result.steps, CONCEPT_TOTAL_STEPS);
  assert.match(result.message, /不要重复领取/);
});

test('concept runner keeps the ad loop alive after a listen failure', async () => {
  const { runner, scripted } = createConceptHarness([
    () => CONCEPT_BASE_VIP,
    () => ({ status: 0, error_code: 20006 }), // 听歌失败
    () => ({ status: 1 }), // 广告仍可领
    () => CONCEPT_BASE_VIP,
  ]);
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.equal(result.claimed, true);
  assert.ok(scripted.requests.filter((url) => url.indexOf('/ad/play_report') >= 0).length >= 1);
});

test('concept runner computes the day gain from the two snapshots', async () => {
  const { runner } = createConceptHarness([
    () => CONCEPT_BASE_VIP,
    () => ({ status: 1 }),
    () => conceptVipAfter(1),
  ]);
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.equal(result.claimed, true);
  assert.equal(result.gainDays, 1);
  assert.equal(result.expiry, '2026-12-02 00:00:00');
  assert.match(result.message, /概念 VIP \+2 天/);
});

test('concept runner serializes concurrent triggers into one flow', async () => {
  const { runner, scripted } = createConceptHarness([
    () => CONCEPT_BASE_VIP,
    () => ({ status: 0, error_code: 130012 }),
    () => ({ status: 0, error_code: 30002 }),
    // 单日 VIP + 畅听升级（额外奖励，不占 9 步配额）
    () => ({ status: 0, error_code: 131001 }),
    () => ({ status: 0, error_code: 297000 }),
    () => CONCEPT_BASE_VIP,
  ]);
  const [first, second] = await Promise.all([
    runner.runWith(CONCEPT_AUTH, 'startup'),
    runner.runWith(CONCEPT_AUTH, 'panel_open'),
  ]);
  assert.equal(first.phase, 'done');
  assert.equal(second.phase, 'done');
  assert.equal(scripted.requests.length, 6, 'the second trigger must not duplicate requests');
});

test('concept runner survives a transport error on every request', async () => {
  const runner = createConceptRunner({
    send: async () => ({ ok: false, status: 0, data: null, error: 'offline' }),
    sleep: async () => {},
    now: () => 1_700_000_000_000,
    random: () => 0.5,
    active: () => true,
    log: () => {},
    publish: () => {},
    pacing: INSTANT_CONCEPT_PACING,
  });
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.equal(result.phase, 'failed');
  assert.equal(result.claimed, false);
  assert.ok(result.message.length > 0);
});

test('every concept phase has a Chinese label', () => {
  for (const phase of [
    'idle',
    'checking',
    'listening',
    'advertising',
    'done',
    'skipped',
    'failed',
  ]) {
    assert.ok(CONCEPT_PHASE_LABEL[phase], 'missing label for ' + phase);
  }
});

// ==================== 本地每日领取状态（src/daily.ts） ====================

test('localDayCode uses local calendar day with zero padding', () => {
  assert.equal(localDayCode(new Date(2026, 0, 5, 0, 0, 0).getTime()), '20260105');
  assert.equal(localDayCode(new Date(2026, 11, 31, 23, 59, 59).getTime()), '20261231');
  // 跨本地 0 点即换日
  assert.equal(localDayCode(new Date(2026, 0, 5, 23, 59, 59).getTime()), '20260105');
  assert.equal(localDayCode(new Date(2026, 0, 6, 0, 0, 0).getTime()), '20260106');
});

test('claimedToday only matches the current local day', () => {
  const today = new Date(2026, 4, 20, 12, 0, 0).getTime();
  const state = markClaimed(emptyDailyClaim(), 'concept', today);
  assert.equal(claimedToday(state, 'concept', today), true);
  assert.equal(claimedToday(state, 'std', today), false);
  // 次日 0 点后自动失效
  const tomorrow = new Date(2026, 4, 21, 0, 0, 1).getTime();
  assert.equal(claimedToday(state, 'concept', tomorrow), false);
  assert.equal(claimedToday(null, 'concept', today), false);
});

test('shouldAutoClaim skips the day once claimed and backs off after a failed attempt', () => {
  const now = new Date(2026, 4, 20, 9, 0, 0).getTime();
  assert.equal(shouldAutoClaim(emptyDailyClaim(), 'std', now), true);
  assert.equal(shouldAutoClaim(null, 'std', now), true);

  // 失败后 30 分钟内不再自动尝试
  const attempted = markAttempt(emptyDailyClaim(), 'std', now);
  assert.equal(shouldAutoClaim(attempted, 'std', now + 1000), false);
  assert.equal(shouldAutoClaim(attempted, 'std', now + AUTO_RETRY_GAP_MS - 1), false);
  assert.equal(shouldAutoClaim(attempted, 'std', now + AUTO_RETRY_GAP_MS), true);
  // 另一类不受影响
  assert.equal(shouldAutoClaim(attempted, 'concept', now + 1000), true);

  // 成功后当天不再自动领取
  const claimed = markClaimed(attempted, 'std', now + AUTO_RETRY_GAP_MS);
  assert.equal(claimedToday(claimed, 'std', now), true);
  // 同一天内（即使退避间隔已过）也不再自动领取
  assert.equal(shouldAutoClaim(claimed, 'std', now + 3600 * 1000), false);
  const nextDay = new Date(2026, 4, 21, 0, 30, 0).getTime();
  assert.equal(shouldAutoClaim(claimed, 'std', nextDay), true);
});

test('markAttempt keeps the claimed day untouched', () => {
  const now = new Date(2026, 4, 20, 9, 0, 0).getTime();
  const claimed = markClaimed(emptyDailyClaim(), 'concept', now);
  const retried = markAttempt(claimed, 'concept', now + 5000);
  assert.equal(retried.conceptDay, claimed.conceptDay);
  assert.equal(retried.conceptAttemptAt, now + 5000);
  assert.equal(claimedToday(retried, 'concept', now), true);
});

test('msUntilNextLocalMidnight lands on the next local 0:00', () => {
  const late = new Date(2026, 4, 20, 23, 0, 0).getTime();
  assert.equal(msUntilNextLocalMidnight(late), 3600 * 1000);
  const midnight = new Date(2026, 4, 20, 0, 0, 0).getTime();
  assert.equal(msUntilNextLocalMidnight(midnight), 24 * 3600 * 1000);
  // 永远为正，避免定时器 0/负值
  assert.ok(msUntilNextLocalMidnight(new Date(2026, 4, 20, 23, 59, 59, 999).getTime()) >= 1000);
});

test('parseDailyClaim tolerates missing or corrupted storage values', () => {
  assert.deepEqual(parseDailyClaim(null), emptyDailyClaim());
  assert.deepEqual(parseDailyClaim('garbage'), emptyDailyClaim());
  const parsed = parseDailyClaim({
    conceptDay: '20260520',
    stdDay: 20260519,
    conceptAttemptAt: '123',
    stdAttemptAt: 'oops',
  });
  assert.equal(parsed.conceptDay, '20260520');
  assert.equal(parsed.stdDay, '20260519');
  assert.equal(parsed.conceptAttemptAt, 123);
  assert.equal(parsed.stdAttemptAt, 0);
});

// ==================== 结果恢复（restore）与未登录短路 ====================

test('parseRunResult rejects non-objects and normalizes unknown values', () => {
  assert.equal(parseRunResult(null), null);
  assert.equal(parseRunResult('done'), null);
  const restored = parseRunResult({
    phase: 'bogus',
    claimed: 'yes',
    done: -3,
    max: 0,
    steps: 99,
    totalSteps: 0,
    coins: 'x',
  });
  assert.equal(restored.phase, 'idle');
  assert.equal(restored.claimed, false);
  assert.equal(restored.done, 0);
  assert.equal(restored.max, 5);
  assert.equal(restored.totalSteps, 6);
  assert.equal(restored.coins, 0);
});

test('std runner restores the last result without issuing requests', async () => {
  let requests = 0;
  let published = 0;
  const runner = createRunner({
    send: async () => {
      requests += 1;
      return { ok: false, status: 0, data: null, error: 'offline' };
    },
    sleep: async () => {},
    now: () => 1_700_000_000_000,
    active: () => true,
    log: () => {},
    publish: () => {
      published += 1;
    },
    pacing: INSTANT_PACING,
  });
  runner.restore({
    phase: 'done',
    claimed: true,
    done: 5,
    max: 5,
    steps: 6,
    totalSteps: 6,
    coins: 3000,
    message: '已领取 1 天豪华 VIP',
    finishedAt: 1_700_000_000_000,
  });
  assert.equal(runner.result.phase, 'done');
  assert.equal(runner.result.steps, 6);
  assert.equal(runner.result.coins, 3000);
  assert.equal(published, 1);
  assert.equal(requests, 0);
  // 损坏值不应覆盖已有结果
  runner.restore('garbage');
  assert.equal(runner.result.phase, 'done');
});

test('std runner returns skipped immediately when unauthenticated without occupying running', async () => {
  let requests = 0;
  const runner = createRunner({
    send: async () => {
      requests += 1;
      return { ok: false, status: 0, data: null, error: 'offline' };
    },
    sleep: async () => {},
    now: () => 1_700_000_000_000,
    active: () => true,
    log: () => {},
    publish: () => {},
    pacing: INSTANT_PACING,
  });
  const result = await runner.runWith(null, null, 'panel_open');
  assert.equal(result.phase, 'skipped');
  assert.equal(result.claimed, false);
  // 关键：立即返回且 running 已复位，否则面板刷新按钮会一直转
  assert.equal(runner.running, false);
  assert.equal(requests, 0);
  const again = await runner.runWith(null, null, 'panel_open');
  assert.equal(again.phase, 'skipped');
  assert.equal(runner.running, false);
});

test('concept runner restores the last result and short-circuits when unauthenticated', async () => {
  let requests = 0;
  const runner = createConceptRunner({
    send: async () => {
      requests += 1;
      return { ok: false, status: 0, data: null, error: 'offline' };
    },
    sleep: async () => {},
    now: () => 1_700_000_000_000,
    random: () => 0.5,
    active: () => true,
    log: () => {},
    publish: () => {},
    pacing: INSTANT_CONCEPT_PACING,
  });
  runner.restore({
    phase: 'done',
    claimed: true,
    alreadyClaimed: false,
    steps: 9,
    totalSteps: 9,
    gainDays: 1,
    expiry: '2026-12-01',
    message: '已领取概念 VIP +1 天',
    finishedAt: 1_700_000_000_000,
  });
  assert.equal(runner.result.phase, 'done');
  assert.equal(runner.result.steps, 9);
  assert.equal(runner.result.expiry, '2026-12-01');

  const result = await runner.runWith(null, 'startup');
  assert.equal(result.phase, 'skipped');
  assert.equal(runner.running, false);
  assert.equal(requests, 0);

  // 损坏值不应覆盖已有结果
  runner.restore({ phase: 'nope', steps: -1 });
  assert.equal(runner.result.phase, 'idle');
  assert.equal(runner.result.steps, 0);
});

// ==================== 单日概念 VIP + 畅听升级 ====================

test('todayDayString formats local date as YYYY-MM-DD', () => {
  assert.equal(todayDayString(new Date(2026, 0, 5, 23, 59, 0).getTime()), '2026-01-05');
  assert.equal(todayDayString(new Date(2026, 11, 31, 0, 0, 0).getTime()), '2026-12-31');
  assert.equal(todayDayString(new Date(2026, 8, 9, 12, 0, 0).getTime()), '2026-09-09');
});

test('day vip request carries source_id and receive_day and is signed', () => {
  const request = buildDayVipClaimRequest(CONCEPT_AUTH, new Date(2026, 4, 20, 9, 0, 0).getTime());
  assert.equal(request.origin, 'gateway');
  assert.equal(request.method, 'POST');
  assert.match(request.url, /\/youth\/v1\/recharge\/receive_vip_listen_song\?/);
  assert.match(request.url, /source_id=90139/);
  assert.match(request.url, /receive_day=2026-05-20/);
  assert.match(request.url, /signature=[0-9a-f]{32}/);
});

test('vip upgrade request carries kugouid and ad_type', () => {
  const request = buildVipUpgradeRequest(CONCEPT_AUTH);
  assert.equal(request.origin, 'gateway');
  assert.equal(request.method, 'POST');
  assert.match(request.url, /\/youth\/v1\/listen_song\/upgrade_vip_reward\?/);
  assert.match(request.url, /kugouid=\d+/);
  assert.match(request.url, /ad_type=1/);
  assert.match(request.url, /signature=[0-9a-f]{32}/);
});

test('parseDayVipResponse treats 131001 as already claimed, not a failure', () => {
  const ok = parseDayVipResponse({ ok: true, status: 200, data: { status: 1 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.already, false);

  const already = parseDayVipResponse({
    ok: false,
    status: 502,
    data: { status: 0, error_code: 131001 },
  });
  assert.equal(already.ok, true);
  assert.equal(already.already, true);

  const failed = parseDayVipResponse({
    ok: false,
    status: 502,
    data: { status: 0, error_code: 51002 },
  });
  assert.equal(failed.ok, false);
});

test('parseUpgradeResponse accepts 297000 and 51002 as normal no-reward outcomes', () => {
  const ok = parseUpgradeResponse({ ok: true, status: 200, data: { status: 1 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.noReward, false);

  for (const code of [297000, 51002]) {
    const noReward = parseUpgradeResponse({
      ok: false,
      status: 502,
      data: { status: 0, error_code: code },
    });
    assert.equal(noReward.ok, true, 'code ' + code + ' must not count as failure');
    assert.equal(noReward.noReward, true);
  }

  // 文案兜底：部分响应只给 msg
  const byText = parseUpgradeResponse({
    ok: false,
    status: 502,
    data: { status: 0, error_code: 0, msg: '今日已领取，无需升级' },
  });
  assert.equal(byText.ok, true);
  assert.equal(byText.noReward, true);

  const failed = parseUpgradeResponse({
    ok: false,
    status: 502,
    data: { status: 0, error_code: 50001 },
  });
  assert.equal(failed.ok, false);
});

test('concept runner reports bonus-only claims without marking quota steps complete', async () => {
  // 听歌已领 + 广告配额用尽，但单日 VIP 当天首次领取成功：
  // 结果应是「已领取」，进度条保持 step 而非直接满格
  let call = 0;
  const runner = createConceptRunner({
    send: async (request) => {
      call += 1;
      // 注意：receive_vip_listen_song 也含 listen_song 子串，必须先匹配它
      if (request.url.indexOf('receive_vip_listen_song') >= 0) {
        return { ok: true, status: 200, data: { status: 1 } };
      }
      if (request.url.indexOf('/youth/v2/report/listen_song') >= 0) {
        return { ok: false, status: 502, data: { status: 0, error_code: 130012 } };
      }
      if (request.url.indexOf('ad/play_report') >= 0) {
        return { ok: false, status: 502, data: { status: 0, error_code: 30002 } };
      }
      if (request.url.indexOf('upgrade_vip_reward') >= 0) {
        return { ok: false, status: 502, data: { status: 0, error_code: 297000 } };
      }
      return { ok: true, status: 200, data: { status: 1, data: {} } };
    },
    sleep: async () => {},
    now: () => 1_700_000_000_000,
    random: () => 0.5,
    active: () => true,
    log: () => {},
    publish: () => {},
    pacing: INSTANT_CONCEPT_PACING,
  });
  const result = await runner.runWith(CONCEPT_AUTH, 'startup');
  assert.equal(result.phase, 'done');
  assert.equal(result.claimed, true);
  assert.equal(result.alreadyClaimed, false);
  // 听歌已领（1 步）+ 广告配额用尽（1 步）= 2；bonus 不占 9 步配额，不能显示满格
  assert.equal(result.steps, 2);
  assert.ok(result.steps < CONCEPT_TOTAL_STEPS, 'bonus-only claim must not fill the quota bar');
  assert.ok(call >= 4, 'listen + ad + day vip + upgrade should all be attempted');
});

test('midnight delay never exceeds the host 24h timer limit', () => {
  // 宿主 EchoPluginContext::setTimer 拒绝 intervalMs > 86400000。
  // 本地 0 点整时 msUntilNextLocalMidnight 正好是 86400000，加缓冲会越界，
  // 因此调用方必须夹紧——这里验证上限本身是常量且被正确表达。
  const MAX_TIMER_MS = 86_400_000;
  const midnight = new Date(2026, 4, 20, 0, 0, 0).getTime();
  assert.equal(msUntilNextLocalMidnight(midnight), MAX_TIMER_MS);
  assert.ok(
    msUntilNextLocalMidnight(midnight) + 2000 > MAX_TIMER_MS,
    'buffered value would overflow',
  );
  assert.ok(Math.min(MAX_TIMER_MS, msUntilNextLocalMidnight(midnight) + 2000) <= MAX_TIMER_MS);
});

// ==================== 概念版签名 profile 回归 ====================
//
// 概念版「领取族」端点（listen_song / ad/play_report / receive_vip_listen_song /
// upgrade_vip_reward / get_union_vip）在 KugouHelper 里是 useAxios + encryptType:'android'，
// platform=lite 时盐为 LnT6xpN3khm36zse0QzvmgTZ3waWdRSA，且**不带 srcappid**。
// 组队族 /youth/v1/ut/* 才用 NVPh web 盐 + srcappid=2919（见 auto-team-vip）。
// 网关按「是否带 srcappid」决定校验哪套签名，两个维度必须成套；混搭（lite 盐 + srcappid）
// 实测五个端点全部 20006 err signature。下面用写死的期望值锁定这一点。

test('concept claim signature uses the lite android salt, not the web salt', () => {
  const LITE_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
  const WEB_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
  const params = { appid: '3116', clientver: '11440', clienttime: 1700000000 };
  const body = '{"mixsongid":"666075191"}';
  const sorted = 'appid=3116clienttime=1700000000clientver=11440';

  const expected = crypto
    .createHash('md5')
    .update(LITE_SALT + sorted + body + LITE_SALT)
    .digest('hex');
  assert.equal(conceptSignature(params, body), expected);
  // 必须与 web 盐的结果不同，否则说明盐被改错了
  assert.notEqual(
    conceptSignature(params, body),
    crypto
      .createHash('md5')
      .update(WEB_SALT + sorted + body + WEB_SALT)
      .digest('hex'),
  );
});

test('every concept claim request omits srcappid so the lite salt is honored', () => {
  // srcappid 会把网关切到 web 盐校验，与 lite 盐冲突 → 20006
  const requests = [
    buildListenClaimRequest(CONCEPT_AUTH),
    buildAdClaimRequest(CONCEPT_AUTH, 1_700_000_000_000),
    buildVipDetailRequest(CONCEPT_AUTH),
    buildDayVipClaimRequest(CONCEPT_AUTH, 1_700_000_000_000),
    buildVipUpgradeRequest(CONCEPT_AUTH),
  ];
  for (const request of requests) {
    const query = new URL(request.url).searchParams;
    assert.equal(query.get('srcappid'), null, request.url + ' must not carry srcappid');
    // 每个请求仍须自带完整签名，且签名覆盖全部查询参数
    const signed = {};
    for (const [key, value] of query.entries()) {
      if (key !== 'signature') signed[key] = value;
    }
    assert.equal(
      query.get('signature'),
      conceptSignature(signed, request.body ? String(request.body) : undefined),
      request.url + ' signature mismatch',
    );
  }
});

test('concept requests carry the protocol headers required by the gateway', () => {
  const request = buildAdClaimRequest(CONCEPT_AUTH, 1_700_000_000_000);
  assert.equal(request.headers.dfid, CONCEPT_AUTH.dfid);
  assert.equal(request.headers.mid, CONCEPT_AUTH.mid);
  assert.ok(request.headers.clienttime, 'clienttime header must mirror the query param');
  assert.equal(request.headers['kg-rc'], '1');
  // clienttime 头必须与查询串里的值一致，否则网关会判签名/时序不一致
  const query = new URL(request.url).searchParams;
  assert.equal(request.headers.clienttime, query.get('clienttime'));
});

test('daily claim state is scoped to the account that claimed', () => {
  const now = new Date(2026, 4, 20, 9, 0, 0).getTime();
  // A 号今天领过
  const state = markClaimed(emptyDailyClaim(), 'concept', now, '111');
  assert.equal(claimedToday(state, 'concept', now, '111'), true);
  // B 号今天还没领：不能被 A 号的记录挡住
  assert.equal(claimedToday(state, 'concept', now, '222'), false);
  assert.equal(shouldAutoClaim(state, 'concept', now, '222'), true);
  // 不传 userid 时保持旧行为（只看日期）
  assert.equal(claimedToday(state, 'concept', now), true);
});

test('backoff timer does not carry over to a different account', () => {
  const now = new Date(2026, 4, 20, 9, 0, 0).getTime();
  // A 号刚失败过，处于 30 分钟退避
  const state = markAttempt(emptyDailyClaim(), 'std', now, '111');
  assert.equal(shouldAutoClaim(state, 'std', now + 1000, '111'), false);
  // B 号换号后不受 A 号的退避影响
  assert.equal(shouldAutoClaim(state, 'std', now + 1000, '222'), true);
});

test('empty userid never becomes a wildcard daily owner', () => {
  // 空串 owner 会被 claimedToday 当成「同账号」，一条无主记录就会挡住所有账号。
  const now = new Date(2026, 4, 20, 9, 0, 0).getTime();
  const state = markClaimed(emptyDailyClaim(), 'concept', now, '');
  assert.equal(state.conceptUser, '', 'empty userid must not be written as an owner');
  assert.equal(claimedToday(state, 'concept', now, '999'), true, 'legacy semantics still apply');
  // 但下一次带真实 userid 的写入会补上归属
  const owned = markClaimed(state, 'concept', now, '999');
  assert.equal(owned.conceptUser, '999');
  assert.equal(claimedToday(owned, 'concept', now, '111'), false);
});

test('legacy stored state without owner fields stays usable', () => {
  // 旧版存储没有 conceptUser/stdUser：视为同一账号，不应因升级而丢失当天去重
  const now = new Date(2026, 4, 20, 9, 0, 0).getTime();
  const legacy = parseDailyClaim({
    conceptDay: localDayCode(now),
    stdDay: '',
    conceptAttemptAt: now,
    stdAttemptAt: 0,
  });
  assert.equal(legacy.conceptUser, '');
  assert.equal(claimedToday(legacy, 'concept', now, '999'), true);
});
