// Lyric resolver: sibling .lrc/.txt files on the server first, then embedded
// USLT/Vorbis lyrics and a Kugou search (in the order the configured source
// sets), with the Kugou result persisted per song so later plays never
// repeat the online round trip. Every remote hop runs under a shared
// deadline with per-step budgets.

import { awaitOperation } from 'echo:plugin-sdk';
import type {
  EchoPluginContext,
  EchoPluginOperation,
  JsonValue,
  KugouDto_lyric_Lyrics,
  KugouDto_search_lyric_Candidate,
  LyricDocument,
  LyricResolverContext,
} from 'echo:plugin-sdk';
import { raceTimeout } from './async.ts';
import { asArrayBuffer, coerceJsonArray, utf16Decode, utf8Decode } from './codec.ts';
import { buildLrcFromKugou, pickLyricCandidate } from './lrc.ts';
import { parseSourceId, stripExtension } from './library.ts';
import type { AudioTags } from './tags.ts';
import {
  baseName,
  isRangeUnsupported,
  isResponseTooLarge,
  markRangeUnsupported,
  readRangeRequest,
  type WebdavEndpoint,
} from './webdav.ts';

const RESOLVER_DEADLINE_MS = 2300;
const STEP_BUDGET_MS = 900;
const SIDECAR_READ_LIMIT = 512 * 1024;
const SIDECAR_TIMEOUT_MS = 8000;
/** Persisted-lyric KV reads and writes must not stretch the resolver deadline. */
const LYRIC_PERSIST_BUDGET_MS = 600;
/** A stuck host I/O operation cannot permanently block later lyric tasks. */
const LYRIC_IO_TIMEOUT_MS = 600;

// ── Persisted online lyrics ────────────────────────────────────────────────
//
// Kugou lyrics fetched while playing are stored per song id so later plays
// never repeat the online round trip. Records keep the title/artist they
// were matched with, so a renamed file re-resolves instead of serving a
// stale match. `lyrIndex` enumerates the ids for cleanup and the cache-clear
// command (the KV store has no key listing).

const LYRIC_INDEX_KEY = 'lyrIndex';
const LYRIC_STORE_PREFIX = 'lyr:';

// ── Chunked id index ───────────────────────────────────────────────────────
//
// The host storage rejects any single value whose serialization exceeds
// 1 MiB (EchoPluginIo.cpp), and both persisted stores (lyric + enrichment)
// enumerate their records through one index value holding the full song-id
// array. A song id is 'webdav-' + md5 hex = 39 chars (library.ts), so in
// JSON each entry costs 42 bytes (quoted 41 + comma): the array serializes
// to 42n + 11 chars and caps out at floor((1048576 − 11) / 42) = 24,965 ids.
// One library already allows FLAT_SONG_CAP = 20,000 songs, so two libraries
// overflow the legacy single value and every index write is then rejected.
// The index is therefore chunked at 10,000 ids: one value is at most
// 420,011 bytes ≈ 0.40 MiB (a ~2.5× safety margin, headroom for future id
// growth), a capped library needs only 2 blocks, and the block count stays
// small because the host opens a fresh SQLite connection per KV operation.
// Block 0 keeps the original key, so pre-chunking installs migrate in place:
// their whole legacy array sits in block 0, reads (which stop at the first
// missing block) return it unchanged, and the first write re-splits it.

export const ID_INDEX_CHUNK_SIZE = 10000;
/** Hard stop for tail-purge probes; realistic indexes stay in the low
 * double digits of blocks, this only bounds a pathological store. */
const ID_INDEX_MAX_BLOCKS = 512;

export function idIndexKey(baseKey: string, block: number): string {
  return block === 0 ? baseKey : `${baseKey}:${block}`;
}

/** IO adapter shape so each store keeps its own timeout discipline
 * (lyric ops run under lyricIo budgets, enrichment ops plain). */
export interface IdIndexIo {
  read(key: string): Promise<JsonValue>;
  write(key: string, value: JsonValue): Promise<void>;
  remove(key: string): Promise<void>;
}

