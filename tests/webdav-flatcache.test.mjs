// Flat-cache storage tests for the WebDAV music library: the host refuses any
// KV key outside 1..512 characters and any stored value above 1 MiB
// (EchoPluginIo.cpp:116-130), and it answers every storage command with `Busy`
// while a backup snapshot runs (EchoPluginIo.cpp:116-117). The fake store below
// applies the same rules so an oversized single value can no longer slip
// through, and these cases pin the chunked remoteVersion layout, the
// restart-safe generation namespace and the stale-chunk sweep.
// Run through the repo test script, which registers the echo:plugin-sdk hook.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Buffer } from 'node:buffer';
import { register } from 'node:module';

// Register the echo:plugin-sdk resolution hook directly: under full-suite
// parallelism the runner's --import propagation can race this file's dynamic
// import, so the hook must be in place before the plugin modules load.
register('./helpers/echo-sdk-hooks.mjs', import.meta.url);

import { songFromEntry } from '../plugins/webdav-music/src/library.ts';

const KEY_MAX = 512;
const VALUE_MAX = 1024 * 1024;
const CHUNK_SIZE = 400; // mirrors scan.ts, used only to build legacy shapes

class FakeOperation {
  constructor() {
    this.state = 0;
    this.result = undefined;
    this.errorCode = '';
    this.errorMessage = '';
    this.listeners = [];
    this.cancelRequested = false;
  }

  get completed() {
    const op = this;
    return {
      connect(callback) {
        op.listeners.push(callback);
      },
      disconnect(callback) {
        const index = op.listeners.indexOf(callback);
        if (index >= 0) op.listeners.splice(index, 1);
      },
    };
  }

  settle(state, result, message, code) {
    if (this.state >= 2) return;
    this.state = state;
    if (state === 2) this.result = result;
    if (message) this.errorMessage = message;
    if (code) this.errorCode = code;
    for (const listener of [...this.listeners]) listener();
    this.listeners.length = 0;
  }

  resolve(result) {
    this.settle(2, result);
  }

  reject(message, code) {
    this.settle(3, undefined, message, code);
  }

  cancel() {
    if (this.state >= 2) return;
    this.cancelRequested = true;
    this.settle(4, undefined, 'Operation canceled', 'Canceled');
  }
}

/** KV stand-in with the host's walls. The task pins the JS-length reading of the
 * value ceiling; the byte reading is what the host really measures
 * (`QJsonDocument::toJson(Compact).size()` counts UTF-8 bytes), so a Chinese
 * path costs three units per character instead of one. Enforcing both keeps a
 * CJK library from breaking the wall the chunking exists to dodge. */
function makeWallIo(store, options = {}) {
  const { failWrite, log } = options;
  const keyProblem = (key) =>
    key.length < 1 || key.length > KEY_MAX ? 'Storage key must contain 1..512 characters' : '';
  return {
    readValue(key) {
      const op = new FakeOperation();
      const invalid = keyProblem(key);
      if (invalid) {
        op.reject(invalid, 'InvalidArgument');
        return op;
      }
      op.resolve(store.has(key) ? store.get(key) : undefined);
      return op;
    },
    writeValue(key, value) {
      const op = new FakeOperation();
      if (log) log.push({ op: 'write', key });
      const invalid = keyProblem(key);
      if (invalid) {
        op.reject(invalid, 'InvalidArgument');
        return op;
      }
      const json = JSON.stringify({ value });
      if (json.length > VALUE_MAX || Buffer.byteLength(json, 'utf8') > VALUE_MAX) {
        op.reject('Stored value exceeds 1 MiB', 'InvalidArgument');
        return op;
      }
      const failure = failWrite ? failWrite(key, value) : null;
      if (failure) {
        op.reject(failure.message, failure.code || 'InvalidArgument');
        return op;
      }
      store.set(key, value);
      op.resolve(undefined);
      return op;
    },
    removeValue(key) {
      const op = new FakeOperation();
      if (log) log.push({ op: 'remove', key });
      store.delete(key);
      op.resolve(undefined);
      return op;
    },
  };
}

