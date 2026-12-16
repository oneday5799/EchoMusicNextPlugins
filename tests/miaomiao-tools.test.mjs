import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  ANNUAL_THRESHOLD_DAYS,
  DEFAULT_SETTINGS,
  SPEED_MULTIPLIERS,
  estimateExperience,
  experienceMessage,
  normalizeListeningSpeed,
  normalizeSettings,
  normalizeVipCache,
  pickFmNext,
  pickNextTrack,
  previewMessage,
  resolveSpeed,
  shouldPreview,
  tierFromListeningSpeed,
  tierFromVipDetail,
  toArray,
} from '../plugins/miaomiao-tools/src/settings.ts';
import {
  climaxSegmentsFromModel,
  pickSpeedInterval,
  shouldJumpToStart,
  shouldSkipClimax,
} from '../plugins/miaomiao-tools/src/speedrun.ts';
import { collectMvHashes, pickMvVideo, usableMvUrls } from '../plugins/miaomiao-tools/src/mv.ts';

const NOW = Date.parse('2026-11-28T12:00:00');
const days = (value) => value * 86400000;

test('settings default to all-off and normalize corrupt private values', () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings('nope'), DEFAULT_SETTINGS);
  for (const value of Object.values(DEFAULT_SETTINGS))
    if (typeof value === 'boolean') assert.equal(value, false);
  const normalized = normalizeSettings({
    singleClick: 'yes',
    nextPreview: 1,
    completionExp: true,
    quickToBottom: true,
    vipTier: 'annual-super',
  });
  assert.equal(normalized.singleClick, false);
  assert.equal(normalized.nextPreview, false);
  assert.equal(normalized.completionExp, true);
  assert.equal(normalized.quickToBottom, true);
  assert.equal(normalized.vipTier, 'annual-super');
  assert.equal(normalizeSettings({ vipTier: 'bogus' }).vipTier, 'auto');
  // 旧版本持久化的档位名迁移到四档模型。
  assert.equal(normalizeSettings({ vipTier: 'concept' }).vipTier, 'monthly');
  assert.equal(normalizeSettings({ vipTier: 'super' }).vipTier, 'annual');
  assert.equal(normalizeSettings({ vipTier: 'annual-concept' }).vipTier, 'annual');
  assert.equal(normalizeSettings({ vipTier: 'monthly' }).vipTier, 'monthly');
});

test('toArray accepts host sequence objects and plain arrays', () => {
  assert.deepEqual(toArray([1, 2]), [1, 2]);
  assert.deepEqual(toArray({ 0: 'a', 1: 'b', length: 2 }), ['a', 'b']);
  assert.deepEqual(toArray(null), []);
  assert.deepEqual(toArray({ length: 0 }), []);
  assert.deepEqual(toArray(undefined), []);
});

const row = (title, artist, extra = {}) => ({ title, artistText: artist, ...extra });

test('list loop wraps, sequential stops, single loop repeats, shuffle gives up', () => {
  const rows = [row('A', 'a'), row('B', 'b'), row('C', 'c')];
  assert.deepEqual(pickNextTrack(rows, 0, 0), { title: 'B', artist: 'b' });
  assert.deepEqual(pickNextTrack(rows, 2, 0), { title: 'A', artist: 'a' });
  assert.deepEqual(pickNextTrack(rows, 1, 3), { title: 'C', artist: 'c' });
  assert.equal(pickNextTrack(rows, 2, 3), null);
  assert.deepEqual(pickNextTrack(rows, 1, 1), { title: 'B', artist: 'b' });
  assert.equal(pickNextTrack(rows, 1, 2), null);
  assert.equal(pickNextTrack([], 0, 0), null);
});

test('queued-next wins over ordinary order except for single loop', () => {
  const rows = [row('A', 'a'), row('B', 'b'), row('C', 'c', { queuedNext: true }), row('D', 'd')];
  assert.deepEqual(pickNextTrack(rows, 0, 0), { title: 'C', artist: 'c' });
  assert.deepEqual(pickNextTrack(rows, 0, 3), { title: 'C', artist: 'c' });
  assert.deepEqual(pickNextTrack(rows, 2, 3), { title: 'D', artist: 'd' });
  assert.deepEqual(pickNextTrack(rows, 1, 1), { title: 'B', artist: 'b' });
});

