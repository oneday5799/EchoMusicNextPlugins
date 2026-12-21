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
    // 真 ListModel 还有这两个：不实现的话「改用 move() 复用行对象」会先撞 TypeError，
    // 断言 calls('clear') 也恒为 0（桩上根本没有这个方法）。
    move(from, to, amount = 1) {
      ops.push(['move', from, to, amount]);
      const chunk = rows.splice(from, amount);
      rows.splice(to, 0, ...chunk);
    },
    clear() {
      ops.push(['clear']);
      rows.length = 0;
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
  // 针对这一行的持久原因覆盖运行状态。Busy 不显示：宿主用它同时表示「整张目录正在写入」和
  // 「这一行正在退役/变更」（PluginRuntimeManagement.cpp:72），行数据分不出两者，念出来会误报。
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
  // 整表相等：增删文件必须在这里显式改期望，后面按名读文件的用例才不会以 ENOENT 崩掉。
  assert.deepEqual(names.sort(), [
    'MvQualityInjector.qml',
    'MvQualityRow.qml',
    'QuickSwitchDialog.qml',
    'QuickToBottom.qml',
    'Settings.qml',
    'SpeedRun.qml',
  ]);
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
  // 用确切条数而不是 checked > 0：后者在全部 Controls import 被删掉时仍然绿。
  assert.equal(checked, 3, '依赖 Controls 的三个文件（注入器/弹窗/设置页）应各有一条 Basic import');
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
    ['ui.parts.scrollPosition', 'qml/QuickToBottom.qml 的 part.scrollPosition/scrollAtBottom'],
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

test('插件源码不用 0.1.16 已移除的监听接口', async () => {
  const entry = await readFile(
    new URL('../plugins/miaomiao-tools/src/entry.ts', import.meta.url),
    'utf8',
  );
  assert.match(entry, /ctx\.ui\.parts\.observeChanges\(/, '单击播放应改用 observeChanges');
  const scanned = [
    ...(await readdir(new URL('../plugins/miaomiao-tools/src/', import.meta.url))).map((name) => [
      'src/' + name,
      `../plugins/miaomiao-tools/src/${name}`,
    ]),
    ...(await readdir(new URL('../plugins/miaomiao-tools/qml/', import.meta.url))).map((name) => [
      'qml/' + name,
      `../plugins/miaomiao-tools/qml/${name}`,
    ]),
  ];
  assert.ok(scanned.length >= 9, '扫描文件数骤降，路径可能写错');
  // 迁移表按「对象 + 信号」删除（docs/plugin-change-notifications.md:7-15），不是按信号名：
  // 弹窗、配置、读模型各自的 changed 仍然有效，EchoUiPartRef.eventOccurred 也还在（index.d.ts:2710）。
  const removed = [
    // QML 侧接收者是 plugin.ui.parts，所以只锚定 ui.parts.observe。
    /\bui\.parts\.observe\(/,
    /ctx\.onPlayerChanged\b/,
    /\bplayer\.changed\b/,
    /\bplayer\.eventOccurred\b/,
    /\bpage\.changed\b/,
    /\bpart\.changed\b/,
  ];
  const legacy = [
    ['ctx.ui.parts.observe("x", {}, cb, true);', 0],
    ['plugin.ui.parts.observe("x", {}, cb, true);', 0],
    ['ctx.onPlayerChanged(cb);', 1],
    ['ctx.player.changed.connect(cb);', 2],
    ['ctx.player.eventOccurred.connect(cb);', 3],
    ['page.changed.connect(cb);', 4],
    ['part.changed.connect(cb);', 5],
  ];
  for (const [snippet, index] of legacy)
    assert.match(snippet, removed[index], `旧写法不再被抓到：${snippet}`);
  for (const kept of [
    'dialog.changed.connect(cb);',
    'climax.changed.connect(cb);',
    'part.eventOccurred.connect(cb);',
    "if (event.type === 'changed') refresh();",
  ])
    for (const pattern of removed)
      assert.doesNotMatch(kept, pattern, `0.1.16 仍支持的写法被误禁：${kept}`);
  for (const [label, url] of scanned) {
    if (!/\.(ts|qml)$/.test(label)) continue;
    const source = await readFile(new URL(url, import.meta.url), 'utf8');
    for (const pattern of removed) {
      assert.doesNotMatch(source, pattern, `0.1.16 已移除 ${pattern}，${label} 仍在用`);
    }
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

// ── 滚动热路径与注入行生命周期 ──
// 宿主 0.1.16 给 scroll.container 加了直读属性：EchoUiPartRegistration::setState() 每帧
// 发 stateChanged，而 EchoUiPartRef::state() 每次都把整包状态表重编成 JSON（64 KiB 预算，
// 超预算会裁键）。scrollPosition/scrollAtBottom 走 C++ 侧的值变更通知，数据同源。

test('QuickToBottom 走宿主直读滚动属性，不在每帧重编整包 state', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/QuickToBottom.qml', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /readonly property real position: part\.scrollPosition/,
    '滚动位置应直读 part.scrollPosition（docs/plugin-change-notifications.md 的推荐式）',
  );
  assert.match(
    source,
    /readonly property bool atBottom: part\.scrollAtBottom/,
    '到底状态应直读 part.scrollAtBottom',
  );
  assert.doesNotMatch(source, /part\.state\./, 'part.state.* 每次求值都整包重编 JSON');
});

test('MV 注入行记账到注入器，销毁不再只依赖 Overlay 附着属性', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/MvQualityInjector.qml', import.meta.url),
    'utf8',
  );
  // 行是宿主弹层 contentItem 的子项，不是注入器的子项：注入器随贡献项销毁时，
  // 行还活在开着的弹层里，它的 plugin 指向正在退役的 presentation 上下文。
  assert.match(
    source,
    /property Item createdRow: null/,
    '创建的行必须记账；用 Item 类型属性才能在宿主析构行时自动置空',
  );
  assert.match(
    source,
    /owner\.createdRow = created/,
    'createObject 的返回值要写回记账属性，否则销毁期找不回这一行',
  );
  const remove = source.slice(source.indexOf('function removeRow'));
  assert.doesNotMatch(
    remove,
    /const row = owner\.createdRow;[\s\S]*?return;[\s\S]*?owner\.findMvRow\(overlay/,
    '销毁记账的行之后仍要扫一次 Overlay：另一处注入实例创建的行本实例记不到',
  );

  // removeRow 真跑一遍（findMvRow 用文件里抽出来的同一个实现）。
  const owner = {};
  Object.assign(
    owner,
    new Function(
      'owner',
      ['findMvRow', 'removeRow'].map((name) => qmlFunction(source, name)).join('\n;\n') +
        '\nreturn { findMvRow, removeRow };',
    )(owner),
  );
  const fakeRow = () => {
    const row = { objectName: 'miaomiaoMvQualityRow', destroyed: 0 };
    row.destroy = () => {
      row.destroyed += 1;
    };
    return row;
  };
  const overlayOf = (...rows) => ({ objectName: 'overlayRoot', children: rows });
  const fakeNamed = (name) => {
    const row = { objectName: name, destroyed: 0 };
    row.destroy = () => {
      row.destroyed += 1;
    };
    return row;
  };

  // 记账路径：Overlay 附着属性取不到（贡献项正在销毁）也必须销毁行，并先清掉记账。
  const trackedOnly = fakeRow();
  owner.overlayItem = null;
  owner.createdRow = trackedOnly;
  owner.removeRow();
  assert.equal(trackedOnly.destroyed, 1, '没有 Overlay 可扫时记账路径仍要销毁行');
  assert.equal(owner.createdRow, null, '取出记账后立刻清空，别让下一次销毁重复引用');

  // 扫到同一个对象：destroy 是延迟生效的，不能被记一遍再毁一遍。
  const same = fakeRow();
  owner.overlayItem = overlayOf(same);
  owner.createdRow = same;
  owner.removeRow();
  assert.equal(same.destroyed, 1, '同一行不得重复 destroy');

  // 另一处实例创建的行（播放页与主窗口背景各挂一份注入器）：本实例记不到，靠扫描收走。
  const mine = fakeRow();
  const orphan = fakeRow();
  owner.overlayItem = overlayOf(orphan);
  owner.createdRow = mine;
  owner.removeRow();
  assert.equal(mine.destroyed, 1);
  assert.equal(orphan.destroyed, 1, '未记账的残留行也要被扫出来销毁');

  // 树里只有宿主的音质行、且本实例没记账：什么都不该销毁。
  const decoy = fakeNamed('playbackOptionRow-flac');
  owner.overlayItem = overlayOf(decoy);
  owner.createdRow = null;
  owner.removeRow();
  assert.equal(decoy.destroyed, 0, '不得误销毁宿主的音质行');
});

test('MV 注入器的两个树遍历共用同一深度上限且留足余量', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/MvQualityInjector.qml', import.meta.url),
    'utf8',
  );
  const caps = [...source.matchAll(/\|\|\s*depth > (\d+)/g)].map((m) => Number(m[1]));
  assert.equal(caps.length, 2, 'findQualityAnchor 与 findMvRow 都应有深度上限');
  assert.equal(new Set(caps).size, 1, '两个遍历的深度上限必须相等，否则锚点找得到而行找不到');
  // 宿主 0.1.16 的真实链路深度是 5（Overlay → popup item → Flickable → contentItem → ColumnLayout → 音质行）。
  assert.ok(Math.min(...caps) >= 8, `深度上限 ${caps} 对宿主再加一层包装没有余量`);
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
  // 现状是「定位插入 + 尾删」，长度变化时被保留 installId 的行也可能以新对象重建（真机表现为
  // 那一行的委托重建），所以这里不断言行身份。move() 是合法退路，桩已实现它，先钉住「没在用」。
  const composite = fakeListModel();
  applyRows(composite, [published('c'), published('a'), published('b')]);
  const compositeInserts = composite.calls('insert').length;
  applyRows(composite, [published('a'), published('b')]);
  assert.deepEqual(composite.ids(), ['a', 'b'], '置换叠加缩容必须收敛到发布顺序');
  assert.equal(composite.calls('clear').length, 0, '整表清空会重建全部委托');
  // 与其留一条永远走不到的条件断言，不如把前提钉住：真改成 move() 复用行对象时这条先红，
  // 届时再补「move 后行对象身份不变」的断言。
  assert.equal(
    composite.calls('move').length,
    0,
    'applyRows 目前不使用 move()，身份检查不能挂在永假分支上',
  );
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

// ── 跨文件契约：ui.state 的键、设置面板的覆盖面 ──

// ui.state 在各文件里的别名（published / settings / s）。QuickSwitchDialog 的 applyRows 里
// 有个同名的局部数组变量，只会命中数组成员，故用一张成员表排除，而不是按行号硬编码。
const STATE_ALIAS = /\b(?:published|settings|s)\.([A-Za-z]\w*)/g;
const ARRAY_MEMBERS = new Set(['length', 'map', 'filter', 'forEach', 'indexOf', 'join', 'push']);

test('QML 读取的 ui.state 键都由 statePayload 发布', async () => {
  const entry = await readFile(
    new URL('../plugins/miaomiao-tools/src/entry.ts', import.meta.url),
    'utf8',
  );
  const body = /function statePayload[\s\S]*?return \{([\s\S]*?)\n  \};/.exec(entry);
  assert.ok(body, '找不到 statePayload 的返回对象，本测试的抽取方式需要更新');
  // 设置项经 ...clone(desired) 展开，其余键逐个写出。只认返回对象的顶层键：值被折成多行时，
  // 嵌套行里的 `foo:` 不是发布的键，否则这个提取会被排版变化带偏。
  const explicit = new Set();
  let depth = 0;
  for (const line of body[1].split('\n')) {
    const atTop = depth === 0;
    for (const ch of line) {
      if (ch === '{' || ch === '[' || ch === '(') depth += 1;
      else if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
    }
    assert.ok(depth >= 0, `statePayload 提取在行「${line.trim()}」处括号失衡，抽取方式需要更新`);
    const match = atTop ? /^\s*([A-Za-z]\w*)\s*(?::|,)/.exec(line) : null;
    if (match) explicit.add(match[1]);
  }
  assert.equal(depth, 0, 'statePayload 返回对象的括号没配平');
  const published = new Set([...Object.keys(DEFAULT_SETTINGS), ...explicit]);

  const consumed = new Set();
  const qmlSources = new Map();
  const files = await readdir(new URL('../plugins/miaomiao-tools/qml/', import.meta.url));
  for (const name of files) {
    if (!name.endsWith('.qml')) continue;
    qmlSources.set(
      name,
      await readFile(new URL('../plugins/miaomiao-tools/qml/' + name, import.meta.url), 'utf8'),
    );
  }
  for (const source of qmlSources.values())
    for (const match of source.matchAll(STATE_ALIAS))
      if (!ARRAY_MEMBERS.has(match[1])) consumed.add(match[1]);

  // 别名逃逸闸：STATE_ALIAS 只认 published/settings/s。换别名或就地取值会让键悄悄逃出校验，
  // 所以要求每个 ui.state 绑定的属性名都在白名单里，且没有就地读 ui.state.<key> 的代码。
  const ALIASES = new Set(['published', 'settings', 's']);
  const bound = [];
  for (const [name, source] of qmlSources) {
    for (const match of source.matchAll(/property\s+\w+\s+(\w+)\s*:[^\n]*\bui\.state\b/g))
      bound.push([name, match[1]]);
    const code = source
      .split('\n')
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n');
    assert.deepEqual(
      [...code.matchAll(/\bui\.state\s*\.\s*[A-Za-z]/g)].map((match) => match[0]),
      [],
      `${name} 里就地读 ui.state.<key>：绕过别名后这个键不再受本测试保护`,
    );
  }
  assert.ok(bound.length >= 6, `只找到 ${bound.length} 处 ui.state 绑定，写法变了需要更新本测试`);
  assert.deepEqual(
    bound.filter(([, alias]) => !ALIASES.has(alias)),
    [],
    '新增了别名：不加进 STATE_ALIAS，键校验就会漏扫整个文件',
  );

  assert.ok(consumed.size >= 12, `只扫到 ${consumed.size} 个 ui.state 键，别名或写法变了`);
  assert.deepEqual(
    [...consumed].filter((key) => !published.has(key)).sort(),
    [],
    'QML 读了 entry.ts 不发布的键：宿主端拿到 undefined，功能静默失效',
  );
  assert.deepEqual(
    [...explicit].filter((key) => !consumed.has(key)).sort(),
    [],
    'statePayload 发布了没有 QML 读的键：多半是改名只改了一半',
  );
});

test('设置面板读取并写回 DEFAULT_SETTINGS 的每个键，且不写别的键', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/Settings.qml', import.meta.url),
    'utf8',
  );
  const keys = Object.keys(DEFAULT_SETTINGS);
  assert.deepEqual(
    keys.filter((key) => !new RegExp(`\\bs\\.${key}\\b`).test(source)),
    [],
    '新增设置项必须让面板读得到初值，否则开关永远显示默认状态',
  );
  const written = new Set();
  // 允许换行与缩进：只锁「patch 命令的对象顶层键」，不锁某一特定排版。
  for (const match of source.matchAll(/miaomiao\.patch",\s*\{\s*([A-Za-z]\w*):/g))
    written.add(match[1]);
  assert.deepEqual(
    [...written].sort(),
    [...keys].sort(),
    '面板写回的键必须与持久化模型一致：多写会被 normalizeSettings 丢掉，少写等于改了不保存',
  );
});

// ── 把注入器与滚动部件的 QML 函数抽出来在 Node 里真跑 ──

test('MV 注入器的锚点与行匹配在宿主弹层形状上真跑一遍', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/MvQualityInjector.qml', import.meta.url),
    'utf8',
  );
  const owner = {};
  Object.assign(
    owner,
    new Function(
      'owner',
      ['isQualityRow', 'findQualityAnchor', 'findMvRow']
        .map((name) => qmlFunction(source, name))
        .join('\n;\n') + '\nreturn { isQualityRow, findQualityAnchor, findMvRow };',
    )(owner),
  );

  const keys = [
    'standard',
    'higher',
    'flac',
    'hi_res',
    'viper_tape',
    'viper_clear',
    'viper_atmos',
    // 宿主有云盘音源时在队首插一行「云盘文件」（PlaybackService::qualities()）。
    'cloud',
  ];
  for (const key of keys)
    assert.equal(owner.isQualityRow(`playbackOptionRow-${key}`), true, `${key} 应当是锚点`);
  for (const name of [
    'playbackOptionRow-',
    // 播放模式行复用同一前缀，后缀是 0..3 的数字。
    'playbackOptionRow-0',
    'playbackOptionRow-3',
    'playbackOptionRow-automatic',
    'miaomiaoMvQualityRow',
    'nope-playbackOptionRow-flac',
  ])
    assert.equal(owner.isQualityRow(name), false, `${name} 不应当是锚点`);

  const item = (objectName, ...children) => {
    const node = { objectName, children, parent: null };
    for (const child of children) child.parent = node;
    return node;
  };
  const layout = item(
    'qualityLayout',
    item('playbackOptionRow-standard'),
    item('playbackOptionRow-cloud'),
    item('playbackOptionRow-1'),
    item('miaomiaoMvQualityRow'),
  );
  // 宿主 0.1.16 的真实链路：Overlay → popup item → Flickable → contentItem → ColumnLayout → 行。
  const overlay = item('', item('', item('', item('content', layout))));
  const anchor = owner.findQualityAnchor(overlay, 0);
  assert.ok(anchor, '五层包装的音质行必须能找到');
  assert.equal(anchor.objectName, 'playbackOptionRow-standard');
  assert.equal(anchor.parent, layout, '注入位置是音质行的父项（内容 ColumnLayout）');
  assert.equal(owner.findMvRow(layout, 0).objectName, 'miaomiaoMvQualityRow');
  assert.equal(owner.findQualityAnchor(null, 0), null);
  assert.equal(owner.findMvRow(undefined, 0), null);

  // 两个遍历的深度上限必须同点失效，否则会出现「锚点找得到、去重的行找不到」而重复注入。
  // 边界从源码解析，别写死数字：把上限调大是纯加余量，不该把这条变成误报。
  const caps = [...source.matchAll(/\|\|\s*depth > (\d+)/g)].map((match) => Number(match[1]));
  assert.equal(caps.length, 2, '两个遍历都该有深度上限，解析方式需要更新');
  const cap = caps[0];
  const wrap = (depth, leaf) => {
    let node = leaf;
    for (let index = 0; index < depth; index += 1) node = item(`wrapper-${index}`, node);
    return node;
  };
  const qualityRow = item('playbackOptionRow-flac');
  const mvRow = item('miaomiaoMvQualityRow');
  assert.ok(owner.findQualityAnchor(wrap(cap, qualityRow), 0), '上限内仍要能找到');
  assert.ok(owner.findMvRow(wrap(cap, mvRow), 0), '上限内仍要能找到');
  assert.equal(owner.findQualityAnchor(wrap(cap + 1, qualityRow), 0), null, '超过上限必须停止递归');
  assert.equal(owner.findMvRow(wrap(cap + 1, mvRow), 0), null, '超过上限必须停止递归');
});

test('快速到底只向宿主部件发 bottom，部件失效或按钮未渲染时都不发', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/QuickToBottom.qml', import.meta.url),
    'utf8',
  );
  const calls = [];
  const part = { valid: true, invoke: (name) => calls.push(name) };
  const scrollToBottom = new Function(
    'part',
    qmlFunction(source, 'scrollToBottom') + '\nreturn scrollToBottom;',
  )(part);
  scrollToBottom();
  assert.deepEqual(calls, ['bottom'], '宿主滚动容器的动作名是 bottom');
  part.valid = false;
  scrollToBottom();
  assert.deepEqual(calls, ['bottom'], '部件失效时不得 invoke');
  // 阈值与显隐条件：与宿主「回到顶部」同款 300px，且到底之后不再显示。
  assert.match(source, /property real threshold: 300/);
  assert.match(source, /position > threshold && !atBottom/);
  assert.match(source, /onClicked: owner\.scrollToBottom\(\)/);
});

