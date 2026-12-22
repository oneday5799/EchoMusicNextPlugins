// Store-side host-wall tests for webdav-music (fixes G-1..G-7 of the audit):
// chunked id indexes, batched playlist writes, the folder-play abort channel,
// byte-bounded enrich caches, best-effort cache clears and sidecar mojibake
// rejection. The fakes below encode the measured host limits:
//   * io keys must be 1..512 chars; writeValue rejects when the serialized
//     {"value":…} envelope exceeds 1 MiB; removeValue reports success for
//     absent keys (no key listing exists).
//   * playlist replace/append rejects (whole batch) above 10000 tracks or a
//     4 MiB JSON payload; Busy can be injected on io.
// Run through the repo test script, which registers the echo:plugin-sdk hook.
import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

// Same double-safety as the other webdav suites: the hook must be in place
// before the plugin modules resolve 'echo:plugin-sdk'.
register('./helpers/echo-sdk-hooks.mjs', import.meta.url);

import {
  ID_INDEX_CHUNK_SIZE,
  createIdIndexIo,
  decodeSidecar,
  idIndexKey,
  readIdIndex,
  removeIdIndex,
  writeIdIndex,
} from '../plugins/webdav-music/src/lyric.ts';
import { createEnricher } from '../plugins/webdav-music/src/enrich.ts';

const KV_MAX_KEY = 512;
const KV_MAX_VALUE_BYTES = 1024 * 1024; // host rejects > 1024*1024 serialized {"value":…}
const PLAYLIST_MAX_TRACKS = 10000;
const PLAYLIST_MAX_JSON_BYTES = 4 * 1024 * 1024;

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

  settle(state, result, message) {
    if (this.state >= 2) return;
    this.state = state;
    if (state === 2) this.result = result;
    if (message) this.errorMessage = message;
    for (const listener of [...this.listeners]) listener();
    this.listeners.length = 0;
  }

  resolve(result) {
    this.settle(2, result);
  }

  reject(message) {
    this.settle(3, undefined, message);
  }

  cancel() {
    if (this.state >= 2) return;
    this.cancelRequested = true;
    this.settle(4, undefined, 'Operation canceled');
  }
}

function waitFor(predicate, timeoutMs = 3000, stepMs = 5) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      let ok = false;
      try {
        ok = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (ok) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('waitFor timeout'));
        return;
      }
      setTimeout(check, stepMs);
    };
    check();
  });
}

let entryPromise = null;
function loadEntry() {
  if (!entryPromise) entryPromise = import('../plugins/webdav-music/src/entry.ts');
  return entryPromise;
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

// ID3v2.3 tag with a TIT2 (UTF-16) and an APIC frame of the given size —
// same shape the other webdav suites feed the tag parser.
function id3WithCover(title, coverBytes) {
  const textPayload = new Uint8Array(3 + title.length * 2);
  textPayload[0] = 1;
  textPayload[1] = 0xff;
  textPayload[2] = 0xfe;
  for (let i = 0; i < title.length; i++) {
    textPayload[3 + i * 2] = title.charCodeAt(i) & 0xff;
    textPayload[4 + i * 2] = title.charCodeAt(i) >> 8;
  }
  const mime = [...'image/jpeg'].map((ch) => ch.charCodeAt(0));
  const apicPayload = new Uint8Array(1 + mime.length + 1 + 1 + 1 + coverBytes.length);
  let at = 0;
  apicPayload[at++] = 0; // latin-1
  for (const byte of mime) apicPayload[at++] = byte;
  apicPayload[at++] = 0; // mime terminator
  apicPayload[at++] = 3; // front cover
  apicPayload[at++] = 0; // empty description terminator
  apicPayload.set(coverBytes, at);

  const frame = (id, payload) => {
    const bytes = new Uint8Array(10 + payload.length);
    for (let i = 0; i < 4; i++) bytes[i] = id.charCodeAt(i);
    bytes[4] = (payload.length >>> 24) & 0xff;
    bytes[5] = (payload.length >>> 16) & 0xff;
    bytes[6] = (payload.length >>> 8) & 0xff;
    bytes[7] = payload.length & 0xff;
    bytes.set(payload, 10);
    return bytes;
  };
  const tit2 = frame('TIT2', textPayload);
  const apic = frame('APIC', apicPayload);
  const total = tit2.length + apic.length;
  const tag = new Uint8Array(10 + total);
  tag.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00], 0);
  tag[6] = (total >>> 21) & 0x7f;
  tag[7] = (total >>> 14) & 0x7f;
  tag[8] = (total >>> 7) & 0x7f;
  tag[9] = total & 0x7f;
  tag.set(tit2, 10);
  tag.set(apic, 10 + tit2.length);
  return tag;
}

