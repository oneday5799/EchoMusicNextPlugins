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

export interface CollectOptions {
  concurrency: number;
  perArtist: number;
  privilegeChunk: number;
}

const DEFAULT_OPTIONS: CollectOptions = {
  concurrency: 4,
  perArtist: 12,
  privilegeChunk: 30,
};

/**
 * 每位歌手最多留几条候选（`README.md` 功能节把它写成对用户的承诺「每位最多留 5 条」）。
 * 终审 S-7 后半：原先这里是裸 5，与 README 之间只靠人眼保持一致；具名之后改数字至少有落点。
 * 与 `perArtist: 12`（一次拉多少条回来筛）是两件事，别合并。
 */
const PER_ARTIST_KEEP = 5;

// 宿主 DTO 接口没有字符串索引签名，塞不进 JsonValue —— 三个取数助手都收 unknown，
// 运行时形状由 asRecord/asArray 现场判定，别在类型上假装它们是 JsonValue。
const asRecord = (value: unknown): Record<string, JsonValue> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};

const asArray = (value: unknown): JsonValue[] =>
  Array.isArray(value) ? (value as JsonValue[]) : [];

function itemsOf(payload: unknown): JsonValue[] {
  const box = asRecord(payload);
  if (Array.isArray(box.items)) return box.items;
  const page = asRecord(box.page);
  return Array.isArray(page.items) ? page.items : [];
}

const clampText = (value: JsonValue | undefined, max: number): string => {
  const raw = typeof value === 'string' ? value.trim() : '';
  return raw.length > max ? raw.slice(0, max) : raw;
};

export function toCandidate(row: JsonValue, artistHint: string): Candidate | null {
  const box = asRecord(row);
  const hash = clampText(box.hash, 64);
  if (!isKugouHash(hash)) return null;
  const artists = asArray(box.artists)
    .map((item) => clampText(asRecord(item).name, 512))
    .filter(Boolean);
  const single = clampText(box.artist, 512);
  return {
    hash: hash,
    title: clampText(box.title, 1024),
    artist: artists.length ? artists.join(' / ') : single,
    cover: clampText(box.cover_url, 16384),
    album: clampText(box.album_title, 1024),
    albumId: clampText(box.album_id, 64),
    durationMs:
      typeof box.duration_ms === 'number' && isFinite(box.duration_ms)
        ? Math.round(box.duration_ms)
        : 0,
    language: '',
    artistHint: artistHint,
  };
}

/** 取回本批候选各自的语种，交给 picker 做语种筛选（搜索结果 DTO 不带 language 字段）。 */
async function attachLanguages(
  ctx: EchoPluginContext,
  list: Candidate[],
  chunk: number,
): Promise<void> {
  // 0 或负数会让 `start += size` 原地打转，QuickJS 里就是整个插件冻住。
  const size = Math.max(1, Math.floor(Number(chunk) || 1));
  for (let start = 0; start < list.length; start += size) {
    const slice = list.slice(start, start + size);
    const resources = slice.map((item) => ({ hash: item.hash }));
    let rows: JsonValue[];
    try {
      rows = asArray(
        await awaitOperation(ctx.kugou.request('songPrivileges', { resources: resources })),
      );
    } catch (error) {
      console.warn('ai-picks: songPrivileges 失败，跳过语言过滤', error);
      // 半途失败要把**整张表**抹回「语种未知」，不能只放弃当前这一片：已补上的那几片会独享
      // 匹配机会，`filterLanguage` 见有命中就只回命中项，未补上的即使本来对得上也会被挤掉，
      // 比整体失败（全都未知 → 无命中 → 原样放行）还差。
      for (const item of list) item.language = '';
      return;
    }
    const byHash: Record<string, string> = {};
    for (const row of rows) {
      const box = asRecord(row);
      const hash = clampText(box.hash, 64).toLowerCase();
      if (hash) byHash[hash] = clampText(box.language, 64);
    }
    for (const item of slice) {
      item.language = byHash[item.hash.toLowerCase()] || '';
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
      const found = bestArtistMatch(
        artist,
        artistRows.map((row) => ({
          id: clampText(asRecord(row).id, 64),
          name: clampText(asRecord(row).name, 512),
        })),
      );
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
      slots[index] = (matched.length ? matched : picked).slice(0, PER_ARTIST_KEEP);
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
  settings: { size: number; filterLanguage: boolean },
  options?: Partial<CollectOptions>,
): Promise<{ candidates: Candidate[]; requested: number; succeeded: number }> {
  const collected = await collectCandidates(ctx, plan, options);
  const privilegeChunk = (options && options.privilegeChunk) || DEFAULT_OPTIONS.privilegeChunk;
  if (plan.lang && settings.filterLanguage !== false && collected.candidates.length) {
    await attachLanguages(ctx, collected.candidates, privilegeChunk);
    // 收窄口径只在 picker 里写一份：命中不到任何语种时它自己会原样放行。
    collected.candidates = filterLanguage(collected.candidates, plan.lang, true);
  }
  return {
    candidates: composeCandidates(collected.candidates, settings, undefined),
    requested: collected.requested,
    succeeded: collected.succeeded,
  };
}
