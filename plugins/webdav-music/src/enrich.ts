// Per-track enrichment: embedded tag read (cached, deduped per path) plus an
// optional Kugou lookup. Covers are cached as data URLs with a small LRU to
// keep the plugin memory footprint bounded.

import { awaitOperation } from 'echo:plugin-sdk';
import type { EchoPluginContext, KugouDto_domain_SearchSong } from 'echo:plugin-sdk';
import { cancelOperationAfter, raceTimeout } from './async.ts';
import { asArrayBuffer } from './codec.ts';
import { parseTitleArtist } from './library.ts';
import { coverDataUrl, parseAudioTags, type AudioTags } from './tags.ts';
import type { WebdavEndpoint } from './webdav.ts';
import {
  isRangeUnsupported,
  isResponseTooLarge,
  markRangeUnsupported,
  readRangeRequest,
} from './webdav.ts';

const HEAD_READ_LIMIT = 256 * 1024;
const HEAD_TIMEOUT_MS = 8000;
const KUGOU_TIMEOUT_MS = 2500;
const TAG_CACHE_LIMIT = 200;
const COVER_CACHE_LIMIT = 48;
const KUGOU_CACHE_LIMIT = 200;
// Count caps alone do not bound memory: one AudioTags entry carries up to a
// full 256 KiB range read as coverData, so the old 200-entry tag cache could
// hold ~51 MB and the cover cache a few dozen base64 data URLs on top. The
// byte caps below are the real ceiling (values are estimated per entry;
// eviction is oldest-insert first, exactly as the count cap behaved).
const TAG_CACHE_BYTES_LIMIT = 16 * 1024 * 1024;
const COVER_CACHE_BYTES_LIMIT = 12 * 1024 * 1024;
const KUGOU_CACHE_BYTES_LIMIT = 8 * 1024 * 1024;

export interface TrackEnrichment {
  title: string;
  artist: string;
  album: string;
  cover: string;
  durationMs: number;
}

export interface EnrichmentModeSource {
  coverLyricSource: () => string;
}

interface CancelableOperation {
  cancel(): void;
}

export interface Enricher {
  readTags(
    libraryId: string,
    endpoint: WebdavEndpoint,
    path: string,
    onOperation?: (operation: { cancel(): void }) => void,
  ): Promise<AudioTags | null>;
  enrichTrack(
    endpoint: WebdavEndpoint,
    song: {
      libraryId: string;
      path: string;
      title: string;
      artist: string;
      album?: string;
      durationMs?: number;
    },
    fallback: { title?: string; artist?: string },
  ): Promise<TrackEnrichment>;
  /** Cancel in-flight reads and drop session metadata/caches. */
  clearSessionCaches(): void;
  /** Cache occupancy for tests/diagnostics; not used by plugin logic. */
  debugCacheStats(): {
    tagsEntries: number;
    tagsBytes: number;
    coverEntries: number;
    coverBytes: number;
    kugouEntries: number;
    kugouBytes: number;
  };
  dispose(): void;
}

interface CacheStats {
  entries: number;
  bytes: number;
}

interface BoundedCache<T> {
  has(key: string): boolean;
  get(key: string): T | undefined;
  set(key: string, value: T, entryBytes: number): void;
  clear(): void;
  stats(): CacheStats;
}

/**
 * Insertion-ordered cache with both an entry-count and a byte cap. A fresh
 * insert evicts the oldest entries until both limits hold again; the
 * single-entry exemption mirrors the classic "never evict what you just
 * added" rule, so one oversized value cannot empty the cache.
 */
function createBoundedCache<T>(limit: number, byteLimit: number): BoundedCache<T> {
  const entries = new Map<string, { value: T; bytes: number }>();
  let bytes = 0;
  return {
    has: (key) => entries.has(key),
    get: (key) => {
      const entry = entries.get(key);
      return entry ? entry.value : undefined;
    },
    set: (key, value, entryBytes) => {
      const previous = entries.get(key);
      if (previous !== undefined) {
        entries.delete(key);
        bytes -= previous.bytes;
      }
      entries.set(key, { value, bytes: entryBytes });
      bytes += entryBytes;
      while (entries.size > limit || (bytes > byteLimit && entries.size > 1)) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        const evicted = entries.get(oldest.value);
        entries.delete(oldest.value);
        if (evicted !== undefined) bytes -= evicted.bytes;
      }
    },
    clear: () => {
      entries.clear();
      bytes = 0;
    },
    stats: () => ({ entries: entries.size, bytes }),
  };
}