test('current row is never reported as queued-next', () => {
  const rows = [row('A', 'a', { isCurrent: true, queuedNext: true }), row('B', 'b')];
  assert.deepEqual(pickNextTrack(rows, 0, 0), { title: 'B', artist: 'b' });
  // 只有一首歌的列表循环按宿主语义回绕到自己。
  assert.deepEqual(pickNextTrack([row('A', 'a', { isCurrent: true, queuedNext: true })], 0, 0), {
    title: 'A',
    artist: 'a',
  });
  assert.equal(pickNextTrack([row('A', 'a', { isCurrent: true, queuedNext: true })], 0, 3), null);
});

test('FM prefers queued-next, then following queue rows, then side tracks', () => {
  const rows = [row('A', 'a', { isCurrent: true }), row('B', 'b')];
  assert.deepEqual(pickFmNext(rows, 0, []), { title: 'B', artist: 'b' });
  assert.deepEqual(pickFmNext(rows, 0, [{ id: 'x', title: 'X', artist: 'x' }]), {
    title: 'B',
    artist: 'b',
  });
  const queued = [row('A', 'a', { isCurrent: true }), row('Q', 'q', { queuedNext: true })];
  assert.deepEqual(pickFmNext(queued, 0, [{ id: 'x', title: 'X', artist: 'x' }]), {
    title: 'Q',
    artist: 'q',
  });
  const onlyCurrent = [row('A', 'a', { isCurrent: true, resourceId: 'A' })];
  assert.deepEqual(pickFmNext(onlyCurrent, 0, [{ id: 'x', title: 'X', artist: 'x' }]), {
    title: 'X',
    artist: 'x',
  });
  // 缓冲条目与队列行重合时无法区分，直接放弃而不是猜错。
  assert.equal(pickFmNext(onlyCurrent, 0, [{ id: 'A', title: 'A', artist: 'a' }]), null);
  assert.equal(pickFmNext([], 0, []), null);
});

test('preview fires once inside the final five seconds', () => {
  assert.equal(shouldPreview(60000, 60000, false), false);
  assert.equal(shouldPreview(56000, 60000, false), true);
  assert.equal(shouldPreview(55000, 60000, false), true);
  assert.equal(shouldPreview(58000, 60000, false), true);
  assert.equal(shouldPreview(58000, 60000, true), false);
  assert.equal(shouldPreview(1000, 4000, false), false);
  assert.equal(shouldPreview(Number.NaN, 60000, false), false);
});

test('messages keep the requested wording', () => {
  assert.equal(previewMessage({ title: '晴天', artist: '周杰伦' }), '即将播放：晴天 - 周杰伦');
  assert.equal(previewMessage({ title: '晴天', artist: '' }), '即将播放：晴天');
  assert.equal(experienceMessage(5), '本次播放预计增加5经验值');
});

test('experience follows minutes times the resolved multiplier', () => {
  assert.equal(SPEED_MULTIPLIERS.none, 1);
  assert.equal(SPEED_MULTIPLIERS.monthly, 1.5);
  assert.equal(SPEED_MULTIPLIERS.annual, 2);
  assert.equal(SPEED_MULTIPLIERS['annual-super'], 2.5);
  assert.equal(estimateExperience(240000, SPEED_MULTIPLIERS.none), 4);
  assert.equal(estimateExperience(240000, SPEED_MULTIPLIERS.monthly), 6);
  assert.equal(estimateExperience(240000, SPEED_MULTIPLIERS.annual), 8);
  assert.equal(estimateExperience(240000, SPEED_MULTIPLIERS['annual-super']), 10);
  assert.equal(estimateExperience(60000, SPEED_MULTIPLIERS.monthly), 2);
  assert.equal(estimateExperience(0, SPEED_MULTIPLIERS.none), 0);
  assert.equal(estimateExperience(Number.NaN, SPEED_MULTIPLIERS.none), 0);
  // 未知/非法倍率按 1× 保守估算。
  assert.equal(estimateExperience(240000, Number.NaN), 4);
  assert.equal(estimateExperience(240000, 0), 4);
});