async function setup(options = {}) {
  const {
    settingsValue = {
      libraries: [
        {
          id: 'lib1',
          name: '测试库',
          serverUrl: 'http://webdav.local',
          username: 'user',
          password: 'pass',
          rootPath: '/',
          flatView: false,
        },
      ],
      activeLibraryId: 'lib1',
      coverLyricSource: 'embedded',
    },
    queueMode = 'context',
    propfind = () =>
      `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`,
    get = null,
    kugou = null,
  } = options;

  const entry = await loadEntry();
  const commands = new Map();
  const store = new Map();
  const published = [];
  const netCalls = [];
  const pendingOps = [];
  const kugouCalls = [];
  const replaces = [];
  const appends = [];
  const rejections = [];
  const toasts = [];
  const resolvers = { audio: null, lyrics: null };

  // Injected storage refusal: (key, kind) => error code | null. Models the
  // host Busy state during backup snapshots.
  let rejectKeys = null;
  function ioFailure(key, kind) {
    if (typeof key !== 'string' || key.length < 1 || key.length > KV_MAX_KEY) {
      return 'InvalidArgument:key';
    }
    if (rejectKeys) return rejectKeys(key, kind);
    return null;
  }

  let snapshot = [];

  const ctx = {
    io: {
      readValue(key) {
        const op = new FakeOperation();
        const fail = ioFailure(key, 'read');
        if (fail) {
          op.errorCode = fail;
          op.reject(fail);
          return op;
        }
        op.resolve(store.has(key) ? store.get(key) : undefined);
        return op;
      },
      writeValue(key, value) {
        const op = new FakeOperation();
        const fail = ioFailure(key, 'write');
        if (fail) {
          op.errorCode = fail;
          op.reject(fail);
          return op;
        }
        // Measured host rule: the serialized {"value":…} envelope must not
        // exceed 1 MiB, otherwise the write is rejected outright.
        if (JSON.stringify({ value }).length > KV_MAX_VALUE_BYTES) {
          op.errorCode = 'InvalidArgument';
          op.reject('value too large');
          return op;
        }
        store.set(key, value);
        op.resolve(undefined);
        return op;
      },
      removeValue(key) {
        const op = new FakeOperation();
        const fail = ioFailure(key, 'remove');
        if (fail) {
          op.errorCode = fail;
          op.reject(fail);
          return op;
        }
        // removeValue succeeds even for absent keys (EchoPluginIo); the store
        // offers no way to list keys, so stale blocks must be probed by read.
        store.delete(key);
        op.resolve(undefined);
        return op;
      },
    },
    net: {
      request(request) {
        const op = new FakeOperation();
        netCalls.push(request);
        const path = decodeURIComponent(request.url.replace(/^https?:\/\/[^/]+/, ''));
        if (request.method === 'PROPFIND') {
          const value = propfind(path);
          if (value === null) {
            pendingOps.push({ path, op });
            return op; // stay in flight
          }
          op.resolve({ status: 207, data: value });
          return op;
        }
        if (request.method === 'GET') {
          if (get) {
            const response = get(path, request);
            if (response && typeof response === 'object' && response.rejectCode) {
              op.errorCode = response.rejectCode;
              op.reject(response.rejectMessage || response.rejectCode);
              return op;
            }
            if (response) {
              op.resolve(response);
              return op;
            }
          }
          op.resolve({ status: 404, data: new ArrayBuffer(0) });
          return op;
        }
        op.reject(`Unexpected request ${request.method} ${request.url}`);
        return op;
      },
    },
    setTimer(id, intervalMs, repeat, callback) {
      const handle = setTimeout(callback, Math.max(0, intervalMs));
      return {
        dispose() {
          clearTimeout(handle);
        },
      };
    },
    ui: {
      setState(values) {
        published.push(values);
      },
      registerPage() {
        return { dispose() {} };
      },
      registerSettings() {
        return { dispose() {} };
      },
      registerSidebarItem() {
        return { dispose() {} };
      },
      showDialog() {
        return null;
      },
    },
    player: {
      audioSource: {
        registerResolver(id, definition) {
          resolvers.audio = definition;
          return { dispose() {} };
        },
      },
      toggle() {},
    },
    lyrics: {
      registerResolver(id, definition) {
        resolvers.lyrics = definition;
        return { dispose() {} };
      },
    },
    tasks: {
      registerTask(id, definition) {
        const task = {
          definition,
          updates: [],
          finished: null,
          start() {
            this.started = true;
          },
          update(values) {
            this.updates.push(values);
          },
          finish(status, values) {
            this.finished = { status, values };
          },
        };
        return task;
      },
    },
    playlist: {
      get snapshot() {
        return snapshot;
      },
      replace(key, title, tracks, index) {
        const op = new FakeOperation();
        const bytes = utf8Bytes(JSON.stringify(tracks));
        if (tracks.length > PLAYLIST_MAX_TRACKS || bytes > PLAYLIST_MAX_JSON_BYTES) {
          // The host rejects the whole batch: nothing lands in the queue.
          rejections.push({ kind: 'replace', count: tracks.length, bytes });
          op.errorCode = 'InvalidArgument';
          op.reject('playlist batch rejected');
          return op;
        }
        replaces.push({ key, title, tracks, index, bytes });
        snapshot = [{ key, title, active: true }];
        op.resolve(undefined);
        return op;
      },
      append(key, tracks, placement) {
        const op = new FakeOperation();
        const bytes = utf8Bytes(JSON.stringify(tracks));
        if (tracks.length > PLAYLIST_MAX_TRACKS || bytes > PLAYLIST_MAX_JSON_BYTES) {
          rejections.push({ kind: 'append', count: tracks.length, bytes });
          op.errorCode = 'InvalidArgument';
          op.reject('playlist batch rejected');
          return op;
        }
        appends.push({ key, tracks, placement, bytes });
        op.resolve(undefined);
        return op;
      },
    },
    settings: {
      read(domain) {
        const op = new FakeOperation();
        op.resolve(domain === 'playback' ? { queueMode } : {});
        return op;
      },
    },
    toast: {
      success(message) {
        toasts.push(['success', message]);
      },
      info(message) {
        toasts.push(['info', message]);
      },
      warning(message) {
        toasts.push(['warning', message]);
      },
      danger(message) {
        toasts.push(['danger', message]);
      },
    },
    kugou: {
      request(kind, args) {
        const op = new FakeOperation();
        kugouCalls.push({ kind, args });
        if (kugou) {
          const value = kugou(kind, args);
          if (value === null) return op;
          op.resolve(value);
        } else {
          op.resolve(null);
        }
        return op;
      },
    },
    registerCommand(id, handler) {
      commands.set(id, handler);
    },
  };

  store.set('settings', settingsValue);
  await entry.activate(ctx);
  return {
    entry,
    ctx,
    commands,
    store,
    published,
    netCalls,
    pendingOps,
    kugouCalls,
    replaces,
    appends,
    rejections,
    toasts,
    resolvers,
    setRejectKeys(next) {
      rejectKeys = next;
    },
    deactivate: entry.deactivate,
  };
}

