import {
  awaitOperation,
  type EchoPluginContext,
  type JsonValue,
  type QueueTrack,
} from 'echo:plugin-sdk';
import type { AiPlan } from './ai.ts';
import type { Candidate } from './picker.ts';
import { clipPoints } from './text.ts';

/** 宿主要求队列 id 匹配 ^[a-zA-Z0-9_.-]{1,128}$；实际 key 是 plugin/ai-picks/temp。
 * 两种形状各有归属：replace 用本常量（短 id），append 用 `queueKeyFor(ctx)`（全键），换着用宿主直接拒。 */
export const QUEUE_ID = 'temp';

/** 宿主 playlist 的两套键不同：replace 收短 id 自己拼前缀（EchoPluginPlaylist.cpp:168），
 * append / play / remove / tracks 收全键逐字匹配（:217-223 + PlaybackQueueCatalog.cpp:35-41）。 */
export function queueKeyFor(ctx: EchoPluginContext): string {
  return 'plugin/' + ctx.id + '/' + QUEUE_ID;
}
const MAX_TITLE = 40;

/** 队列侧的文本钳制：按码点裁（理由见 `text.ts`）。与 `view.ts`/`kugou.ts` 那两把不同，这里不 trim。 */
const clip = (value: string | undefined, max: number): string => clipPoints(value, max);

export function queueTitleFor(plan: AiPlan, fallback: string): string {
  const artists = (plan && plan.artists ? plan.artists : []).slice(0, 2).join(' / ');
  const lang = plan && plan.lang ? ' · ' + clip(plan.lang, 8) : '';
  const head = artists || clip(fallback, 16);
  return clip('AI · ' + head + lang, MAX_TITLE);
}

/**
 * 宿主 `parse` 对 albumId / songId 走 `toULongLong` 十进制校验（EchoPluginPlaylist.cpp:111-121）：
 * 空串、`'0x1f'` 一律 ok=false，整批 replace / append 都被拒。本闸比宿主更严 —— `' 12'` 宿主实际收
 * （Qt `toULongLong` 忽略首尾空白，宿主也没先 trim），我们仍省略键。位数上界收在 19：
 * ULLONG_MAX = 18446744073709551615 本身就是 20 位，更大的 20 位串 Qt 判溢出 → ok=false，
 * 同样是整批拒收 —— 「看着像十进制却被宿主判死」的载荷正是要在这层挡掉的；19 位（≤ 9999999999999999999）则恒在 ULL 范围内。
 * 20 位里落在 [10^19, ULLONG_MAX] 的合法值被一并省略 —— 宁可少写一键，不拿整单 replace 冒险。
 * 交叉审查（R55）提过「songId 现在漏一键的代价从『详情页少一项』变成『这一行可能转圈』，该不该按
 * 值大小放行 20 位」：结论是不改。酷狗 MixSongID 现役量级只有 8 位（宿主仓库两处真值：
 * `crates/echo-api/tests/contracts.rs:927` 的 `song_id` 与 `:1179` 搜索行 `id` 同为 `32042818`，
 * `tests/qt/LibraryPagesTest.cpp:4328` 的 `album_audio_id` 为 `32100650`），要触到 10^19 得再涨十一个数量级；
 * 为一个不存在的形状在身份键上引入数值比较，
 * 换来的只是「理论上少丢一行」，代价是这条闸多一个可能写错的分支。真出现时再按数值上界放宽。
 * 与测试桩 hostPlaylist 同源（桩里同一个 19 位十进制闸，见 tests/ai-picks.test.mjs 的 decimalId）。
 */
const DECIMAL_ID = /^\d{1,19}$/;
/** 宿主 `toULongLong` 后 `songId == 0` 就是「没有歌曲号」（PlaybackTrack.h:56-63 的第一手判据）。 */
const ALL_ZERO = /^0+$/;