// 按钮几何跟着宿主的 liquidGlass 形态走：宿主 EchoBackToTop.qml:52-60 的 Loader 是
// bottomMargin 16 + width (liquidGlass ? 44 : 36) + height: width。写死 36/60 时，
// 玻璃态下宿主按钮长到 [16,60]，插件仍按 60 起 = 两层贴合；非玻璃态必须逐字节等价于旧值。
test('快速到底的尺寸与下边距跟随宿主 liquidGlass，非玻璃态取值一字不变', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/QuickToBottom.qml', import.meta.url),
    'utf8',
  );
  const [loader] = qmlControlBlocks(source, ['Loader']);
  assert.ok(loader, '按钮仍由按需 Loader 承载');
  const bindings = Object.fromEntries(
    [...loader.text.matchAll(/(?:^|\n)[ \t]*([A-Za-z][\w.]*):[ \t]*(.+?)[ \t]*$/gm)].map(
      (match) => [match[1], match[2]],
    ),
  );
  // 抽出绑定表达式在 Node 里求值两态：写成常量、三元取反、属性名拼错都会在这里露出来。
  const evaluate = (liquidGlass) => {
    const Theme = { store: { liquidGlass } };
    const run = (key, width) =>
      new Function('Theme', 'width', `return (${bindings[key]});`)(Theme, width);
    const width = run('width', 0);
    return {
      width,
      height: run('height', width),
      bottomMargin: run('anchors.bottomMargin', width),
      rightMargin: run('anchors.rightMargin', width),
    };
  };
  const flat = evaluate(false);
  assert.equal(flat.width, 36, '非玻璃态宿主按钮是 36');
  assert.equal(flat.height, 36);
  assert.equal(flat.bottomMargin, 60, '非玻璃态的下边距是刻意压在宿主正上方的那个值');
  assert.equal(flat.rightMargin, 12, '右侧间距与形态无关');
  const glass = evaluate(true);
  assert.equal(glass.width, 44, '玻璃态宿主按钮是 44');
  assert.equal(glass.height, 44, '高度必须跟随宽度');
  assert.equal(glass.bottomMargin, 68, '宿主按钮长到 60 之后插件要往上让');
  // 这段布局存在的理由就是那道缝：宿主按钮顶边到插件按钮底边的距离。
  for (const [liquidGlass, box] of [
    [false, flat],
    [true, glass],
  ])
    assert.equal(
      box.bottomMargin - (16 + box.width),
      8,
      `liquidGlass=${liquidGlass} 时两层按钮之间必须留 8px 间隙`,
    );
});