function makeCtx(store, options = {}) {
  return { id: 'webdav-music', io: makeWallIo(store, options) };
}

let moduleIndex = 0;
/** A fresh module instance is a fresh process: the in-module generation counter
 *  and nonce both start over, which is exactly the restart case. */
async function loadScan() {
  moduleIndex += 1;
  return await import(`../plugins/webdav-music/src/scan.ts?case=${moduleIndex}`);
}

function libraryFor(id = 'lib-abcdefg-1') {
  return {
    id,
    name: '测试库',
    serverUrl: 'http://webdav.local',
    username: 'user',
    password: 'pass',
    rootPath: '/',
    flatView: false,
  };
}

/** ~130 UTF-8 bytes per hint entry, most of it a long CJK path. */
async function makeSongs(count, libraryId) {
  const songs = [];
  for (let index = 0; index < count; index += 1) {
    const path = `/音乐库/专辑 ${String(index % 500).padStart(4, '0')}/曲目 ${String(
      index,
    ).padStart(6, '0')} - 未知歌手.flac`;
    songs.push(
      songFromEntry({
        libraryId,
        path,
        name: path.slice(path.lastIndexOf('/') + 1),
        size: 32_000_000 + index,
        remoteVersion:
          `size=${32_000_000 + index}|mtime=Wed, 11 Nov 2026 10:00:00 GMT|` +
          `etag="7a2b${String(index).padStart(12, '0')}"`,
      }),
    );
  }
  return songs;
}

function inlineMeta(scan, library, songs, chunks) {
  return {
    version: scan.FLAT_CACHE_VERSION,
    count: songs.length,
    chunks,
    serverUrl: library.serverUrl,
    rootPath: '/',
    truncated: false,
    chunkPrefix: '',
    remoteVersions: Object.fromEntries(songs.map((song) => [song.path, song.remoteVersion])),
  };
}

function valueBytes(value) {
  return Buffer.byteLength(JSON.stringify({ value }), 'utf8');
}

/** Every stored key must sit inside both host walls. */
function assertInsideHostWalls(store) {
  let widest = 0;
  let longestKey = 0;
  for (const [key, value] of store) {
    longestKey = Math.max(longestKey, key.length);
    const bytes = valueBytes(value);
    assert.ok(bytes <= VALUE_MAX, `key ${key} stores ${bytes} bytes`);
    assert.ok(JSON.stringify({ value }).length <= VALUE_MAX, `key ${key} exceeds by length`);
    assert.ok(key.length >= 1 && key.length <= KEY_MAX, `key ${key} length ${key.length}`);
    widest = Math.max(widest, bytes);
  }
  return { widest, longestKey };
}

function songKeysOf(libraryId, meta) {
  const prefix = meta.chunkPrefix || `flat:${libraryId}:`;
  return Array.from({ length: meta.chunks }, (_, index) => `${prefix}${index}`);
}

