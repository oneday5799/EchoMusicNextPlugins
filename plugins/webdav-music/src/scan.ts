// Flat-library scan (recursive PROPFIND walk) and the chunked KV cache that
// keeps results across sessions. The host refuses any single stored value over
// 1 MiB and any key outside 1..512 characters, so songs serialize into
// ~400-item chunks behind a meta record and the per-song version hints get a
// chunk namespace of their own instead of riding inside that meta record.

import { awaitOperation } from 'echo:plugin-sdk';
import type { EchoPluginContext, JsonValue } from 'echo:plugin-sdk';
import { cancelOperationAfter } from './async.ts';
import type { WebdavLibraryConfig } from './config.ts';
import {
  compactSong,
  expandCompactSong,
  isAudioFile,
  songFromEntry,
  type SongInit,
} from './library.ts';
import {
  endpointOf,
  normalizeDir,
  normalizeServerUrl,
  parsePropfind,
  propfindRequest,
  propfindResponseOk,
  type DavEntry,
  type WebdavEndpoint,
} from './webdav.ts';

/** Strongest version hints a DAV server exposes without reading file bytes. */
function remoteVersionOf(entry: DavEntry): string {
  const parts = [`size=${entry.contentLength}`];
  if (entry.lastModified) parts.push(`mtime=${entry.lastModified}`);
  if (entry.etag) parts.push(`etag=${entry.etag}`);
  return parts.join('|');
}

const SCAN_TIMEOUT_MS = 15000;
const CHUNK_SIZE = 400;
export const FLAT_CACHE_VERSION = 3;

// The version hints are chunked because the meta record used to carry the whole
// map: a `size=12345678|mtime=Wed, 11 Nov 2026 10:00:00 GMT|etag=…` hint under a
// ~60 character path serializes to ~140 bytes, and the host caps a value at
// 1 MiB (EchoPluginIo.cpp:126-130 measures the UTF-8 bytes of `{"value":…}`), so
// ~7k songs already made *every* cache write fail and the flat cache silently
// stopped persisting. The entry ceiling below keeps a normal library at
// ~280 KiB per chunk; the byte ceiling is the one that actually decides for CJK
// paths, where UTF-8 costs three bytes per character while JS string length
// counts one. Chunking stays coarse on purpose: each host KV access opens its
// own SQLite connection (EchoPluginIo.cpp:59-63).
const RV_CHUNK_ENTRIES = 2000;
const RV_CHUNK_BYTES = 384 * 1024;
/** `"p":"v",` — the JSON punctuation one map entry costs on top of its strings. */
const RV_ENTRY_OVERHEAD = 6;
/** Read-side guard only: 64 chunks covers a 128k-song library, well past
 *  FLAT_SONG_CAP, so a damaged meta cannot turn a read into a long walk. */
const RV_CHUNK_READ_LIMIT = 64;

export interface FlatCacheMeta extends Record<string, JsonValue> {
  version: number;
  count: number;
  chunks: number;
  serverUrl: string;
  rootPath: string;
  truncated: boolean;
  /** Immutable chunk namespace; '' means legacy in-place keys. */
  chunkPrefix: string;
  /** Legacy home of the version hints; always {} in the chunked layout. */
  remoteVersions: { [path: string]: JsonValue };
  /** Base key of the chunked version hints; '' when they are inline (legacy). */
  rvPrefix: string;
  /** How many version-hint chunks the meta references; 0 = none. */
  rvChunks: number;
}

export function flatMetaKey(libraryId: string): string {
  return `flat:${libraryId}`;
}

export function flatChunkKey(libraryId: string, index: number): string {
  return `flat:${libraryId}:${index}`;
}

/** Base key of the version-hint chunks; chunk 0 uses it unchanged so an
 *  existing install keeps migrating in place. */
export function flatRvBase(libraryId: string): string {
  return `flat:${libraryId}:rv`;
}

export function flatRvKey(libraryId: string, chunk: number): string {
  return rvKeyFromBase(flatRvBase(libraryId), chunk);
}

function rvKeyFromBase(base: string, chunk: number): string {
  return chunk === 0 ? base : `${base}:${chunk}`;
}

function legacyChunkPrefix(libraryId: string): string {
  return `flat:${libraryId}:`;
}