/** Plain awaitOperation adapter used by the enrichment store. */
export function createIdIndexIo(context: EchoPluginContext): IdIndexIo {
  return {
    async read(key: string): Promise<JsonValue> {
      return (await awaitOperation(context.io.readValue(key))) as JsonValue;
    },
    async write(key: string, value: JsonValue): Promise<void> {
      await awaitOperation(context.io.writeValue(key, value));
    },
    async remove(key: string): Promise<void> {
      await awaitOperation(context.io.removeValue(key));
    },
  };
}

/** Reads index blocks in order until the first missing/empty one. A read
 * error propagates (the caller must not rebuild on a partial index), while a
 * missing block ends the scan — block 0 doubles as the legacy single-value
 * key, so old installs read back whole. */
export async function readIdIndex(io: IdIndexIo, baseKey: string): Promise<string[]> {
  const ids: string[] = [];
  for (let block = 0; block < ID_INDEX_MAX_BLOCKS; block += 1) {
    const value = await io.read(idIndexKey(baseKey, block));
    if (value === undefined || value === null) break;
    let found = false;
    for (const item of coerceJsonArray(value)) {
      if (typeof item === 'string' && item) {
        ids.push(item);
        found = true;
      }
    }
    if (!found) break;
  }
  return ids;
}

/** Drops every index block, including stale tails beyond `keptBlocks`. The
 * host removeValue reports success for absent keys, so the purge probes with
 * reads and stops at the first missing block. */
async function purgeIdIndexTail(io: IdIndexIo, baseKey: string, fromBlock: number): Promise<void> {
  for (let block = fromBlock; block < ID_INDEX_MAX_BLOCKS; block += 1) {
    const key = idIndexKey(baseKey, block);
    const value = await io.read(key);
    if (value === undefined || value === null) break;
    await io.remove(key);
  }
}

/** Writes the ids as fixed-size chunks (block 0 = base key) and purges any
 * longer previous generation behind the new tail. */
export async function writeIdIndex(io: IdIndexIo, baseKey: string, ids: string[]): Promise<void> {
  const blocks = Math.max(1, Math.ceil(ids.length / ID_INDEX_CHUNK_SIZE));
  for (let block = 0; block < blocks; block += 1) {
    const start = block * ID_INDEX_CHUNK_SIZE;
    await io.write(idIndexKey(baseKey, block), ids.slice(start, start + ID_INDEX_CHUNK_SIZE));
  }
  await purgeIdIndexTail(io, baseKey, blocks);
}

/** Removes the whole index (every present block until the first missing). */
export async function removeIdIndex(io: IdIndexIo, baseKey: string): Promise<void> {
  await purgeIdIndexTail(io, baseKey, 0);
}

function timedIdIndexIo(context: EchoPluginContext): IdIndexIo {
  // Every hop keeps its operation handle and cancels it when the deadline wins,
  // the way the sidecar and Kugou steps already do: an abandoned storage
  // operation stays alive on the host (job plus completed listener) until the
  // host settles it, which is precisely what giving up was supposed to avoid.
  const guarded = <R, Out>(
    start: () => EchoPluginOperation<R>,
    finish: (operation: EchoPluginOperation<R>) => Promise<Out>,
  ): Promise<Out> => {
    let operation: CancelableOperation | null = null;
    const run = async (): Promise<Out> => {
      const opened = start();
      operation = opened;
      return finish(opened);
    };
    return lyricIo(context, run, LYRIC_IO_TIMEOUT_MS, () => {
      if (operation) operation.cancel();
    });
  };
  return {
    read: (key) =>
      guarded(
        () => context.io.readValue(key),
        async (operation) => (await awaitOperation(operation)) as JsonValue,
      ),
    write: (key, value) =>
      guarded(
        () => context.io.writeValue(key, value),
        async (operation) => {
          await awaitOperation(operation);
        },
      ),
    remove: (key) =>
      guarded(
        () => context.io.removeValue(key),
        async (operation) => {
          await awaitOperation(operation);
        },
      ),
  };
}

// The lyric index is a read-modify-write cycle on one KV value: two songs
// persisting concurrently (playback resolution is not serialized) would
// both read the index and the second write would clobber the first, leaving
// the loser's record orphaned. A task chain serializes the cycles.
let lyricStoreChain: Promise<unknown> = Promise.resolve();