/**
 * 「这个字符串能不能当酷狗歌曲号发给宿主」——入队闸与 `kugou.ts` 的补全判定共用这一条规则，
 * 两处口径必须一致：一旦放宽（比如去掉 19 位上界或全零判定），这里判「能用」的 id 到了下一层
 * 又会被省略，那一行就带着「有歌曲号却发不出去」的形状入队，等于回到漏发 songId 的老问题。
 * 全零单独排除：`'0'` 是十进制串，宿主 `parse` 收得下，但 `toULongLong()` 之后就是 0，
 * `stableKey()` 照旧走 `unmatched:` 分支 —— 写它和不写完全等价，还会挡住 privilege 侧真正可用的号。
 * 专辑号没这个负担（宿主只用它显示，不参与身份键），仍走裸 `DECIMAL_ID`。
 *
 * **它不是宿主等价闸，两条消费路的尺子不一样**（R66 审查 D-04）：上面论证的是队列侧
 * `EchoPluginPlaylist.cpp` 的 `toULongLong`，上界 ULLONG_MAX；而 `favorite.ts` 借这把闸筛要发给
 * **酷狗业务接口**的号（`usableId` / `canFavorite` / `trackInput`），那条路宿主走
 * `Arguments::number`（`EchoPluginBusiness_p.h:45-58`），除了「≤19 位、纯数字」还多一条
 * `n > INT64_MAX` 就判死。于是 19 位且落在 `(9223372036854775807, 9999999999999999999]` 的号
 * 过得了我们、过不了宿主，表现是整笔 `addPlaylistTracks` 被 `InvalidArgument` 拒掉。
 * 不在这把闸里排除它是有意的：排除了会把那句「收藏没写成：InvalidArgument」换成「这首歌没有
 * 可用的歌曲号」，那是改可见结果（现役 MixSongID 只有 8 位，见上面 R55 那段）。留一条用例
 * （`tests/ai-picks.test.mjs`）钉住这个已知边界，别让人以为 `canFavorite` 挡住了宿主会拒的号
 * 就顺手删掉宿主失败那一条分支。
 */
export const isUsableSongId = (value: string | undefined): boolean =>
  DECIMAL_ID.test(value || '') && !ALL_ZERO.test(value || '');

/**
 * 队列行的身份键：有可用歌曲号就用它，否则退回 hash 键。
 *
 * 用歌曲号不是为了好看，是为了宿主「播放历史 › 最近」能把本机行和云端记录合成一条
 * （`docs/host-bug-report.md` H9）。宿主**修复前**那侧的链路（行号是 0.1.16 那一份，留作证据）：
 * - `PlaybackTrack::stableKey()`（services/library/PlaybackTrack.h:56-63）给 `id="kugou:<hash>"` 的行
 *   出生成 `kugou:<hash>/<HASH>`，宿主自己曲库的行是 `<MixSongID>/<HASH>`。
 * - 读回时 `historyTrackSong()`（旧 `HistoryService.cpp:15-35`）的固定键列表**不含顶层 `song_id`**，
 *   `PlaybackTrack::fromDomain()` 又从 id 重算 `songId = id.toULongLong()` —— 非数字 id ⇒ songId=0。
 *   它确实会读 `catalogMetadata.cloud_source.song_id` 覆盖回去，但插件载荷的自定义键被宿主收进
 *   `catalogMetadata.plugin_data`（modules/EchoMusic/PluginSdk/EchoPluginPlaylist.cpp:83-84），
 *   顶层没有 `cloud_source`，这条路对本插件不通 —— 别指望用 `data` 塞歌曲号绕过去。
 * - `normalizeHistoryEntry()` 把「非可用数字号」（非十进制**或十进制零值**）、`local_path` 为空、
 *   且 hash 非空的 id 改写成 `cloud:<hash>`；可用十进制号早早返回，不受改写。
 * - `groupKey()` 优先 `catalog:<songId>`、拿不到才 `audio:<hash>` —— 本机行 `audio:<hash>`、
 *   云端行 `catalog:<songId>`，两个键就是两行，而且批删只把 `songId` 非零的行凑进云端那趟，
 *   成对记录删一次只掉一边。
 * 十进制 id 让本机行也拿到 `catalog:<songId>`，与云端行同键，合并与删除一起恢复。
 *
 * **2026-12-25 上游已修（#93 · 宿主 `35d285bb`），绕法仍然留着**，两件事分开看：
 * - 修的是**投影**：`historyTrackSong()` 现在转发顶层 `song_id`（`HistoryService.cpp:16-37`，键在 `:26`），
 *   `toCatalog()` 现在输出它（`PlaybackTrack.cpp:195`），重算改走新的 `songVersionId()`
 *   （`services/library/SongIdentity.h:8-19`：顶层 `song_id` → `metadata.cloud_source.song_id` → `id.toULongLong()`），
 *   `fromDomain()` 在 `PlaybackTrack.cpp:98` 用它，`normalizeHistoryEntry()` 在 `HistoryService.cpp:55` 用它，
 *   `groupKey()` 改成显式收 catalog（`HistoryRecentSource.cpp:11-26`，`record.songId` 在 `:106-107`），
 *   批删同键（`:251-252`）。于是**不透明 id `kugou:<hash>` 也能靠顶层 `songId` 合并**——上游用例
 *   `tests/qt/HistoryTest.cpp:1277-1343`（`pluginHistoryMergesAndDeletesBySongId`）用的就是这种 id，
 *   还在 `plugin_data.song_id` 里故意塞了一个不同的号（`:1300`）证明宿主不读它。
 * - 留的是**版本判定**：`35d285bb` 落在 CHANGELOG 的 `[0.1.17] - 2026-12-25` 之内，0.1.17 既有含修复的
 *   构建也有不含的，`ctx.host.version` 分不出来，而这条链路又没有可探测的运行时闸（历史合并不是插件
 *   能问的能力）。退回 `kugou:<hash>` 会把没升级的用户重新推进「成对出现 + 删一次只掉一边」。
 *   十进制 id 在修复后的宿主上也没有副作用：`songVersionId` 第一档就吃顶层 `song_id`，与 id 形状无关，
 *   且它同时是 H6 起播身份键要求的形状（见下面那段）。
 *
 * 判据与 `isUsableSongId` 同一条尺子（见上面 R66 D-04 那段：它不是宿主等价闸，宁可退回 hash 键），
 * 签名也照它收 `string | undefined`。改的只是**入队 id**，页面行身份不变：仍是 `view.ts` 的
 * `resourceId = kugou:<hash>`，`PicksPage.qml` 的 `rowKeyOf` 拿宿主当前曲目的 hash 反推同一个键，
 * 与入队 id 解耦。
 */