test('meta 不再承载 remoteVersions：长路径曲库分块落盘且每个键都在宿主墙内', async () => {
  const scan = await loadScan();
  const library = libraryFor();
  const songs = await makeSongs(9000, library.id);
  const store = new Map();
  store.set('settings', { libraries: [library] });
  const ctx = makeCtx(store);
  const { awaitOperation } = await import('echo:plugin-sdk');

  const inline = Object.fromEntries(songs.map((song) => [song.path, song.remoteVersion]));
  assert.ok(
    valueBytes(inline) > VALUE_MAX,
    `premise: ${valueBytes(inline)} bytes of inline hints overflow a single value`,
  );

  // Premise, stated against the old layout so the case cannot go blind: the meta
  // value used to carry that whole map, and the host refused the commit — every
  // scan past the cap silently stopped persisting.
  const legacyMeta = inlineMeta(scan, library, songs, Math.ceil(songs.length / CHUNK_SIZE));
  assert.ok(
    valueBytes(legacyMeta) > VALUE_MAX,
    `premise: legacy meta stores ${valueBytes(legacyMeta)} bytes`,
  );
  await assert.rejects(
    (async () => {
      await awaitOperation(ctx.io.writeValue(scan.flatMetaKey(library.id), legacyMeta));
    })(),
    /1 MiB/,
    'premise: an unchunked remoteVersion map must be refused by the host',
  );

  await scan.writeFlatCache(ctx, library, songs, false);

  const meta = store.get(scan.flatMetaKey(library.id));
  assert.ok(meta, 'meta committed');
  assert.equal(Object.keys(meta.remoteVersions).length, 0, 'hints no longer inline');
  assert.ok(meta.rvChunks >= 2, `hints split into ${meta.rvChunks} chunks`);
  assert.ok(meta.rvChunks <= 16, `${meta.rvChunks} chunks is too fine for per-call SQLite`);
  assert.equal(meta.rvPrefix, `flat:${library.id}:rv`);
  // Migration position: chunk 0 keeps the base key, like local-music coverMap.
  for (let chunk = 0; chunk < meta.rvChunks; chunk += 1) {
    const key = chunk === 0 ? meta.rvPrefix : `${meta.rvPrefix}:${chunk}`;
    assert.equal(store.has(key), true, `${key} written`);
  }
  const { widest, longestKey } = assertInsideHostWalls(store);
  assert.ok(widest < 448 * 1024, `widest value ${widest} bytes leaves headroom under the wall`);
  assert.ok(longestKey < 128, `longest key ${longestKey} characters`);

  const readBack = await scan.readFlatCache(ctx, library);
  assert.ok(readBack, 'cache readable');
  assert.equal(readBack.songs.length, songs.length);
  assert.deepEqual(readBack.songs, songs, 'round trip is byte-for-byte equal');
  assert.equal(readBack.truncated, false);
});

test('老格式 meta（remoteVersions 内嵌）读回仍判为已缓存，重扫后就地迁移', async () => {
  const scan = await loadScan();
  const library = libraryFor('lib-oldstyle-1');
  const songs = await makeSongs(5, library.id);
  songs.forEach((song, index) => {
    song.title = `老曲 ${index}`;
  });
  const store = new Map();
  const ctx = makeCtx(store);
  const { awaitOperation } = await import('echo:plugin-sdk');

  // Seed exactly what the previous release persisted: in-place chunk keys plus
  // the whole hint map inside the meta value.
  const chunks = scan.chunkSongs(songs);
  for (let index = 0; index < chunks.length; index += 1) {
    await awaitOperation(ctx.io.writeValue(`flat:${library.id}:${index}`, chunks[index]));
  }
  await awaitOperation(
    ctx.io.writeValue(
      scan.flatMetaKey(library.id),
      inlineMeta(scan, library, songs, chunks.length),
    ),
  );

  const cached = await scan.readFlatCache(ctx, library);
  assert.ok(cached, 'legacy cache still counts as cached');
  assert.deepEqual(cached.songs, songs, 'legacy hints survive the read');
  for (const song of cached.songs) {
    assert.ok(song.remoteVersion, `${song.path} keeps its version hint`);
  }
  assert.equal(store.has(`flat:${library.id}:rv`), false, 'a read must not mint keys');

  await scan.writeFlatCache(ctx, library, songs, false);
  const meta = store.get(scan.flatMetaKey(library.id));
  assert.notEqual(meta.chunkPrefix, '', 'migrated to a generation namespace');
  assert.equal(meta.rvChunks, 1);
  assert.equal(Object.keys(meta.remoteVersions).length, 0);
  assert.equal(store.has(`flat:${library.id}:0`), false, 'legacy chunk swept');
  assert.equal(store.has(`flat:${library.id}:rv`), true, 'hints now chunked');

  const migrated = await scan.readFlatCache(ctx, library);
  assert.deepEqual(migrated.songs, songs, 'migration neither loses nor stale-izes');
  const keys = [...store.keys()];
  assert.ok(
    keys.every((key) => !/^flat:[^:]+:\d+$/.test(key)),
    `no in-place chunk keys left: ${keys.join(', ')}`,
  );
  assertInsideHostWalls(store);
});