test('VIP cache normalization tolerates missing, corrupt and legacy data', () => {
  assert.deepEqual(normalizeVipCache(null), {
    userId: '',
    fetchedAt: 0,
    detail: null,
    listeningSpeed: null,
  });
  assert.deepEqual(normalizeVipCache({ userId: 7, fetchedAt: 'x', detail: [] }), {
    userId: '',
    fetchedAt: 0,
    detail: null,
    listeningSpeed: null,
  });
  const detail = { vip_type_code: 6 };
  assert.deepEqual(normalizeVipCache({ userId: '7', fetchedAt: 10, detail }), {
    userId: '7',
    fetchedAt: 10,
    detail,
    listeningSpeed: null,
  });
  // 旧缓存没有 listeningSpeed；字符串数值也接受。
  assert.equal(normalizeVipCache({ listeningSpeed: '1.5' }).listeningSpeed, 1.5);
  assert.equal(normalizeVipCache({ listeningSpeed: 0 }).listeningSpeed, null);
  assert.equal(normalizeVipCache({ listeningSpeed: -1 }).listeningSpeed, null);
});

test('p_speed from userGradeInfo wins over structure inference', () => {
  const freeTrial = {
    user_type_code: 0,
    vip_type_code: 0,
    products: [{ business: 'concept', product: 'svip', active: true, paid: false }],
  };
  // 服务端 p_speed 是权威值：即使结构看起来是免费试用，也按 1.5× 计。
  assert.deepEqual(resolveSpeed(freeTrial, 1.5, NOW), {
    tier: 'monthly',
    multiplier: 1.5,
    known: true,
    source: 'account',
  });
  // p_speed 为 1 时也不能被结构推断抬成 1.5×/2×。
  assert.equal(resolveSpeed({ user_type_code: 13 }, 1, NOW).tier, 'none');
  assert.equal(resolveSpeed({ user_type_code: 21, annual_type_code: 21 }, 2, NOW).tier, 'annual');
  assert.equal(tierFromListeningSpeed(1), 'none');
  assert.equal(tierFromListeningSpeed(1.5), 'monthly');
  assert.equal(tierFromListeningSpeed(2), 'annual');
  assert.equal(tierFromListeningSpeed(2.5), 'annual-super');
  assert.equal(tierFromListeningSpeed(0), null);
  assert.equal(tierFromListeningSpeed(Number.NaN), null);
  // 非四档的未知倍率：档位取最近的已知档，倍率保留服务端原值。
  assert.deepEqual(resolveSpeed(null, 3, NOW), {
    tier: 'annual-super',
    multiplier: 3,
    known: true,
    source: 'account',
  });
  assert.equal(normalizeListeningSpeed('2'), 2);
  // 无任何会员数据时保持未知，而不是伪装成非会员。
  assert.deepEqual(resolveSpeed(null, null, NOW), {
    tier: 'none',
    multiplier: 1,
    known: false,
    source: 'unknown',
  });
  assert.equal(resolveSpeed({}, null, NOW).known, false);
});

