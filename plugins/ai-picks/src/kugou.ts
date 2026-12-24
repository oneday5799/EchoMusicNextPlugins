import { awaitOperation, type EchoPluginContext, type JsonValue } from 'echo:plugin-sdk';
import type { AiPlan, SongHint } from './ai.ts';
import {
  artistMatches,
  bestArtistMatch,
  type Candidate,
  composeCandidates,
  filterLanguage,
  isKugouHash,
  scoreSongHit,
  SONG_HIT_MIN,
} from './picker.ts';
import { isUsableSongId } from './queue.ts';
import { clipPoints } from './text.ts';

export interface CollectOptions {
  concurrency: number;
  perArtist: number;
  privilegeChunk: number;
}

/**
 * 一轮 `songPrivileges` 问多少个 hash。具名是因为补号有两个入口（生成时的 `backfillSongIds`
 * 与装载期修旧队列的 `repair.ts`）都得用同一个量级：一处 30 一处 100，将来改批大小只会改到一半。
 * 它只是「别把几百个 hash 塞进一次请求」的上限闸门，不是宿主契约（宿主对 resources 长度没有硬闸）。
 */
export const PRIVILEGE_CHUNK = 30;

const DEFAULT_OPTIONS: CollectOptions = {
  concurrency: 4,
  perArtist: 12,
  privilegeChunk: PRIVILEGE_CHUNK,
};

/**
 * 每位歌手最多留几条候选（`README.md` 功能节把它写成对用户的承诺「每位最多留 5 条」）。
 * 终审 S-7 后半：原先这里是裸 5，与 README 之间只靠人眼保持一致；具名之后改数字至少有落点。
 * 与 `perArtist: 12`（一次拉多少条回来筛）是两件事，别合并。
 */
const PER_ARTIST_KEEP = 5;

// 宿主 DTO 接口没有字符串索引签名，塞不进 JsonValue —— 三个取数助手都收 unknown，
// 运行时形状由 asRecord/asArray 现场判定，别在类型上假装它们是 JsonValue。
// 三个都导出：`favorite.ts` 走的是同一套酷狗回包形状，再抄一份「哪层判形状」就要分叉。
export const asRecord = (value: unknown): Record<string, JsonValue> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};

const asArray = (value: unknown): JsonValue[] =>
  Array.isArray(value) ? (value as JsonValue[]) : [];

export function itemsOf(payload: unknown): JsonValue[] {
  const box = asRecord(payload);
  if (Array.isArray(box.items)) return box.items;
  const page = asRecord(box.page);
  return Array.isArray(page.items) ? page.items : [];
}

/** 酷狗回包里字符串的统一钳制：先 trim 再按码点截。尺子本身在 `text.ts`，为什么不按 UTF-16 码元切见那里的理由。 */
export const clampText = (value: JsonValue | undefined, max: number): string =>
  clipPoints(typeof value === 'string' ? value.trim() : '', max);

export function toCandidate(row: JsonValue, artistHint: string): Candidate | null {
  const box = asRecord(row);
  const hash = clampText(box.hash, 64);
  if (!isKugouHash(hash)) return null;
  // 歌手 refs 一次收下 `{name, id}`：点名列要名字，行内跳转要那个数字号，同一批数据两处用。
  // id 的判型闸借用 `queue.ts` 的 `isUsableSongId` —— 它先是为歌曲号写的，但酷狗这三种号
  // （歌曲号 / 歌手号 / 专辑号）在宿主侧是同一套语义：目标页一律 `toULongLong` 判零
  // （ArtistDetailContext.cpp:391-394、AlbumDetailContext.cpp:185-188），形状也就是「十进制、非零、
  // ≤19 位」。另写一个同形函数只会让「哪层判形状」再次分叉。
  // 数字类型一律不收：宿主递给插件之前已经把 `id` / `*_id` 折成十进制串
  // （EchoPluginKugou.cpp:18-39 publicValue），收到裸数字说明来源不是那条路，宁缺毋滥。
  const refs = asArray(box.artists)
    .map((item) => {
      const ref = asRecord(item);
      const name = clampText(ref.name, 512);
      const id = clampText(ref.id, 64);
      return { name: name, id: isUsableSongId(id) ? id : '' };
    })
    .filter((ref) => ref.name);
  const names = refs.map((ref) => ref.name);
  const single = clampText(box.artist, 512);
  return {
    hash: hash,
    title: clampText(box.title, 1024),
    artist: names.length ? names.join(' / ') : single,
    artistRefs: refs,
    cover: clampText(box.cover_url, 16384),
    album: clampText(box.album_title, 1024),
    albumId: clampText(box.album_id, 64),
    // 搜索行的 id 就是 MixSongID：宿主把 `"MixSongID"` 收进 `Song.id`（crates/echo-api/src/module/
    // search.rs:397-399）再原样交给 `SongSummary.id`（:600），SDK 声明为 string。入队时必须把它当
    // songId 发出去，理由见 `queue.ts` 的根因注释；判型留到那层，这里只收原文。
    songId: clampText(box.id, 64),
    durationMs:
      typeof box.duration_ms === 'number' && isFinite(box.duration_ms)
        ? Math.round(box.duration_ms)
        : 0,
    language: '',
    artistHint: artistHint,
    // 头像属于「搜歌手」那一次往返，不属于歌曲行，所以这里先留空、由 artistSongs 命中后盖上。
    artistCover: '',
  };
}