function queueLyricStoreTask<T>(task: () => Promise<T>): Promise<T> {
  const next = lyricStoreChain.then(task, task);
  lyricStoreChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

type LyricIoResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Bounded KV operation. The host I/O contract has no cancellation hook; on
 * timeout this stops waiting and, crucially, releases later chained tasks. */
async function lyricIo<T>(
  context: EchoPluginContext,
  create: () => Promise<T>,
  timeoutMs = LYRIC_IO_TIMEOUT_MS,
  onTimeout?: () => void,
): Promise<T> {
  let promise: Promise<T>;
  try {
    promise = create();
  } catch (error) {
    promise = Promise.reject(error);
  }
  const observed = promise.then(
    (value): LyricIoResult<T> => ({ ok: true, value }),
    (error): LyricIoResult<T> => ({ ok: false, error }),
  );
  const result = await raceTimeout(context, observed, timeoutMs, onTimeout);
  if (result === null) throw new Error('歌词缓存读写超时');
  if (!result.ok) throw result.error;
  return result.value;
}

function lyricStoreKey(songId: string): string {
  return `${LYRIC_STORE_PREFIX}${songId}`;
}

interface PersistedLyricRecord extends Record<string, JsonValue> {
  t: string;
  a: string;
  format: string;
  content: string;
  translation: string;
  romanization: string;
  source: string;
  libraryId: string;
}

function parsePersistedLyric(value: JsonValue | undefined): PersistedLyricRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { [key: string]: JsonValue };
  if (typeof record.content !== 'string' || !record.content) return null;
  const text = (key: string): string => (typeof record[key] === 'string' ? record[key] : '');
  return {
    t: text('t'),
    a: text('a'),
    format: 'lrc',
    content: record.content,
    translation: text('translation'),
    romanization: text('romanization'),
    source: text('source') || '酷狗歌词',
    libraryId: text('libraryId'),
  };
}

/** Online lyric stored for this song on an earlier play, when the track
 * identity still matches. */
async function readPersistedLyric(
  context: EchoPluginContext,
  songId: string,
  title: string,
  artist: string,
): Promise<LyricDocument | null> {
  try {
    const value = (await lyricIo(context, async () => {
      return (await awaitOperation(context.io.readValue(lyricStoreKey(songId)))) as JsonValue;
    })) as JsonValue;
    const record = parsePersistedLyric(value);
    if (!record || record.t !== title || record.a !== artist) return null;
    return {
      format: 'lrc',
      content: record.content,
      translation: record.translation,
      romanization: record.romanization,
      source: record.source,
    };
  } catch (error) {
    return null;
  }
}

async function persistLyric(
  context: EchoPluginContext,
  songId: string,
  libraryId: string,
  title: string,
  artist: string,
  document: LyricDocument,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  if (!songId || !document.content || !isCurrent()) return;
  const record: PersistedLyricRecord = {
    t: title,
    a: artist,
    format: 'lrc',
    content: document.content,
    translation: document.translation || '',
    romanization: document.romanization || '',
    source: document.source || '酷狗歌词',
    libraryId,
  };
  return queueLyricStoreTask(async () => {
    if (!isCurrent()) return;
    const io = timedIdIndexIo(context);
    await io.write(lyricStoreKey(songId), record);
    if (!isCurrent()) return;
    const index: string[] = [];
    const seen: { [songId: string]: boolean } = {};
    for (const item of await readIdIndex(io, LYRIC_INDEX_KEY)) {
      if (item && !seen[item]) {
        seen[item] = true;
        index.push(item);
      }
    }
    if (!seen[songId]) index.push(songId);
    if (!isCurrent()) return;
    await writeIdIndex(io, LYRIC_INDEX_KEY, index);
  });
}

