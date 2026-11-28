import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANNUAL_THRESHOLD_DAYS,
  DEFAULT_SETTINGS,
  VIP_MULTIPLIERS,
  estimateExperience,
  experienceMessage,
  normalizeSettings,
  normalizeVipCache,
  pickFmNext,
  pickNextTrack,
  previewMessage,
  resolveTier,
  shouldPreview,
  toArray,
} from '../plugins/miaomiao-tools/src/settings.ts';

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

test('experience follows minutes times the VIP multiplier', () => {
  assert.equal(VIP_MULTIPLIERS.none, 1);
  assert.equal(VIP_MULTIPLIERS.concept, 1.5);
  assert.equal(VIP_MULTIPLIERS.super, 2);
  assert.equal(VIP_MULTIPLIERS['annual-concept'], 2);
  assert.equal(VIP_MULTIPLIERS['annual-super'], 2.5);
  assert.equal(estimateExperience(240000, 'none'), 4);
  assert.equal(estimateExperience(240000, 'concept'), 6);
  assert.equal(estimateExperience(240000, 'super'), 8);
  assert.equal(estimateExperience(240000, 'annual-super'), 10);
  assert.equal(estimateExperience(60000, 'concept'), 2);
  assert.equal(estimateExperience(0, 'none'), 0);
  assert.equal(estimateExperience(Number.NaN, 'none'), 0);
});

test('VIP cache normalization tolerates missing or corrupt data', () => {
  assert.deepEqual(normalizeVipCache(null), { userId: '', fetchedAt: 0, detail: null });
  assert.deepEqual(normalizeVipCache({ userId: 7, fetchedAt: 'x', detail: [] }), {
    userId: '',
    fetchedAt: 0,
    detail: null,
  });
  const detail = { vip_type_code: 6 };
  assert.deepEqual(normalizeVipCache({ userId: '7', fetchedAt: 10, detail }), {
    userId: '7',
    fetchedAt: 10,
    detail,
  });
});

test('auto tier reads super, deluxe, concept and annual from userVipDetail', () => {
  assert.equal(resolveTier(null, NOW), 'none');
  assert.equal(resolveTier({ user_type_code: 0, vip_type_code: 0, products: [] }, NOW), 'none');
  const superVip = {
    user_type_code: 16,
    super_expires_at: '2027-01-02T03:04:05',
    products: [],
  };
  assert.equal(resolveTier(superVip, NOW), 'super');
  const deluxe = {
    user_type_code: 0,
    vip_type_code: 6,
    deluxe_expires_at: '2027-01-02T03:04:05',
    products: [],
  };
  assert.equal(resolveTier(deluxe, NOW), 'concept');
  const concept = {
    user_type_code: 0,
    vip_type_code: 0,
    products: [
      { product: 'svip', active: true, expires_at: '2027-01-02T03:04:05' },
      { product: 'tvip', active: true, expires_at: '2028-01-02T03:04:05' },
    ],
  };
  assert.equal(resolveTier(concept, NOW), 'concept');
  // 到期时间已过不算持有。
  assert.equal(
    resolveTier({ vip_type_code: 6, deluxe_expires_at: '2026-01-02T03:04:05' }, NOW),
    'none',
  );
  // active_code 形式与 active 等价。
  assert.equal(
    resolveTier(
      { products: [{ product: 'svip', active_code: 1, expires_at: '2027-01-02T03:04:05' }] },
      NOW,
    ),
    'concept',
  );
});

test('long memberships are treated as annual, manual override wins', () => {
  const annualSuper = {
    user_type_code: 16,
    super_expires_at: new Date(NOW + days(ANNUAL_THRESHOLD_DAYS) + days(1)).toISOString(),
  };
  assert.equal(resolveTier(annualSuper, NOW), 'annual-super');
  const annualConcept = {
    products: [
      {
        product: 'svip',
        active: true,
        expires_at: new Date(NOW + days(ANNUAL_THRESHOLD_DAYS) + days(1)).toISOString(),
      },
    ],
  };
  assert.equal(resolveTier(annualConcept, NOW), 'annual-concept');
  assert.equal(resolveTier(annualSuper, NOW, 'none'), 'none');
  assert.equal(resolveTier(null, NOW, 'annual-super'), 'annual-super');
  assert.equal(resolveTier({ user_type_code: 16 }, NOW, 'auto'), 'none');
});