/** 命中那位的头像：`bestArtistMatch` 只回 id，按 id 回到同一行取 `avatar_url`（同源同一次往返）。 */
function coverOf(hits: { id: string; avatar: string }[], id: string): string {
  for (const item of hits) {
    if (item.id === id) return item.avatar;
  }
  return '';
}

/**
 * 问一轮 `songPrivileges`，回「hash（小写）→ {language, songId}」。失败即抛 ——
 * 两个调用方的失败语义**不同**（语种要整表抹平、歌曲号补一个算一个），所以抹不抹由它们自己决定。
 * 分片由调用方掌握：同一句查询在语种轮是「一片失败全表作废」，在补号轮是「一片失败只丢那一片」。
 */
async function fetchSongIds(
  ctx: EchoPluginContext,
  hashes: string[],
): Promise<Record<string, { language: string; songId: string }>> {
  const rows = asArray(
    await awaitOperation(
      ctx.kugou.request('songPrivileges', { resources: hashes.map((hash) => ({ hash: hash })) }),
    ),
  );
  const byHash: Record<string, { language: string; songId: string }> = {};
  for (const row of rows) {
    const box = asRecord(row);
    // 键必须小写：酷狗按原样回吐我们发过去的 hash，宿主 privilege_lite 也给大写形，
    // 不折叠就一律查不到（语种与歌曲号同时补不上）。
    const hash = clampText(box.hash, 64).toLowerCase();
    // song_id 来自 resource.album_audio_id（crates/echo-api/src/module/privilege_lite.rs:236），
    // 正是宿主 stableKey 要吃的那个数；DTO 里它和 id 都是 `string | null`，非字符串落空串。
    if (hash)
      byHash[hash] = {
        language: clampText(box.language, 64),
        songId: clampText(box.song_id, 64),
      };
  }
  return byHash;
}

/** 取回本批候选各自的语种，交给 picker 做语种筛选（搜索结果 DTO 不带 language 字段）。 */
async function attachLanguages(
  ctx: EchoPluginContext,
  list: Candidate[],
  chunk: number,
  answered: Set<string>,
): Promise<void> {
  // 0 或负数会让 `start += size` 原地打转，QuickJS 里就是整个插件冻住。
  const size = Math.max(1, Math.floor(Number(chunk) || 1));
  for (let start = 0; start < list.length; start += size) {
    const slice = list.slice(start, start + size);
    let byHash: Record<string, { language: string; songId: string }>;
    try {
      byHash = await fetchSongIds(
        ctx,
        slice.map((item) => item.hash),
      );
    } catch (error) {
      console.warn('ai-picks: songPrivileges 失败，跳过语言过滤', error);
      // 半途失败要把**整张表**抹回「语种未知」，不能只放弃当前这一片：已补上的那几片会独享
      // 匹配机会，`filterLanguage` 见有命中就只回命中项，未补上的即使本来对得上也会被挤掉，
      // 比整体失败（全都未知 → 无命中 → 原样放行）还差。
      for (const item of list) item.language = '';
      return;
    }
    for (const item of slice) {
      // 记账在「这一片问成功了」之后：答了但没给可用歌曲号的 hash 也算问过（下面 `hit` 为空即此情形），
      // 补号轮不该再问一遍；失败那一片一个都不记，那些 hash 仍然值得问。
      answered.add(item.hash.toLowerCase());
      const hit = byHash[item.hash.toLowerCase()];
      item.language = hit ? hit.language : '';
      // 语种要「整表抹平才公平」（见上面失败分支的注释），歌曲号不用：它不参与筛选，补到一个算一个，
      // 半途失败也不回收 —— 少一个可用歌曲号就少一首能正常起播的歌。
      // 覆盖只发生在「手上那个当不了歌曲号」时：搜索行的 MixSongID 更权威，不能被它盖掉。
      // 判据与入队闸同一条（`queue.ts` 的 `isUsableSongId`），`'0'` 这种「合法但等于没有」的值
      // 在这里也算当不了，否则它会挡住真正能用的 song_id。
      if (hit && !isUsableSongId(item.songId) && isUsableSongId(hit.songId))
        item.songId = hit.songId;
    }
  }
}

