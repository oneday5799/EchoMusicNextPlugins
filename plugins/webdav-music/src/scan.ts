// Flat-library scan (recursive PROPFIND walk) and the chunked KV cache that
// keeps results across sessions. Single KV values are capped at 1 MiB, so
// songs serialize into ~400-item chunks behind a meta record.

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

export interface FlatCacheMeta extends Record<string, JsonValue> {
  version: number;
  count: number;
  chunks: number;
  serverUrl: string;
  rootPath: string;
  truncated: boolean;
  /** Immutable chunk namespace; '' means legacy in-place keys. */
  chunkPrefix: string;
  /** Per-song server version hints keyed by remote path. */
  remoteVersions: { [path: string]: JsonValue };
}

export function flatMetaKey(libraryId: string): string {
  return `flat:${libraryId}`;
}

export function flatChunkKey(libraryId: string, index: number): string {
  return `flat:${libraryId}:${index}`;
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
  return {
    version,
    count: Math.max(0, Math.floor(count)),
    chunks: Math.max(0, Math.floor(chunks)),
    serverUrl: typeof record.serverUrl === 'string' ? record.serverUrl : '',
    rootPath: typeof record.rootPath === 'string' ? record.rootPath : '/',
    truncated: record.truncated === true,
    chunkPrefix: typeof record.chunkPrefix === 'string' ? record.chunkPrefix : '',
    remoteVersions:
      record.remoteVersions &&
      typeof record.remoteVersions === 'object' &&
      !Array.isArray(record.remoteVersions)
        ? record.remoteVersions
        : {},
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

let cacheWriteSequence = 0;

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

  cacheWriteSequence += 1;
  const chunkPrefix = `flat:${library.id}:${cacheWriteSequence}:`;
  const createdKeys: string[] = [];
  let committed = false;
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      if (shouldAbort?.()) return;
      const key = `${chunkPrefix}${i}`;
      await awaitOperation(context.io.writeValue(key, chunks[i]));
      createdKeys.push(key);
    }
    if (shouldAbort?.()) return;
    const meta = buildFlatMeta(library, songs.length, chunks.length, truncated);
    meta.chunkPrefix = chunkPrefix;
    for (const song of songs) {
      if (song.remoteVersion) meta.remoteVersions[song.path] = song.remoteVersion;
    }
    // No existing chunk is overwritten before every new chunk has landed.
    // The single meta value is the commit point; readers keep seeing either
    // the complete previous generation or the complete new generation.
    await awaitOperation(context.io.writeValue(flatMetaKey(library.id), meta));
    committed = true;
  } finally {
    if (!committed) {
      for (const key of createdKeys) {
        try {
          await awaitOperation(context.io.removeValue(key));
        } catch (error) {
          // Orphaned temporary chunks are unreachable from any meta value.
        }
      }
    }
  }

  if (previousMeta) {
    const oldPrefix = previousMeta.chunkPrefix || legacyChunkPrefix(library.id);
    for (let i = 0; i < previousMeta.chunks; i += 1) {
      const key = `${oldPrefix}${i}`;
      if (key === `${chunkPrefix}${i}`) continue;
      try {
        await awaitOperation(context.io.removeValue(key));
      } catch (error) {
        // A missing stale chunk is fine; current meta is already committed.
      }
    }
  }
}

export async function readFlatCache(
  context: EchoPluginContext,
  library: WebdavLibraryConfig,
): Promise<{ songs: SongInit[]; truncated: boolean } | null> {
  const meta = parseFlatMeta(await awaitOperation(context.io.readValue(flatMetaKey(library.id))));
  if (!meta || !metaMatches(meta, library)) return null;
  const songs: SongInit[] = [];
  const chunkPrefix = meta.chunkPrefix || legacyChunkPrefix(library.id);
  for (let i = 0; i < meta.chunks; i += 1) {
    const chunk = await awaitOperation(context.io.readValue(`${chunkPrefix}${i}`));
    if (!Array.isArray(chunk)) return null;
    for (const item of chunk) {
      const song = expandCompactSong(item);
      if (song) {
        const remoteVersion = meta.remoteVersions[song.path];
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