function captureWarns() {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => {
    lines.push(args.map((item) => String(item)).join(' '));
  };
  return {
    lines,
    restore() {
      console.warn = original;
    },
  };
}

function legacyIds(count) {
  // 39-char song ids exactly like makeSongId produces ('webdav-' + md5hex).
  const ids = [];
  for (let i = 0; i < count; i += 1) ids.push(`webdav-${i.toString(16).padStart(32, '0')}`);
  return ids;
}

function pathList(count) {
  const paths = [];
  for (let i = 0; i < count; i += 1) paths.push(`/songs/t${String(i).padStart(5, '0')}.mp3`);
  return paths;
}

// ── G-1: chunked id indexes ────────────────────────────────────────────────

test('G-1 id 索引分块：块0=原键、按块写到缺失即止、相邻旧尾块被清除', async () => {
  const backing = new Map();
  const io = {
    read: async (key) => backing.get(key),
    write: async (key, value) => {
      backing.set(key, value);
    },
    remove: async (key) => {
      backing.delete(key);
    },
  };
  assert.equal(idIndexKey('lyrIndex', 0), 'lyrIndex');
  assert.equal(idIndexKey('lyrIndex', 3), 'lyrIndex:3');
  assert.ok(
    ID_INDEX_CHUNK_SIZE <= 24965,
    'chunk size must stay under the 1 MiB single-value bound',
  );

  const ids = legacyIds(ID_INDEX_CHUNK_SIZE * 2 + 5);
  // Legacy shape: the whole array under the original key, plus an adjacent
  // stale tail block from an earlier larger index.
  backing.set(idIndexKey('enrichIndex', 0), ids.slice(0, ID_INDEX_CHUNK_SIZE));
  backing.set(idIndexKey('enrichIndex', 3), ['stale-id']);
  await writeIdIndex(io, 'enrichIndex', ids);
  assert.equal(backing.get('enrichIndex').length, ID_INDEX_CHUNK_SIZE);
  assert.equal(backing.get('enrichIndex:1').length, ID_INDEX_CHUNK_SIZE);
  assert.equal(backing.get('enrichIndex:2').length, 5);
  assert.equal(backing.has('enrichIndex:3'), false, 'adjacent stale block must be purged');

  assert.deepEqual(await readIdIndex(io, 'enrichIndex'), ids);
  await removeIdIndex(io, 'enrichIndex');
  for (const key of ['enrichIndex', 'enrichIndex:1', 'enrichIndex:2']) {
    assert.equal(backing.has(key), false);
  }

  // Legacy single-key indexes stay readable and complete.
  const legacy = new Map([['lyrIndex', ['a', 'b']]]);
  const legacyIo = {
    read: async (key) => legacy.get(key),
    write: async (key, value) => legacy.set(key, value),
    remove: async (key) => legacy.delete(key),
  };
  assert.deepEqual(await readIdIndex(legacyIo, 'lyrIndex'), ['a', 'b']);
});