/**
 * 补歌曲号的第二条路，与语种过滤无关：凡是拿不到可用歌曲号的候选，单独问一轮 privilege。
 * 为什么必须有：`attachLanguages` 只在 `plan.lang` 非空时才发（见 `resolvePlanCandidates`），
 * 没让 AI 定语种的那一轮完全不补号，全部指望搜索行自带 MixSongID —— 而酷狗 `artistSongs` 的行
 * 会把 `id` 回填成 hash（crates/echo-api/src/module/artist_audios_new.rs:300-304），拿不到号的行
 * 入队就是宿主 `unmatched:<hash>` 那个「解析到地址却把自己判成另一首歌」的死局（根因见 `queue.ts`）。
 * 语种轮半途失败的那几行也回到这条路上：失败那一片一个都不记账（见 `attachLanguages` 的 catch），
 * 它们仍然值得问。
 * 位置刻意在 `composeCandidates` **之后**：收口只剩真正会入队的几行，问得最少。
 * 失败只丢当前那一片（与语种轮的整表抹平相反，且是有意的：歌曲号不参与筛选，没有
 * 「独享匹配机会」的问题，已补到的绝不回收）。
 * 只写 songId、绝不顺手写 language：这一轮问的是号。语种轮讲究「整表抹平才公平」——要么各行都被
 * 补过、要么全部退回未知；补号轮只覆盖缺号那几行，顺手把语种写回去就会造出「只有几行知道语种」的
 * 半截表，`filterLanguage` 见有命中就只回命中项，那些没被写到的行即使对得上也会被挤掉。
 */
async function backfillSongIds(
  ctx: EchoPluginContext,
  list: Candidate[],
  chunk: number,
  answered: Set<string>,
): Promise<void> {
  const missing: Candidate[] = [];
  for (const item of list) {
    // 本轮已经问过并有回话的行不再白问一次：同一个本地酷狗、同一份数据，几十毫秒前刚答
    // 「没有可用 song_id」的行再问还是同样的答案，而这次往返正顶在用户等的那几秒上。
    if (!isUsableSongId(item.songId) && !answered.has(item.hash.toLowerCase())) missing.push(item);
  }
  const size = Math.max(1, Math.floor(Number(chunk) || 1));
  for (let start = 0; start < missing.length; start += size) {
    const slice = missing.slice(start, start + size);
    let byHash: Record<string, { language: string; songId: string }>;
    try {
      byHash = await fetchSongIds(
        ctx,
        slice.map((item) => item.hash),
      );
    } catch (error) {
      console.warn('ai-picks: 补歌曲号的一轮 songPrivileges 失败，缺号的行按原样入队', error);
      continue;
    }
    for (const item of slice) {
      const hit = byHash[item.hash.toLowerCase()];
      // `missing` 里只有「手上那个当不了歌曲号」的行，所以这里不存在覆盖权威值的问题；
      // 补来的值仍要过同一条判据（非十进制 / 全零 / 超 19 位都当没有），否则下一层入队闸又会省略它。
      if (hit && isUsableSongId(hit.songId)) item.songId = hit.songId;
    }
  }
}

/**
 * 小并发池：同时在飞的请求不超过 size，但结果按输入序号回收 ——
 * 「相关度高的歌手排在前面」这件事不能被并发完成顺序打乱。
 * fn 自己吞掉所有异常（宿主接口失败是常态，不是异常路径），所以这里不会整批散架。
 */
async function mapPool<T>(
  items: T[],
  size: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.min(size || 1, items.length || 1));
  let cursor = 0;
  const workers: Promise<void>[] = [];
  for (let w = 0; w < limit; w += 1) {
    workers.push(
      (async (): Promise<void> => {
        while (cursor < items.length) {
          const index = cursor;
          cursor += 1;
          await fn(items[index], index);
        }
      })(),
    );
  }
  await Promise.all(workers);
}

/** QuickJS 没有 Array.prototype.flat，手拼。 */
function flatten(rows: Candidate[][]): Candidate[] {
  const out: Candidate[] = [];
  for (const row of rows) {
    for (const item of row) out.push(item);
  }
  return out;
}

