import { awaitOperation, type EchoPluginContext, type JsonValue } from 'echo:plugin-sdk';
// 三个**尺寸上限**一律借现成常量，不在这里另立一份。对齐的是上限、不是严格度，这是有意为之：
// 读侧不做 `capArtists` 那层去重（`ai.ts:74-83`），也允许 `songs[].title` 为空而 `artist` 非空
// （`songHint` 那种条目会判 null）。收紧会让旧版写下的包直接判「没有缓存」，代价比脏字段更大；
// 现实里唯一写盘方是 `buildCacheBox`，它装的就是 `parsePlan` 的产物，所以宽出来的这一层只在
// 「有人手工改过库」时可达 —— 届时最多恢复出一份当场生成产不出的计划文案，不影响播放链路。
// 本文件只新增一把自己的尺子 `STORE_ARTISTS`（一行的歌手条目**数**）：它钳条数、不判整行，
// 所以旧包读回来仍然成立，只是被手工改长的那一支截到 16 位。
import { MAX_ARTISTS, type AiPlan, MAX_SONGS } from './ai.ts';
import { MAX_SIZE } from './config.ts';
import { clampText } from './kugou.ts';
import { isKugouHash, type Candidate } from './picker.ts';
import { isUsableSongId } from './queue.ts';

/**
 * 上一份生成结果的磁盘副本。键与 `settings` 并列，值只装歌曲事实：提示词、AI 计划、候选行、落盘时刻。
 *
 * 为什么敢整行落盘再直接播：候选里带着生成那轮已经补好的 `songId`（`picker.ts:12`），
 * 而宿主对队列曲目的身份键用的就是它 —— 缺号会让宿主把自己解析出的地址按 stableKey 翻转丢掉
 * （`docs/host-bug-report.md` H6）。所以恢复出来的名单不需要重新搜歌、不需要重新补齐，
 * 点一行就是整单起播。
 *
 * 刻意不装的东西：任何凭据（Key 只在 `settings` 键里）、收藏心形状态（那是账号级实时事实，
 * 缓存它等于对旧账说话）、视图态（页签/排序/搜索属于这一次浏览，不属于这一份名单）。
 */
export const CACHE_KEY = 'picks-cache';

/** 载荷格式版本。改了行的字段口径就 +1，旧版本一律判「没有缓存」而不是勉强读。 */
const CACHE_VERSION = 1;

/**
 * 整包字节上限。宿主对序列化后的写入值判 `> 1024 * 1024` 直接 `InvalidArgument`
 * （`EchoPluginIo.cpp:128-129`），所以留一倍余量：正常一份（100 行、封面串百来字符）约 60–90 KB，
 * 离上限很远，这道闸只兜「有人手工改过库」或封面串异常长的畸形情况。
 * 两把尺子不是同一把，写在这里免得下一轮把它当成精确等价：宿主量的是外层 `{"value": <json>}`
 * 整体序列化后的 UTF-8 字节，这里量的是内层那一份 —— 差的包装开销才十几个字节，但 Qt 的 JSON writer
 * 对非法代理串与非 ASCII 的转义宽度未与 `JSON.stringify` 逐字比对过。1.33x 的余量吸收这些差异。
 * 超预算有两条不同的路，出声的人也不同 —— 别把它写成「都由装配层补一声」，那句承诺在整包拒这一支不成立：
 * 裁完尾行仍装不下 → 本函数直接回 `null` 并留一行 `console.warn`，装配层连 `writeCache` 都不进；
 * 递给宿主后被判超或 `Busy` → `writeCache` 回 false，由 `entry.ts` 的 `cacheWarn` 对用户出声。
 */
const CACHE_BYTES = 768 * 1024;

/**
 * 落盘时给两个封面串另加一道比运行时更紧的闸（运行时是 16384，见 `kugou.ts:90`）。
 * 真实封面模板串百来字符，4096 一位都不咬；它咬的是异常值 —— 不咬的话 100 行乘以 16384 个
 * 三字节字符就能自己撑破上面那条预算，届时「裁到几条」反而变成说不清的口径。
 */