test('重启后写代不再撞车：上一代 meta 引用的块不被覆写、不被删除', async () => {
  const first = await loadScan();
  const library = libraryFor('lib-restart-1');
  const store = new Map();
  const attempts = [];
  const ctx = makeCtx(store, { log: attempts });

  const original = await makeSongs(3, library.id);
  original.forEach((song, index) => {
    song.title = `Original ${index}`;
  });
  await first.writeFlatCache(ctx, library, original, false);
  const metaA = store.get(first.flatMetaKey(library.id));
  const liveKeys = songKeysOf(library.id, metaA);
  assert.equal(liveKeys.length, 1);
  const liveSnapshot = new Map(liveKeys.map((key) => [key, JSON.stringify(store.get(key))]));
  const keysAfterA = new Set(store.keys());

  // Fresh module instance: the in-module generation state restarts, which is what
  // used to hand the new run the previous run's chunk keys.
  const second = await loadScan();
  assert.notEqual(second, first, 'separate module instance = separate process');

  const replacement = await makeSongs(3, library.id);
  replacement.forEach((song, index) => {
    song.title = `Replacement ${index}`;
  });
  const attemptsBefore = attempts.length;
  ctx.io = makeWallIo(store, {
    log: attempts,
    failWrite: (key) =>
      key === second.flatMetaKey(library.id) ? { message: 'injected meta failure' } : null,
  });
  await assert.rejects(
    (async () => {
      await second.writeFlatCache(ctx, library, replacement, false);
    })(),
    /injected meta failure/,
  );

  const written = attempts
    .slice(attemptsBefore)
    .filter((entry) => entry.op === 'write')
    .map((entry) => entry.key);
  for (const key of liveKeys) {
    assert.equal(written.includes(key), false, `new generation overwrote a live chunk key ${key}`);
  }
  for (const [key, snapshot] of liveSnapshot) {
    assert.equal(JSON.stringify(store.get(key)), snapshot, `${key} changed mid-flight`);
  }
  assert.deepEqual(
    [...store.keys()].filter((key) => !keysAfterA.has(key)).sort(),
    [],
    'the failed generation left no new row behind',
  );
  // The shared hint namespace is deliberately kept: deleting a chunk the live
  // meta still references would read back as an uncached library.
  assert.equal(store.has(`flat:${library.id}:rv`), true, 'referenced hint chunk kept');

  const after = await second.readFlatCache(ctx, library);
  assert.ok(after, 'previous generation still reads back as cached');
  assert.deepEqual(
    after.songs.map((song) => song.title),
    original.map((song) => song.title),
    'a failed generation did not replace the served list',
  );
  for (const song of after.songs) assert.ok(song.remoteVersion, 'hints still resolve');

  // A successful write from the restarted process commits cleanly on top of it.
  ctx.io = makeWallIo(store, { log: attempts });
  await second.writeFlatCache(ctx, library, replacement, false);
  const afterOk = await second.readFlatCache(ctx, library);
  assert.deepEqual(
    afterOk.songs.map((song) => song.title),
    replacement.map((song) => song.title),
  );
  for (const song of afterOk.songs) assert.ok(song.remoteVersion, 'hints read back');
  for (const key of liveKeys) assert.equal(store.has(key), false, `${key} swept after commit`);
  const metaB = store.get(second.flatMetaKey(library.id));
  assert.notEqual(
    metaB.chunkPrefix,
    metaA.chunkPrefix,
    'generation namespace differs across restart',
  );
  assertInsideHostWalls(store);
});