async function artistSongs(
  ctx: EchoPluginContext,
  plan: AiPlan,
  options: CollectOptions,
): Promise<{ out: Candidate[]; requested: number; succeeded: number }> {
  let requested = 0;
  let succeeded = 0;
  const slots: Candidate[][] = [];
  for (let i = 0; i < plan.artists.length; i += 1) slots.push([]);
  await mapPool(plan.artists, options.concurrency, async (artist, index) => {
    requested += 1;
    try {
      const artistRows = itemsOf(
        await awaitOperation(
          ctx.kugou.request('search', { kind: 'artist', keyword: artist, page: 1, pageSize: 5 }),
        ),
      );
      // 首轮请求往返即算这一位「通了」，与它有没有货是两件事：Task 8 用
      // `requested > 0 && succeeded === 0` 说「酷狗本地接口没回应」，把「答了但没结果」
      // 也记成失败会让一台健康的酷狗被报成没启动。点名歌曲那条路径本来就是这口径。
      succeeded += 1;
      const hits = artistRows.map((row) => {
        const box = asRecord(row);
        return {
          id: clampText(box.id, 64),
          name: clampText(box.name, 512),
          // 头像与 id 来自同一行、同一次往返：卡片墙要的就是命中那位自己的图。
          avatar: clampText(box.avatar_url, 16384),
        };
      });
      const found = bestArtistMatch(artist, hits);
      // 认不出那位（found 为空）就整槽留空，页面回落 `EchoCover` 的占位图 —— 不拿别人的头像顶。
      const cover = found ? coverOf(hits, found) : '';
      let rows: JsonValue[] = [];
      if (found) {
        rows = itemsOf(
          await awaitOperation(
            ctx.kugou.request('artistSongs', {
              artistId: found,
              page: 1,
              pageSize: options.perArtist,
              sort: 'hot',
            }),
          ),
        );
      }
      if (!rows.length) {
        rows = itemsOf(
          await awaitOperation(
            ctx.kugou.request('search', {
              kind: 'song',
              keyword: artist,
              page: 1,
              pageSize: options.perArtist,
            }),
          ),
        );
      }
      const picked = rows
        .map((row) => toCandidate(row, artist))
        .filter(function (item): item is Candidate {
          return item !== null;
        });
      const matched = picked.filter((item) => artistMatches(item, artist));
      const kept = (matched.length ? matched : picked).slice(0, PER_ARTIST_KEEP);
      // 就地盖章，与 songId / language 的补法同形（后续去重打散全程搬运同一批对象引用）。
      for (const item of kept) item.artistCover = cover;
      slots[index] = kept;
    } catch (error) {
      console.warn('ai-picks: 歌手取歌失败', artist, error);
    }
  });
  return { out: flatten(slots), requested, succeeded };
}