// part.invoke 的返回值是 EchoPluginOperation（packages/sdk/index.d.ts:2711）。宿主三条返回路径给的
// 都是终态操作：作用域已销毁给 nullptr（EchoUiPartRef.cpp:394-395），部件/动作不可用与参数超限给
// rejected(...)（同文件 :397-399），派发完当场 succeed/fail（:402-409）。
// 行号按插件声明的最低宿主 0.1.16（`7703a1df`）核；宿主工作树更晚，行号会漂。
// 丢掉返回值 = 用户点了没反应也没提示。
test('快速到底把宿主操作的失败态提示出来，非失败态与残缺形状都保持静默', async () => {
  const source = await readFile(
    new URL('../plugins/miaomiao-tools/qml/QuickToBottom.qml', import.meta.url),
    'utf8',
  );
  const script = qmlFunction(source, 'scrollToBottom') + '\nreturn scrollToBottom;';
  const build = (part) => {
    const calls = [];
    const warnings = [];
    const owner = { plugin: { toast: { warning: (message) => warnings.push(message) } } };
    const wrapped = {
      valid: true,
      invoke: (name) => {
        calls.push(name);
        return part(name);
      },
    };
    return { calls, warnings, run: new Function('part', 'owner', script)(wrapped, owner) };
  };

  // 1) 宿主返回 null：滚动本身已经发出，不得抛、也不得凭空弹提示。
  const missing = build(() => null);
  missing.run();
  assert.deepEqual(missing.calls, ['bottom'], '返回形状变化不能影响主功能');
  assert.deepEqual(missing.warnings, [], '拿不到操作对象时静默');

  // 2) 失败态当场提示。completed 一概不挂：宿主返回时操作必已终态，挂信号只是多留一个
  //    跨对象闭包，所以 connect 一旦被调用就当作实现跑偏（抛错让这条断言直接可见）。
  const boom = () => {
    throw new Error('不该挂 completed：宿主 invoke 返回的操作必已终态');
  };
  const failed = build(() => ({
    state: 3,
    errorCode: 'Unavailable',
    errorMessage: '',
    completed: { connect: boom },
  }));
  failed.run();
  assert.equal(failed.warnings.length, 1, '失败必须当场给一条提示');
  assert.match(
    failed.warnings[0],
    /到底|滚动/,
    `提示文案要指明是哪件事失败了：${failed.warnings[0]}`,
  );

  // 3) 其余状态一律静默：成功与取消没有可报的失败；非终态在 0.1.16 上不可达，真出现也只可能是
  //    宿主改了契约，此时宁可不报也不能误报。
  for (const shape of [
    { state: 2, completed: { connect: boom } },
    { state: 4, errorCode: 'Canceled', errorMessage: '', completed: { connect: boom } },
    { state: 1, completed: { connect: boom } },
  ]) {
    const quiet = build(() => shape);
    quiet.run();
    assert.deepEqual(quiet.calls, ['bottom'], `state=${shape.state} 仍要发出滚动请求`);
    assert.deepEqual(quiet.warnings, [], `state=${shape.state} 不得报失败`);
  }

  // 4) 残缺返回形状：缺 state、缺字段、undefined 都不能炸按钮，也不能误报失败。
  for (const shape of [{}, { state: 1, completed: {} }, undefined]) {
    const odd = build(() => shape);
    odd.run();
    assert.deepEqual(odd.calls, ['bottom'], '返回形状残缺时按钮照样发 bottom');
    assert.deepEqual(odd.warnings, [], '残缺形状不得误报失败');
  }

  // 5) 失败提示只跟着 invoke 的结果走：部件失效时一步都不发，也就没有失败可提示。
  const dead = build(() => ({ state: 3 }));
  dead.run();
  assert.equal(dead.warnings.length, 1, '部件有效时失败要提示');
  const invalidCalls = [];
  const invalidWarnings = [];
  const invalidOwner = {
    plugin: { toast: { warning: (message) => invalidWarnings.push(message) } },
  };
  new Function('part', 'owner', script)(
    {
      valid: false,
      invoke: (name) => {
        invalidCalls.push(name);
        return { state: 3 };
      },
    },
    invalidOwner,
  )();
  assert.deepEqual(invalidCalls, [], '部件失效时不该发动作');
  assert.deepEqual(invalidWarnings, [], '部件失效时既不 invoke 也不提示');
});