const STORE_COVER = 4096;

/**
 * 一行的歌手条目上限。这是归一化里**唯一按「条数」钳的维度**，其余维度都是按串长钳，
 * 少了这一刀，`artistRefs` 就能自己决定一行的体积（每项名字 512 + 号 64），而 `artist` 那串
 * 是把整条数组 `join(' / ')` 出来的 —— 于是「手工改大的库」这一支能把整包撑到拒写。
 * 取 16 而不是投影层的 `ARTIST_LINK_MAX`（4）：界面上芯片确实只画 4 颗（`view.ts:123`），
 * 但 `artist` 那串不只喂芯片 —— 它还进行上显示（`view.ts` 的 `LIMITS.artistText` 在 80 字处再裁）、
 * 进搜索回落，并进宿主队列那一栏的 `artist` 字段（`queue.ts:108`/`:285` 按 1024 裁）。钉到 4 会让
 * 一行五位歌手的歌在重启后少掉一位 —— 那是看得见的差别。16 位以上在酷狗的行数据里没有现实来源，
 * 钳掉对合法包零变化。
 * 写侧与读侧共用本函数（`buildCacheBox` 落盘前逐行过的也是它），所以这把尺子两边同量，
 * 不会出现「读回来的一行和刚搜到的一行形状不一致」。
 */
const STORE_ARTISTS = 16;

export interface CacheBox {
  prompt: string;
  plan: AiPlan;
  rows: Candidate[];
  savedAt: number;
}

const isRecord = (value: JsonValue | undefined): value is Record<string, JsonValue> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const asArray = (value: JsonValue | undefined): JsonValue[] => (Array.isArray(value) ? value : []);

const asText = (value: JsonValue | undefined, max: number): string =>
  typeof value === 'string' ? clampText(value, max) : '';

/**
 * 手写 UTF-8 字节数：QuickJS 侧没有 `TextEncoder`（与 `chatEndpoint` 不用 URL 构造体同因），
 * 而宿主那把尺子量的正是序列化后的 UTF-8 字节 —— 中文按 1 个字符算会把体积低估到三分之一。
 * 合法代理对算 4 字节；孤立**高**代理也顶格算 4（宿主转码后是 3 字节的替换字符，往大里记只是提前裁一行，
 * 往小里记才会撑破那道 1 MiB）。孤立**低**代理走的是 3 字节那条分支 —— 它转码后同样是一个 3 字节的
 * 替换字符，不多不少；注释与用例里说的「顶格 4」只指高代理那一支。
 * 跳过第二半必须**先确认它真是低代理**（R67 D-12）：无条件 `i += 1` 会把紧跟其后的普通字符一起吃掉，
 * `\ud800` 后面接一个三字节汉字就记成 4 而宿主是 6 —— 那是唯一一处「低估」，与上面那条方向刚好相反。
 * 生产路径碰不到这一支（两个调用点量的都是 `JSON.stringify` 的产物，残缺码位早被转义成 `\udXXX`
 * 六个 ASCII 字符），改它只为让这把尺自身的方向承诺成立。
 */
export function utf8Length(text: string): number {
  const raw = typeof text === 'string' ? text : '';
  let total = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x80) total += 1;
    else if (code < 0x800) total += 2;
    else if (code >= 0xd800 && code < 0xdc00) {
      total += 4;
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next < 0xe000) i += 1;
    } else total += 3;
  }
  return total;
}