test('G-1 迁移：24965 条遗留单键索引继续写入不再被 1 MiB 拒绝（分块落盘）', async () => {
  const env = await setup();
  const warns = captureWarns();
  try {
    const ids = legacyIds(24965);
    // Pin the arithmetic premise the chunking is derived from: the legacy
    // shape is right at the ceiling, and one more id crosses it.
    assert.equal(ids[0].length, 39);
    assert.ok(JSON.stringify({ value: ids }).length <= KV_MAX_VALUE_BYTES);
    assert.ok(JSON.stringify({ value: [...ids, ids[0]] }).length > KV_MAX_VALUE_BYTES);
    env.store.set('enrichIndex', ids);

    const newId = `webdav-${'f'.repeat(32)}`;
    env.entry.queuePersistEnrichment(
      env.ctx,
      newId,
      { title: '新歌', artist: '', album: '', cover: '', durationMs: 0 },
      'embedded',
      'lib1',
      '/songs/new.mp3',
    );
    await waitFor(() => env.store.has('enrichIndex:2'));
    assert.ok(env.store.has(`enrich:${newId}`), 'record itself must land');
    assert.equal(env.store.get('enrichIndex').length, ID_INDEX_CHUNK_SIZE);
    assert.equal(env.store.get('enrichIndex:1').length, ID_INDEX_CHUNK_SIZE);
    assert.equal(env.store.get('enrichIndex:2').length, 4966);
    const back = await readIdIndex(createIdIndexIo(env.ctx), 'enrichIndex');
    assert.equal(back.length, 24966);
    assert.equal(back[24965], newId);
    assert.deepEqual(warns.lines, [], 'successful chunked write must not warn');
  } finally {
    warns.restore();
    await env.deactivate();
  }
});