test('free, trial, monthly and annual concept memberships map to four tiers', () => {
  const concept = (extra) => ({
    user_type_code: 0,
    vip_type_code: 0,
    products: [
      { business: 'concept', product: 'svip', active: true, ...extra },
      { business: 'concept', product: 'tvip', active: true, paid: true },
    ],
  });
  // 免费/试用概念版 VIP 不加速。
  assert.equal(tierFromVipDetail(concept({ paid: false, year_code: 0 }), NOW), 'none');
  assert.equal(tierFromVipDetail(concept({ paid_code: 0, year_code: 0 }), NOW), 'none');
  assert.equal(tierFromVipDetail(concept({ active: false, paid: true }), NOW), 'none');
  // 付费月费 1.5×，付费年费 2×。
  assert.equal(tierFromVipDetail(concept({ paid: true, year_code: 0 }), NOW), 'monthly');
  assert.equal(tierFromVipDetail(concept({ paid_code: 1, year_code: 1 }), NOW), 'annual');
  assert.equal(
    tierFromVipDetail(concept({ active_code: 1, paid_code: 1, year_code: 0 }), NOW),
    'monthly',
  );
  // 旧宿主没有 paid/year_code：按到期时间兜底，≥300 天算年费。
  const longExpiry = new Date(NOW + days(ANNUAL_THRESHOLD_DAYS) + days(1)).toISOString();
  const shortExpiry = new Date(NOW + days(30)).toISOString();
  assert.equal(tierFromVipDetail(concept({ expires_at: longExpiry }), NOW), 'annual');
  assert.equal(tierFromVipDetail(concept({ expires_at: shortExpiry }), NOW), 'monthly');
  // 同一条响应里有多条 svip 时，取其中有效的最高档。
  assert.equal(
    tierFromVipDetail(
      {
        products: [
          { business: 'concept', product: 'svip', active: false, paid: true, year_code: 1 },
          { business: 'concept', product: 'svip', active: true, paid: true, year_code: 0 },
          { business: 'concept', product: 'svip', active: true, paid: true, year_code: 1 },
        ],
      },
      NOW,
    ),
    'annual',
  );
  // 已过期的概念版会员不参与。
  assert.equal(
    tierFromVipDetail(concept({ paid: true, expires_at: '2026-01-02T03:04:05' }), NOW),
    'none',
  );
  // user_type=64（仅概念版付费）不算主站会员，档位仍由概念版结构决定。
  assert.equal(
    tierFromVipDetail(
      {
        user_type_code: 64,
        vip_type_code: 0,
        products: [
          { business: 'concept', product: 'svip', active: true, paid: true, year_code: 0 },
        ],
      },
      NOW,
    ),
    'monthly',
  );
});

test('main-site VIP identity maps monthly/annual and deluxe/super correctly', () => {
  const detail = (extra) => ({
    user_type_code: 0,
    vip_type_code: 0,
    products: [],
    ...extra,
  });
  // 普通月费 1.5×；普通年费 2×。
  assert.equal(
    tierFromVipDetail(detail({ user_type_code: 13, annual_type_code: 0 }), NOW),
    'monthly',
  );
  assert.equal(
    tierFromVipDetail(detail({ user_type_code: 13, annual_type_code: 13 }), NOW),
    'annual',
  );
  assert.equal(
    tierFromVipDetail(detail({ user_type_code: 13, annual_type_code: 5 }), NOW),
    'annual',
  );
  // 豪华/超级月费 2×；年费超级 2.5×。
  assert.equal(
    tierFromVipDetail(detail({ user_type_code: 21, annual_type_code: 0 }), NOW),
    'annual',
  );
  assert.equal(
    tierFromVipDetail(detail({ user_type_code: 21, annual_type_code: 21 }), NOW),
    'annual-super',
  );
  assert.equal(
    tierFromVipDetail(detail({ user_type_code: 149, annual_type_code: 21 }), NOW),
    'annual-super',
  );
  // 超级年费身份为 5/13（送时长而非年购）时仍只有 2×。
  assert.equal(
    tierFromVipDetail(detail({ user_type_code: 21, annual_type_code: 5 }), NOW),
    'annual',
  );
  // vip_type 6 是豪华主会员，月费也应有 2×（旧实现误判成 1.5×）。
  assert.equal(
    tierFromVipDetail(
      detail({
        vip_type_code: 6,
        annual_type_code: 0,
        deluxe_expires_at: '2027-01-02T03:04:05',
      }),
      NOW,
    ),
    'annual',
  );
  assert.equal(
    tierFromVipDetail(
      detail({
        vip_type_code: 6,
        annual_type_code: 13,
        deluxe_expires_at: '2027-01-02T03:04:05',
      }),
      NOW,
    ),
    'annual',
  );
  // 主站与概念版同时存在时取更高倍率。
  const both = detail({
    user_type_code: 13,
    annual_type_code: 0,
    products: [{ business: 'concept', product: 'svip', active: true, paid: true, year_code: 1 }],
  });
  assert.equal(tierFromVipDetail(both, NOW), 'annual');
  // 到期时间已过的主站会员不算持有。
  assert.equal(
    tierFromVipDetail(
      detail({ user_type_code: 13, deluxe_expires_at: '2026-01-02T03:04:05' }),
      NOW,
    ),
    'none',
  );
  // 过期超级身份不能掉回普通年费档。
  assert.equal(
    tierFromVipDetail(
      detail({
        user_type_code: 21,
        annual_type_code: 21,
        super_expires_at: '2026-01-02T03:04:05',
      }),
      NOW,
    ),
    'none',
  );
  // 仅豪华身份没有 annual_type_code 时，超长到期只算年费豪华 2×，不能借超级段抬到 2.5×。
  assert.equal(
    tierFromVipDetail(
      detail({
        vip_type_code: 6,
        deluxe_expires_at: new Date(NOW + days(ANNUAL_THRESHOLD_DAYS) + days(1)).toISOString(),
        super_expires_at: new Date(NOW + days(ANNUAL_THRESHOLD_DAYS) + days(1)).toISOString(),
      }),
      NOW,
    ),
    'annual',
  );
});