test('新代块数少于旧代时高位旧块确实被清（song 块与 hint 块）', async () => {
  const scan = await loadScan();
  const library = libraryFor('lib-shrink-1');
  const store = new Map();
  const ctx = makeCtx(store);
  const { awaitOperation } = await import('echo:plugin-sdk');

  // Previous generation: 4 song chunks under its own namespace, plus a hint tail
  // taller than this library's data would produce on its own.
  const many = await makeSongs(1600, library.id);
  await scan.writeFlatCache(ctx, library, many, false);
  const wide = store.get(scan.flatMetaKey(library.id));
  assert.equal(wide.chunks, 4);
  const wideSongKeys = songKeysOf(library.id, wide);
  for (let index = wide.rvChunks; index < 5; index += 1) {
    await awaitOperation(
      ctx.io.writeValue(`flat:${library.id}:rv:${index}`, { '/x.mp3': 'size=1' }),
    );
  }
  wide.rvChunks = 5;
  await awaitOperation(ctx.io.writeValue(scan.flatMetaKey(library.id), wide));

  const few = (await makeSongs(1, library.id)).slice(0, 1);
  await scan.writeFlatCache(ctx, library, few, false);

  const meta = store.get(scan.flatMetaKey(library.id));
  assert.equal(meta.chunks, 1);
  assert.equal(meta.rvChunks, 1);
  for (const key of wideSongKeys) {
    assert.equal(store.has(key), false, `old song chunk ${key} swept`);
  }
  for (let index = 1; index < 5; index += 1) {
    assert.equal(store.has(`flat:${library.id}:rv:${index}`), false, `old hint ${index} swept`);
  }
  assert.equal(store.has(`flat:${library.id}:rv`), true, 'live hint chunk kept');

  // Nothing unreachable remains: every flat key is referenced by the meta.
  const reachable = new Set([scan.flatMetaKey(library.id), ...songKeysOf(library.id, meta)]);
  for (let index = 0; index < meta.rvChunks; index += 1) {
    reachable.add(index === 0 ? meta.rvPrefix : `${meta.rvPrefix}:${index}`);
  }
  const unreachable = [...store.keys()].filter(
    (key) => key.startsWith('flat:') && !reachable.has(key),
  );
  assert.deepEqual(unreachable, [], 'SQLite holds no unreachable flat rows');

  const readBack = await scan.readFlatCache(ctx, library);
  assert.deepEqual(readBack.songs, few, 'shrunk cache still reads back');
  assertInsideHostWalls(store);
});

test('writeValue 返回 Busy：缓存不半提交、旧代仍可用、调用方可吞掉异常', async () => {
  const scan = await loadScan();
  const library = libraryFor('lib-busy-1');
  const store = new Map();
  const ctx = makeCtx(store);

  const first = await makeSongs(2, library.id);
  await scan.writeFlatCache(ctx, library, first, false);
  const keysBefore = new Set(store.keys());
  const metaBefore = JSON.stringify(store.get(scan.flatMetaKey(library.id)));

  // The host answers every storage command with Busy while it snapshots a backup
  // (EchoPluginIo.cpp:116-117); here it lands on the commit point.
  ctx.io = makeWallIo(store, {
    failWrite: (key) =>
      key === scan.flatMetaKey(library.id)
        ? { code: 'Busy', message: 'Plugin storage is taking a backup snapshot' }
        : null,
  });
  const second = await makeSongs(400, library.id);
  await assert.rejects(
    (async () => {
      await scan.writeFlatCache(ctx, library, second, false);
    })(),
    /backup snapshot/,
  );
  assert.deepEqual(
    [...store.keys()].filter((key) => !keysBefore.has(key)).sort(),
    [],
    'a Busy commit leaves no half-committed chunk or hint row',
  );
  assert.equal(JSON.stringify(store.get(scan.flatMetaKey(library.id))), metaBefore, 'meta intact');
  const stale = await scan.readFlatCache(ctx, library);
  assert.ok(stale, 'previous generation still cached after a Busy commit');
  assert.deepEqual(
    stale.songs.map((song) => song.id),
    first.map((song) => song.id),
  );

  // entry.ts wraps the write in try/catch ("A failed cache write must not fail
  // the scan itself"): the rejection has to stay containable like that.
  let cacheError = null;
  try {
    await scan.writeFlatCache(ctx, library, second, false);
  } catch (error) {
    cacheError = error;
  }
  assert.match(String(cacheError && cacheError.message), /backup snapshot/);
  assert.equal(cacheError.code, 'Busy', 'the caller can tell a Busy from a real failure');

  // Busy in the middle of the chunk phase with nothing to fall back on: the whole
  // attempt rolls back instead of leaving orphan rows.
  const coldStore = new Map();
  const coldCtx = makeCtx(coldStore);
  coldCtx.io = makeWallIo(coldStore, {
    failWrite: (key) =>
      /:2$/.test(key)
        ? { code: 'Busy', message: 'Plugin storage is taking a backup snapshot' }
        : null,
  });
  await assert.rejects(
    (async () => {
      await scan.writeFlatCache(coldCtx, library, await makeSongs(1600, library.id), false);
    })(),
    /backup snapshot/,
  );
  assert.deepEqual([...coldStore.keys()], [], 'mid-flight Busy rolls every key back');

  // An abort (the shouldAbort path used for cache clear / replacement scans)
  // behaves the same: nothing the live meta references is removed.
  const abortStore = new Map();
  const abortCtx = makeCtx(abortStore);
  await scan.writeFlatCache(abortCtx, library, first, false);
  const liveKeys = new Set(abortStore.keys());
  let polls = 0;
  await scan.writeFlatCache(abortCtx, library, await makeSongs(1600, library.id), false, () => {
    polls += 1;
    return polls > 3;
  });
  const survivor = await scan.readFlatCache(abortCtx, library);
  assert.ok(survivor, 'aborted write left a readable cache');
  assert.deepEqual(
    survivor.songs.map((song) => song.id),
    first.map((song) => song.id),
  );
  for (const key of liveKeys) assert.equal(abortStore.has(key), true, `${key} kept`);
  assert.deepEqual(
    [...abortStore.keys()].filter((key) => !liveKeys.has(key)),
    [],
    'aborted generation left no extra row',
  );
  assertInsideHostWalls(abortStore);
});