export const queueTrackId = (hash: string, songId: string | undefined): string =>
  // 前面那句 typeof 只为收窄（isUsableSongId 的返回是 boolean，不是类型守卫，也不能改成守卫：
  // 见上面 R55/R66 那段，它有意放过宿主 `Arguments::number` 会拒的 19 位号）。判据只有一把。
  typeof songId === 'string' && isUsableSongId(songId) ? songId : 'kugou:' + hash;

/**
 * 为什么 songId 必须有（真机 2026-12-24：点歌后一直转圈，封面与歌词都正常）。宿主侧链路，逐条核对过：
 * 1. `PlaybackTrack::stableKey()`（services/library/PlaybackTrack.h:56-63）先看本地路径，在线曲目
 *    路径为空才继续：`songId == 0` 且有 hash 时返回 `"unmatched:" + hash`，否则返回 `id + "/" + hash`
 *    —— 它是宿主认「这还是刚才那首歌」的身份键。
 * 2. 我们不写 songId，宿主 parse 用缺省 `"0"`（modules/EchoMusic/PluginSdk/EchoPluginPlaylist.cpp:111-121），
 *    于是入队曲目以 `"unmatched:" + hash` 这个形状出生。写 `'0'` 与不写等价，都落到同一个分支。
 * 3. 取地址时 `PlaybackSourceRequest` 复制了这份曲目，拿到 privilege_lite 后把 songId 改成真实歌曲号
 *    （services/playback/PlaybackSourceRequest.cpp:445-446），然后才带着**改过的**曲目发
 *    `privilegesReady`（:464、:543）与 `resolved`（:434、:641、:949）。
 * 4. `PlaybackService` 两个处理器开头都是
 *    `if (m_closing || track.stableKey() != m_track.stableKey()) return;`
 *    （services/playback/PlaybackService.cpp:279、:293）——键已经从 unmatched 变成 `id/hash`，
 *    两边对不上，**改写就发生在被丢弃的这条信号上**，永远不会重来。
 * 结果：解析到的 URL 从不交给播放器，`m_loading` 只有失败/停止路径会清（无看门狗），界面就一直转圈。
 * 我们这份载荷是唯一踩中的形状：宿主自己曲库的行 id 就是十进制 MixSongID，
 * `t.songId = songVersionId(s)`（services/library/PlaybackTrack.cpp:98，第三档回落到 `id.toULongLong()`，见 SongIdentity.h:18）出生即非零，所以从不翻转；
 * 云盘走 startCloud（不经 privilege_lite），本地曲目同步就发 resolved。这也是宿主自己没暴露它的原因。
 * 曾经的已知残留——`toCatalog()` 不输出 song_id、`fromDomain()` 又从 id 重算，经这两道投影重建的曲目
 * 会退回 songId=0（当前插件队列直链不经它们）——**上游已在 `35d285bb` 修掉**：`toCatalog()` 现在发
 * 顶层 `song_id`（`PlaybackTrack.cpp:195`），`fromDomain()` 走 `songVersionId()`（`:98`，
 * `SongIdentity.h:8-19`）优先吃它。同一根因家族还有历史重复（非数字 id 读回被 `normalizeHistoryEntry`
 * 改写、合并键退成 `audio:<hash>`，插件播过的歌在「播放历史 › 最近」与云端记录成对出现）也一并修了，
 * 见上面 `queueTrackId` 那段与 `docs/host-bug-report.md` H9。本文件仍按原样发 songId：H6 这条与宿主
 * 版本无关，插件侧这一笔不是绕法而是必需。
 */