/** Removes stored lyric records; an optional library id limits removal. */
export async function clearLyricStore(
  context: EchoPluginContext,
  libraryId?: string,
): Promise<number> {
  return queueLyricStoreTask(async () => {
    let count = 0;
    try {
      const io = timedIdIndexIo(context);
      const ids = await readIdIndex(io, LYRIC_INDEX_KEY);
      if (!libraryId) {
        for (const id of ids) {
          try {
            await io.remove(lyricStoreKey(id));
            count += 1;
          } catch (error) {
            // Best-effort.
          }
        }
        await removeIdIndex(io, LYRIC_INDEX_KEY);
        return count;
      }
      const retained: string[] = [];
      for (const id of ids) {
        let matches = false;
        try {
          const value = await io.read(lyricStoreKey(id));
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const record = value as { [key: string]: JsonValue };
            matches = record.libraryId === libraryId;
          }
        } catch (error) {
          // Legacy / unreadable records cannot be attributed in scoped clear.
        }
        if (!matches) {
          retained.push(id);
          continue;
        }
        try {
          await io.remove(lyricStoreKey(id));
          count += 1;
        } catch (error) {
          // Best-effort.
        }
      }
      if (retained.length > 0) await writeIdIndex(io, LYRIC_INDEX_KEY, retained);
      else await removeIdIndex(io, LYRIC_INDEX_KEY);
    } catch (error) {
      // The store is unaddressable right now (e.g. the host is Busy during a
      // backup snapshot); report it instead of failing silently.
      console.warn('webdav-music: 歌词缓存清理未完成', error);
    }
    return count;
  });
}

// ── Resolver ───────────────────────────────────────────────────────────────

interface LyricEngineOptions {
  coverLyricSource: () => string;
  readTags(
    libraryId: string,
    endpoint: WebdavEndpoint,
    path: string,
    onOperation?: (operation: { cancel(): void }) => void,
  ): Promise<AudioTags | null>;
}

export interface LyricEngine {
  resolve(resolverContext: LyricResolverContext): Promise<LyricDocument | null>;
  /** Invalidate in-flight resolves without removing already persisted data. */
  invalidate(): void;
  /** Release session state; safe to call once during deactivation. */
  dispose(): void;
}

interface LyricTarget {
  libraryId: string;
  songId: string;
  path: string;
}

function targetOf(context: LyricResolverContext): LyricTarget | null {
  const parsed = parseSourceId(context.track.sourceId ?? '');
  if (!parsed) return null;
  const data = context.track.data;
  const path = data && typeof data.p === 'string' ? data.p : '';
  if (!path) return null;
  const songId = typeof context.track.id === 'string' ? context.track.id : '';
  return { libraryId: parsed.libraryId, songId, path };
}

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '').trim();
}

// The host's own text channel rejects non-UTF-8 payloads outright
// (readText's encoding whitelist → InvalidEncoding, the file is skipped and
// nothing garbled reaches the screen). Our codec cannot error, so utf8Decode
// yields U+FFFD per invalid byte; legacy GBK/ANSI sidecars used to arrive as
// screen-filling mojibake. Treat a decoded text whose replacement characters
// mark it untrusted as unreadable: probeSidecar then moves on and the
// resolver falls back to embedded / Kugou lyrics naturally. The absolute
// floor catches dense garbage in short files; a couple of stray corrupt
// bytes in an otherwise-clean UTF-8 file stay accepted (previous shape).
const SIDECAR_MIN_REPLACEMENTS = 3;
const SIDECAR_MAX_REPLACEMENTS = 16;
const SIDECAR_MAX_REPLACEMENT_PERCENT = 1;

function untrustedDecoding(text: string): boolean {
  if (!text) return false;
  let bad = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0xfffd) bad += 1;
  }
  if (bad < SIDECAR_MIN_REPLACEMENTS) return false;
  return (
    bad >= SIDECAR_MAX_REPLACEMENTS || bad * 100 > text.length * SIDECAR_MAX_REPLACEMENT_PERCENT
  );
}

/** Exported for tests: sidecar bytes → text ('' when the decoding is not
 * trustworthy UTF-8/UTF-16, see untrustedDecoding). */
export function decodeSidecar(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return utf16Decode(bytes, 2, bytes.length, false);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return utf16Decode(bytes, 2, bytes.length, true);
  }
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  const text = utf8Decode(bytes, start, bytes.length);
  // GBK/ANSI payloads decode into dense replacement characters; drop the
  // file instead of showing mojibake (a few stray corrupt chars — below the
  // minimum count or ratio — are kept, matching the previous lenient shape).
  if (untrustedDecoding(text)) return '';
  return text;
}

