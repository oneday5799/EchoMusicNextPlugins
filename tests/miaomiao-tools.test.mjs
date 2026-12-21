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
import {
  mergeQuickRow,
  normalizeQuickRows,
  quickErrorMessage,
  quickRowViews,
} from '../plugins/miaomiao-tools/src/quickswitch.ts';

const NOW = Date.parse('2026-11-28T12:00:00');
const days = (value) => value * 86400000;

// ── QML 源码抽取工具 ──
// 这些插件的 QML 不参与编译、也不会被任何测试执行；下面几个抽取器把「写在 QML 里的
// 决策函数」搬到 Node 里真跑一遍，这样行同步之类的逻辑拿到的是行为锁而不是正则文本锁。

/** 从 from 起按大括号配平截出一段源码（含首尾）。 */
function qmlBraced(source, from) {
  const open = source.indexOf('{', from);
  assert.notEqual(open, -1, `从 ${from} 起找不到 "{"`);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(from, index + 1);
    }
  }
  return assert.fail('大括号未配平');
}

/** 收集 QML 里某些共享控件的实例块（只在行首缩进处匹配声明，避开 tone: EchoTag.Custom）。 */
function qmlControlBlocks(source, names) {
  const pattern = new RegExp(`(^|\\n)([ \\t]*)(${names.join('|')})[ \\t]*\\{`, 'g');
  const blocks = [];
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const at = match.index + match[0].indexOf(match[3]);
    const text = qmlBraced(source, at);
    blocks.push({
      name: match[3],
      objectName: /objectName:\s*"([^"]*)"/.exec(text)?.[1] ?? '(无 objectName)',
      text,
    });
  }
  return blocks;
}