export function buildFlatMeta(
  library: WebdavLibraryConfig,
  count: number,
  chunks: number,
  truncated: boolean,
  chunkPrefix = '',
): FlatCacheMeta {
  return {
    version: FLAT_CACHE_VERSION,
    count,
    chunks,
    serverUrl: normalizeServerUrl(library.serverUrl),
    rootPath: normalizeDir(library.rootPath || '/'),
    truncated,
    chunkPrefix,
    remoteVersions: {},
    rvPrefix: '',
    rvChunks: 0,
  };
}

function parseFlatMeta(value: JsonValue | undefined): FlatCacheMeta | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { [key: string]: JsonValue };
  const version = record.version;
  const count = record.count;
  const chunks = record.chunks;
  if (typeof version !== 'number' || typeof count !== 'number' || typeof chunks !== 'number')
    return null;
  const inline: { [path: string]: JsonValue } =
    record.remoteVersions &&
    typeof record.remoteVersions === 'object' &&
    !Array.isArray(record.remoteVersions)
      ? (record.remoteVersions as { [path: string]: JsonValue })
      : {};
  return {
    version,
    count: Math.max(0, Math.floor(count)),
    chunks: Math.max(0, Math.floor(chunks)),
    serverUrl: typeof record.serverUrl === 'string' ? record.serverUrl : '',
    rootPath: typeof record.rootPath === 'string' ? record.rootPath : '/',
    truncated: record.truncated === true,
    chunkPrefix: typeof record.chunkPrefix === 'string' ? record.chunkPrefix : '',
    remoteVersions: inline,
    rvPrefix: typeof record.rvPrefix === 'string' ? record.rvPrefix : '',
    // A meta predating the chunked layout has neither field and keeps its hints
    // inline, which rvChunks === 0 makes the reader fall back to.
    rvChunks: typeof record.rvChunks === 'number' ? Math.max(0, Math.floor(record.rvChunks)) : 0,
  };
}

export { parseFlatMeta };

export function metaMatches(meta: FlatCacheMeta, library: WebdavLibraryConfig): boolean {
  return (
    meta.version === FLAT_CACHE_VERSION &&
    meta.serverUrl === normalizeServerUrl(library.serverUrl) &&
    meta.rootPath === normalizeDir(library.rootPath || '/')
  );
}

export function chunkSongs(songs: SongInit[]): JsonValue[][] {
  const chunks: JsonValue[][] = [];
  for (let start = 0; start < songs.length; start += CHUNK_SIZE) {
    const chunk: JsonValue[] = [];
    for (let i = start; i < start + CHUNK_SIZE && i < songs.length; i += 1) {
      chunk.push(compactSong(songs[i]));
    }
    chunks.push(chunk);
  }
  return chunks;
}

/** UTF-8 bytes one string costs inside the stored JSON, counting the escapes
 *  JSON applies to quotes, backslashes and control characters. The host sizes
 *  the stored blob in bytes, JS counts UTF-16 units: a Chinese path costs
 *  triple its length, so a length-based chunk budget breaks the wall it guards. */
function jsonByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else if (code < 0x800) {
      bytes += 2;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Splits the per-song version hints into values that each stay inside the
 *  host's single-value ceiling. Chunk 0 keeps the base key so an existing
 *  install migrates in place with one write, exactly like local-music's
 *  coverMap chunks (plugins/local-music/src/enrich.ts:56-70). */
function remoteVersionChunks(songs: SongInit[]): { [path: string]: JsonValue }[] {
  const chunks: { [path: string]: JsonValue }[] = [];
  let current: { [path: string]: JsonValue } = {};
  let currentBytes = 0;
  let currentEntries = 0;
  const flush = () => {
    if (currentEntries > 0) chunks.push(current);
    current = {};
    currentBytes = 0;
    currentEntries = 0;
  };
  for (const song of songs) {
    const version = song.remoteVersion;
    if (!version || !song.path) continue;
    const entryBytes = jsonByteLength(song.path) + jsonByteLength(version) + RV_ENTRY_OVERHEAD;
    if (
      currentEntries > 0 &&
      (currentEntries >= RV_CHUNK_ENTRIES || currentBytes + entryBytes > RV_CHUNK_BYTES)
    ) {
      flush();
    }
    current[song.path] = version;
    currentBytes += entryBytes;
    currentEntries += 1;
  }
  flush();
  return chunks;
}

/** Per-process nonce plus the wall clock: a generation namespace has to survive
 *  a restart, because the old counter restarted at 1 and re-used the previous
 *  run's keys — the abort path then deleted the very chunks the live meta still
 *  referenced, and the whole cache read back as absent. */
const writeNonce = Math.floor(Math.random() * 0x1000000).toString(36);
let cacheWriteSequence = 0;

function generationToken(): string {
  cacheWriteSequence += 1;
  return `${Date.now().toString(36)}${writeNonce}${cacheWriteSequence.toString(36)}`;
}

export async function writeFlatCache(
  context: EchoPluginContext,
  library: WebdavLibraryConfig,
  songs: SongInit[],
  truncated: boolean,
  shouldAbort?: () => boolean,
): Promise<void> {
  const chunks = chunkSongs(songs);
  let previousMeta: FlatCacheMeta | null = null;
  try {
    previousMeta = parseFlatMeta(
      await awaitOperation(context.io.readValue(flatMetaKey(library.id))),
    );
  } catch (error) {
    // A damaged previous cache must not prevent replacing it with a clean,
    // complete generation. Old keys are cleaned only when known.
  }
  if (shouldAbort?.()) return;

  const chunkPrefix = `flat:${library.id}:${generationToken()}:`;
  const rvBase = flatRvBase(library.id);
  const createdKeys: string[] = [];
  // Keys the committed meta still points at. Version-hint chunks live in one
  // namespace shared by every generation, so a rolled-back write must leave the
  // ones the previous generation references alone: removing them would turn a
  // cache that merely lost a few hints into an unreadable one.
  const referencedKeys = new Set<string>();
  if (previousMeta) {
    const oldPrefix = previousMeta.chunkPrefix || legacyChunkPrefix(library.id);
    for (let i = 0; i < previousMeta.chunks; i += 1) referencedKeys.add(`${oldPrefix}${i}`);
    for (let i = 0; i < previousMeta.rvChunks; i += 1)
      referencedKeys.add(rvKeyFromBase(previousMeta.rvPrefix || rvBase, i));
  }
  let committed = false;
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      if (shouldAbort?.()) return;
      const key = `${chunkPrefix}${i}`;
      await awaitOperation(context.io.writeValue(key, chunks[i]));
      createdKeys.push(key);
    }
    if (shouldAbort?.()) return;
    const rvChunks = remoteVersionChunks(songs);
    for (let i = 0; i < rvChunks.length; i += 1) {
      if (shouldAbort?.()) return;
      const key = rvKeyFromBase(rvBase, i);
      await awaitOperation(context.io.writeValue(key, rvChunks[i]));
      createdKeys.push(key);
    }
    if (shouldAbort?.()) return;
    const meta = buildFlatMeta(library, songs.length, chunks.length, truncated);
    meta.chunkPrefix = chunkPrefix;
    meta.rvPrefix = rvChunks.length > 0 ? rvBase : '';
    meta.rvChunks = rvChunks.length;
    // No song chunk of an existing generation is touched before every new chunk
    // has landed: the single meta value is the commit point, so readers keep
    // seeing either the complete previous list or the complete new one. The
    // hint chunks share one namespace and are rewritten in place — a failed
    // commit can leave the live meta reading new hints, which costs one rescan
    // instead of the cached list.
    await awaitOperation(context.io.writeValue(flatMetaKey(library.id), meta));
    committed = true;
  } finally {
    if (!committed) {
      for (const key of createdKeys) {
        if (referencedKeys.has(key)) continue;
        try {
          await awaitOperation(context.io.removeValue(key));
        } catch (error) {
          // Orphaned temporary chunks are unreachable from any meta value.
        }
      }
    }
  }

  if (previousMeta) {
    const writtenKeys = new Set(createdKeys);
    const oldPrefix = previousMeta.chunkPrefix || legacyChunkPrefix(library.id);
    for (let i = 0; i < previousMeta.chunks; i += 1) {
      const key = `${oldPrefix}${i}`;
      // Only a key this generation actually rewrote may survive the sweep; a
      // same-named-but-unwritten one is stale by construction and would else
      // linger forever as an unreachable row.
      if (writtenKeys.has(key)) continue;
      try {
        await awaitOperation(context.io.removeValue(key));
      } catch (error) {
        // A missing stale chunk is fine; current meta is already committed.
      }
    }
    // Same rule for the shared version-hint namespace: a shorter generation
    // leaves its old tail behind unless the indices it did not write are swept.
    for (let i = 0; i < previousMeta.rvChunks; i += 1) {
      const key = rvKeyFromBase(previousMeta.rvPrefix || rvBase, i);
      if (writtenKeys.has(key)) continue;
      try {
        await awaitOperation(context.io.removeValue(key));
      } catch (error) {
        // Best-effort hygiene.
      }
    }
  }
}