/**
 * 只输出宿主 EchoPluginPlaylist.cpp `parse` 白名单内的字段（:57-58）。
 * 专辑两键随本轮页面改造一起带上：宿主详情页形态的专辑列与「专辑」排序要吃它，且 `toCandidate`
 * 已把两键钳成字符串（已 trim、专辑名 ≤1024、id ≤64）。两类字段对「空」的容忍不同：
 * - 纯文本字段（title/artist/album/cover）空串宿主照单收下，只校验类型与长度；
 * - id 类字段（albumId/songId）按十进制串校验（:111-121），非十进制必须**整键省略** ——
 *   宿主对缺省键用默认值 `"0"`（合法），省略比写 `'0'` 更诚实，也不污染「专辑未知」。
 *   songId 另加「非全零」判定（`isUsableSongId`）：宿主拿它做身份键，`'0'` 等于没有。
 * songId 不只是「详情页要显示」：漏了它会让宿主在解析到播放地址之后把自己那份曲目判成另一首歌，
 * 整批可用音源被丢掉、界面永远转圈。断点与推导见上面的块注释。
 * 仍未写的 sourceId / data 保持不写：宿主对每个字符串字段都要校验，少一处少一处能错的地方。
 */
export function toQueueTrack(candidate?: Candidate | null): QueueTrack {
  const box: Partial<Candidate> = candidate || {};
  const hash = clip(box.hash, 64).toLowerCase();
  const raw = typeof box.durationMs === 'number' ? box.durationMs : 0;
  const duration = isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  const albumId = clip(box.albumId, 64);
  const songId = clip(box.songId, 64);
  return {
    id: queueTrackId(hash, songId),
    hash: hash,
    title: clip(box.title, 1024),
    artist: clip(box.artist, 1024),
    album: clip(box.album, 1024),
    // 条件展开只在 id「发给宿主还有意义」时进键；esbuild 按 es2016 把产物里的展开降级，源码层无碍
    // （`entry.ts` 的 `{ ...DEFAULT_VIEW }` 是同形先例）。两键口径不同：albumId 只要合法十进制，
    // songId 还要非零 —— 写 `'0'` 与漏键在宿主侧是同一个 unmatched 死局，省略更诚实。
    ...(DECIMAL_ID.test(albumId) ? { albumId: albumId } : {}),
    ...(isUsableSongId(songId) ? { songId: songId } : {}),
    cover: clip(box.cover, 16384),
    durationMs: duration > 86400000 ? 0 : duration,
  };
}

/**
 * 两份队列写入的共同契约 `{ ok, error, code }`。code 取宿主 operation 的 errorCode
 * （`InvalidArgument` / `StaleQueue` / …，sdk.mjs:13-15 把它挂到 error.code）。单看 code 分不清
 * 「队列真没了」和「载荷被 parse 拒」——两者都是 InvalidArgument——所以 error 原句一起留着分流。
 */
export interface QueueWriteResult {
  ok: boolean;
  error: string;
  code: string;
}