/**
 * 把库里读回来的一行重建候选。**字段口径以 `kugou.ts:64-106` 的 `toCandidate` 为准**，改动那边要
 * 同步这里，否则「存进去的形状」和「读回来的形状」会分叉成两套事实。已知的三处刻意不一致，别读过成
 * 「已对齐」：两个封面串在这里另加一道更紧的闸（`STORE_COVER` 对那边的 16384），`artistHint` 在这里过
 * 512 而那边不裁 —— 异常长的串，重启后那一行可能只剩前半段；`artistRefs` 在这里按条数封顶
 * （`STORE_ARTISTS`）而那边全收 —— 真实行数据远不到 16，只有手工改大的库才看得到这一刀；
 * `durationMs` 在这里夹到非负、`hash` 在这里
 * 强制小写，两者都被出口那层吸收（`toQueueTrack` / `projectRows`），不产生可见差。
 * 与那边同一取舍：hash 不是 32 位十六进制就整行丢（留着会让宿主把整批入队判死），
 * 歌手号走同一条十进制闸、不合格就抹成空串（脏号只会点出「标识无效」的坏页）；
 * 而 `albumId` / `songId` 与 `toCandidate:92-96` 同口径 —— 原文收下、不在这一层判型，
 * 因为判型本来就在出口那层（`toQueueTrack` 省略无效键、`detail.ts` 的专辑页闸），
 * 在这儿提前抹掉反而会让「缓存读回来的一行」和「刚搜到的一行」形状不一致。
 */
function normalizeCandidate(raw: JsonValue | undefined): Candidate | null {
  if (!isRecord(raw)) return null;
  const hash = asText(raw.hash, 64).toLowerCase();
  if (!isKugouHash(hash)) return null;
  const refs = asArray(raw.artistRefs)
    .map((item) => {
      if (!isRecord(item)) return { name: '', id: '' };
      const id = asText(item.id, 64);
      return { name: asText(item.name, 512), id: isUsableSongId(id) ? id : '' };
    })
    .filter((ref) => ref.name)
    .slice(0, STORE_ARTISTS);
  const duration = raw.durationMs;
  const language = asText(raw.language, 64);
  return {
    hash: hash,
    title: asText(raw.title, 1024),
    artist: refs.length ? refs.map((ref) => ref.name).join(' / ') : asText(raw.artist, 512),
    artistRefs: refs,
    cover: asText(raw.cover, STORE_COVER),
    album: asText(raw.album, 1024),
    albumId: asText(raw.albumId, 64),
    songId: asText(raw.songId, 64),
    durationMs:
      typeof duration === 'number' && isFinite(duration) ? Math.max(0, Math.round(duration)) : 0,
    // 语种是生成那一轮问出来的事实，必须原样带回来：`plan.lang` 也一起回灌，
    // 否则重启后同一份名单会看起来「没过语种」，与用户当时看到的列表不符。
    language: language,
    artistHint: asText(raw.artistHint, 512),
    artistCover: asText(raw.artistCover, STORE_COVER),
  };
}

function normalizePlan(raw: JsonValue | undefined): AiPlan {
  if (!isRecord(raw)) return { artists: [], songs: [], lang: '' };
  const songs = asArray(raw.songs)
    .map((item) => {
      if (!isRecord(item)) return { title: '', artist: '' };
      return { title: asText(item.title, 1024), artist: asText(item.artist, 512) };
    })
    .filter((song) => song.title || song.artist)
    .slice(0, MAX_SONGS);
  return {
    artists: asArray(raw.artists)
      .map((item) => asText(item, 512))
      .filter((name) => Boolean(name))
      .slice(0, MAX_ARTISTS),
    songs: songs,
    lang: asText(raw.lang, 64),
  };
}

/**
 * 读回结论。返回 `null` 表示「当作没有缓存」，而不是「一张空表」——这两件事在界面上完全不同：
 * 前者页面停在未生成态，后者会铺出一张点什么都不给的空白名单。
 * 版本不符、形状不对、清洗后一行不剩，都落进 `null`。
 */
export function normalizeCache(raw: JsonValue | undefined): CacheBox | null {
  if (!isRecord(raw) || raw.v !== CACHE_VERSION) return null;
  const rows = asArray(raw.rows)
    .map(normalizeCandidate)
    .filter(function (item): item is Candidate {
      return item !== null;
    })
    .slice(0, MAX_SIZE);
  if (!rows.length) return null;
  const savedAt = raw.savedAt;
  return {
    prompt: asText(raw.prompt, 2048),
    plan: normalizePlan(raw.plan),
    rows: rows,
    savedAt:
      typeof savedAt === 'number' && isFinite(savedAt) && savedAt > 0 ? Math.round(savedAt) : 0,
  };
}