// D-4：队列行的 resourceId 是 PlaybackTrack::key()（PlaybackQueueModel.cpp:208-209），
// 即 localPath 或 id + "/" + hash（PlaybackTrack.h:49-52）；缓冲条目给的是裸 track.id
// （PersonalFmController.cpp:160）。拿整串 resourceId 去比裸 id 永不成立，那道去重形同虚设。
test('FM 兜底扫描按 resourceId 的 id 段去重，队列内候选不受影响', () => {
  const hash = '0123456789abcdef0123456789abcdef';
  const rows = [
    row('A', 'a', { isCurrent: true, resourceId: `11/${hash}` }),
    row('B', 'b', { resourceId: `22/${hash}` }),
  ];
  // 前两个分支先返回：候选来自队列行本身，键修没修都一样。
  assert.deepEqual(pickFmNext(rows, 0, [{ id: '22', title: 'B2', artist: 'b2' }]), {
    title: 'B',
    artist: 'b',
  });
  const queued = [
    row('A', 'a', { isCurrent: true, resourceId: `11/${hash}` }),
    row('Q', 'q', { queuedNext: true, resourceId: `33/${hash}` }),
    row('B', 'b', { resourceId: `22/${hash}` }),
  ];
  assert.deepEqual(pickFmNext(queued, 0, [{ id: '33', title: 'Q2', artist: 'q2' }]), {
    title: 'Q',
    artist: 'q',
  });
  // 兜底扫描：复合键拆出的 id 段命中即跳过，未命中的下一条照常返回。
  // current 落在末行，前两个分支都没有候选，才会走到扫描。
  const tail = [
    row('A', 'a', { resourceId: `11/${hash}` }),
    row('B', 'b', { isCurrent: true, resourceId: `22/${hash}` }),
  ];
  assert.deepEqual(
    pickFmNext(tail, 1, [
      { id: '11', title: 'A', artist: 'a' },
      { id: '99', title: 'N', artist: 'n' },
    ]),
    { title: 'N', artist: 'n' },
    '队列里已有的缓冲条目必须被跳过',
  );
  assert.deepEqual(pickFmNext(tail, 1, [{ id: '99', title: 'N', artist: 'n' }]), {
    title: 'N',
    artist: 'n',
  });
  // 全部重合时按「宁可不预告」返回 null，而不是硬塞一个已在队列里的条目。
  assert.equal(
    pickFmNext(tail, 1, [
      { id: '11', title: 'A', artist: 'a' },
      { id: '22', title: 'B', artist: 'b' },
    ]),
    null,
  );
  // 裸键（两侧已统一的将来形态 / 测试桩给的形状）继续生效。
  assert.equal(
    pickFmNext([row('A', 'a', { isCurrent: true, resourceId: '77' })], 0, [
      { id: '77', title: 'X', artist: 'x' },
    ]),
    null,
  );
  // 本地路径形态不可拆：PlaybackTrack::key() 的另一支是整条路径，不能拿它的前缀当 id，
  // 否则一段碰巧同名的路径会让 FM 永远没有候选。
  const local = [row('A', 'a', { isCurrent: true, resourceId: 'D:/Music/123.mp3' })];
  assert.deepEqual(
    pickFmNext(local, 0, [{ id: 'D:', title: 'X', artist: 'x' }]),
    { title: 'X', artist: 'x' },
    '路径首段不能被当成 id 记入',
  );
  assert.deepEqual(pickFmNext(local, 0, [{ id: '123', title: 'Y', artist: 'y' }]), {
    title: 'Y',
    artist: 'y',
  });
  // hash 为空的复合键（id + "/"）仍然要能认出 id 段。
  assert.equal(
    pickFmNext([row('A', 'a', { isCurrent: true, resourceId: '55/' })], 0, [
      { id: '55', title: 'Z', artist: 'z' },
    ]),
    null,
  );
  // 没有 resourceId 的行不动候选。
  assert.deepEqual(
    pickFmNext([row('A', 'a', { isCurrent: true, resourceId: '' })], 0, [
      { id: '5', title: 'K', artist: 'k' },
    ]),
    { title: 'K', artist: 'k' },
  );
});