export async function enqueue(
  ctx: EchoPluginContext,
  tracks: QueueTrack[],
  title: string,
  startIndex: number,
): Promise<QueueWriteResult> {
  // 与 entry 侧的拦截文案同句（`play()` 在调用前就用 `!tracks.length` 挡下并 toast），
  // 免得同一件事在本模块里留下第二个版本。
  if (!tracks || !tracks.length) return { ok: false, error: '歌单是空的，先生成一份。', code: '' };
  // 越界一律回落到 0 而不是报错：点「播放全部」时列表刚被别的插件改短，
  // 静默从第一首起播比整批 InvalidArgument（表现成「点了没反应」）好懂。
  // 注意这里刻意**不透传 -1**：宿主把 -1 当「只挂队列不起播」
  // （EchoPluginPlaylist.cpp:165-174 的 retain 分支），而本插件每条路径都要立刻播，
  // 所以 -1 归一到 0。将来真做「只入队不播」，要改的是这个守卫，不是指望调用方传 -1。
  const start =
    typeof startIndex === 'number' && startIndex >= 0 && startIndex < tracks.length
      ? startIndex
      : 0;
  try {
    await awaitOperation(ctx.playlist.replace(QUEUE_ID, clip(title, 1024), tracks, start));
  } catch (error) {
    return {
      ok: false,
      error: String((error as Error).message || error),
      code: String((error as any).code || ''),
    };
  }
  return { ok: true, error: '', code: '' };
}

/**
 * 往本插件已有的队列里追加一条。宿主 `append` 在队列不存在时直接 `InvalidArgument:
 * Queue does not exist`（EchoPluginPlaylist.cpp:217-223），所以调用方必须先确认队列活着。
 * 但 `ok:true` 也只到「宿主接受了命令」为止（docs/audio-sources-and-queues.md:89），不承诺效果：
 * 锚点是宿主当前播放曲、不是被点的行；我们不是活动队列时锚点越界，歌落到该队列队首
 * （PlaybackQueueModel.cpp:434-441 的 currentIndex=-1 → insert=0）；「不可播 / 与当前曲同键 /
 * 锚点之后已存在同曲」的行会被静默跳过，一行不插也回成功（:426-433）。
 * 键形状写错是 `Queue does not exist` 的第一号成因：宿主拿 append 的入参与 catalog key 逐字比对，
 * 短 id `'temp'` 匹配不上 `'plugin/ai-picks/temp'`，队列明明活着也整单拒收 —— 先怀疑键，别急着判死。
 */
export async function insertInto(
  ctx: EchoPluginContext,
  tracks: QueueTrack[],
  placement: 'next' | 'last',
): Promise<QueueWriteResult> {
  if (!tracks || !tracks.length) return { ok: false, error: '歌单是空的，先生成一份。', code: '' };
  try {
    await awaitOperation(ctx.playlist.append(queueKeyFor(ctx), tracks, placement));
  } catch (error) {
    return {
      ok: false,
      error: String((error as Error).message || error),
      code: String((error as any).code || ''),
    };
  }
  return { ok: true, error: '', code: '' };
}

/* ============================ 旧队列读回与歌曲号修复（R57 Task 9） ============================ */

/** 宿主 `tracks(key, offset=0, limit=100)` 的默认只给 100 行；500 是它接受的上界（:41-42）。 */
const READ_PAGE = 500;
/** 宿主 parse 的单批行数上界（:65-66），读满就停 —— 分页失控在 QuickJS 里是整页冻死，不是稍后报错。 */
const READ_MAX = 10000;
/** `parse` 对 id 的正则（:60）：读回的行要能原样重投，先按同一条自检。 */
const HOST_ID = /^[A-Za-z0-9_.:-]{1,512}$/;
const HOST_HASH = /^[A-Fa-f0-9]{32}$/;

export interface StoredQueue {
  exists: boolean;
  active: boolean;
  key: string;
  title: string;
  count: number;
  /** 宿主 `QString::number(model->revision())`（`EchoPluginPlaylist.cpp:33`）——逐字比对的代次串。 */
  revision: string;
}

/**
 * 从 `ctx.playlist.snapshot` 里认出自家那条队列。
 * 为什么必须认 `active`：`replace(..., -1)` 走 `queueCatalog()->retain`，而 retain 在
 * 「这个 model 正是活动队列」时会先 `model->clear()`（`PlaybackQueueCatalog.cpp:434-447`），
 * `clear()` = `replace({})` + `currentRemoved()` —— 等于把用户正在听的那一首连传输一起停掉。
 * 所以装载期的修复只在**非活动**队列上做；活动队列交给看门狗那条「先清再重播」的显式路径。
 */