/** 落盘前的整包形状。与 `normalizeCache` 同构，读回来的东西一定再过一遍这道闸。 */
export function buildCacheBox(box: {
  prompt: string;
  plan: AiPlan;
  candidates: Candidate[];
  savedAt?: number;
}): JsonValue | null {
  const rows: JsonValue[] = [];
  for (const item of (box.candidates || []).slice(0, MAX_SIZE)) {
    const candidate = normalizeCandidate(item as unknown as JsonValue);
    if (candidate) rows.push(candidate as unknown as JsonValue);
  }
  if (!rows.length) return null;
  const plan = normalizePlan(box.plan as unknown as JsonValue);
  const value: JsonValue = {
    v: CACHE_VERSION,
    prompt: clampText(box.prompt || '', 2048),
    plan: plan as unknown as JsonValue,
    rows: rows,
    savedAt: typeof box.savedAt === 'number' ? Math.round(box.savedAt) : 0,
  };
  // 超预算就从尾部丢行（尾行是打散后凑数的低位序，用户最先想不起的就是它们）。
  // 逐行丢而不是整包放弃：一份少两首的名单仍然能用，一份不写才是纯亏。
  let list = rows;
  while (list.length > 1 && utf8Length(JSON.stringify({ ...value, rows: list })) > CACHE_BYTES) {
    list = list.slice(0, list.length - 1);
  }
  // 退到一行还装不下：整包不写。这条分支在 `STORE_ARTISTS` 之后按构造不可达（单行最大约 28 KB，
  // 离 768 KB 很远），留着是给下一轮加维度时兜底的 —— 但真走到这里绝不能静默，否则用户只知道
  // 「重启没恢复」，日志里连一行线索都没有。
  if (utf8Length(JSON.stringify({ ...value, rows: list })) > CACHE_BYTES) {
    console.warn('ai-picks: 缓存整包超预算，这一份没有落盘（' + list.length + ' 行仍装不下）');
    return null;
  }
  if (list.length !== rows.length) {
    console.warn(
      'ai-picks: 缓存超出预算，落盘的名单比屏上少 ' + (rows.length - list.length) + ' 首',
    );
  }
  return { ...value, rows: list };
}

export async function readCache(ctx: EchoPluginContext): Promise<CacheBox | null> {
  try {
    return normalizeCache(await awaitOperation(ctx.io.readValue(CACHE_KEY)));
  } catch (error) {
    // 读不成只是「这次没有缓存」，装载不该被它挡住，更不该把设置那一屏带坏。
    console.warn('ai-picks: 读取上次的歌单失败，按无缓存处理', error);
    return null;
  }
}

/**
 * 写侧结论：`true` 才算落盘成功。失败仍然只 `console.warn` 不抛（装载与生成都不许被一次 `Busy`
 * 带下水），但把结果交回调用方 —— 备份快照期宿主对读写删一律同步判 `Busy`，静默吞掉的结果是
 * 用户以为存了、重启却什么都没有（`entry.ts` 那一支会补一声提示）。
 */
export async function writeCache(
  ctx: EchoPluginContext,
  value: JsonValue | null,
): Promise<boolean> {
  if (!value) return false;
  try {
    await awaitOperation(ctx.io.writeValue(CACHE_KEY, value));
    return true;
  } catch (error) {
    // 宿主备份快照期一律 `Busy`（`EchoPluginIo.cpp:116-117`）。一次成功的生成不该因为这条
    // 落盘被改成失败，也不值得重试：下一份名单落地时会再写一次。
    console.warn('ai-picks: 歌单缓存没写进去，下次重启恢复不了这一份', error);
    return false;
  }
}

/** 删侧结论，同 `writeCache`：`false` = 那份还在磁盘上，重启仍会恢复它。 */
export async function clearCache(ctx: EchoPluginContext): Promise<boolean> {
  try {
    await awaitOperation(ctx.io.removeValue(CACHE_KEY));
    return true;
  } catch (error) {
    console.warn('ai-picks: 歌单缓存没清掉，重启后可能还会恢复上一份', error);
    return false;
  }
}
