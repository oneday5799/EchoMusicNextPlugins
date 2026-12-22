// Behavioral tests for the local-music/legacy-parity improvements: settings
// patch guard, host namespace prefix tolerance, queue cover cap, host queue
// mode semantics, persisted enrichment, persisted online lyrics, sidecar
// lyrics, scan truncation and the cache-clear command.
// Run through the repo test script, which registers the echo:plugin-sdk hook.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

// Register the echo:plugin-sdk resolution hook directly: under full-suite
// parallelism the runner's --import propagation can race this file's dynamic
// import, so the hook must be in place before entry.ts is imported.
register('./helpers/echo-sdk-hooks.mjs', import.meta.url);

import {
  collectSongsUnder,
  readFlatCache,
  writeFlatCache,
} from '../plugins/webdav-music/src/scan.ts';
import {
  compactSong,
  expandCompactSong,
  makeSongId,
  parentFolderName,
  parseSourceId,
  songFromEntry,
} from '../plugins/webdav-music/src/library.ts';
import {
  isRangeUnsupported,
  isResponseTooLarge,
  markRangeUnsupported,
  resetRangeSupportMemo,
} from '../plugins/webdav-music/src/webdav.ts';
import { makeHostKvIo } from './helpers/host-kv-walls.mjs';

/**
 * Mirror of the host document gate — EchoMusicNext
 * services/lyrics/LyricParser.cpp:650-660 for Source::Document: every own key
 * must sit on that whitelist, every value must be a real QString, `source` is
 * capped at 1024 UTF-8 bytes and the rest at 1 MiB, and `content` must be
 * present. One offender fails the whole document, which is why the plugin's
 * `|| ''` defenses in lyric.ts need a gate that can notice their removal: a
 * lone typeof loop still waves through an extra key.
 */
const HOST_LYRIC_KEYS = ['format', 'content', 'encoding', 'source', 'translation', 'romanization'];

function assertHostLyricDocument(doc, label) {
  assert.ok(doc && typeof doc === 'object', `${label}: 不是文档对象`);
  assert.ok(Object.hasOwn(doc, 'content'), `${label}: 缺少 content`);
  for (const key of Object.keys(doc)) {
    assert.ok(HOST_LYRIC_KEYS.includes(key), `${label}: 宿主不认的文档字段 ${key}`);
    // Qt reads an undefined-valued own key as an invalid QVariant rather than
    // as an absent key: objectToVariantAssociation copies every enumerable own
    // property, so `translation: undefined` fails the QString test like a
    // number would.
    assert.notEqual(doc[key], undefined, `${label}: 字段 ${key} 的值为 undefined`);
    assert.equal(typeof doc[key], 'string', `${label}: 字段 ${key} 非字符串`);
    const bytes = Buffer.byteLength(doc[key], 'utf8');
    assert.ok(
      bytes <= (key === 'source' ? 1024 : 1024 * 1024),
      `${label}: 字段 ${key} 超出 ${key === 'source' ? 1024 : 1024 * 1024} 字节上限`,
    );
  }
}

test('镜像的宿主歌词文档门能拒掉越界文档', () => {
  // Reverse control: a mirror that cannot fail proves nothing.
  assert.throws(
    () => assertHostLyricDocument({ format: 'lrc', content: 'x', lyricsId: 'k1' }, '多余键'),
    /宿主不认的文档字段 lyricsId/,
  );
  assert.throws(
    () =>
      assertHostLyricDocument({ format: 'lrc', content: 'x', translation: undefined }, 'FFI 空值'),
    /字段 translation 的值为 undefined/,
  );
  assert.throws(
    () => assertHostLyricDocument({ format: 'lrc', content: 42 }, '非字符串'),
    /字段 content 非字符串/,
  );
  assert.throws(
    () => assertHostLyricDocument({ format: 'lrc', source: 's'.repeat(1025) }, '缺内容'),
    /缺少 content|超出/,
  );
  assert.throws(
    () =>
      assertHostLyricDocument(
        { format: 'lrc', content: '', source: '来源'.repeat(600) },
        'source 超字节',
      ),
    /source 超出 1024 字节上限/,
  );
});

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

function waitFor(predicate, timeoutMs = 2000, stepMs = 5) {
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

function tick(ms = 30) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ID3v2.3 tag with a TIT2 (UTF-16) and an APIC frame of the given size.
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
  // Syncsafe size.
  tag[6] = (total >>> 21) & 0x7f;
  tag[7] = (total >>> 14) & 0x7f;
  tag[8] = (total >>> 7) & 0x7f;
  tag[9] = total & 0x7f;
  tag.set(tit2, 10);
  tag.set(apic, 10 + tit2.length);
  return tag;
}

// APIC frame payload (latin-1 mime, front cover, empty description).
function apicPayload(coverBytes) {
  const mime = [...'image/jpeg'].map((ch) => ch.charCodeAt(0));
  const payload = new Uint8Array(1 + mime.length + 1 + 1 + 1 + coverBytes.length);
  let at = 0;
  payload[at++] = 0; // latin-1
  for (const byte of mime) payload[at++] = byte;
  payload[at++] = 0; // mime terminator
  payload[at++] = 3; // front cover
  payload[at++] = 0; // empty description terminator
  payload.set(coverBytes, at);
  return payload;
}

// Generic text frame payload: encoding byte + the text.
function id3Text(encoding, text) {
  if (encoding === 1) {
    const payload = new Uint8Array(3 + text.length * 2);
    payload[0] = 1;
    payload[1] = 0xff;
    payload[2] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      payload[3 + i * 2] = text.charCodeAt(i) & 0xff;
      payload[4 + i * 2] = text.charCodeAt(i) >> 8;
    }
    return payload;
  }
  const payload = new Uint8Array(1 + text.length);
  payload[0] = encoding;
  for (let i = 0; i < text.length; i++) payload[1 + i] = text.charCodeAt(i);
  return payload;
}

// ID3v2.3 tag built from [frameId, payload] pairs.
function id3Tag(frames) {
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
  const built = frames.map(([id, payload]) => frame(id, payload));
  const total = built.reduce((sum, f) => sum + f.length, 0);
  const tag = new Uint8Array(10 + total);
  tag.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00], 0);
  tag[6] = (total >>> 21) & 0x7f;
  tag[7] = (total >>> 14) & 0x7f;
  tag[8] = (total >>> 7) & 0x7f;
  tag[9] = total & 0x7f;
  let at = 10;
  for (const builtFrame of built) {
    tag.set(builtFrame, at);
    at += builtFrame.length;
  }
  return tag;
}

// Simulates a fresh session for the enrichment store: the persisted records
// are gone but the in-memory enricher caches stay as they are.
function dropEnrichRecords(store) {
  for (const key of [...store.keys()]) {
    if (key.startsWith('enrich:') || key === 'enrichIndex') store.delete(key);
  }
}

const LIB_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/a.mp3</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>1024</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/b.mp3</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>2048</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

const ALBUM_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/%E4%B8%93%E8%BE%91/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/%E4%B8%93%E8%BE%91/song.mp3</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>4096</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