/** Version hints for a committed generation, read chunk by chunk up to the
 *  first missing one. A truncated tail only costs hints — entry.ts then treats
 *  the listing as changed and rescans — where returning null would discard a
 *  perfectly readable song list, so the reader stops instead of failing. */
async function readRemoteVersions(
  context: EchoPluginContext,
  library: WebdavLibraryConfig,
  meta: FlatCacheMeta,
): Promise<{ [path: string]: JsonValue }> {
  if (meta.rvChunks <= 0) return meta.remoteVersions;
  const base = meta.rvPrefix || flatRvBase(library.id);
  const merged: { [path: string]: JsonValue } = {};
  const limit = Math.min(meta.rvChunks, RV_CHUNK_READ_LIMIT);
  for (let i = 0; i < limit; i += 1) {
    const value = await awaitOperation(context.io.readValue(rvKeyFromBase(base, i)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) break;
    const record = value as { [path: string]: JsonValue };
    for (const path of Object.keys(record)) merged[path] = record[path];
  }
  return merged;
}

export async function readFlatCache(
  context: EchoPluginContext,
  library: WebdavLibraryConfig,
): Promise<{ songs: SongInit[]; truncated: boolean } | null> {
  const meta = parseFlatMeta(await awaitOperation(context.io.readValue(flatMetaKey(library.id))));
  if (!meta || !metaMatches(meta, library)) return null;
  const remoteVersions = await readRemoteVersions(context, library, meta);
  const songs: SongInit[] = [];
  const chunkPrefix = meta.chunkPrefix || legacyChunkPrefix(library.id);
  for (let i = 0; i < meta.chunks; i += 1) {
    const chunk = await awaitOperation(context.io.readValue(`${chunkPrefix}${i}`));
    if (!Array.isArray(chunk)) return null;
    for (const item of chunk) {
      const song = expandCompactSong(item);
      if (song) {
        const remoteVersion = remoteVersions[song.path];
        song.remoteVersion = typeof remoteVersion === 'string' ? remoteVersion : '';
        songs.push(song);
      }
    }
  }
  if (songs.length !== meta.count) return null;
  return { songs, truncated: meta.truncated };
}

export async function clearFlatCache(context: EchoPluginContext, libraryId: string): Promise<void> {
  let meta: FlatCacheMeta | null = null;
  try {
    meta = parseFlatMeta(await awaitOperation(context.io.readValue(flatMetaKey(libraryId))));
  } catch (error) {
    // Remove meta even if it cannot be read.
  }
  if (meta) {
    const chunkPrefix = meta.chunkPrefix || legacyChunkPrefix(libraryId);
    for (let i = 0; i < meta.chunks; i += 1) {
      try {
        await awaitOperation(context.io.removeValue(`${chunkPrefix}${i}`));
      } catch (error) {
        // Best-effort cleanup.
      }
    }
    // Version-hint chunks share one namespace across generations, so a meta
    // under-reporting its count leaves an unreachable tail behind: keep sweeping
    // past the known chunks until a key is simply absent.
    const rvBase = meta.rvPrefix || flatRvBase(libraryId);
    for (let i = 0; i < RV_CHUNK_READ_LIMIT; i += 1) {
      const key = rvKeyFromBase(rvBase, i);
      if (i >= meta.rvChunks) {
        let extra: JsonValue | undefined;
        try {
          extra = await awaitOperation(context.io.readValue(key));
        } catch (error) {
          break;
        }
        if (extra === undefined) break;
      }
      try {
        await awaitOperation(context.io.removeValue(key));
      } catch (error) {
        // Best-effort cleanup.
      }
    }
  }
  try {
    await awaitOperation(context.io.removeValue(flatMetaKey(libraryId)));
  } catch (error) {
    // Ignore missing meta.
  }
}

export interface FlatScanCallbacks {
  onProgress?: (found: number, scanned: number) => void;
  shouldAbort?: () => boolean;
  /** Receives each in-flight request so callers can cancel it on abort. */
  onOperation?: (operation: { cancel(): void }) => void;
  /** Counts directories whose PROPFIND failed and were skipped. */
  onDirectorySkipped?: () => void;
}

/** Non-zero caps the walk (play folder, and the flat scan's song ceiling);
 * 0 means unlimited. */
export interface CollectOptions extends FlatScanCallbacks {
  cap?: number;
  /** Fires once when the song cap stopped the walk early. */
  onTruncated?: () => void;
  /** Best-effort per-song duration reader; failures leave duration unknown. */
  readDuration?: (path: string) => Promise<number>;
}

export class FlatScanAborted extends Error {
  /** Songs collected before the abort; kept so a stopped scan stays usable. */
  readonly partial: SongInit[];
  constructor(partial: SongInit[] = []) {
    super('扫描已中止');
    this.partial = partial;
  }
}

/**
 * Breadth-first walk of every directory under `root`. Directories are probed
 * sequentially — one PROPFIND at a time keeps WebDAV servers that throttle
 * concurrent requests responsive, mirroring the legacy plugin. A directory
 * whose listing fails (403, timeout, redirect loop) is skipped and counted;
 * only a failure on the root itself fails the walk, and visited dirs are
 * remembered so server-side mount cycles can never loop the walk.
 */
export async function collectSongsUnder(
  context: EchoPluginContext,
  endpoint: WebdavEndpoint,
  libraryId: string,
  root: string,
  options: CollectOptions = {},
): Promise<SongInit[]> {
  const cap = options.cap && options.cap > 0 ? options.cap : 0;
  const startDir = normalizeDir(root);
  const queue: string[] = [startDir];
  const visited = new Set<string>([startDir]);
  const songs: SongInit[] = [];
  let scanned = 0;
  let truncated = false;
  while (queue.length > 0) {
    if (options.shouldAbort && options.shouldAbort()) throw new FlatScanAborted(songs);
    if (cap > 0 && songs.length >= cap) {
      truncated = true;
      break;
    }
    const directory = queue.shift() ?? startDir;
    const operation = propfindRequest(context.net, endpoint, directory, SCAN_TIMEOUT_MS);
    if (options.onOperation) options.onOperation(operation);
    const disarm = cancelOperationAfter(context, operation, SCAN_TIMEOUT_MS + 500);
    let entries;
    try {
      const response = await awaitOperation(operation);
      if (!propfindResponseOk(response)) {
        throw new Error(`PROPFIND ${directory} 失败（HTTP ${response.status}，非 DAV XML 响应）`);
      }
      entries = parsePropfind(typeof response.data === 'string' ? response.data : '');
    } catch (error) {
      // A cancel lands here as a generic error; report it as an abort with
      // everything collected so far.
      if (options.shouldAbort && options.shouldAbort()) throw new FlatScanAborted(songs);
      // The root failing means nothing on the server can be listed — surface
      // the real error instead of reporting an empty "success".
      if (directory === startDir) throw error;
      // One unreadable sub-directory must not fail the whole walk: the
      // legacy plugin skipped it and kept scanning.
      if (options.onDirectorySkipped) options.onDirectorySkipped();
      continue;
    } finally {
      disarm();
    }
    scanned += 1;
    for (const entry of entries) {
      if (entry.path === directory) continue;
      if (entry.isCollection) {
        if (!visited.has(entry.path)) {
          visited.add(entry.path);
          queue.push(entry.path);
        }
      } else if (isAudioFile(entry.name)) {
        const song = songFromEntry({
          libraryId,
          path: entry.path,
          name: entry.name,
          size: entry.contentLength,
          remoteVersion: remoteVersionOf(entry),
        });
        if (options.readDuration) {
          try {
            const durationMs = await options.readDuration(entry.path);
            if (isFinite(durationMs) && durationMs > 0) song.durationMs = Math.round(durationMs);
          } catch (error) {
            // Missing/unreadable tags do not discard an otherwise valid song.
          }
        }
        if (options.shouldAbort && options.shouldAbort()) throw new FlatScanAborted(songs);
        songs.push(song);
        if (cap > 0 && songs.length >= cap) {
          truncated = true;
          break;
        }
      }
    }
    if (options.onProgress) options.onProgress(songs.length, scanned);
  }
  if (truncated && options.onTruncated) options.onTruncated();
  return songs;
}

/** Full-library scan from the configured root, without a song cap. */
export async function scanLibraryFlat(
  context: EchoPluginContext,
  library: WebdavLibraryConfig,
  callbacks: FlatScanCallbacks = {},
): Promise<SongInit[]> {
  const endpoint = endpointOf(library);
  return collectSongsUnder(context, endpoint, library.id, endpoint.rootPath, callbacks);
}