export function findStoredQueue(ctx: EchoPluginContext): StoredQueue {
  const key = queueKeyFor(ctx);
  const empty: StoredQueue = {
    exists: false,
    active: false,
    key: key,
    title: '',
    count: 0,
    revision: '',
  };
  const list = ctx.playlist && ctx.playlist.snapshot;
  if (!list || typeof (list as { length?: number }).length !== 'number') return empty;
  for (let i = 0; i < (list as unknown as Array<Record<string, JsonValue>>).length; i += 1) {
    const box = (list as unknown as Array<Record<string, JsonValue>>)[i];
    if (!box || box.key !== key) continue;
    return {
      exists: true,
      active: box.active === true,
      key: key,
      title: typeof box.title === 'string' ? box.title : '',
      count: typeof box.count === 'number' && isFinite(box.count) ? box.count : 0,
      revision: typeof box.revision === 'string' ? box.revision : '',
    };
  }
  return empty;
}

/**
 * 读回宿主队列行。显式带 limit 且分页到底：漏了 limit 就只能拿回前 100 行，
 * 而修复是**整单重写**，读漏等于把后面的行悄悄删掉 —— 那比不修更伤。
 *
 * 回 `null` 说的是「没读全」而不是「读到了 0 行」：某一页抛错、或连读到 `READ_MAX` 上界都还是满片时，
 * 前面那些行不足以代表整条队列，交给调用方就是让它拿残缺去重写。调用方（`repair.ts`）因此必须把
 * `null` 单独一判，别当成空表。
 *
 * 逐页只用 `length` + 下标读，与同文件 `findStoredQueue` 对 `snapshot` 的读法保持同形：
 * `tracks` 在 C++ 侧是 `Q_INVOKABLE QVariantList`（`EchoPluginPlaylist.h:19`），不经 operation 边界，
 * 宿主交给插件 JS 的是序列对象。它的 `Symbol.iterator` 在真机上没实测过（见 README 局限 24 末与
 * `docs/host-bug-report.md` H1 更正段），所以这里不押注遍历语法，只用一定在的那两样。
 */
export function readQueueRows(ctx: EchoPluginContext, key: string): QueueTrack[] | null {
  const out: QueueTrack[] = [];
  if (!ctx.playlist || typeof ctx.playlist.tracks !== 'function') return out;
  for (let offset = 0; offset < READ_MAX; offset += READ_PAGE) {
    let page: QueueTrack[];
    try {
      page = ctx.playlist.tracks(key, offset, READ_PAGE) || [];
      if (!page || !page.length) return out;
      // 取值也在闸内：宿主的 `tracks` 每次现取 model，页对象本身也可能在读的过程中坏掉。
      for (let i = 0; i < page.length; i += 1) out.push(page[i]);
    } catch (error) {
      console.warn('ai-picks: 读回队列失败，放弃这次旧载荷修复', error);
      return null;
    }
    if (page.length < READ_PAGE) return out;
  }
  // 走到这里 = 连 READ_MAX/READ_PAGE 片都是满的，队列比这个上界还长。这与「某一页读抛错」是同一件事
  // 的两面：手里那份是残缺名单，而修复是整单重写。收在这里当读全了投回去，就是替用户把
  // 第 10001 行往后的东西删掉；而 QuickJS 里不限长度地翻宿主队列又不是选项（分页失控等于整页冻死）。
  // 所以照旧回 `null`：本插件自己造的名单受设置条数约束，走不到这条；真走到了就是不该修。
  console.warn('ai-picks: 宿主队列超出读回上界，放弃这次旧载荷修复', READ_MAX);
  return null;
}

/**
 * 读回行 → 可安全重投的载荷，形状与 `toQueueTrack` 同一条口径。
 * 不输出 sourceId / data：宿主对**带 hash** 的行根本不读 sourceId（parse 的 sourceId 分支
 * 只在 `track.hash` 为空时才进，:121-142），而本插件从不写 data —— 传回去只是多两处以出错的地方。
 * 返回 null = 这行重投不出去（id 或 hash 不合宿主正则），调用方必须放弃整单而不是丢掉这一行：
 * 少一行就是改了用户的队列内容，而宿主对非法载荷本来就是整批拒收。
 */