test('fallback annual detection uses expiry only when explicit year fields are absent', () => {
  const annualSuper = {
    user_type_code: 21,
    super_expires_at: new Date(NOW + days(ANNUAL_THRESHOLD_DAYS) + days(1)).toISOString(),
  };
  assert.equal(tierFromVipDetail(annualSuper, NOW), 'annual-super');
  // annual_type_code=0 已明确是非年费，不再用超长到期时间抬成 2.5×。
  assert.equal(tierFromVipDetail({ ...annualSuper, annual_type_code: 0 }, NOW), 'annual');
  // 旧宿主没有 annual_type_code 时，普通会员也按到期时间兜底年费档。
  const longExpiry = new Date(NOW + days(ANNUAL_THRESHOLD_DAYS) + days(1)).toISOString();
  const shortExpiry = new Date(NOW + days(30)).toISOString();
  assert.equal(
    tierFromVipDetail({ user_type_code: 13, deluxe_expires_at: longExpiry }, NOW),
    'annual',
  );
  assert.equal(
    tierFromVipDetail({ user_type_code: 13, deluxe_expires_at: shortExpiry }, NOW),
    'monthly',
  );
  assert.equal(
    tierFromVipDetail(
      { user_type_code: 13, annual_type_code: 0, deluxe_expires_at: longExpiry },
      NOW,
    ),
    'monthly',
  );
  // 没有 user_type/vip_type 身份码时，不能仅凭超级段到期时间认定主站会员。
  assert.equal(tierFromVipDetail({ super_expires_at: '2027-01-02T03:04:05' }, NOW), 'none');
});

test('manual tier overrides both p_speed and structure inference', () => {
  const superDetail = { user_type_code: 21, annual_type_code: 21 };
  assert.deepEqual(resolveSpeed(superDetail, 2.5, NOW, 'none'), {
    tier: 'none',
    multiplier: 1,
    known: true,
    source: 'manual',
  });
  assert.deepEqual(resolveSpeed(null, null, NOW, 'annual-super'), {
    tier: 'annual-super',
    multiplier: 2.5,
    known: true,
    source: 'manual',
  });
  assert.equal(resolveSpeed(superDetail, null, NOW, 'auto').source, 'membership');
});

// ── 速刷模式 ──

test('settings expose the speedrun switch and normalize strictly', () => {
  assert.equal(DEFAULT_SETTINGS.speedrun, false);
  assert.equal(normalizeSettings({ speedrun: true }).speedrun, true);
  assert.equal(normalizeSettings({ speedrun: 'yes' }).speedrun, false);
  assert.equal(normalizeSettings({}).speedrun, false);
});