test('G-1 索引写入被拒不再静默：Busy 时记录仍落盘且发出 warn 日志', async () => {
  const env = await setup();
  const warns = captureWarns();
  try {
    const newId = `webdav-${'e'.repeat(32)}`;
    env.setRejectKeys((key) =>
      key === 'enrichIndex' || key.startsWith('enrichIndex:') ? 'Busy' : null,
    );
    env.entry.queuePersistEnrichment(
      env.ctx,
      newId,
      { title: ' Busy 场景', artist: '', album: '', cover: '', durationMs: 0 },
      'embedded',
      'lib1',
      '/songs/busy.mp3',
    );
    await waitFor(() => warns.lines.length > 0);
    assert.ok(warns.lines.some((line) => line.includes('webdav-music')));
    assert.ok(warns.lines.some((line) => line.includes('富化记录持久化')));
    assert.ok(env.store.has(`enrich:${newId}`), 'record write succeeded before the index step');
  } finally {
    warns.restore();
    await env.deactivate();
  }
});

// ── G-4: batched playlist writes ───────────────────────────────────────────

test('G-4 播放 10500 首：首批 replace 恰含起播位置且 ≤10000，其余 append，无整批拒绝', async () => {
  const env = await setup();
  try {
    const result = await env.commands.get('play')({
      libraryId: 'lib1',
      paths: pathList(10500),
      index: 3,
      mode: 'now',
    });
    assert.equal(result.ok, true);
    assert.equal(result.count, 10500);
    assert.equal(result.index, 3);
    assert.deepEqual(env.rejections, [], 'no batch may cross a host wall');
    assert.equal(env.replaces.length, 1);
    assert.equal(env.replaces[0].tracks.length, 10000);
    assert.equal(env.replaces[0].index, 3);
    assert.equal(env.appends.length, 1);
    assert.equal(env.appends[0].tracks.length, 500);
    assert.equal(env.appends[0].placement, 'last');

    // The ordinary (fits-one-batch) case must stay byte-identical: one
    // replace, no appends.
    const small = await env.commands.get('play')({
      libraryId: 'lib1',
      paths: pathList(2),
      index: 1,
      mode: 'now',
    });
    assert.equal(small.index, 1);
    assert.equal(env.replaces.length, 2);
    assert.equal(env.replaces[1].tracks.length, 2);
    assert.equal(env.appends.length, 1, 'single-batch plays must not grow appends');
  } finally {
    await env.deactivate();
  }
});

test('G-4 深起播位置（≥10000）降级为首批末位，队列仍完整', async () => {
  const env = await setup();
  try {
    const result = await env.commands.get('play')({
      libraryId: 'lib1',
      paths: pathList(10500),
      index: 10200,
      mode: 'now',
    });
    assert.equal(result.ok, true, 'previously the whole replace was rejected');
    assert.equal(result.index, 9999);
    assert.equal(env.replaces[0].tracks.length, 10000);
    assert.equal(env.replaces[0].index, 9999);
    assert.equal(env.appends.length, 1);
    assert.deepEqual(env.rejections, []);
  } finally {
    await env.deactivate();
  }
});