/** 抽出 QML 里的函数源码，顺手去掉 QML 类型标注，使其能作为合法 JS 执行。 */
function qmlFunction(source, name) {
  const match = new RegExp(`(^|\\n)\\s*function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `QML 里找不到函数 ${name}`);
  const text = qmlBraced(source, match.index + match[0].indexOf('function'));
  const brace = text.indexOf('{');
  const signature = text.slice(0, brace);
  const params = signature
    .slice(signature.indexOf('(') + 1, signature.lastIndexOf(')'))
    .split(',')
    .map((part) => part.split(':')[0].trim())
    .filter(Boolean)
    .join(', ');
  return `function ${name}(${params}) ${text.slice(brace)}`;
}

/** 假的 ListModel：只实现同步用到的接口，并记录每种操作的调用顺序。 */
function fakeListModel(entries = []) {
  let seq = 0;
  const rows = entries.map((entry) => tag(entry));
  const ops = [];
  function tag(row) {
    const copy = { ...row };
    Object.defineProperty(copy, '__seq', { value: (seq += 1) });
    return copy;
  }
  return {
    rows,
    ops,
    get count() {
      return rows.length;
    },
    get(index) {
      return rows[index];
    },
    setProperty(index, key, value) {
      ops.push(['setProperty', index, key, value]);
      rows[index][key] = value;
    },
    insert(index, value) {
      ops.push(['insert', index, value.installId]);
      rows.splice(index, 0, tag(value));
    },
    remove(index) {
      ops.push(['remove', index, rows[index]?.installId]);
      rows.splice(index, 1);
    },
    /** 当前行序（按 installId）。 */
    ids() {
      return rows.map((row) => row.installId);
    },
    /** 某个 installId 现在对应的行对象序号；行对象被销毁重建时它会变。 */
    identity(id) {
      return rows.find((row) => row.installId === id)?.__seq;
    },
    calls(kind) {
      return ops.filter((op) => op[0] === kind);
    },
  };
}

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
    quickSwitch: 'yes',
    vipTier: 'annual-super',
  });
  assert.equal(normalized.singleClick, false);
  assert.equal(normalized.nextPreview, false);
  assert.equal(normalized.completionExp, true);
  assert.equal(normalized.quickToBottom, true);
  assert.equal(normalized.quickSwitch, false);
  assert.equal(normalizeSettings({ quickSwitch: true }).quickSwitch, true);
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
  assert.equal(shouldPreview(60000, 60000), false);
  assert.equal(shouldPreview(56000, 60000), true);
  assert.equal(shouldPreview(55000, 60000), true);
  assert.equal(shouldPreview(58000, 60000), true);
  assert.equal(shouldPreview(1000, 4000), false);
  assert.equal(shouldPreview(Number.NaN, 60000), false);
  // 第三个位置参数是提前量，不再是调用方永远传 false 的 shown 形参：
  // 「同一首歌只提示一次」由 entry.ts 的 activeTrack.previewShown 负责，见激活用例。
  assert.equal(shouldPreview(54000, 60000, 7000), true);
  assert.equal(shouldPreview(54000, 60000), false);
});

// 纯决策模块里的类型转换助手只留 settings.ts 一份，避免同名不同味的实现漂移。
test('string and number coercions live only in settings.ts', async () => {
  const read = (name) =>
    readFile(new URL(`../plugins/miaomiao-tools/${name}`, import.meta.url), 'utf8');
  for (const file of ['src/quickswitch.ts', 'src/mv.ts', 'src/speedrun.ts']) {
    const source = await read(file);
    assert.equal(
      /const\s+(text|toNumber|finiteNumber)\s*=/.test(source),
      false,
      `${file} 不该自带本地转换助手`,
    );
  }
  const settings = await read('src/settings.ts');
  assert.match(settings, /export const text = /);
  assert.match(settings, /export const trimText = /);
  assert.match(settings, /export const finiteNumber = /);
  // 去掉空白语义的调用点必须显式改写，而不是悄悄换味。
  assert.match(await read('src/quickswitch.ts'), /trimText\(row\.installationId\)/);
  assert.match(await read('src/mv.ts'), /finiteNumber\(source\.width\)/);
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

const quickCatalogRow = (installationId, overrides = {}) => ({
  installationId,
  id: 'com.example.' + installationId,
  name: 'Plugin ' + installationId,
  version: '1.2.0',
  enabled: true,
  state: 'Active',
  canToggle: true,
  reason: '',
  ...overrides,
});

test('quick-switch catalog keeps contract fields and drops unusable rows', () => {
  const rows = normalizeQuickRows([
    quickCatalogRow('inst-a', { path: '/secret/dir', entry: 'entry.mjs' }),
    quickCatalogRow('', { name: 'missing installationId' }),
    null,
    'nope',
    quickCatalogRow('inst-b', { state: 'Failed', enabled: false }),
    // 同一安装实例重复出现时以最后一份为准（宿主已合并，这里只是防御）。
    quickCatalogRow('inst-a', { version: '1.3.0' }),
  ]);
  assert.deepEqual(rows, [
    {
      installationId: 'inst-a',
      id: 'com.example.inst-a',
      name: 'Plugin inst-a',
      version: '1.3.0',
      enabled: true,
      state: 'Active',
      canToggle: true,
      reason: '',
    },
    {
      installationId: 'inst-b',
      id: 'com.example.inst-b',
      name: 'Plugin inst-b',
      version: '1.2.0',
      enabled: false,
      state: 'Failed',
      canToggle: true,
      reason: '',
    },
  ]);

  // 宿主序列对象与缺名条目也能读；名称缺失时退到插件 ID，再退到安装实例 ID。
  assert.deepEqual(
    normalizeQuickRows({
      0: { installationId: 'inst-c', name: '  ', id: 'plug.c', enabled: 'yes' },
      length: 1,
    }).map((row) => [row.name, row.enabled]),
    [['plug.c', false]],
  );
  assert.deepEqual(normalizeQuickRows({ installationId: 'x' }), []);
  assert.deepEqual(normalizeQuickRows(null), []);
  assert.deepEqual(normalizeQuickRows(undefined), []);
  assert.deepEqual(normalizeQuickRows('nope'), []);
});

test('quick-switch merge replaces in place and appends unseen installs', () => {
  const base = normalizeQuickRows([quickCatalogRow('a'), quickCatalogRow('b')]);
  const merged = mergeQuickRow(base, quickCatalogRow('a', { enabled: false, state: 'Disabled' }));
  assert.deepEqual(
    merged.map((row) => [row.installationId, row.enabled]),
    [
      ['a', false],
      ['b', true],
    ],
  );
  const appended = mergeQuickRow(merged, quickCatalogRow('c'));
  assert.deepEqual(
    appended.map((row) => row.installationId),
    ['a', 'b', 'c'],
  );
  // 无效写入不改目录，且返回新数组。
  assert.notEqual(mergeQuickRow(base, null), base);
  assert.deepEqual(mergeQuickRow(base, null), base);
  assert.deepEqual(mergeQuickRow(base, { installationId: '' }), base);
});

test('quick-switch views bind the switch to enabled and the badge to state', () => {
  const views = quickRowViews(
    normalizeQuickRows([
      quickCatalogRow('running'),
      quickCatalogRow('loading', { state: 'Activating' }),
      quickCatalogRow('broken', { state: 'Failed' }),
      quickCatalogRow('off', { enabled: false, state: 'Disabled' }),
      quickCatalogRow('self', { reason: 'SelfTarget', canToggle: false }),
      quickCatalogRow('busy', { reason: 'Busy', canToggle: false, state: 'Blocked' }),
    ]),
  );
  assert.deepEqual(
    views.map((view) => [view.installationId, view.enabled, view.active, view.toggleable]),
    [
      ['running', true, true, true],
      ['loading', true, false, true],
      ['broken', true, false, true],
      ['off', false, false, true],
      ['self', true, true, false],
      ['busy', true, false, false],
    ],
  );
  const label = Object.fromEntries(views.map((view) => [view.installationId, view.hint]));
  assert.equal(label.running, '运行中');
  assert.equal(label.loading, '加载中');
  assert.equal(label.broken, '加载失败');
  assert.equal(label.off, '已停用');
  // 针对这一行的持久原因覆盖运行状态；Busy 是宿主的全局瞬时锁，不该盖掉这一行自己的状态。
  assert.equal(label.self, '这是本插件，请在宿主管理页操作');
  assert.equal(label.busy, '依赖阻塞');
});

test('quick-switch marks only the in-flight row as saving', () => {
  const rows = normalizeQuickRows([
    quickCatalogRow('a'),
    quickCatalogRow('b', { reason: 'Busy', canToggle: false, state: 'Activating' }),
    quickCatalogRow('c'),
  ]);
  assert.deepEqual(
    quickRowViews(rows, 'b').map((view) => view.hint),
    ['运行中', '正在保存…', '运行中'],
  );
  // 没有在途写入时没人被标成保存中，Busy 也不盖掉这一行的运行状态。
  assert.deepEqual(
    quickRowViews(rows).map((view) => view.hint),
    ['运行中', '加载中', '运行中'],
  );
  // 未知安装实例不牵连其它行。
  assert.deepEqual(
    quickRowViews(rows, 'missing').map((view) => view.hint),
    ['运行中', '加载中', '运行中'],
  );
});

test('quick-switch errors explain host refusals without leaking raw codes', () => {
  assert.match(quickErrorMessage('CallerDependency'), /宿主管理页/);
  assert.match(quickErrorMessage('CallerConflict'), /宿主管理页/);
  assert.match(quickErrorMessage('SelfTarget'), /本插件/);
  assert.match(quickErrorMessage('NotFound'), /重新打开/);
  assert.match(quickErrorMessage('TargetChanged'), /重新打开/);
  assert.match(quickErrorMessage('PermissionDenied'), /授权/);
  assert.match(quickErrorMessage('CapabilityDenied'), /授权/);
  assert.match(quickErrorMessage('Busy'), /稍后/);
  assert.match(quickErrorMessage('StorageError'), /保存/);
  assert.equal(quickErrorMessage(''), '切换失败');
  assert.equal(quickErrorMessage('Whatever'), '切换失败');
  assert.equal(quickErrorMessage(undefined), '切换失败');
});

test('plugin QML stays on QtQuick.Controls.Basic like the host deployment', async () => {
  // 宿主发布包只部署 Basic 样式（连同 Overlay），基础 QtQuick.Controls 插件不随包分发。
  const directory = new URL('../plugins/miaomiao-tools/qml/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith('.qml'));
  assert.ok(names.includes('MvQualityInjector.qml'));
  assert.ok(names.includes('QuickSwitchDialog.qml'));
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

test('quick-switch dialog body renders published rows and toggles by command', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/QuickSwitchDialog.qml', import.meta.url),
    'utf8',
  );
  // 宿主弹窗正文必须声明这两个必需属性。
  assert.match(source, /required property EchoPluginContext plugin/);
  assert.match(source, /required property EchoPluginDialog dialog/);
  // 数据只来自 ui.state，启停只走命令：正文不直接碰 ctx.pluginManagement。
  assert.match(source, /plugin\.ui\.state/);
  assert.match(source, /quickSwitchRows/);
  assert.match(source, /quickSwitchPending/);
  assert.match(source, /"miaomiao\.quickToggle"/);
  assert.match(source, /installationId: /);
  assert.ok(source.includes('EchoSwitch'), 'rows use the host switch control');
});

test('quick-switch rows are patched in place instead of rebuilt', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/QuickSwitchDialog.qml', import.meta.url),
    'utf8',
  );
  // ui.state 每发布一次就会换一个新的数组对象；拿它当模型会让 Repeater 销毁重建
  // 全部委托（面板整体闪一下、滚动位置丢失），所以模型必须是身份稳定的 ListModel。
  assert.match(source, /ListModel \{\s+id: rowsModel\s+\}/);
  assert.match(source, /model: rowsModel/);
  assert.doesNotMatch(
    source,
    /model: quickRoot\.rows/,
    'array model identity churn rebuilds every row',
  );
  // 同步逻辑必须写成「显式接收模型」的纯函数，下面的真行为测试才能把它抽出来在 Node 里跑。
  const applyRows = qmlFunction(source, 'applyRows');
  // 同步只做「值真的变了才写回角色」，行序变化才增删。
  assert.match(applyRows, /model\.setProperty\(/, 'changed rows must patch roles');
  assert.match(applyRows, /model\.insert\(/, 'new rows must be inserted at their position');
  assert.match(applyRows, /model\.remove\(/, 'gone rows must be removed');
  assert.match(
    source,
    /applyRows\(rowsModel, quickRoot\.rows\)/,
    'bindings must feed the ListModel through applyRows',
  );
  assert.ok(!/\.clear\(\)/.test(source), 'clearing the model rebuilds the whole panel');
  // 空态/分隔线跟着行数走，不能依赖每次重建都会换掉的数组长度。
  assert.match(source, /visible: rowsModel\.count === 0/);
});

test('settings panel carries the quick-switch card', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/Settings.qml', import.meta.url),
    'utf8',
  );
  assert.match(source, /objectName: "miaomiaoQuickSwitchSwitch"/);
  assert.match(source, /checked: settingsRoot\.quickSwitch/);
  assert.match(source, /quickSwitch: checked/);
  assert.match(source, /settingsRoot\.s\.quickSwitch === true/);
  assert.match(source, /七个独立开关/);
});

test('manifest declares the host capabilities the quick-switch entry needs', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../plugins/miaomiao-tools/manifest.json', import.meta.url), 'utf8'),
  );
  assert.equal(manifest.id, 'miaomiao-tools');
  // 不钉具体版本号：bump 与发布由维护者在发布时决定，钉死会让每次发版都必须改这条测试。
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'manifest.version 必须是三段语义化版本号');
  assert.equal(
    manifest.requires.hostVersion,
    '>=0.1.16',
    'ctx.ui.parts.observe 在 0.1.16 被移除，observeChanges 自该版本起才有',
  );
  // entry.ts 真正调用到的宿主 feature：少声明一项，宿主就会在 supports() 处静默拒绝该调用。
  const usedFeatures = [
    ['lifecycle', 'activate/deactivate/ctx.active/onDispose'],
    ['operations', 'awaitOperation'],
    ['commands', 'ctx.registerCommand'],
    ['events', 'ctx.player.on / signal connect'],
    ['storage', 'ctx.io.readValue / writeValue'],
    ['playback.queue', 'ctx.player.queue.row'],
    ['playback.queues', 'ctx.playlist.snapshot'],
    ['playback.controls', 'ctx.player.seek / next / play / playIndex / control'],
    ['playback.climax', 'ctx.player.climax'],
    ['playback.audioSource', 'ctx.player.audioSource.registerResolver'],
    ['kugou.api', 'ctx.kugou.request / account / accountChanged'],
    ['ui.settings', 'ctx.ui.registerSettings'],
    ['ui.state', 'ctx.ui.setState'],
    ['ui.toast', 'ctx.toast.info / success / warning'],
    ['ui.parts', 'ctx.ui.parts.observeChanges / contribute'],
    ['ui.parts.changes', 'ctx.ui.parts.observeChanges 的变化组参数'],
    ['ui.composition', 'ctx.ui.parts.contribute'],
    ['ui.titlebar', 'ctx.ui.registerTitlebarActionDefinition'],
    ['ui.dialogs', 'ctx.ui.showDialog'],
    ['ui.dialogs.loading', 'dialog loading 标志'],
    ['plugins.management', 'ctx.pluginManagement.observe / setEnabled'],
  ];
  for (const [feature, usedBy] of usedFeatures) {
    assert.ok(
      manifest.requires.features.includes(feature),
      `manifest missing ${feature} (${usedBy})`,
    );
  }
  for (const capability of ['pluginsRead', 'pluginsControl']) {
    assert.ok(manifest.capabilities.includes(capability), `manifest missing ${capability}`);
  }
});

// ── 宿主 0.1.16 移除了全量监听接口（docs/plugin-change-notifications.md）──
// 这些调用在 0.1.16 上要么 undefined 报错、要么静默不再触发，必须钉住。

test('entry.ts 不用 0.1.16 已移除的监听接口', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/src/entry.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /ctx\.ui\.parts\.observeChanges\(/, '单击播放应改用 observeChanges');
  for (const removed of [
    /ctx\.ui\.parts\.observe\(/,
    /ctx\.onPlayerChanged\(/,
    /ctx\.player\.changed\b/,
    /ctx\.player\.eventOccurred\b/,
  ]) {
    assert.doesNotMatch(source, removed, `0.1.16 已移除 ${removed}`);
  }
});

// ── 浮层配色（docs/appearance.md：共享控件放进弹窗要逐个绑 colors: Theme.floating）──

const OVERLAY_CONTROLS = ['EchoSwitch', 'EchoSelect', 'EchoSlider', 'EchoTextField', 'EchoTag'];

test('浮层里的每个共享控件都绑定 Theme.floating 配色', async () => {
  const targets = [
    // 快捷开关弹窗正文 + 设置面板：宿主把这两处都放在浮层里渲染。
    { name: 'QuickSwitchDialog.qml', counts: { EchoSwitch: 1 } },
    { name: 'Settings.qml', counts: { EchoSwitch: 7, EchoSelect: 1 } },
  ];
  for (const target of targets) {
    const source = await readFile(
      new URL('../plugins/miaomiao-tools/qml/' + target.name, import.meta.url),
      'utf8',
    );
    const blocks = qmlControlBlocks(source, OVERLAY_CONTROLS);
    // colors: Theme.floating 依赖 Theme 单例导入；少了它测试若只看绑定文本会一路绿到运行期。
    assert.match(
      source,
      /^import EchoMusic\.Theme\s*$/m,
      `${target.name} 缺 import EchoMusic.Theme，Theme.floating 会在运行期才炸`,
    );
    const counts = {};
    for (const block of blocks) counts[block.name] = (counts[block.name] ?? 0) + 1;
    assert.deepEqual(counts, target.counts, `${target.name} 的浮层共享控件实例数变了`);
    for (const block of blocks)
      assert.match(
        block.text,
        /colors:\s*Theme\.floating\s*$/m,
        `${target.name} 的 ${block.name}（${block.objectName}）没有绑定 colors: Theme.floating`,
      );
  }
});

test('页面/部件面的贡献项保持宿主配色，不被误绑 Theme.floating', async () => {
  const speedRun = await readFile(
    new URL('../plugins/miaomiao-tools/qml/SpeedRun.qml', import.meta.url),
    'utf8',
  );
  // 挂在宿主播放页工具栏上：配色来自宿主部件调色板。
  assert.match(speedRun, /colors:\s*EchoUiPartPalette\s*\{/);
  assert.doesNotMatch(speedRun, /colors:\s*Theme\.floating/);

  const quickToBottom = await readFile(
    new URL('../plugins/miaomiao-tools/qml/QuickToBottom.qml', import.meta.url),
    'utf8',
  );
  // 与宿主「回到顶部」同款按钮，透传宿主按钮自身的 colors。
  assert.doesNotMatch(quickToBottom, /colors:\s*Theme\.floating/);
});

// ── 行同步的真行为锁：把 QML 里的 applyRows 抽出来在 Node 里跑 ──

test('applyRows 就地同步 ListModel：收敛、最小增删、行对象身份保留', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/QuickSwitchDialog.qml', import.meta.url),
    'utf8',
  );
  const body = ['listOf', 'rowItem', 'applyRows']
    .map((name) => qmlFunction(source, name))
    .join('\n;\n');
  // 单参数形式：new Function(源码, ...) 的多参数形式会把首参当形参名。
  const applyRows = new Function(body + '\nreturn applyRows;')();
  const published = (installationId, overrides = {}) => ({
    installationId,
    name: 'Plugin ' + installationId,
    version: '1.0.0',
    enabled: true,
    toggleable: true,
    hint: '运行中',
    ...overrides,
  });

  // 空模型 → 3 行：三次定位插入，零删除、零角色写回。
  const model = fakeListModel();
  applyRows(model, [published('a'), published('b'), published('c')]);
  assert.deepEqual(model.ids(), ['a', 'b', 'c']);
  assert.equal(model.calls('insert').length, 3);
  assert.equal(model.calls('remove').length, 0);
  assert.equal(model.calls('setProperty').length, 0);

  // 只改某行的 hint/enabled：不增不删，且只写变化行的变化角色。
  const marks = ['a', 'b', 'c'].map((id) => model.identity(id));
  const before = model.ops.length;
  applyRows(model, [
    published('a'),
    published('b', { hint: '加载失败' }),
    published('c', { enabled: false }),
  ]);
  assert.deepEqual(
    model.ops.slice(before),
    [
      ['setProperty', 1, 'rowHint', '加载失败'],
      ['setProperty', 2, 'rowEnabled', false],
    ],
    '内容未变的行必须一个角色都不写',
  );
  assert.equal(model.calls('insert').length, 3, '值变化不得触发增删');
  assert.equal(model.calls('remove').length, 0);
  assert.deepEqual(
    ['a', 'b', 'c'].map((id) => model.identity(id)),
    marks,
  );

  // 顺序置换 [A,B,C] → [C,A,B]：必须收敛，且没换位的行对象不被销毁。
  const seqA = model.identity('a');
  const seqB = model.identity('b');
  applyRows(model, [published('c'), published('a'), published('b')]);
  assert.deepEqual(model.ids(), ['c', 'a', 'b'], '定位插入必须让模型逐位收敛到发布顺序');
  assert.equal(model.identity('a'), seqA, '原位保留的行不能被销毁重建');
  assert.equal(model.identity('b'), seqB);
  assert.equal(model.calls('insert').length, 4, '置换只补一行，不得整表重建');
  assert.equal(model.calls('remove').length, 1);

  // 尾部增删（前缀对齐时）：只补尾行 / 只删尾行，已有行对象一律不动。
  const tail = fakeListModel();
  applyRows(tail, [published('a'), published('b'), published('c')]);
  const tailMarks = ['a', 'b', 'c'].map((id) => tail.identity(id));
  applyRows(tail, [published('a'), published('b'), published('c'), published('d')]);
  assert.deepEqual(tail.ids(), ['a', 'b', 'c', 'd']);
  assert.equal(tail.calls('insert').length, 4);
  assert.equal(tail.calls('remove').length, 0);
  applyRows(tail, [published('a'), published('b')]);
  assert.deepEqual(tail.ids(), ['a', 'b']);
  assert.equal(tail.calls('insert').length, 4, '尾部缩短只删不插');
  assert.equal(tail.calls('remove').length, 2);
  assert.deepEqual(
    ['a', 'b'].map((id) => tail.identity(id)),
    tailMarks.slice(0, 2),
    '尾部增删不得动到留在原位的行',
  );

  // 中间删除 [A,B,C] → [A,C] 同样收敛。
  const middle = fakeListModel();
  applyRows(middle, [published('a'), published('b'), published('c')]);
  const middleA = middle.identity('a');
  applyRows(middle, [published('a'), published('c')]);
  assert.deepEqual(middle.ids(), ['a', 'c']);
  assert.equal(middle.identity('a'), middleA);

  // 置换叠加缩容 [C,A,B] → [A,B]：仍然逐位收敛，增删与行数同阶。
  // 这里刻意不断言行对象身份：长度变化时先定位插入再尾删，被保留 installId 的行也可能以新对象
  // 重建（真机表现为那一行的委托重建）。若将来改用 move() 复用行对象，本用例照样通过。
  const composite = fakeListModel();
  applyRows(composite, [published('c'), published('a'), published('b')]);
  const compositeInserts = composite.calls('insert').length;
  applyRows(composite, [published('a'), published('b')]);
  assert.deepEqual(composite.ids(), ['a', 'b'], '置换叠加缩容必须收敛到发布顺序');
  assert.equal(composite.calls('clear').length, 0, '整表清空会重建全部委托');
  assert.ok(
    composite.calls('insert').length - compositeInserts <= 2 &&
      composite.calls('remove').length <= 3,
    '复合迁移的增删必须与行数同阶，不得整表重建',
  );

  // 缺 installationId 的行不可寻址，丢掉；宿主序列对象与空发布都不能抛错。
  const partial = fakeListModel();
  applyRows(partial, [published('a'), { name: '没有安装实例' }, null]);
  assert.deepEqual(partial.ids(), ['a']);
  assert.equal(partial.calls('insert').length, 1);
  applyRows(partial, { 0: published('z'), length: 1 });
  assert.deepEqual(partial.ids(), ['z']);
  applyRows(partial, undefined);
  assert.deepEqual(partial.ids(), []);
  // 空模型遇上 null 发布：不抛错、也不产生任何写操作。
  const empty = fakeListModel();
  assert.doesNotThrow(() => applyRows(empty, null));
  assert.deepEqual(empty.ids(), []);
  assert.equal(empty.ops.length, 0, '空发布不得对空模型发出增删');
});