const SIDECAR_CACHE_LIMIT = 200;
const sidecarCache = new Map<string, string>();
const sidecarInflight = new Map<string, Promise<string>>();
let sidecarEpoch = 0;

function boundSidecar(songId: string, content: string): void {
  if (!songId) return;
  if (sidecarCache.has(songId)) sidecarCache.delete(songId);
  sidecarCache.set(songId, content);
  while (sidecarCache.size > SIDECAR_CACHE_LIMIT) {
    const oldest = sidecarCache.keys().next();
    if (oldest.done) break;
    sidecarCache.delete(oldest.value);
  }
}

/** Test/refresh hook: forget cached sidecar lookups. */
export function clearLyricCache(): void {
  sidecarEpoch += 1;
  sidecarCache.clear();
  sidecarInflight.clear();
}

/** Sibling lyric file on the server (`<song>.lrc`, then `<song>.txt`); ''
 * when neither exists or the budget ran out. Results — including misses —
 * are cached per song so replaying a track never re-probes the server. */
async function sidecarLyric(
  context: EchoPluginContext,
  endpoint: WebdavEndpoint,
  target: LyricTarget,
  deadline: number,
  activeOperations?: Set<CancelableOperation>,
): Promise<string> {
  if (!target.songId) return '';
  const cached = sidecarCache.get(target.songId);
  if (cached !== undefined) return cached;
  const existing = sidecarInflight.get(target.songId);
  if (existing) return existing;
  const session = sidecarEpoch;
  const promise = (async () => {
    const content = await probeSidecar(context, endpoint, target, deadline, activeOperations);
    if (session === sidecarEpoch) boundSidecar(target.songId, content);
    return content;
  })();
  sidecarInflight.set(target.songId, promise);
  const cleanup = () => {
    if (sidecarInflight.get(target.songId) === promise) sidecarInflight.delete(target.songId);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

async function probeSidecar(
  context: EchoPluginContext,
  endpoint: WebdavEndpoint,
  target: LyricTarget,
  deadline: number,
  activeOperations?: Set<CancelableOperation>,
): Promise<string> {
  const dirCut = target.path.lastIndexOf('/');
  const directory = dirCut > 0 ? target.path.slice(0, dirCut) : '';
  const base = stripExtension(baseName(target.path));
  if (!base) return '';
  // A Range-ignoring server turns each probe into a full-file download the
  // host aborts; skip the probes rather than pay that per play.
  if (isRangeUnsupported(endpoint.serverUrl)) return '';
  const session = sidecarEpoch;
  for (const extension of ['lrc', 'txt']) {
    if (session !== sidecarEpoch) return '';
    if (isRangeUnsupported(endpoint.serverUrl)) return '';
    if (Date.now() > deadline) return '';
    const remaining = deadline - Date.now();
    if (remaining <= 50) return '';
    const path = `${directory ? `${directory}/` : ''}${base}.${extension}`;
    const operation = readRangeRequest(
      context.net,
      endpoint,
      path,
      0,
      SIDECAR_READ_LIMIT - 1,
      SIDECAR_TIMEOUT_MS,
    );
    if (activeOperations) activeOperations.add(operation);
    let response;
    try {
      response = await raceTimeout(
        context,
        awaitOperation(operation),
        Math.max(1, Math.min(remaining, SIDECAR_TIMEOUT_MS)),
        () => operation.cancel(),
        (error) => {
          // One unreadable candidate must not abort the whole probe; a
          // whole-file body means the server ignores Range headers.
          if (isResponseTooLarge(error)) markRangeUnsupported(endpoint.serverUrl);
        },
      );
    } catch (error) {
      if (isResponseTooLarge(error)) markRangeUnsupported(endpoint.serverUrl);
    } finally {
      if (activeOperations) activeOperations.delete(operation);
    }
    if (!response) continue;
    if (response.status !== 200 && response.status !== 206) continue;
    const buffer = asArrayBuffer(response.data);
    if (!buffer || buffer.byteLength === 0) continue;
    const content = stripBom(decodeSidecar(new Uint8Array(buffer)));
    if (content) return content;
  }
  return '';
}

async function embeddedLyric(
  context: EchoPluginContext,
  engine: LyricEngineOptions,
  endpoint: WebdavEndpoint,
  target: LyricTarget,
  deadline: number,
  activeOperations?: Set<CancelableOperation>,
): Promise<LyricDocument | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 50) return null;
  let operation: CancelableOperation | null = null;
  let registered = false;
  try {
    const tags = await raceTimeout(
      context,
      engine.readTags(target.libraryId, endpoint, target.path, (value) => {
        operation = value;
        if (activeOperations) {
          activeOperations.add(value);
          registered = true;
        }
      }),
      remaining,
      () => {
        if (operation) operation.cancel();
      },
    );
    if (!tags || !tags.lyric) return null;
    return { format: 'lrc', content: tags.lyric, source: '内嵌歌词' };
  } finally {
    if (activeOperations && registered && operation) activeOperations.delete(operation);
  }
}