async function namedSongs(
  ctx: EchoPluginContext,
  songs: SongHint[],
  options: CollectOptions,
): Promise<{ out: Candidate[]; requested: number; succeeded: number }> {
  let requested = 0;
  let succeeded = 0;
  const slots: Candidate[][] = [];
  for (let i = 0; i < songs.length; i += 1) slots.push([]);
  await mapPool(songs, options.concurrency, async (hint, index) => {
    requested += 1;
    const keyword = (hint.title + ' ' + hint.artist).trim();
    let rows: JsonValue[] = [];
    try {
      rows = itemsOf(
        await awaitOperation(
          ctx.kugou.request('search', {
            kind: 'song',
            keyword: keyword,
            page: 1,
            pageSize: options.perArtist,
          }),
        ),
      );
      succeeded += 1;
    } catch (error) {
      console.warn('ai-picks: 点名歌曲搜索失败', keyword, error);
      return;
    }
    let best: Candidate | null = null;
    // 只收「歌名至少部分对得上」的行（`SONG_HIT_MIN` 档），光靠歌手同名（40 分）不算命中。
    let bestScore = SONG_HIT_MIN - 1;
    for (const row of rows) {
      const candidate = toCandidate(row, hint.artist);
      if (!candidate) continue;
      const score = scoreSongHit(candidate, hint.title, hint.artist);
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    if (best) slots[index] = [best];
  });
  return { out: flatten(slots), requested, succeeded };
}

export async function collectCandidates(
  ctx: EchoPluginContext,
  plan: AiPlan,
  options?: Partial<CollectOptions>,
): Promise<{ candidates: Candidate[]; requested: number; succeeded: number }> {
  const opts: CollectOptions = {
    concurrency: (options && options.concurrency) || DEFAULT_OPTIONS.concurrency,
    perArtist: (options && options.perArtist) || DEFAULT_OPTIONS.perArtist,
    privilegeChunk: (options && options.privilegeChunk) || DEFAULT_OPTIONS.privilegeChunk,
  };
  const byArtist = await artistSongs(ctx, plan, opts);
  const bySong = await namedSongs(ctx, plan.songs, opts);
  return {
    candidates: byArtist.out.concat(bySong.out),
    requested: byArtist.requested + bySong.requested,
    succeeded: byArtist.succeeded + bySong.succeeded,
  };
}

export async function resolvePlanCandidates(
  ctx: EchoPluginContext,
  plan: AiPlan,
  settings: { size: number },
  options?: Partial<CollectOptions>,
): Promise<{ candidates: Candidate[]; requested: number; succeeded: number }> {
  const collected = await collectCandidates(ctx, plan, options);
  const privilegeChunk = (options && options.privilegeChunk) || DEFAULT_OPTIONS.privilegeChunk;
  // 本轮「已经问到过回话」的 hash，由语种轮记账、补号轮消费。没有语种需求时它是空的，
  // 补号轮因此会问满所有缺号的行 —— 正是 R57 要的效果。
  const answered = new Set<string>();
  if (plan.lang && collected.candidates.length) {
    await attachLanguages(ctx, collected.candidates, privilegeChunk, answered);
    // 收窄口径只在 picker 里写一份：命中不到任何语种时它自己会原样放行。
    collected.candidates = filterLanguage(collected.candidates, plan.lang);
  }
  const composed = composeCandidates(collected.candidates, settings, undefined);
  // 收口之后才补号：语种轮的顺手补全已经覆盖了它处理过的那几行，这里只问真正还缺、且真要入队的行。
  await backfillSongIds(ctx, composed, privilegeChunk, answered);
  return {
    candidates: composed,
    requested: collected.requested,
    succeeded: collected.succeeded,
  };
}

/**
 * 「这些 hash 里，哪些能问出一个能当歌曲号用的值」——装载期修旧队列用的批量查（R57）。
 * 与 `backfillSongIds` 同一条失败语义：一片问不到只丢那一片，已问到的照旧交回，而且绝不抛 ——
 * 它的调用方是一次静默维护，没有「失败时该对用户说什么」这回事。
 * 回表只收过判据的号（同 `isUsableSongId`），键已折小写，调用方不必再处理大小写。
 */
export async function lookupSongIds(
  ctx: EchoPluginContext,
  hashes: string[],
  chunk: number,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  // 与另两轮同一条下限：0 或负数会让 `start += size` 原地打转，QuickJS 里就是插件冻住。
  const size = Math.max(1, Math.floor(Number(chunk) || 1));
  const list = hashes || [];
  for (let start = 0; start < list.length; start += size) {
    const slice = list.slice(start, start + size);
    let byHash: Record<string, { language: string; songId: string }>;
    try {
      byHash = await fetchSongIds(ctx, slice);
    } catch (error) {
      console.warn('ai-picks: 修旧队列的一轮 songPrivileges 失败，那一片按原样留着', error);
      continue;
    }
    for (const hash of slice) {
      const hit = byHash[hash.toLowerCase()];
      if (hit && isUsableSongId(hit.songId)) out[hash.toLowerCase()] = hit.songId;
    }
  }
  return out;
}

/**
 * 点播那一刻才发现某行没有可用歌曲号时的单行补号（R57）。
 * 返回「现在有没有号」，绝不抛：补不到也照常入队——漏号只是那一行可能转圈，
 * 拒绝入队则整单放不出来，前者明显更轻。
 * 与 `backfillSongIds` 共用同一条判据（`queue.ts` 的 `isUsableSongId`），所以「这里判能用」和
 * 「入队闸会写它」永远同形；判据一旦只在一处生效，就会写出「有歌曲号却发不出去」的载荷。
 */
export async function fillSongId(ctx: EchoPluginContext, candidate: Candidate): Promise<boolean> {
  if (isUsableSongId(candidate.songId)) return true;
  let hit: { language: string; songId: string } | undefined;
  try {
    const byHash = await fetchSongIds(ctx, [candidate.hash]);
    hit = byHash[candidate.hash.toLowerCase()];
  } catch (error) {
    console.warn('ai-picks: 点播前的单行补号失败，按原样入队', candidate.hash, error);
    return false;
  }
  if (hit && isUsableSongId(hit.songId)) {
    candidate.songId = hit.songId;
    return true;
  }
  return false;
}