test('G-4 体积预算同样成立：CJK 长路径列表在 10000 首之前分批', async (t) => {
  const env = await setup();
  try {
    const paths = [];
    for (let i = 0; i < 4000; i += 1) {
      paths.push(`/专辑/${'深情的歌'.repeat(60)}/t${i}.mp3`);
    }
    const result = await env.commands.get('play')({
      libraryId: 'lib1',
      paths,
      index: 2,
      mode: 'now',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(env.rejections, [], 'every batch must stay under both walls');
    assert.ok(env.appends.length >= 1, 'volume alone must force a split');
    const batches = [env.replaces[0], ...env.appends];
    let total = 0;
    let bytesSum = 0;
    for (const batch of batches) {
      assert.ok(batch.tracks.length <= PLAYLIST_MAX_TRACKS);
      assert.ok(batch.bytes <= PLAYLIST_MAX_JSON_BYTES);
      total += batch.tracks.length;
      bytesSum += batch.bytes;
    }
    assert.equal(total, 4000);
    t.diagnostic(`G-4 measured ${Math.round(bytesSum / 4000)} bytes per CJK track`);
    assert.equal(env.replaces[0].index, 2, 'start position stays in the first batch');
  } finally {
    await env.deactivate();
  }
});

test('G-4 追加模式=下一首：多批逆序插入保持列表顺序', async () => {
  const env = await setup();
  try {
    await env.commands.get('play')({
      libraryId: 'lib1',
      paths: pathList(2),
      index: 0,
      mode: 'now',
    });
    const result = await env.commands.get('play')({
      libraryId: 'lib1',
      paths: pathList(10500),
      mode: 'next',
    });
    assert.equal(result.ok, true);
    assert.equal(result.count, 10500);
    assert.equal(env.appends.length, 2);
    assert.equal(env.appends[0].tracks.length, 500);
    assert.equal(env.appends[0].placement, 'next');
    assert.equal(env.appends[1].tracks.length, 10000);
    assert.equal(env.appends[1].placement, 'next');
    assert.deepEqual(env.rejections, []);
  } finally {
    await env.deactivate();
  }
});

// ── G-5: folder play abort channel ─────────────────────────────────────────

test('G-5 文件夹播放收集可被 flat.abort 打断：in-flight PROPFIND 被取消且播放返回 aborted', async () => {
  const env = await setup({ propfind: () => null });
  try {
    assert.deepEqual(await env.commands.get('flat.abort')({}), { ok: false });

    const pending = env.commands.get('play')({ libraryId: 'lib1', dir: '/music', mode: 'now' });
    await waitFor(() => env.pendingOps.length >= 1);
    const abort = await env.commands.get('flat.abort')({});
    assert.deepEqual(abort, { ok: true }, 'folder plays must be abortable without a scan');
    assert.ok(
      env.pendingOps[0].op.cancelRequested,
      'the wedged PROPFIND must actually be canceled',
    );
    const played = await pending;
    assert.equal(played.error, 'aborted');

    // No stale job: the slot was released.
    assert.deepEqual(await env.commands.get('flat.abort')({}), { ok: false });
  } finally {
    await env.deactivate();
  }
});

// ── G-2: byte-bounded enrich caches ────────────────────────────────────────

test('G-2 标签/封面缓存受字节上限约束：80×256KiB 内嵌封面不再全量驻留且按插入序淘汰', async () => {
  const coverBytes = new Uint8Array(256 * 1024).fill(7);
  const tag = id3WithCover('大封面', coverBytes);
  const netCalls = [];
  const ctx = {
    net: {
      request(request) {
        const op = new FakeOperation();
        netCalls.push(request.url);
        op.resolve({ status: 206, data: tag });
        return op;
      },
    },
    setTimer(id, intervalMs, repeat, callback) {
      const handle = setTimeout(callback, Math.max(0, intervalMs));
      return {
        dispose() {
          clearTimeout(handle);
        },
      };
    },
  };
  const endpoint = {
    serverUrl: 'http://webdav.local',
    username: 'u',
    password: 'p',
    rootPath: '/',
  };
  const enricher = createEnricher(ctx, { coverLyricSource: () => 'embedded' });
  try {
    for (let i = 0; i < 80; i += 1) {
      const tags = await enricher.readTags('lib1', endpoint, `/big/t${i}.mp3`);
      assert.ok(tags, 'each 256 KiB cover tag must parse');
    }
    const stats = enricher.debugCacheStats();
    assert.ok(stats.tagsEntries < 80, `count cap alone kept 80; got ${stats.tagsEntries}`);
    assert.ok(stats.tagsEntries <= 200);
    assert.ok(
      stats.tagsBytes <= 16 * 1024 * 1024 + 400_000,
      `tags bytes ${stats.tagsBytes} must stay near the 16 MiB cap`,
    );
    // Insertion-order eviction: the oldest entry must already be gone, so a
    // re-read hits the network again.
    const before = netCalls.length;
    await enricher.readTags('lib1', endpoint, '/big/t0.mp3');
    assert.equal(netCalls.length, before + 1, 'the evicted oldest entry must re-read');

    // enrichTrack fills the cover cache with base64 data URLs; the 12 MiB
    // byte cap must bite long before 48 entries accumulate.
    for (let i = 0; i < 25; i += 1) {
      await enricher.enrichTrack(
        endpoint,
        {
          libraryId: 'lib1',
          path: `/big/t${i}.mp3`,
          title: `t${i}`,
          artist: '',
        },
        { title: '', artist: '' },
      );
    }
    const after = enricher.debugCacheStats();
    assert.ok(after.coverEntries < 25, `cover entries ${after.coverEntries} must be byte-capped`);
    assert.ok(after.coverBytes <= 12 * 1024 * 1024 + 900_000, `cover bytes ${after.coverBytes}`);
  } finally {
    enricher.dispose();
  }
});

// ── G-3: scan-time inline persistence (no full-tag residency) ──────────────

test('G-3 扫描中止：已读到的内嵌标签在收集中途即落盘，不再依赖收集后的整表循环', async () => {
  const ROOT_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/one/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/two/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;
  const DIR_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/one/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/one/a.mp3</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>1024</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/one/b.mp3</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>2048</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;
  const env = await setup({
    propfind: (path) => (path === '/' ? ROOT_XML : path === '/one' ? DIR_XML : null),
    get: (path) => ({
      status: 206,
      data: id3WithCover(`标签-${path}`, new Uint8Array(1024).fill(9)),
    }),
  });
  try {
    await env.commands.get('flat.load')({ libraryId: 'lib1', force: true });
    // The walk reaches /one (two tagged songs), then wedges on /two.
    await waitFor(() => env.store.has('enrichIndex'));
    assert.deepEqual(env.replaces, [], 'nothing played; records come from the scan itself');
    const index = env.store.get('enrichIndex');
    assert.equal(index.length, 2);
    for (const id of index) {
      const record = env.store.get(`enrich:${id}`);
      assert.ok(record, `record for ${id} must already be persisted mid-scan`);
      assert.ok(String(record.title).startsWith('标签-/one/'), `record title: ${record.title}`);
      assert.equal(record.source, 'embedded');
      assert.equal(record.libraryId, 'lib1');
    }
    const abort = await env.commands.get('flat.abort')({});
    assert.deepEqual(abort, { ok: true });
  } finally {
    await env.deactivate();
  }
});

// ── G-3b: bounded directory-cover cache ────────────────────────────────────

test('G-3 目录封面缓存有条目上限：连续浏览 70 个带封面目录后最旧的已淘汰', async () => {
  const dirXml = (dir) => `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>${dir}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>${dir}/cover.jpg</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>204800</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;
  const coverBytes = new Uint8Array(200 * 1024).fill(3);
  const env = await setup({
    propfind: (path) => dirXml(path === '/' ? '/d0' : path),
    get: (path) => (path.endsWith('cover.jpg') ? { status: 206, data: coverBytes } : null),
  });
  try {
    const coverGetCount = () =>
      env.netCalls.filter((r) => r.method === 'GET' && r.url.endsWith('cover.jpg')).length;
    for (let i = 0; i < 70; i += 1) {
      const result = await env.commands.get('browse.load')({
        libraryId: 'lib1',
        path: `/d${i}`,
      });
      assert.equal(result.error, undefined, `browse /d${i} failed`);
      assert.ok(result.cover, `browse /d${i} must surface a cover`);
    }
    assert.equal(coverGetCount(), 70);
    // Re-browse the very first directory: with the old unbounded map this was
    // a cache hit; the bounded LRU (64 entries) must have evicted it.
    await env.commands.get('browse.load')({ libraryId: 'lib1', path: '/d0' });
    assert.equal(coverGetCount(), 71, 'oldest folder cover must have been evicted');
    // A recent directory stays cached: no extra fetch.
    await env.commands.get('browse.load')({ libraryId: 'lib1', path: '/d69' });
    assert.equal(coverGetCount(), 71, 'recent folder cover must stay cached');
  } finally {
    await env.deactivate();
  }
});

// ── G-6: cache clears are best-effort and visible ──────────────────────────

test('G-6 清理缓存 Busy：设置保存仍返回 ok 并留下 warn 日志', async () => {
  const env = await setup();
  const warns = captureWarns();
  try {
    // First land a couple of persisted records so the clears have work to do.
    env.store.set('enrichIndex', ['webdav-' + '1'.repeat(32)]);
    env.store.set('lyrIndex', ['webdav-' + '1'.repeat(32)]);
    env.setRejectKeys((key) =>
      key === 'enrichIndex' || key.startsWith('enrichIndex:') || key === 'lyrIndex' ? 'Busy' : null,
    );
    const result = await env.commands.get('settings.patch')({ coverLyricSource: 'kugou' });
    assert.equal(result.ok, true, 'a rejected cache clear must not fail the settings save');
    assert.equal(env.store.get('settings').coverLyricSource, 'kugou');
    assert.ok(
      warns.lines.some((line) => line.includes('富化缓存清理未完成')),
      `warn lines: ${JSON.stringify(warns.lines)}`,
    );
    assert.ok(warns.lines.some((line) => line.includes('歌词缓存清理未完成')));
  } finally {
    warns.restore();
    await env.deactivate();
  }
});

// ── G-7: sidecar mojibake guard ────────────────────────────────────────────

test('G-7 GBK/ANSI sidecar 被弃用回退，正常 UTF-8/UTF-16 与少量损坏字符不受影响', () => {
  // Valid UTF-8 (no BOM) passes through untouched.
  const clean = '[00:01.00]测试歌词第一行\n[00:02.00]第二行';
  assert.equal(decodeSidecar(new Uint8Array(Buffer.from(clean, 'utf8'))), clean);

  // UTF-8 with BOM.
  const bom = new Uint8Array(
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(clean, 'utf8')]),
  );
  assert.equal(decodeSidecar(bom), clean);

  // UTF-16LE with BOM.
  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(clean, 'utf16le')]);
  assert.equal(decodeSidecar(new Uint8Array(utf16le)), clean);

  // GBK-encoded Chinese: every double byte sequence is invalid UTF-8, so the
  // decode lands on a dense field of replacement characters → abandoned.
  const gbkLike = [];
  for (let i = 0; i < 40; i += 1) gbkLike.push(0xd6, 0xd0, 0xb9, 0xfa);
  assert.equal(decodeSidecar(new Uint8Array(gbkLike)), '', 'mojibake sidecar must be dropped');

  // A couple of stray corrupt bytes in an otherwise clean file stay accepted
  // (the previous lenient shape for small damage).
  const minor = new Uint8Array(
    Buffer.concat([Buffer.from('[00:01]ok', 'utf8'), Buffer.from([0xff, 0xff])]),
  );
  const text = decodeSidecar(minor);
  assert.ok(
    text.includes('[00:01]ok'),
    `minor damage must not reject the file: ${JSON.stringify(text)}`,
  );
});