async function setup(options = {}) {
  const {
    coverLyricSource,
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
      coverLyricSource: coverLyricSource ?? 'embedded',
    },
    queueMode = 'context',
    propfind = (path) => (path === '/' ? LIB_XML : ALBUM_XML),
    get = null,
    kugou = null,
    propfindLimit = Infinity,
  } = options;

  const { activate, deactivate } = await import('../plugins/webdav-music/src/entry.ts');

  const commands = new Map();
  const store = new Map();
  const published = [];
  const netCalls = [];
  let propfindCount = 0;
  const kugouCalls = [];
  const replaces = [];
  const appends = [];
  const toasts = [];
  const resolvers = { audio: null, lyrics: null };
  let stuckOperation = null;

  const ctx = {
    io: makeHostKvIo(store, FakeOperation),
    net: {
      request(request) {
        const op = new FakeOperation();
        netCalls.push(request);
        if (request.method === 'PROPFIND') {
          // Thrown synchronously so a directory-cycle regression fails the
          // test instead of hanging it.
          propfindCount += 1;
          if (propfindCount > propfindLimit) {
            throw new Error('PROPFIND budget exceeded');
          }
          const value = propfind
            ? propfind(decodeURIComponent(request.url.replace(/^https?:\/\/[^/]+/, '')))
            : LIB_XML;
          if (value === null) return op; // stay in flight
          if (value && typeof value === 'object' && typeof value.status === 'number') {
            op.resolve({ status: value.status, data: value.data ?? '' });
            return op;
          }
          op.resolve({ status: 207, data: value });
          return op;
        }
        if (request.method === 'GET') {
          if (get) {
            const response = get(
              decodeURIComponent(request.url.replace(/^https?:\/\/[^/]+/, '')),
              request,
            );
            if (response === null) {
              stuckOperation = op;
              return op;
            }
            if (response && typeof response === 'object' && response.rejectCode) {
              // Mirrors the host: the operation fails with an error code the
              // sdk's awaitOperation re-throws as error.code.
              op.errorCode = response.rejectCode;
              op.reject(response.rejectMessage || response.rejectCode);
              return op;
            }
            op.resolve(response);
            return op;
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
      snapshot: [],
      replace(key, title, tracks, index) {
        const op = new FakeOperation();
        replaces.push({ key, title, tracks, index });
        op.resolve(undefined);
        return op;
      },
      append(key, tracks, placement) {
        const op = new FakeOperation();
        appends.push({ key, tracks, placement });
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
  await activate(ctx);
  return {
    ctx,
    commands,
    store,
    published,
    netCalls,
    netPropfindCount: () => propfindCount,
    kugouCalls,
    replaces,
    appends,
    toasts,
    resolvers,
    deactivate,
    stuckRef: () => stuckOperation,
  };
}

function storedSettings(store) {
  return store.get('settings');
}

test('parseSourceId 兼容宿主命名空间前缀并拒绝非 webdav 形态', () => {
  const plain = parseSourceId('webdav:lib1:webdav-abc');
  assert.deepEqual(plain, { libraryId: 'lib1', songId: 'webdav-abc' });
  const prefixed = parseSourceId('webdav-music/webdav:lib1:webdav-abc');
  assert.deepEqual(prefixed, { libraryId: 'lib1', songId: 'webdav-abc' });
  assert.equal(parseSourceId('local:lib1:song'), null);
  assert.equal(parseSourceId(undefined), null);
});

test('settings.patch 不带 libraries 数组时保留已存库，不写空列表', async () => {
  const env = await setup();
  try {
    // A failed settings.get left the page with no draft: this patch must
    // never wipe the stored library list.
    const result = await env.commands.get('settings.patch')({});
    assert.equal(result.ok, true);
    assert.equal(storedSettings(env.store).libraries.length, 1);

    // Lone coverLyricSource patch merges with the stored libraries.
    await env.commands.get('settings.patch')({ coverLyricSource: 'kugou' });
    assert.equal(storedSettings(env.store).libraries.length, 1);
    assert.equal(storedSettings(env.store).coverLyricSource, 'kugou');

    // A real libraries array still applies.
    await env.commands.get('settings.patch')({
      libraries: [
        { id: 'lib1', name: '测试库', serverUrl: 'http://webdav.local', rootPath: '/' },
        { id: 'lib2', name: '第二个', serverUrl: 'http://other.local', rootPath: '/' },
      ],
      activeLibraryId: 'lib2',
    });
    assert.equal(storedSettings(env.store).libraries.length, 2);
    assert.equal(storedSettings(env.store).activeLibraryId, 'lib2');

    // Non-array junk keeps the stored list.
    await env.commands.get('settings.patch')({ libraries: 'nope' });
    assert.equal(storedSettings(env.store).libraries.length, 2);
  } finally {
    await env.deactivate();
  }
});

test('单曲播放：宿主 queueMode=single 只播该曲，all 标记与 context 模式播全列表', async () => {
  const env = await setup({ queueMode: 'single' });
  try {
    await env.commands.get('flat.load')({ libraryId: 'lib1', force: true });
    await waitFor(() => env.published.some((entry) => entry.flatScan && entry.flatScan.done));

    await env.commands.get('play')({ libraryId: 'lib1', flat: true, index: 1, mode: 'now' });
    assert.equal(env.replaces.length, 1);
    assert.equal(env.replaces[0].tracks.length, 1, '单曲模式只替换为该曲');
    assert.equal(env.replaces[0].index, 0);

    await env.commands.get('play')({
      libraryId: 'lib1',
      flat: true,
      index: 1,
      mode: 'now',
      all: true,
    });
    assert.equal(env.replaces[1].tracks.length, 2, '播放全部始终播全列表');
    assert.equal(env.replaces[1].index, 1);
  } finally {
    await env.deactivate();
  }
});

test('context 模式双击播全列表并定位到该曲', async () => {
  const env = await setup({ queueMode: 'context' });
  try {
    await env.commands.get('flat.load')({ libraryId: 'lib1', force: true });
    await waitFor(() => env.published.some((entry) => entry.flatScan && entry.flatScan.done));
    await env.commands.get('play')({ libraryId: 'lib1', flat: true, index: 1, mode: 'now' });
    assert.equal(env.replaces[0].tracks.length, 2);
    assert.equal(env.replaces[0].index, 1);
  } finally {
    await env.deactivate();
  }
});

test('目录播放以文件夹名作为专辑，且封面上限内的封面保留', async () => {
  const smallCover = new Uint8Array(3000).fill(7);
  const env = await setup({
    get: (path) => {
      if (path.endsWith('/专辑/song.mp3')) {
        return { status: 206, data: id3WithCover('专辑歌', smallCover) };
      }
      return { status: 404, data: new ArrayBuffer(0) };
    },
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', dir: '/专辑', mode: 'now' });
    assert.equal(env.replaces.length, 1);
    assert.equal(env.replaces[0].title, '测试库 · 专辑');
    for (const track of env.replaces[0].tracks) {
      assert.equal(track.album, '专辑', '目录名写入专辑');
    }
    assert.equal(env.replaces[0].tracks[0].cover.length > 0, true, '小封面保留在队列载荷中');
    assert.equal(env.replaces[0].tracks[0].cover.length <= 16000, true);
  } finally {
    await env.deactivate();
  }
});

test('超过宿主 16K 上限的内嵌封面被扣留，replace 不被静默丢弃', async () => {
  const bigCover = new Uint8Array(13000).fill(9);
  const env = await setup({
    get: () => ({ status: 206, data: id3WithCover('大封面歌', bigCover) }),
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    assert.equal(env.replaces.length, 1);
    const track = env.replaces[0].tracks[0];
    assert.equal(track.cover === undefined || track.cover === '', true, '超大封面被扣留');
    assert.equal(track.title, '大封面歌', '标题仍写入队列');
  } finally {
    await env.deactivate();
  }
});

test('播放过的歌曲持久化 enrichment，第二次播放零网络请求', async () => {
  const smallCover = new Uint8Array(2000).fill(5);
  const env = await setup({
    get: () => ({ status: 206, data: id3WithCover('持久歌', smallCover) }),
    kugou: (kind) => {
      if (kind === 'search') {
        return { kind: 'songs', page: { items: [] } };
      }
      return null;
    },
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    assert.equal(env.replaces.length, 1);
    await tick();
    const enrichKeys = [...env.store.keys()].filter((key) => key.startsWith('enrich:'));
    assert.equal(enrichKeys.length, 1, 'enrichment 记录已写入 KV');
    assert.ok(env.store.get('enrichIndex'), 'enrichIndex 已维护');
    const record = env.store.get(enrichKeys[0]);
    assert.equal(record.title, '持久歌');

    const netBefore = env.netCalls.length;
    const kugouBefore = env.kugouCalls.length;
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    assert.equal(env.replaces.length, 2);
    assert.equal(env.netCalls.length, netBefore, '第二次播放没有新的网络请求');
    assert.equal(env.kugouCalls.length, kugouBefore, '第二次播放没有新的酷狗请求');
    assert.equal(env.replaces[1].tracks[0].title, '持久歌', '持久记录直接回放');
  } finally {
    await env.deactivate();
  }
});

test('persistSettings server/root/credentials/source changes invalidate relevant caches', async () => {
  const env = await setup();
  const baseLibrary = {
    id: 'lib1',
    name: '测试库',
    serverUrl: 'http://webdav.local',
    username: 'user',
    password: 'pass',
    rootPath: '/',
    flatView: false,
  };
  const patch = async (library, source = 'embedded') => {
    const result = await env.commands.get('settings.patch')({
      libraries: [library],
      activeLibraryId: 'lib1',
      coverLyricSource: source,
    });
    assert.equal(result.ok, true, result.message || 'settings patch failed');
  };
  const seed = async (library) => {
    await writeFlatCache(
      env.ctx,
      library,
      [songFromEntry({ libraryId: 'lib1', path: '/a.mp3', name: 'a.mp3', size: 1 })],
      false,
    );
    env.store.set('enrich:song1', { libraryId: 'lib1', title: 'one', source: 'embedded' });
    env.store.set('enrichIndex', ['song1']);
    env.store.set('lyr:song1', { libraryId: 'lib1', content: 'one' });
    env.store.set('lyrIndex', ['song1']);
  };
  const hasPrefix = (prefix) => [...env.store.keys()].some((key) => key.startsWith(prefix));
  try {
    await patch(baseLibrary);
    const changes = [
      { name: 'server', library: { ...baseLibrary, serverUrl: 'http://other.local' }, scan: true },
      { name: 'root', library: { ...baseLibrary, rootPath: '/music' }, scan: true },
      { name: 'credentials', library: { ...baseLibrary, username: 'new-user' }, scan: true },
    ];
    for (const change of changes) {
      await seed(baseLibrary);
      await patch(change.library);
      assert.equal(hasPrefix('flat:'), !change.scan, change.name);
      assert.equal(env.store.has('enrich:song1'), false, `${change.name} enrichment`);
      assert.equal(env.store.has('lyr:song1'), false, `${change.name} lyric`);
    }
    await patch(baseLibrary);
    await seed(baseLibrary);
    await patch(baseLibrary, 'kugou');
    assert.equal(hasPrefix('flat:'), true, 'source keeps scan cache');
    assert.equal(env.store.has('enrich:song1'), false, 'source enrichment');
    assert.equal(env.store.has('lyr:song1'), false, 'source lyric');
  } finally {
    await env.deactivate();
  }
});

test('flat.clear { libraryId } 只清空目标库 caches，并保留其它库', async () => {
  const env = await setup();
  try {
    const lib1 = {
      id: 'lib1',
      name: 'One',
      serverUrl: 'http://webdav.local',
      username: '',
      password: '',
      rootPath: '/',
      flatView: false,
    };
    const lib2 = { ...lib1, id: 'lib2', name: 'Two' };
    await writeFlatCache(
      env.ctx,
      lib1,
      [songFromEntry({ libraryId: 'lib1', path: '/a.mp3', name: 'a.mp3', size: 1 })],
      false,
    );
    await writeFlatCache(
      env.ctx,
      lib2,
      [songFromEntry({ libraryId: 'lib2', path: '/a.mp3', name: 'a.mp3', size: 1 })],
      false,
    );
    env.store.set('enrich:song1', { libraryId: 'lib1', title: 'one', source: 'embedded' });
    env.store.set('enrich:song2', { libraryId: 'lib2', title: 'two', source: 'embedded' });
    env.store.set('enrichIndex', ['song1', 'song2']);
    env.store.set('lyr:song1', { libraryId: 'lib1', content: 'one' });
    env.store.set('lyr:song2', { libraryId: 'lib2', content: 'two' });
    env.store.set('lyrIndex', ['song1', 'song2']);
    const result = await env.commands.get('flat.clear')({ libraryId: 'lib1' });
    assert.equal(result.ok, true);
    const currentKeys = [...env.store.keys()];
    assert.equal(
      currentKeys.some((key) => key === 'flat:lib1' || key.startsWith('flat:lib1:')),
      false,
    );
    assert.equal(
      currentKeys.some((key) => key === 'flat:lib2' || key.startsWith('flat:lib2:')),
      true,
    );
    assert.equal(env.store.has('enrich:song1'), false);
    assert.equal(env.store.has('enrich:song2'), true);
    assert.equal(env.store.has('lyr:song1'), false);
    assert.equal(env.store.has('lyr:song2'), true);
    assert.deepEqual(env.store.get('enrichIndex'), ['song2']);
    assert.deepEqual(env.store.get('lyrIndex'), ['song2']);
  } finally {
    await env.deactivate();
  }
});

test('flat.locate 返回歌曲索引，flat.clear 清空扫描列表与持久缓存', async () => {
  const env = await setup();
  try {
    await env.commands.get('flat.load')({ libraryId: 'lib1', force: true });
    await waitFor(() => env.published.some((entry) => entry.flatScan && entry.flatScan.done));
    const page = await env.commands.get('flat.page')({ libraryId: 'lib1', offset: 0, limit: 100 });
    assert.equal(page.ready, true);
    const id = page.songs[1].id;

    const located = await env.commands.get('flat.locate')({ libraryId: 'lib1', id });
    assert.equal(located.index, 1);
    assert.equal(located.total, 2);

    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    await tick();
    assert.equal(
      [...env.store.keys()].some((key) => key.startsWith('enrich:')),
      true,
    );

    const cleared = await env.commands.get('flat.clear')({});
    assert.equal(cleared.ok, true);
    assert.equal(
      [...env.store.keys()].some((key) => key.startsWith('flat:')),
      false,
      '扫描缓存已清除',
    );
    assert.equal(
      [...env.store.keys()].some((key) => key.startsWith('enrich:')),
      false,
      'enrichment 缓存已清除',
    );
    assert.equal(
      [...env.store.keys()].some((key) => key.startsWith('lyr')),
      false,
      '歌词缓存已清除',
    );
  } finally {
    await env.deactivate();
  }
});

test('伴生 .lrc 文件优先，酷狗歌词持久化后第二次解析不再请求', async () => {
  const lyricDoc = { lines: [{ text: '第一句', start_ms: 1000, words: [] }] };
  let resolved = 0;
  const env = await setup({
    get: (path) => {
      if (path.endsWith('/a.lrc')) {
        return { status: 200, data: new TextEncoder().encode('[00:01.00]伴生歌词行\n') };
      }
      return { status: 404, data: new ArrayBuffer(0) };
    },
    kugou: (kind) => {
      resolved += 1;
      if (kind === 'search') {
        return { kind: 'songs', page: { items: [{ duration_ms: 3000 }] } };
      }
      if (kind === 'lyricCandidatesByKeywords') {
        return [
          { source_id: 'k1', access_key: 'ak', word_timed: false, scrollable: true, score: 5 },
        ];
      }
      if (kind === 'lyric') {
        return lyricDoc;
      }
      return null;
    },
  });
  try {
    const resolver = env.resolvers.lyrics;
    assert.ok(resolver, '歌词解析器已注册');
    const track = {
      id: makeStableSongId('lib1', '/b.mp3'),
      sourceId: `webdav:lib1:${makeStableSongId('lib1', '/b.mp3')}`,
      data: { p: '/b.mp3' },
      title: 'b',
      artist: '歌手',
      durationMs: 3000,
    };
    const first = await resolver.resolve({ track, durationMs: 3000 });
    assert.equal(first.source, '酷狗歌词');
    assert.equal(first.content.includes('第一句'), true);
    // The host lyric parser rejects any document field that is not a real
    // string; a kugou lyric without translation/romanization must come back
    // with empty strings, never undefined keys (FFI null-valued keys).
    assert.equal(first.translation, '', '无翻译补空串');
    assert.equal(first.romanization, '', '无音译补空串');
    assertHostLyricDocument(first, '酷狗歌词首次');
    await tick();
    const lyricKey = [...env.store.keys()].find((key) => key.startsWith('lyr:'));
    assert.ok(lyricKey, '在线歌词已持久化');
    const kugouAfterFirst = resolved;

    const second = await resolver.resolve({ track, durationMs: 3000 });
    assert.equal(second.source, '酷狗歌词');
    assert.equal(second.content.includes('第一句'), true);
    assertHostLyricDocument(second, '酷狗歌词重读');
    assert.equal(resolved, kugouAfterFirst, '第二次解析直接命中持久记录');

    // The sidecar file wins for the song that has one.
    const sidecarTrack = {
      id: makeStableSongId('lib1', '/a.mp3'),
      sourceId: `webdav:lib1:${makeStableSongId('lib1', '/a.mp3')}`,
      data: { p: '/a.mp3' },
      title: 'a',
      artist: '',
      durationMs: 0,
    };
    const sidecar = await resolver.resolve({ track: sidecarTrack, durationMs: 0 });
    assert.equal(sidecar.source, '伴生歌词');
    assert.equal(sidecar.content.includes('伴生歌词行'), true);
    assertHostLyricDocument(sidecar, '伴生歌词');
  } finally {
    await env.deactivate();
  }
});

test('扫描上限触发 truncated 并写入 meta v3，读取往返一致', async () => {
  const env = await setup();
  const ctx = env.ctx;
  try {
    const truncatedTargets = [];
    const songs = await collectSongsUnder(
      ctx,
      {
        serverUrl: 'http://webdav.local',
        username: 'user',
        password: 'pass',
        rootPath: '/',
      },
      'lib1',
      '/',
      {
        cap: 1,
        onTruncated: () => truncatedTargets.push(true),
      },
    );
    assert.equal(songs.length, 1);
    assert.equal(truncatedTargets.length, 1, 'cap 命中触发一次 onTruncated');

    const library = {
      id: 'lib1',
      name: '测试库',
      serverUrl: 'http://webdav.local',
      username: 'user',
      password: 'pass',
      rootPath: '/',
      flatView: false,
    };
    await writeFlatCache(ctx, library, songs, true);
    const meta = env.store.get('flat:lib1');
    assert.equal(meta.version, 3);
    assert.equal(meta.truncated, true);
    const readBack = await readFlatCache(ctx, library);
    assert.equal(readBack.truncated, true);
    assert.equal(readBack.songs.length, 1);
  } finally {
    await env.deactivate();
  }
});

test('scan-time ID3 title/artist/album/cover/duration 写入列表与 persisted enrichment', async () => {
  const cover = new Uint8Array(2000).fill(6);
  const bytes = id3Tag([
    ['TIT2', id3Text(1, '真实标题')],
    ['TPE1', id3Text(1, '真实歌手')],
    ['TALB', id3Text(1, '真实专辑')],
    ['TLEN', id3Text(0, '123000')],
    ['APIC', apicPayload(cover)],
  ]);
  const env = await setup({
    propfind: (path) => (path === '/' ? LIB_XML : ''),
    get: (path) => {
      if (path !== '/a.mp3') return { status: 404, data: new ArrayBuffer(0) };
      return { status: 206, data: bytes.slice().buffer };
    },
  });
  try {
    const mark = env.published.length;
    await env.commands.get('flat.load')({ libraryId: 'lib1', force: true });
    await waitFor(() =>
      env.published.slice(mark).some((entry) => entry.flatScan && entry.flatScan.done),
    );
    const songId = makeSongId('lib1', '/a.mp3');
    const page = await env.commands.get('flat.page')({
      libraryId: 'lib1',
      offset: 0,
      limit: 100,
      keyword: '真实',
    });
    const row = page.songs.find((item) => item.id === songId);
    assert.ok(row);
    assert.equal(row.title, '真实标题');
    assert.equal(row.artist, '真实歌手');
    assert.equal(row.album, '真实专辑');
    assert.equal(row.durationMs, 123000);
    await waitFor(() => env.store.has(`enrich:${songId}`));
    const record = env.store.get(`enrich:${songId}`);
    assert.equal(record.title, '真实标题');
    assert.equal(record.artist, '真实歌手');
    assert.equal(record.album, '真实专辑');
    assert.equal(record.durationMs, 123000);
    assert.ok(record.cover.startsWith('data:image/jpeg;base64,'));
  } finally {
    await env.deactivate();
  }
});

test('flat cache 新 generation 全部落盘前不触碰旧 cache，提交失败可回读旧数据', async () => {
  const env = await setup();
  try {
    const library = {
      id: 'lib1',
      name: '测试库',
      serverUrl: 'http://webdav.local',
      username: 'user',
      password: 'pass',
      rootPath: '/',
      flatView: false,
    };
    const original = songFromEntry({ libraryId: 'lib1', path: '/a.mp3', name: 'a.mp3', size: 1 });
    original.title = 'Original';
    await writeFlatCache(env.ctx, library, [original], false);
    const before = await readFlatCache(env.ctx, library);
    assert.ok(before);
    const keysBefore = new Set(env.store.keys());

    const savedWrite = env.ctx.io.writeValue;
    let failMeta = true;
    env.ctx.io.writeValue = (key, value) => {
      if (failMeta && key === 'flat:lib1') {
        const op = new FakeOperation();
        op.reject('injected meta failure');
        return op;
      }
      return savedWrite(key, value);
    };
    const replacement = songFromEntry({
      libraryId: 'lib1',
      path: '/a.mp3',
      name: 'a.mp3',
      size: 1,
    });
    replacement.title = 'Replacement';
    await assert.rejects(writeFlatCache(env.ctx, library, [replacement], false), /injected/);
    failMeta = false;

    const after = await readFlatCache(env.ctx, library);
    assert.ok(after);
    assert.equal(after.songs[0].title, 'Original');
    const addedKeys = [...env.store.keys()].filter((key) => !keysBefore.has(key));
    assert.deepEqual(addedKeys, [], 'failed generation temporary chunks are removed');
  } finally {
    await env.deactivate();
  }
});

test('ETag / mtime / contentLength 任一远端版本变化会失效已缓存扫描', async () => {
  let etag = 'v1';
  let size = 10;
  let mtime = 'Wed, 11 Nov 2026 10:00:00 GMT';
  const songXml = () => `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/a.mp3</d:href><d:propstat><d:prop>
   <d:resourcetype/><d:getcontentlength>${size}</d:getcontentlength>
   <d:getlastmodified>${mtime}</d:getlastmodified><d:getetag>${etag}</d:getetag>
 </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;
  const env = await setup({ propfind: (path) => (path === '/' ? songXml() : '') });
  const scanOnce = async () => {
    const mark = env.published.length;
    await env.commands.get('flat.load')({ libraryId: 'lib1', force: true });
    await waitFor(() =>
      env.published.slice(mark).some((entry) => entry.flatScan && entry.flatScan.done),
    );
  };
  try {
    await scanOnce();
    const verifyAndRescan = async (label) => {
      const mark = env.published.length;
      const result = await env.commands.get('flat.load')({ libraryId: 'lib1' });
      assert.equal(result.started, true, `${label} triggers rescan`);
      await waitFor(() =>
        env.published.slice(mark).some((entry) => entry.flatScan && entry.flatScan.done),
      );
    };
    etag = 'v2';
    await verifyAndRescan('ETag');
    mtime = 'Wed, 11 Nov 2026 11:00:00 GMT';
    await verifyAndRescan('mtime');
    size = 20;
    await verifyAndRescan('contentLength');
  } finally {
    await env.deactivate();
  }
});

test('deactivate 取消在途请求', async () => {
  const { activate, deactivate } = await import('../plugins/webdav-music/src/entry.ts');
  const commands = new Map();
  const store = new Map();
  const published = [];
  let stuck = null;
  const ctx = {
    io: makeHostKvIo(store, FakeOperation),
    net: {
      request(request) {
        const op = new FakeOperation();
        if (request.method === 'PROPFIND') {
          stuck = op;
          return op;
        }
        op.reject(`Unexpected ${request.method}`);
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
        return null;
      },
      registerSettings() {
        return null;
      },
      registerSidebarItem() {
        return null;
      },
    },
    player: {
      audioSource: {
        registerResolver() {
          return null;
        },
      },
    },
    lyrics: {
      registerResolver() {
        return null;
      },
    },
    tasks: {
      registerTask() {
        return null;
      },
    },
    registerCommand(id, handler) {
      commands.set(id, handler);
    },
  };
  store.set('settings', {
    libraries: [
      {
        id: 'lib1',
        name: '测试库',
        serverUrl: 'http://webdav.local',
        username: '',
        password: '',
        rootPath: '/',
        flatView: true,
      },
    ],
    activeLibraryId: 'lib1',
    coverLyricSource: 'embedded',
  });
  await activate(ctx);
  try {
    await commands.get('flat.load')({ libraryId: 'lib1', force: true });
    await waitFor(() => stuck !== null);
    await deactivate();
    assert.equal(stuck.cancelRequested, true, '停用应取消在途 PROPFIND');
  } finally {
    // deactivate already ran; nothing to clean up.
  }
});

function makeStableSongId(libraryId, path) {
  // Mirrors library.ts makeSongId so lyric-store keys line up with tracks.
  return makeSongId(libraryId, path);
}

// ── Round 2 parity fixes ───────────────────────────────────────────────────

test('子目录读取失败被跳过继续扫描，根目录失败才整体失败', async () => {
  // Skip-on-error: a 500 on the sub-directory does not fail the walk.
  const env2 = await setup({
    propfind: (path) => {
      if (path === '/') {
        return `${LIB_XML}
 <d:response><d:href>/x/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
      }
      return { status: 500, data: '' };
    },
  });
  try {
    let skipped = 0;
    const songs = await collectSongsUnder(
      env2.ctx,
      { serverUrl: 'http://webdav.local', username: 'user', password: 'pass', rootPath: '/' },
      'lib1',
      '/',
      {
        onDirectorySkipped: () => {
          skipped += 1;
        },
      },
    );
    assert.equal(songs.length, 2, '根目录歌曲照常收集');
    assert.equal(skipped, 1, '失败子目录被跳过一次');

    // Root failure still fails the scan with the real error.
    await assert.rejects(
      () =>
        collectSongsUnder(
          env2.ctx,
          {
            serverUrl: 'http://webdav.local',
            username: 'user',
            password: 'pass',
            rootPath: '/nope',
          },
          'lib1',
          '/nope',
          {},
        ),
      /HTTP 500/,
    );
  } finally {
    await env2.deactivate();
  }
});

test('目录环被 visited 记忆阻断，扫描在有限请求内完成', async () => {
  const env = await setup({
    propfind: (path) => {
      if (path === '/') {
        return `${LIB_XML}
 <d:response><d:href>/x/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
      }
      if (path === '/x') {
        return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/y/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/x/song-x.mp3</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>10</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;
      }
      return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/x/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/y/song-y.mp3</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>20</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;
    },
    propfindLimit: 12,
  });
  try {
    const songs = await collectSongsUnder(
      env.ctx,
      { serverUrl: 'http://webdav.local', username: 'user', password: 'pass', rootPath: '/' },
      'lib1',
      '/',
      {},
    );
    assert.equal(songs.length, 4, '根目录两首加环内两首都被收集');
    assert.equal(env.netPropfindCount(), 3, '根目录与两个子目录各请求一次');
  } finally {
    await env.deactivate();
  }
});

test('歌曲携带父文件夹作为默认专辑，compact 行兼容旧格式', () => {
  assert.equal(parentFolderName('/music/专辑/song.mp3'), '专辑');
  assert.equal(parentFolderName('/song.mp3'), '');
  const song = songFromEntry({
    libraryId: 'lib1',
    path: '/专辑/song.mp3',
    name: 'song.mp3',
    size: 10,
  });
  song.durationMs = 123000;
  assert.equal(song.album, '专辑');
  const row = compactSong(song);
  assert.equal(row.length, 8, 'compact 行含专辑与时长字段');
  const expanded = expandCompactSong(row);
  assert.equal(expanded.album, '专辑');
  assert.equal(expanded.durationMs, 123000);
  const legacy = expandCompactSong(row.slice(0, 6));
  assert.ok(legacy, '6 字段旧行仍可展开');
  assert.equal(legacy.album, '', '旧行专辑为空');
  assert.equal(legacy.durationMs, 0, '旧行时长为空');
  assert.equal(legacy.title, song.title);
  assert.equal(legacy.size, song.size);
  const legacyWithAlbum = expandCompactSong(row.slice(0, 7));
  assert.ok(legacyWithAlbum, '7 字段旧行仍可展开');
  assert.equal(legacyWithAlbum.album, '专辑');
  assert.equal(legacyWithAlbum.durationMs, 0);
});

test('播放队列的专辑默认取歌曲父文件夹名', async () => {
  const env = await setup();
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/专辑/song.mp3'], mode: 'now' });
    assert.equal(env.replaces.length, 1);
    assert.equal(env.replaces[0].tracks[0].album, '专辑', '父文件夹名写入队列专辑');
  } finally {
    await env.deactivate();
  }
});

test('标签读取失败不缓存 null，下一次播放重试', async () => {
  const env = await setup({
    get: () => ({ status: 500, data: '' }),
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    const getAfterFirst = env.netCalls.filter((call) => call.method === 'GET').length;
    assert.equal(getAfterFirst, 1, '第一次播放读取了标签');

    dropEnrichRecords(env.store);
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    const getAfterSecond = env.netCalls.filter((call) => call.method === 'GET').length;
    assert.equal(getAfterSecond, getAfterFirst + 1, '失败读取未被缓存，第二次播放重试');
  } finally {
    await env.deactivate();
  }
});

test('内嵌标签完整时跳过酷狗搜索', async () => {
  const cover = new Uint8Array(2000).fill(3);
  const env = await setup({
    get: () => ({
      status: 206,
      data: id3Tag([
        ['TIT2', id3Text(1, '标签歌')],
        ['TPE1', id3Text(1, '标签歌手')],
        ['TALB', id3Text(1, '标签专辑')],
        ['TLEN', id3Text(0, '123000')],
        ['APIC', apicPayload(cover)],
      ]),
    }),
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    assert.equal(env.replaces.length, 1);
    assert.equal(env.kugouCalls.length, 0, '完整标签下没有酷狗搜索');
    const track = env.replaces[0].tracks[0];
    assert.equal(track.title, '标签歌');
    assert.equal(track.album, '标签专辑');
    assert.equal(track.artist, '标签歌手');
    assert.equal(track.durationMs, 123000);
    assert.equal((track.cover || '').startsWith('data:image/jpeg;base64,'), true);
  } finally {
    await env.deactivate();
  }
});

test('酷狗优先模式：在线资料覆盖内嵌标签', async () => {
  const cover = new Uint8Array(2000).fill(3);
  const env = await setup({
    coverLyricSource: 'kugou',
    get: () => ({
      status: 206,
      data: id3Tag([
        ['TIT2', id3Text(1, '标签歌')],
        ['TPE1', id3Text(1, '标签歌手')],
        ['TALB', id3Text(1, '标签专辑')],
        ['TLEN', id3Text(0, '123000')],
        ['APIC', apicPayload(cover)],
      ]),
    }),
    kugou: (kind) => {
      if (kind === 'search') {
        return {
          kind: 'songs',
          page: {
            items: [
              {
                album_title: '酷狗专辑',
                artists: [{ name: '酷狗歌手' }],
                duration_ms: 99999,
                cover_url: 'https://img.kugou.com/cover.jpg',
              },
            ],
          },
        };
      }
      return null;
    },
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    assert.equal(env.kugouCalls.length > 0, true, '酷狗优先模式下仍执行在线搜索');
    const track = env.replaces[0].tracks[0];
    assert.equal(track.album, '酷狗专辑', '专辑被在线资料覆盖');
    assert.equal(track.artist, '酷狗歌手', '歌手被在线资料覆盖');
    assert.equal(track.durationMs, 99999, '时长被在线资料覆盖');
    assert.equal(track.cover, 'https://img.kugou.com/cover.jpg', '封面被在线资料覆盖');
  } finally {
    await env.deactivate();
  }
});

test('忽略 Range 的服务器被记忆：响应超限后跳过后续标签读取', async () => {
  const env = await setup({
    get: () => ({
      rejectCode: 'ResponseTooLarge',
      rejectMessage: 'HTTP response exceeds maxResponseBytes',
    }),
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    const getAfterFirst = env.netCalls.filter((call) => call.method === 'GET').length;
    assert.equal(getAfterFirst, 1, '第一次播放尝试读取标签并收到响应超限');
    assert.equal(isRangeUnsupported('http://webdav.local'), true, '服务器被标记为不支持 Range');

    dropEnrichRecords(env.store);
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    const getAfterSecond = env.netCalls.filter((call) => call.method === 'GET').length;
    assert.equal(getAfterSecond, getAfterFirst, '后续播放不再向该服务器发起 range 读取');
  } finally {
    await env.deactivate();
  }
});

test('isResponseTooLarge 识别宿主响应超限错误', () => {
  resetRangeSupportMemo();
  const coded = new Error('HTTP response exceeds maxResponseBytes');
  coded.code = 'ResponseTooLarge';
  assert.equal(isResponseTooLarge(coded), true);
  assert.equal(isResponseTooLarge(new Error('boom')), false);
  assert.equal(isResponseTooLarge(null), false);

  try {
    markRangeUnsupported('http://webdav.local/');
    assert.equal(isRangeUnsupported('http://webdav.local'), true, '归一化后命中同一服务器');
  } finally {
    resetRangeSupportMemo();
    assert.equal(isRangeUnsupported('http://webdav.local'), false, 'memo 可重置');
  }
});

test('deactivate 打断在途 enrichment 不复活持久缓存', async () => {
  const cover = new Uint8Array(500).fill(4);
  const env = await setup({
    get: () => null,
  });
  try {
    const playPromise = env.commands.get('play')({
      libraryId: 'lib1',
      paths: ['/a.mp3'],
      mode: 'now',
    });
    playPromise.catch(() => {});
    await waitFor(() => env.stuckRef() !== null);
    await env.deactivate();
    env.stuckRef().resolve({
      status: 206,
      data: id3Tag([
        ['TIT2', id3Text(0, '迟到标签')],
        ['APIC', apicPayload(cover)],
      ]),
    });
    await tick();
    assert.equal(
      [...env.store.keys()].some((key) => key.startsWith('enrich:')),
      false,
      'deactivate 后在飞回调不写入 enrichment 缓存',
    );
  } finally {
    // deactivate already ran inside the test body.
  }
});

// ── Host-style view semantics (歌曲列表页对齐) ─────────────────────────────

const VIEW_XML = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/s1.mp3</d:href><d:propstat><d:prop><d:displayname>a - 第二.mp3</d:displayname><d:resourcetype/><d:getcontentlength>10</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/s2.mp3</d:href><d:propstat><d:prop><d:displayname>b - 第一.mp3</d:displayname><d:resourcetype/><d:getcontentlength>20</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

// s1.mp3 parses to artist "a" / title "第二"; s2.mp3 to artist "b" / title
// "第一" — so the scan order (s1, s2) differs from the title-sorted view
// (s2, s1) and from the artist-sorted view (s1, s2).
async function setupFlatView() {
  const env = await setup({
    propfind: (path) => (path === '/' ? VIEW_XML : ''),
  });
  await env.commands.get('flat.load')({ libraryId: 'lib1', force: true });
  await waitFor(() => env.published.some((entry) => entry.flatScan && entry.flatScan.done));
  return env;
}

test('flat.page 支持宿主排序契约：默认标题升序，sort/sortDir 生效', async () => {
  const env = await setupFlatView();
  try {
    const titles = (result) => result.songs.map((song) => song.title);
    const defaults = await env.commands.get('flat.page')({
      libraryId: 'lib1',
      offset: 0,
      limit: 10,
    });
    assert.deepEqual(titles(defaults), ['第一', '第二'], '默认按标题升序（与扫描序不同）');

    const byArtist = await env.commands.get('flat.page')({
      libraryId: 'lib1',
      offset: 0,
      limit: 10,
      sort: 'artist',
    });
    assert.deepEqual(titles(byArtist), ['第二', '第一'], '按歌手升序');

    const byArtistDesc = await env.commands.get('flat.page')({
      libraryId: 'lib1',
      offset: 0,
      limit: 10,
      sort: 'artist',
      sortDir: 2,
    });
    assert.deepEqual(titles(byArtistDesc), ['第一', '第二'], '按歌手降序');

    assert.equal(byArtist.total, 2);
    assert.equal(byArtist.songs[0].album, '', '平铺行携带专辑字段');
  } finally {
    await env.deactivate();
  }
});

test('flat.locate 与 play 使用同一排序视图', async () => {
  const env = await setupFlatView();
  try {
    const s1 = makeStableSongId('lib1', '/s1.mp3');

    // Default (title) view: s1 sorts second.
    const locatedDefault = await env.commands.get('flat.locate')({
      libraryId: 'lib1',
      id: s1,
    });
    assert.equal(locatedDefault.index, 1);
    assert.equal(locatedDefault.total, 2);

    // Artist view: s1 sorts first.
    const locatedArtist = await env.commands.get('flat.locate')({
      libraryId: 'lib1',
      id: s1,
      sort: 'artist',
    });
    assert.equal(locatedArtist.index, 0);

    // Playing index 0 of the artist view queues s1 first.
    await env.commands.get('play')({
      libraryId: 'lib1',
      flat: true,
      index: 0,
      mode: 'now',
      sort: 'artist',
    });
    assert.equal(env.replaces.length, 1);
    assert.equal(env.replaces[0].tracks.length, 2);
    assert.equal(env.replaces[0].index, 0);
    assert.equal(env.replaces[0].tracks[0].id, s1, '视图排序决定队列顺序');
  } finally {
    await env.deactivate();
  }
});

test('enrichment 持久化后发布 coverRevision + coveredIds，并保留其它 ui.state keys', async () => {
  const env = await setup();
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    const songId = makeStableSongId('lib1', '/a.mp3');
    await waitFor(() =>
      env.published.some(
        (entry) => Array.isArray(entry.coveredIds) && entry.coveredIds.includes(songId),
      ),
    );
    const landed = env.published.find(
      (entry) => Array.isArray(entry.coveredIds) && entry.coveredIds.includes(songId),
    );
    assert.ok(landed);
    assert.ok(landed.coverRevision > 0);
    assert.ok(Object.prototype.hasOwnProperty.call(landed, 'settingsRevision'));
    assert.ok(Object.prototype.hasOwnProperty.call(landed, 'flatScan'));
  } finally {
    await env.deactivate();
  }
});

test('flat.covers 从持久 enrichment 批量返回封面与时长', async () => {
  const cover = new Uint8Array(2000).fill(6);
  const env = await setup({
    propfind: (path) => (path === '/' ? VIEW_XML : ''),
    get: (path) => {
      if (path.endsWith('/s1.mp3')) {
        return {
          status: 206,
          data: id3Tag([
            ['TIT2', id3Text(1, '第二')],
            ['TPE1', id3Text(1, 'a')],
            ['TLEN', id3Text(0, '123000')],
            ['APIC', apicPayload(cover)],
          ]),
        };
      }
      return { status: 404, data: new ArrayBuffer(0) };
    },
  });
  try {
    // Play s1 so its enrichment (cover + duration) lands in the KV store.
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/s1.mp3'], mode: 'now' });
    await tick();

    const s1 = makeStableSongId('lib1', '/s1.mp3');
    const s2 = makeStableSongId('lib1', '/s2.mp3');
    const batch = await env.commands.get('flat.covers')({ ids: [s1, s2] });
    assert.equal(typeof batch.covers[s1], 'string');
    assert.equal(batch.covers[s1].startsWith('data:image/jpeg;base64,'), true, '封面来自持久记录');
    assert.equal(batch.durations[s1], 123000, '时长来自持久记录');
    assert.equal(batch.covers[s2], undefined, '无记录的歌曲不返回封面');
    assert.equal(batch.truncated, false);

    const unknown = await env.commands.get('flat.covers')({ ids: ['webdav-nope'] });
    assert.deepEqual(Object.keys(unknown.covers), []);
    assert.deepEqual(Object.keys(unknown.durations), []);
  } finally {
    await env.deactivate();
  }
});

test('音频源候选：无时长时省略 durationMs 键（宿主校验拒绝 null 值键）', async () => {
  const env = await setup();
  try {
    const track = {
      sourceId: 'webdav:lib1:webdav-abc',
      durationMs: 0,
      data: { p: '/music/a.mp3' },
    };
    const without = env.resolvers.audio.resolve({ track });
    assert.equal(typeof without.url, 'string');
    assert.equal(
      without.url.startsWith('http://user:pass@webdav.local/music/a.mp3'),
      true,
      'URL 指向 WebDAV 文件并携带认证',
    );
    assert.equal(without.quality, 'higher');
    assert.equal(without.sourceKind, 'plugin');
    // The FFI carries an explicit undefined as a null-valued key, which the
    // host candidate validator rejects — the key must be absent entirely.
    assert.equal(Object.prototype.hasOwnProperty.call(without, 'durationMs'), false);

    const withDuration = env.resolvers.audio.resolve({
      track: { ...track, durationMs: 123456 },
    });
    assert.equal(withDuration.durationMs, 123456);
    assert.equal(typeof withDuration.durationMs, 'number');

    // Prefixed sourceId (host queue ingestion) resolves the same way.
    const prefixed = env.resolvers.audio.resolve({
      track: { ...track, sourceId: 'webdav-music/webdav:lib1:webdav-abc' },
    });
    assert.equal(prefixed.url, without.url);
  } finally {
    await env.deactivate();
  }
});

test('flat.covers 超限单封独占一批返回，截断的余量下一批补齐', async () => {
  const env = await setup();
  try {
    // 600K base64 is beyond the 512K batch payload cap but still persistable
    // (under the 1 MiB storage limit): the batch must deliver it alone
    // instead of skipping it forever (the page re-queues truncated ids).
    const big = `data:image/jpeg;base64,${'A'.repeat(600000)}`;
    const small = 'data:image/jpeg;base64,iVBORw0KGgo=';
    env.store.set('enrich:webdav-big', {
      title: '大封面',
      cover: big,
      durationMs: 1000,
      source: 'embedded',
    });
    env.store.set('enrich:webdav-small', {
      title: '小封面',
      cover: small,
      durationMs: 2000,
      source: 'embedded',
    });

    const first = await env.commands.get('flat.covers')({ ids: ['webdav-big', 'webdav-small'] });
    assert.equal(typeof first.covers['webdav-big'], 'string', '超限单封仍整发');
    assert.equal(first.covers['webdav-small'], undefined, '余量不足的后续封面被截断');
    assert.equal(first.truncated, true);
    assert.equal(first.durations['webdav-big'], 1000);

    const second = await env.commands.get('flat.covers')({ ids: ['webdav-small'] });
    assert.equal(second.covers['webdav-small'], small, '截断的封面下一批补齐');
    assert.equal(second.truncated, false);
  } finally {
    await env.deactivate();
  }
});

test('超过宿主存储 1MiB 限制的内嵌封面持久化时丢弃，时长保留', async () => {
  // A ~700KB binary cover base64-encodes to ~933KB, beyond the persisted
  // record cap: writeValue would otherwise fail with the host's "Stored
  // value exceeds 1 MiB" and the whole enrichment (duration included) would
  // silently never land.
  const hugeCover = new Uint8Array(700000).fill(7);
  const env = await setup({
    get: () => ({ status: 206, data: id3WithCover('超大图', hugeCover) }),
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    await tick();
    const songId = makeStableSongId('lib1', '/a.mp3');
    const record = env.store.get(`enrich:${songId}`);
    assert.ok(record, 'enrichment 已持久化');
    assert.equal(record.cover, '', '超限封面从持久记录中丢弃');
    assert.equal(typeof record.durationMs, 'number', '记录其余字段完整写入');
    const batch = await env.commands.get('flat.covers')({ ids: [songId] });
    assert.equal(batch.covers[songId], undefined);
  } finally {
    await env.deactivate();
  }
});

test('时长排序读取真实 durationMs，未知时长在升降序都排最后', async () => {
  const scanXml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
 <d:response><d:href>/a.mp3</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
 <d:response><d:href>/b.mp3</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
 <d:response><d:href>/c.mp3</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
</d:multistatus>`;
  const durations = { '/a.mp3': 300000, '/b.mp3': 100000 };
  const env = await setup({
    propfind: (path) => (path === '/' ? scanXml : ''),
    get: (path) => {
      if (!durations[path]) return { status: 404, data: new ArrayBuffer(0) };
      return { status: 206, data: id3Tag([['TLEN', id3Text(0, String(durations[path]))]]) };
    },
  });
  try {
    await env.commands.get('flat.load')({ libraryId: 'lib1', force: true });
    await waitFor(() => env.published.some((entry) => entry.flatScan && entry.flatScan.done));
    const titles = (result) => result.songs.map((song) => song.title);
    const ascending = await env.commands.get('flat.page')({
      libraryId: 'lib1',
      offset: 0,
      limit: 10,
      sort: 'duration',
      sortDir: 1,
    });
    assert.deepEqual(titles(ascending), ['b', 'a', 'c']);
    const descending = await env.commands.get('flat.page')({
      libraryId: 'lib1',
      offset: 0,
      limit: 10,
      sort: 'duration',
      sortDir: 2,
    });
    assert.deepEqual(titles(descending), ['a', 'b', 'c']);
    const a = ascending.songs.find((song) => song.title === 'a');
    const b = ascending.songs.find((song) => song.title === 'b');
    const c = ascending.songs.find((song) => song.title === 'c');
    assert.equal(a.durationMs, 300000);
    assert.equal(b.durationMs, 100000);
    assert.equal(c.durationMs, 0);
  } finally {
    await env.deactivate();
  }
});

test('single 播放队列模式下目录播放 all=true 播放完整目录，QML 入口同样传 all', async () => {
  const env = await setup({ queueMode: 'single' });
  try {
    await env.commands.get('play')({
      libraryId: 'lib1',
      dir: '/',
      mode: 'now',
      index: 0,
      all: true,
    });
    assert.equal(env.replaces.length, 1);
    assert.equal(env.replaces[0].tracks.length, 2);
  } finally {
    await env.deactivate();
  }

  const qml = readFileSync(
    new URL('../plugins/webdav-music/BrowserPage.qml', import.meta.url),
    'utf8',
  );
  const playFolder = /function playFolder\(path\) \{[\s\S]*?\n    \}/.exec(qml);
  assert.ok(playFolder, 'playFolder 入口存在');
  assert.match(playFolder[0], /all:\s*true/);
});

test('切换资料来源会失效旧 enrichment，并按新的 merge rules 重新生成', async () => {
  const embeddedCover = new Uint8Array(2000).fill(3);
  const env = await setup({
    get: () => ({
      status: 206,
      data: id3Tag([
        ['TIT2', id3Text(1, '标签歌')],
        ['TPE1', id3Text(1, '标签歌手')],
        ['TALB', id3Text(1, '标签专辑')],
        ['TLEN', id3Text(0, '123000')],
        ['APIC', apicPayload(embeddedCover)],
      ]),
    }),
    kugou: (kind) => {
      if (kind === 'search') {
        return {
          kind: 'songs',
          page: {
            items: [
              {
                title: '标签歌',
                artists: [{ name: '标签歌手' }],
                album_title: '酷狗专辑',
                duration_ms: 123000,
                cover_url: 'https://img.kugou.com/cover.jpg',
              },
            ],
          },
        };
      }
      return null;
    },
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    const songId = makeStableSongId('lib1', '/a.mp3');
    const enrichKey = `enrich:${songId}`;
    await waitFor(() => env.store.has(enrichKey));
    assert.equal(env.store.get(enrichKey).source, 'embedded');
    assert.equal(env.kugouCalls.length, 0, '完整内嵌标签时不调用 Kugou');

    await env.commands.get('settings.patch')({ coverLyricSource: 'kugou' });
    assert.equal(env.store.has(enrichKey), false, '旧 source mode 的记录被清理');
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    await waitFor(() => env.store.get(enrichKey)?.source === 'kugou');
    assert.ok(
      env.kugouCalls.some((call) => call.kind === 'search'),
      '新模式重新请求 Kugou',
    );
    const track = env.replaces[env.replaces.length - 1].tracks[0];
    assert.equal(track.album, '酷狗专辑');
    assert.equal(track.artist, '标签歌手');
    assert.equal(track.cover, 'https://img.kugou.com/cover.jpg');
  } finally {
    await env.deactivate();
  }
});

test('两首歌曲的在线歌词并发持久化时 record 与 lyrIndex 都不丢', async () => {
  const lyricDoc = { lines: [{ text: '歌词', start_ms: 1000, words: [] }] };
  const env = await setup({
    kugou: (kind) => {
      if (kind === 'search') return { kind: 'songs', page: { items: [{ duration_ms: 3000 }] } };
      if (kind === 'lyricCandidatesByKeywords')
        return [
          { source_id: 'k1', access_key: 'ak', word_timed: false, scrollable: true, score: 5 },
        ];
      if (kind === 'lyric') return lyricDoc;
      return null;
    },
  });
  try {
    const resolver = env.resolvers.lyrics;
    const trackFor = (name) => ({
      id: makeStableSongId('lib1', `/${name}.mp3`),
      sourceId: `webdav:lib1:${makeStableSongId('lib1', `/${name}.mp3`)}`,
      data: { p: `/${name}.mp3` },
      title: name,
      artist: '',
      durationMs: 3000,
    });
    await Promise.all([
      resolver.resolve({ track: trackFor('one'), durationMs: 3000 }),
      resolver.resolve({ track: trackFor('two'), durationMs: 3000 }),
    ]);
    await waitFor(() => {
      const index = env.store.get('lyrIndex');
      return Array.isArray(index) && index.length === 2;
    });
    const ids = env.store.get('lyrIndex').slice().sort();
    assert.equal(env.store.has(`lyr:${ids[0]}`), true);
    assert.equal(env.store.has(`lyr:${ids[1]}`), true);
  } finally {
    await env.deactivate();
  }
});

test('Kugou enrichment 在候选中选择最佳匹配，而不是固定取第一条', async () => {
  const env = await setup({
    kugou: (kind) => {
      if (kind !== 'search') return null;
      return {
        kind: 'songs',
        page: {
          items: [
            {
              title: 'Completely Different',
              artists: [{ name: 'Other' }],
              album_title: 'Wrong',
              duration_ms: 999000,
              cover_url: 'wrong',
            },
            {
              title: 'a',
              artists: [{ name: 'Artist' }],
              album_title: 'Right',
              duration_ms: 123000,
              cover_url: 'right',
            },
          ],
        },
      };
    },
  });
  try {
    await env.commands.get('play')({ libraryId: 'lib1', paths: ['/a.mp3'], mode: 'now' });
    const track = env.replaces[0].tracks[0];
    assert.equal(track.album, 'Right');
    assert.equal(track.cover, 'right');
    assert.equal(track.durationMs, 123000);
  } finally {
    await env.deactivate();
  }
});
