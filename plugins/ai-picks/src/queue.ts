import { awaitOperation, type EchoPluginContext, type QueueTrack } from 'echo:plugin-sdk';
import type { AiPlan } from './ai.ts';
import type { Candidate } from './picker.ts';

/** 宿主要求队列 id 匹配 ^[a-zA-Z0-9_.-]{1,128}$；实际 key 是 plugin/ai-picks/temp。
 * 两种形状各有归属：replace 用本常量（短 id），append 用 `queueKeyFor(ctx)`（全键），换着用宿主直接拒。 */
export const QUEUE_ID = 'temp';

/** 宿主 playlist 的两套键不同：replace 收短 id 自己拼前缀（EchoPluginPlaylist.cpp:168），
 * append / play / remove / tracks 收全键逐字匹配（:217-223 + PlaybackQueueCatalog.cpp:35-41）。 */
export function queueKeyFor(ctx: EchoPluginContext): string {
  return 'plugin/' + ctx.id + '/' + QUEUE_ID;
}
const MAX_TITLE = 40;

const clip = (value: string | undefined, max: number): string => {
  const raw = typeof value === 'string' ? value : '';
  return raw.length > max ? raw.slice(0, max) : raw;
};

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
 * 与测试桩 hostPlaylist 同源。
 */
const DECIMAL_ID = /^\d{1,19}$/;

/**
 * 只输出宿主 EchoPluginPlaylist.cpp `parse` 白名单内的字段（:57-58）。
 * 专辑两键随本轮页面改造一起带上：宿主详情页形态的专辑列与「专辑」排序要吃它，且 `toCandidate`
 * 已把两键钳成字符串（已 trim、专辑名 ≤1024、id ≤64）。两类字段对「空」的容忍不同：
 * - 纯文本字段（title/artist/album/cover）空串宿主照单收下，只校验类型与长度；
 * - id 类字段（albumId/songId）按十进制串校验（:111-121），非十进制必须**整键省略** ——
 *   宿主对缺省键用默认值 `"0"`（合法），省略比写 `'0'` 更诚实，也不污染「专辑未知」。
 * 仍未写的 songId / sourceId / data 保持不写：宿主对每个字符串字段都要校验，少一处少一处能错的地方。
 */
export function toQueueTrack(candidate?: Candidate | null): QueueTrack {
  const box: Partial<Candidate> = candidate || {};
  const hash = clip(box.hash, 64).toLowerCase();
  const raw = typeof box.durationMs === 'number' ? box.durationMs : 0;
  const duration = isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  const albumId = clip(box.albumId, 64);
  return {
    id: 'kugou:' + hash,
    hash: hash,
    title: clip(box.title, 1024),
    artist: clip(box.artist, 1024),
    album: clip(box.album, 1024),
    // 条件展开只在真十进制时进键；esbuild 按 es2016 把产物里的展开降级，源码层无碍
    // （`entry.ts` 的 `{ ...DEFAULT_VIEW }` 是同形先例）。
    ...(DECIMAL_ID.test(albumId) ? { albumId: albumId } : {}),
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