test('host climax markers convert normalized fractions against live duration', () => {
  const model = (rows) => ({
    count: rows.length,
    row: (index) => rows[index] ?? {},
  });
  // 宿主输出 0–1 比例；乘回调/实时快照的 durationMs 得到毫秒。
  assert.deepEqual(climaxSegmentsFromModel(model([{ start: 0.61, end: 0.92 }]), 100000), [
    { startMs: 61000, endMs: 92000 },
  ]);
  // start===end 表示单点，不在模型读取层丢弃。
  assert.deepEqual(climaxSegmentsFromModel(model([{ start: 0.5, end: 0.5 }]), 60000), [
    { startMs: 30000, endMs: 30000 },
  ]);
  // 无数据 count=0、越界 row={} 或缺字段：按无高潮处理。
  assert.deepEqual(climaxSegmentsFromModel(model([]), 60000), []);
  assert.deepEqual(climaxSegmentsFromModel(model([{}]), 60000), []);
  assert.deepEqual(climaxSegmentsFromModel(null, 60000), []);
  assert.deepEqual(climaxSegmentsFromModel(model([{ start: 0.5, end: 0.5 }]), 0), []);
  // 越界访问返回空对象；读取层只转换宿主已归一化的合法行。
  const shortModel = { count: 1, row: () => ({}) };
  assert.deepEqual(climaxSegmentsFromModel(shortModel, 60000), []);
});

test('pickSpeedInterval keeps the earliest segment and validates against the live duration', () => {
  const segments = [
    { startMs: 10000, endMs: 20000 },
    { startMs: 61000, endMs: 92000 },
    { startMs: 150000, endMs: 180000 },
  ];
  // 多段高潮取最早一段（对齐宿主进度条上第一组标记，即通常意义的副歌）。
  assert.deepEqual(pickSpeedInterval(segments, 0), { startMs: 10000, endMs: 20000 });
  assert.deepEqual(pickSpeedInterval(segments, 100000), { startMs: 10000, endMs: 20000 });
  // 与宿主 PlaybackClimaxModel 同款校验：start<=0 与起点越界的区间丢弃。
  assert.deepEqual(
    pickSpeedInterval(
      [
        { startMs: 0, endMs: 92000 },
        { startMs: 61000, endMs: 92000 },
      ],
      100000,
    ),
    { startMs: 61000, endMs: 92000 },
  );
  // 结束点超出时长时截断。
  assert.deepEqual(pickSpeedInterval([{ startMs: 90000, endMs: 120000 }], 100000), {
    startMs: 90000,
    endMs: 100000,
  });
  assert.equal(pickSpeedInterval([{ startMs: 150000, endMs: 180000 }], 100000), null);
  assert.equal(pickSpeedInterval([{ startMs: 0, endMs: 5000 }], 0), null);
  assert.equal(pickSpeedInterval([{ startMs: 30000, endMs: 30000 }], 60000), null);
  // 无效早期标记不能挡住后面的可用高潮段。
  assert.deepEqual(
    pickSpeedInterval(
      [
        { startMs: 5000, endMs: 4000 },
        { startMs: 10000, endMs: 20000 },
      ],
      60000,
    ),
    { startMs: 10000, endMs: 20000 },
  );
  assert.equal(pickSpeedInterval([], 60000), null);
});

test('skip fires at the chorus end and jumps only before the chorus start', () => {
  const segment = { startMs: 61000, endMs: 92000 };
  assert.equal(shouldSkipClimax(91900, segment), false);
  assert.equal(shouldSkipClimax(92000, segment), true);
  assert.equal(shouldSkipClimax(120000, segment), true);
  assert.equal(shouldSkipClimax(Number.NaN, segment), false);
  assert.equal(shouldJumpToStart(0, segment), true);
  assert.equal(shouldJumpToStart(60000, segment), true);
  assert.equal(shouldJumpToStart(60700, segment), true);
  // 200ms 容差内不重复跳转，避免在跳转点附近抖动。
  assert.equal(shouldJumpToStart(60900, segment), false);
  assert.equal(shouldJumpToStart(70000, segment), false);
});

// ── MV音频 ──

test('settings expose the MV audio switch and normalize strictly', () => {
  assert.equal(DEFAULT_SETTINGS.mvAudio, false);
  assert.equal(normalizeSettings({ mvAudio: true }).mvAudio, true);
  assert.equal(normalizeSettings({ mvAudio: 'yes' }).mvAudio, false);
  assert.equal(normalizeSettings({}).mvAudio, false);
});