interface CancelableOperation {
  cancel(): void;
}

async function deadlineStep<T>(
  context: EchoPluginContext,
  deadline: number,
  createOperation: () => EchoPluginOperation<T>,
  activeOperations?: Set<CancelableOperation>,
): Promise<T | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 50) return null;
  const operation = createOperation();
  if (activeOperations) activeOperations.add(operation);
  try {
    return await raceTimeout(
      context,
      awaitOperation(operation),
      Math.max(1, Math.min(remaining, STEP_BUDGET_MS)),
      () => operation.cancel(),
    );
  } finally {
    if (activeOperations) activeOperations.delete(operation);
  }
}

function documentFromKugou(lyrics: KugouDto_lyric_Lyrics): LyricDocument | null {
  const built = buildLrcFromKugou(lyrics);
  if (!built) return null;
  return {
    format: 'lrc',
    content: built.content,
    // The host lyric parser requires every document field to be a real
    // string: an explicit `undefined` crosses the FFI as a null-valued key
    // and the whole document is rejected ("无效的歌词文档字段"). Lyrics
    // without a translation/romanization track carry empty strings.
    translation: built.translation || '',
    romanization: built.romanization || '',
    source: '酷狗歌词',
  };
}

async function kugouLyric(
  context: EchoPluginContext,
  trackTitle: string,
  trackArtist: string,
  durationMs: number,
  deadline: number,
  activeOperations?: Set<CancelableOperation>,
  isCurrent: () => boolean = () => true,
): Promise<LyricDocument | null> {
  const title = stripExtension(trackTitle ?? '').trim();
  if (!title) return null;
  const attempts = trackArtist ? [`${trackArtist} ${title}`, title] : [title];
  for (const keyword of attempts) {
    if (Date.now() > deadline || !isCurrent()) return null;
    const search = await deadlineStep(
      context,
      deadline,
      () =>
        context.kugou.request('search', {
          kind: 'song',
          keyword,
          page: 1,
          pageSize: 3,
        }),
      activeOperations,
    );
    if (!isCurrent()) return null;
    if (!search || search.kind !== 'songs') continue;
    const items = Array.isArray(search.page.items) ? search.page.items : [];
    if (items.length === 0) continue;
    const duration =
      durationMs > 0
        ? Math.round(durationMs)
        : typeof items[0].duration_ms === 'number' && items[0].duration_ms > 0
          ? items[0].duration_ms
          : 0;
    const candidates = await deadlineStep(
      context,
      deadline,
      () =>
        context.kugou.request('lyricCandidatesByKeywords', {
          keywords: keyword,
          durationMs: duration,
        }),
      activeOperations,
    );
    if (!isCurrent()) return null;
    if (!candidates || !Array.isArray(candidates) || candidates.length === 0) continue;
    const candidate = pickLyricCandidate(candidates);
    if (!candidate) continue;
    const lyric = await deadlineStep(
      context,
      deadline,
      () =>
        context.kugou.request('lyric', {
          id: candidate.source_id,
          accessKey: candidate.access_key,
        }),
      activeOperations,
    );
    if (!isCurrent()) return null;
    if (!lyric) continue;
    const document = documentFromKugou(lyric);
    if (document) return document;
  }
  return null;
}