function toSendableRow(input?: QueueTrack | null): QueueTrack | null {
  const box: Partial<QueueTrack> = input || {};
  const id = typeof box.id === 'string' ? box.id : '';
  const hash = typeof box.hash === 'string' ? box.hash : '';
  if (!HOST_ID.test(id) || !HOST_HASH.test(hash)) return null;
  const raw = typeof box.durationMs === 'number' ? box.durationMs : 0;
  const duration = isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  const albumId = clip(box.albumId, 64);
  const songId = clip(box.songId, 64);
  return {
    id: id,
    hash: hash.toLowerCase(),
    title: clip(box.title, 1024),
    artist: clip(box.artist, 1024),
    album: clip(box.album, 1024),
    ...(DECIMAL_ID.test(albumId) && !ALL_ZERO.test(albumId) ? { albumId: albumId } : {}),
    ...(isUsableSongId(songId) ? { songId: songId } : {}),
    cover: clip(box.cover, 16384),
    durationMs: duration > 86400000 ? 0 : duration,
  };
}

export interface RepairPlan {
  tracks: QueueTrack[];
  /** 这次真正补上歌曲号的行数。 */
  fixed: number;
  /** 问了也没问出号的行数 —— 原样保留，删行不是插件的权利。 */
  unresolved: number;
  /** 非空 = 整单不许重投，值是原因。 */
  blocked: string;
}

/**
 * 把「读回来的队列 + 一轮 hash→歌曲号 查询结果」合成一份待重投载荷。
 * 纯函数，异步编排（谁去问、问完写不写）在 `repair.ts`：这样宿主读回的形状变了，
 * 这一层的用例仍然说得出「哪些行被补、哪些行保持原样」。
 */
export function planQueueRepair(rows: QueueTrack[], idsByHash: Record<string, string>): RepairPlan {
  const tracks: QueueTrack[] = [];
  let fixed = 0;
  let unresolved = 0;
  const list = rows || [];
  for (let i = 0; i < list.length; i += 1) {
    const sendable = toSendableRow(list[i]);
    if (!sendable)
      return {
        tracks: [],
        fixed: 0,
        unresolved: 0,
        blocked: 'row ' + i + ' cannot be re-sent to the host',
      };
    if (isUsableSongId(sendable.songId)) {
      tracks.push(sendable);
      continue;
    }
    const key = String(sendable.hash || '').toLowerCase();
    const got = typeof idsByHash[key] === 'string' ? idsByHash[key] : '';
    if (isUsableSongId(got)) {
      tracks.push({ ...sendable, songId: got });
      fixed += 1;
    } else {
      tracks.push(sendable);
      unresolved += 1;
    }
  }
  return { tracks: tracks, fixed: fixed, unresolved: unresolved, blocked: '' };
}

/** 需要问一次歌曲号的 hash（小写、去重）。 */
export function hashesNeedingIds(rows: QueueTrack[]): string[] {
  const seen: Record<string, boolean> = {};
  const out: string[] = [];
  const list = rows || [];
  for (const item of list) {
    if (isUsableSongId(item && item.songId)) continue;
    const hash = clip((item && item.hash) || '', 64).toLowerCase();
    if (!hash || seen[hash]) continue;
    seen[hash] = true;
    out.push(hash);
  }
  return out;
}

/**
 * 整单重写宿主已有的队列但**不起播**（`startIndex = -1` → 宿主 retain 分支）。
 * 与 `enqueue` 同一份返回契约；调用方拿到 ok 只代表「宿主接受了命令」，不代表效果。
 */
export async function retainQueue(
  ctx: EchoPluginContext,
  title: string,
  tracks: QueueTrack[],
): Promise<QueueWriteResult> {
  if (!tracks || !tracks.length) return { ok: false, error: '队列是空的，不必修。', code: '' };
  try {
    await awaitOperation(ctx.playlist.replace(QUEUE_ID, clip(title, 1024), tracks, -1));
  } catch (error) {
    return {
      ok: false,
      error: String((error as Error).message || error),
      code: String((error as any).code || ''),
    };
  }
  return { ok: true, error: '', code: '' };
}