test('MV video selection keeps eligible ranked entries only', () => {
  const videos = [
    // 不可兜底、时长缺失、无片源的条目全部淘汰。
    {
      audio_fallback_eligible: false,
      duration_ms: 200000,
      recommendation_code: 9,
      sources: [{ hash: 'a' }],
    },
    {
      audio_fallback_eligible: true,
      duration_ms: 0,
      recommendation_code: 5,
      sources: [{ hash: 'b' }],
    },
    { audio_fallback_eligible: true, duration_ms: 200000, recommendation_code: 3, sources: [] },
    {
      audio_fallback_eligible: true,
      duration_ms: 210000,
      recommendation_code: 7,
      sources: [{ hash: 'd' }],
    },
    {
      audio_fallback_eligible: true,
      duration_ms: 200000,
      recommendation_code: 4,
      sources: [{ hash: 'e' }],
    },
  ];
  assert.equal(pickMvVideo(videos).recommendation_code, 7);
  assert.equal(pickMvVideo([]), null);
  assert.equal(pickMvVideo(null), null);
  // 缺推荐码的唯一条目按 0 处理，仍会被选中。
  assert.equal(
    pickMvVideo([{ audio_fallback_eligible: true, duration_ms: 1, sources: [{ hash: 'x' }] }])
      .recommendation_code,
    undefined,
  );
});

test('MV candidate hashes order by codec extremes and dedupe', () => {
  const video = {
    sources: [
      { hash: 'h264-1080', codec: 'H.264', width: 1920, height: 1080, size_bytes: 500 },
      { hash: 'h264-480', codec: 'H.264', width: 854, height: 480, size_bytes: 100 },
      { hash: 'h264-360', codec: 'H.264', width: 640, height: 360, size_bytes: 90 },
      { hash: 'h265-1080', codec: 'H.265', width: 1920, height: 1080, size_bytes: 400 },
      { hash: 'mkv-1080', codec: 'MKV', width: 1920, height: 1080, size_bytes: 600 },
      // 大小写不同视为同一哈希；空哈希丢弃。
      { hash: 'H264-480', codec: 'H.264', width: 640, height: 360, size_bytes: 80 },
      { hash: '   ', codec: 'H.264' },
    ],
  };
  // 与宿主一致：先按编码顺序取每种编码的最高/最低分辨率，再补中间档。
  assert.deepEqual(collectMvHashes(video), [
    'h264-1080',
    'h264-360',
    'h265-1080',
    'mkv-1080',
    'h264-480',
  ]);
  assert.deepEqual(collectMvHashes(video, 2), ['h264-1080', 'h264-360']);
  assert.deepEqual(collectMvHashes(null), []);
  assert.deepEqual(collectMvHashes({}), []);
});

test('usable MV URLs keep http(s) only, primary first and deduped', () => {
  assert.deepEqual(
    usableMvUrls({
      url: 'https://a.example/1.mp4',
      backup_urls: ['http://b.example/2.mp4', 'ftp://x.example/3.mp4', 'https://a.example/1.mp4'],
    }),
    ['https://a.example/1.mp4', 'http://b.example/2.mp4'],
  );
  assert.deepEqual(usableMvUrls({ url: '/local/path.mp4' }), []);
  assert.deepEqual(usableMvUrls(null), []);
  assert.deepEqual(usableMvUrls(undefined), []);
  // 宿主序列对象形态的 backup_urls 也接受。
  assert.deepEqual(
    usableMvUrls({ url: 'https://a/1', backup_urls: { 0: 'https://b/2', length: 1 } }),
    ['https://a/1', 'https://b/2'],
  );
});

test('plugin QML stays on QtQuick.Controls.Basic like the host deployment', async () => {
  // 宿主发布包只部署 Basic 样式（连同 Overlay），基础 QtQuick.Controls 插件不随包分发。
  const directory = new URL('../plugins/miaomiao-tools/qml/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith('.qml'));
  assert.ok(names.includes('MvQualityInjector.qml'));
  let checked = 0;
  for (const name of names) {
    const source = await readFile(new URL(name, directory), 'utf8');
    for (const match of source.matchAll(/^import\s+([^\s]+)/gm)) {
      const moduleName = match[1];
      if (!moduleName.startsWith('QtQuick.Controls')) continue;
      assert.equal(moduleName, 'QtQuick.Controls.Basic', `${name} imports ${moduleName}`);
      checked += 1;
    }
  }
  assert.ok(checked > 0);
});