function tagsEntryBytes(tags: AudioTags): number {
  const text =
    tags.title.length +
    tags.artist.length +
    tags.album.length +
    tags.coverMime.length +
    tags.lyric.length;
  return (tags.coverData ? tags.coverData.byteLength : 0) + text * 2 + 16;
}

function coverEntryBytes(cover: string): number {
  return cover.length * 2 + 16;
}

function kugouEntryBytes(enrichment: TrackEnrichment | null): number {
  if (!enrichment) return 16;
  const text =
    enrichment.title.length +
    enrichment.artist.length +
    enrichment.album.length +
    enrichment.cover.length;
  return text * 2 + 16;
}

export function createEnricher(context: EchoPluginContext, mode: EnrichmentModeSource): Enricher {
  const tagsCache = createBoundedCache<AudioTags | null>(TAG_CACHE_LIMIT, TAG_CACHE_BYTES_LIMIT);
  const tagsInFlight = new Map<string, Promise<AudioTags | null>>();
  const coverCache = createBoundedCache<string>(COVER_CACHE_LIMIT, COVER_CACHE_BYTES_LIMIT);
  const kugouCache = createBoundedCache<TrackEnrichment | null>(
    KUGOU_CACHE_LIMIT,
    KUGOU_CACHE_BYTES_LIMIT,
  );
  const activeReadOperations = new Set<CancelableOperation>();
  const activeKugouOperations = new Set<CancelableOperation>();
  // Session algebra: dispose() bumps the epoch, and every continuation that
  // settles after a dispose checks it — otherwise an in-flight read would
  // write back into the cleared caches and "resurrect" state the host
  // already considers gone (the legacy plugin's stateEpoch fix).
  let epoch = 0;

  async function readTags(
    libraryId: string,
    endpoint: WebdavEndpoint,
    path: string,
    onOperation?: (operation: { cancel(): void }) => void,
  ): Promise<AudioTags | null> {
    const key = `${libraryId}|${path}`;
    if (tagsCache.has(key)) return tagsCache.get(key) ?? null;
    if (isRangeUnsupported(endpoint.serverUrl)) return null;
    const existing = tagsInFlight.get(key);
    if (existing) return existing;
    const session = epoch;
    let operation: CancelableOperation | null = null;
    const promise = (async () => {
      let disarm: (() => void) | null = null;
      try {
        const createdOperation = readRangeRequest(
          context.net,
          endpoint,
          path,
          0,
          HEAD_READ_LIMIT - 1,
          HEAD_TIMEOUT_MS,
        );
        operation = createdOperation;
        if (onOperation) onOperation(createdOperation);
        activeReadOperations.add(createdOperation);
        disarm = cancelOperationAfter(context, createdOperation, HEAD_TIMEOUT_MS);
        const response = await awaitOperation(createdOperation);
        if (epoch !== session) return null;
        if (response.status !== 200 && response.status !== 206) return null;
        const buffer = asArrayBuffer(response.data);
        if (!buffer) return null;
        const tags = parseAudioTags(new Uint8Array(buffer));
        if (epoch !== session) return null;
        // Only a genuine parse result is cached: a failed or empty read can
        // be transient (server hiccup, auth race), and caching null would
        // pin it for the whole session (local-music's rule).
        tagsCache.set(key, tags, tags ? tagsEntryBytes(tags) : 16);
        return tags;
      } catch (error) {
        // A whole-file body means the server ignored the Range header; the
        // host aborts those transfers before delivering anything, so skip
        // every future read against this server.
        if (isResponseTooLarge(error)) markRangeUnsupported(endpoint.serverUrl);
        return null;
      } finally {
        if (disarm) disarm();
        if (operation) activeReadOperations.delete(operation);
      }
    })();
    tagsInFlight.set(key, promise);
    const cleanup = () => {
      if (tagsInFlight.get(key) === promise) tagsInFlight.delete(key);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  function artistNames(song: KugouDto_domain_SearchSong): string {
    const names: string[] = [];
    const artists = Array.isArray(song.artists) ? song.artists : [];
    for (const artist of artists) {
      if (artist && artist.name) names.push(artist.name);
    }
    return names.join('/');
  }

  function matchText(value: unknown): string {
    return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
  }

  function textMatchScore(actual: string, expected: string): number {
    const left = matchText(actual);
    const right = matchText(expected);
    if (!left || !right) return 0;
    if (left === right) return 4;
    if (left.indexOf(right) >= 0 || right.indexOf(left) >= 0) return 3;
    return 0;
  }

  function artistMatchScore(actual: string, expected: string): number {
    const left = matchText(actual);
    const right = matchText(expected);
    if (!left || !right) return 0;
    if (left === right) return 4;
    const parts = right
      .split(/[/、,，&;；]/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.some((part) => left === part)) return 4;
    if (
      left.indexOf(right) >= 0 ||
      right.indexOf(left) >= 0 ||
      parts.some((part) => left.indexOf(part) >= 0 || part.indexOf(left) >= 0)
    )
      return 3;
    return 0;
  }

  function durationMatchScore(actual: number | null, expected: number): number {
    if (!actual || actual <= 0 || !expected || expected <= 0 || !isFinite(actual)) return 0;
    const difference = Math.abs(actual - expected);
    if (difference <= 2000) return 3;
    if (difference <= 5000) return 2;
    if (difference <= 15000) return 1;
    return 0;
  }

  async function kugouEnrich(
    title: string,
    artist: string,
    durationMs = 0,
    album = '',
  ): Promise<TrackEnrichment | null> {
    const keyword = `${artist} ${title}`.trim() || title;
    if (!keyword) return null;
    const key = [keyword.toLowerCase(), matchText(album), Math.round(durationMs)].join('\n');
    if (kugouCache.has(key)) return kugouCache.get(key) ?? null;
    const session = epoch;
    try {
      const operation = context.kugou.request('search', {
        kind: 'song',
        keyword,
        page: 1,
        pageSize: 3,
      });
      activeKugouOperations.add(operation);
      const disarm = cancelOperationAfter(context, operation, KUGOU_TIMEOUT_MS);
      let response;
      try {
        response = await raceTimeout(context, awaitOperation(operation), KUGOU_TIMEOUT_MS + 250);
      } finally {
        disarm();
        activeKugouOperations.delete(operation);
      }
      if (epoch !== session) return null;
      let match: KugouDto_domain_SearchSong | null = null;
      if (response && response.kind === 'songs') {
        const items =
          response.page && Array.isArray(response.page.items) ? response.page.items : [];
        let matchScore = -1;
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (!item) continue;
          const score =
            textMatchScore(item.title || '', title) * 8 +
            artistMatchScore(artistNames(item), artist) * 4 +
            textMatchScore(item.album_title || '', album) * 2 +
            durationMatchScore(item.duration_ms, durationMs);
          if (score > matchScore) {
            match = item;
            matchScore = score;
          }
        }
      }
      const enrichment: TrackEnrichment | null = match
        ? {
            title: '',
            artist: artistNames(match),
            album: match.album_title || '',
            cover: match.cover_url || '',
            durationMs:
              typeof match.duration_ms === 'number' && match.duration_ms > 0
                ? match.duration_ms
                : 0,
          }
        : null;
      kugouCache.set(key, enrichment, kugouEntryBytes(enrichment));
      return enrichment;
    } catch (error) {
      return null;
    }
  }

  async function enrichTrack(
    endpoint: WebdavEndpoint,
    song: {
      libraryId: string;
      path: string;
      title: string;
      artist: string;
      album?: string;
      durationMs?: number;
    },
    fallback: { title?: string; artist?: string },
  ): Promise<TrackEnrichment> {
    // Embedded tags win over the filename parse, mirroring the legacy
    // plugin ("以嵌入标签为准覆盖文件名解析结果") and local-music's
    // metadata pass; the filename parse only fills what the tags lack.
    const parsed = parseTitleArtist(song.path.substring(song.path.lastIndexOf('/') + 1));
    let title = '';
    let artist = '';
    let album = '';
    let cover = '';
    let durationMs =
      typeof song.durationMs === 'number' && song.durationMs > 0 ? song.durationMs : 0;
    const session = epoch;
    const tags = await readTags(song.libraryId, endpoint, song.path);
    if (epoch !== session) {
      // Disposed while the tag read was in flight; the caches were cleared
      // on purpose, so hand back nothing instead of a half-resolved record.
      return { title: '', artist: '', album: '', cover: '', durationMs: 0 };
    }
    if (tags) {
      if (tags.title) title = tags.title;
      if (tags.artist) artist = tags.artist;
      if (tags.album) album = tags.album;
      if (tags.durationMs > 0) durationMs = tags.durationMs;
      if (tags.coverData) {
        const key = `${song.libraryId}|${song.path}`;
        if (coverCache.has(key)) {
          cover = coverCache.get(key) ?? '';
        } else {
          cover = coverDataUrl(tags);
          coverCache.set(key, cover, coverEntryBytes(cover));
        }
      }
    }
    if (!title) title = fallback.title || parsed.title || song.title;
    if (!artist) artist = fallback.artist || parsed.artist || song.artist;
    const preferKugou = mode.coverLyricSource() === 'kugou';
    // The legacy v1.0.5 optimization: when the embedded tags already carry
    // everything the enrichment needs, the online search is skipped —
    // except in kugou-priority mode, which is explicitly opted in.
    const tagsComplete =
      !!tags && !!tags.coverData && !!album && !!artist && !!title && durationMs > 0;
    const kugou =
      tagsComplete && !preferKugou
        ? null
        : await kugouEnrich(title || song.title, artist, durationMs, album);
    if (kugou) {
      if (preferKugou) {
        // 酷狗资料优先: the online match drives the metadata wherever it has
        // one; embedded tags only fill the gaps the match left open.
        if (kugou.cover) cover = kugou.cover;
        if (kugou.album) album = kugou.album;
        if (kugou.artist) artist = kugou.artist;
        if (kugou.durationMs > 0) durationMs = kugou.durationMs;
      } else {
        if (!cover && kugou.cover) cover = kugou.cover;
        if (!album && kugou.album) album = kugou.album;
        if (!artist && kugou.artist) artist = kugou.artist;
        if (!durationMs && kugou.durationMs) durationMs = kugou.durationMs;
      }
    }
    return { title, artist, album, cover, durationMs };
  }

  function cancelOperations(operations: Set<CancelableOperation>): void {
    for (const operation of operations) {
      try {
        operation.cancel();
      } catch (error) {
        // Operation already reached a terminal state.
      }
    }
    operations.clear();
  }

  function clearSessionCaches(): void {
    epoch += 1;
    cancelOperations(activeReadOperations);
    cancelOperations(activeKugouOperations);
    tagsCache.clear();
    tagsInFlight.clear();
    coverCache.clear();
    kugouCache.clear();
  }

  return {
    readTags,
    enrichTrack,
    clearSessionCaches,
    debugCacheStats() {
      const tags = tagsCache.stats();
      const cover = coverCache.stats();
      const kugou = kugouCache.stats();
      return {
        tagsEntries: tags.entries,
        tagsBytes: tags.bytes,
        coverEntries: cover.entries,
        coverBytes: cover.bytes,
        kugouEntries: kugou.entries,
        kugouBytes: kugou.bytes,
      };
    },
    dispose() {
      clearSessionCaches();
    },
  };
}

export function matchesKeyword(text: string, keyword: string): boolean {
  if (!keyword) return true;
  return text.toLowerCase().indexOf(keyword.toLowerCase()) >= 0;
}