export function createLyricEngine(
  context: EchoPluginContext,
  endpointFor: (libraryId: string) => WebdavEndpoint | null,
  engine: LyricEngineOptions,
): LyricEngine {
  let epoch = 0;
  const activeKugouOperations = new Set<CancelableOperation>();
  const activeSidecarOperations = new Set<CancelableOperation>();
  const cancelActiveOperations = (operations: Set<CancelableOperation>): void => {
    for (const operation of operations) {
      try {
        operation.cancel();
      } catch (error) {
        // Operation already reached a terminal state.
      }
    }
    operations.clear();
  };
  const cancelAllActiveOperations = (): void => {
    cancelActiveOperations(activeKugouOperations);
    cancelActiveOperations(activeSidecarOperations);
  };
  const invalidate = (): void => {
    epoch += 1;
    cancelAllActiveOperations();
    clearLyricCache();
  };
  const resolveWithin = async (
    resolverContext: LyricResolverContext,
  ): Promise<LyricDocument | null> => {
    const target = targetOf(resolverContext);
    if (!target) return null;
    const endpoint = endpointFor(target.libraryId);
    if (!endpoint) return null;
    const deadline = Date.now() + RESOLVER_DEADLINE_MS;
    const title = resolverContext.track.title ?? '';
    const artist = resolverContext.track.artist ?? '';
    // A sidecar file is the most explicit user intent; it always wins.
    const sidecar = await sidecarLyric(
      context,
      endpoint,
      target,
      deadline,
      activeSidecarOperations,
    );
    if (sidecar) return { format: 'lrc', content: sidecar, source: '伴生歌词' };
    const preferKugou = engine.coverLyricSource() === 'kugou';
    const persisted = async (): Promise<LyricDocument | null> => {
      const remaining = deadline - Date.now();
      if (remaining <= 50) return null;
      return raceTimeout(
        context,
        readPersistedLyric(context, target.songId, title, artist),
        Math.min(LYRIC_PERSIST_BUDGET_MS, remaining),
      );
    };
    const remote = async (): Promise<LyricDocument | null> => {
      const session = epoch;
      const document = await kugouLyric(
        context,
        title,
        artist,
        resolverContext.durationMs,
        deadline,
        activeKugouOperations,
        () => session === epoch,
      );
      if (!document || session !== epoch) return null;
      // Best-effort persistence; the play itself never waits on the KV
      // write beyond a small budget, or beyond the shared lyric deadline.
      try {
        if (session !== epoch) return null;
        const remaining = deadline - Date.now();
        if (remaining <= 50) return document;
        await raceTimeout(
          context,
          persistLyric(
            context,
            target.songId,
            target.libraryId,
            title,
            artist,
            document,
            () => session === epoch,
          ),
          Math.min(LYRIC_PERSIST_BUDGET_MS, remaining),
        );
      } catch (error) {
        // The lyric still plays; the next run simply fetches again. A
        // rejected persist (oversized value, host Busy during a backup) must
        // not stay invisible: without an index entry the record can never be
        // cleared later, so surface it at warn level.
        console.warn('webdav-music: 歌词持久化写入未完成', error);
      }
      return document;
    };
    if (preferKugou) {
      const stored = await persisted();
      if (stored) return stored;
      const online = await remote();
      if (online) return online;
      return embeddedLyric(context, engine, endpoint, target, deadline, activeSidecarOperations);
    }
    const embedded = await embeddedLyric(
      context,
      engine,
      endpoint,
      target,
      deadline,
      activeSidecarOperations,
    );
    if (embedded) return embedded;
    const stored = await persisted();
    if (stored) return stored;
    return remote();
  };
  return {
    invalidate,
    dispose: invalidate,
    async resolve(resolverContext: LyricResolverContext): Promise<LyricDocument | null> {
      // Stay ahead of LyricExtensions' hard 2500ms callback watchdog. Every
      // remote/local stage shares this inner deadline; this outer race is a
      // last-resort guard for an unexpectedly slow await.
      return raceTimeout(context, resolveWithin(resolverContext), RESOLVER_DEADLINE_MS, () =>
        cancelAllActiveOperations(),
      );
    },
  };
}