test('清除缓存连 hint 块一起扫掉，读到缺失即止', async () => {
  const scan = await loadScan();
  const library = libraryFor('lib-clear-1');
  const store = new Map();
  const ctx = makeCtx(store);
  const { awaitOperation } = await import('echo:plugin-sdk');

  await scan.writeFlatCache(ctx, library, await makeSongs(9000, library.id), false);
  const meta = store.get(scan.flatMetaKey(library.id));
  assert.ok(meta.rvChunks >= 2);
  // A stale tail right behind the meta's count must go too: the io service has no
  // key listing, so clear keeps probing past rvChunks until a key is absent (an
  // index with a hole before it is unfindable, same limit as local-music's
  // clearCoverStore).
  await awaitOperation(ctx.io.writeValue(`flat:${library.id}:rv:${meta.rvChunks}`, { a: 'b' }));
  await awaitOperation(ctx.io.writeValue(`flat:${library.id}:rv:${meta.rvChunks + 1}`, { c: 'd' }));
  await scan.clearFlatCache(ctx, library.id);
  assert.deepEqual(
    [...store.keys()].filter((key) => key.startsWith('flat:')),
    [],
    'clear removes meta, song chunks and every hint chunk',
  );

  // A missing hint chunk stops the read instead of failing the whole cache.
  const partialStore = new Map();
  const partialCtx = makeCtx(partialStore);
  await scan.writeFlatCache(partialCtx, library, await makeSongs(5, library.id), false);
  const single = await loadScan();
  const songs = await makeSongs(9000, library.id);
  await single.writeFlatCache(partialCtx, library, songs, false);
  const multiMeta = partialStore.get(single.flatMetaKey(library.id));
  assert.ok(multiMeta.rvChunks >= 2, 'multi-chunk fixture');
  partialStore.delete(`flat:${library.id}:rv:1`);
  const partial = await single.readFlatCache(partialCtx, library);
  assert.ok(partial, 'a missing hint tail does not discard the list');
  assert.equal(partial.songs.length, songs.length, 'the cached list survives');
  const hinted = partial.songs.filter((song) => song.remoteVersion).length;
  assert.ok(hinted > 0 && hinted < songs.length, `partial hints: ${hinted}`);
});
