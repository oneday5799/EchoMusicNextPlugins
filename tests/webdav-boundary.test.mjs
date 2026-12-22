// Boundary tests for the objects webdav-music hands to host validators.
//
// Two host gates reject a whole call — not one bad row — when a single field
// is out of contract: EchoPluginPlaylist::parse for queue tracks and the
// Source::Document branch of LyricParser for lyric payloads. Neither gate is
// expressible in the SDK types (`?: string | undefined` accepts a key whose
// value is undefined, and Qt turns that key into an invalid QVariant), so a
// regression here is invisible to tsc and shows up to the user as "adding the
// queue did nothing".
//
// These mirrors are transcribed from the host sources rather than invented:
//   EchoMusicNext/modules/EchoMusic/PluginSdk/EchoPluginPlaylist.cpp:48-144
// Each case is paired with a reverse control, because a mirror that cannot
// fail is indistinguishable from no mirror at all.
// Run through the repo test script, which registers the echo:plugin-sdk hook.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  QUEUE_COVER_LIMIT,
  QUEUE_TEXT_LIMIT,
  buildQueueTrack,
  makeSongId,
  makeSourceId,
  parseSourceId,
} from '../plugins/webdav-music/src/library.ts';

const TRACK_FIELDS = [
  'id',
  'hash',
  'title',
  'artist',
  'album',
  'cover',
  'albumId',
  'songId',
  'durationMs',
  'sourceId',
  'data',
];
const ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,512}$/;
const HASH_PATTERN = /^[a-fA-F0-9]{32}$/;
const SOURCE_PATTERN = /^[a-zA-Z0-9_.:/-]{1,256}$/;
const TEXT_LIMITS = { title: 1024, artist: 1024, album: 1024, cover: 16384 };
const MAX_TRACKS = 10000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

/** Qt's QVariant::toULongLong: surrounding whitespace is skipped, a sign or a
 * non-digit fails, and anything above the 64-bit range fails too. */
function qtToULongLong(value) {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const big = BigInt(trimmed);
  if (big > 18446744073709551615n) return null;
  return big;
}

function sameVariant(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return Number.isNaN(a) && Number.isNaN(b);
  const aList = Array.isArray(a);
  if (aList !== Array.isArray(b)) return false;
  if (aList) {
    return a.length === b.length && a.every((item, i) => sameVariant(item, b[i]));
  }
  const keys = Object.keys(a);
  // An own key whose value is undefined survives Object.keys but not the JSON
  // round trip, which is exactly how it becomes a dropped entry on the way
  // back through QJsonObject and fails the host's inequality test.
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameVariant(a[key], b[key]))
  );
}

function jsonRoundTrips(value) {
  try {
    return sameVariant(value, JSON.parse(JSON.stringify(value)));
  } catch {
    return false;
  }
}

/**
 * EchoPluginPlaylist::parse, verbatim. Returns '' on acceptance (the host's
 * own success sentinel) and the host's message otherwise, so a failure reads
 * like the log line a user would paste.
 */
function hostParseQueueTracks(values, { audioSourceCapability = true } = {}) {
  if (values.length > MAX_TRACKS) return `tracks count ${values.length} exceeds limit 10000`;
  const bytes = Buffer.byteLength(JSON.stringify(values), 'utf8');
  if (bytes > MAX_JSON_BYTES) {
    return `tracks JSON byte length ${bytes} exceeds limit 4194304`;
  }
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    const invalid = (field, reason) => `tracks[${index}].${field} ${reason}`;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return `tracks[${index}] must be an object`;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (!TRACK_FIELDS.includes(key)) {
        return `tracks[${index}] contains an unsupported field: ${key.slice(0, 64)}`;
      }
      // An own key holding undefined reaches C++ as an invalid QVariant, which
      // is not QString, so it fails the same check a number would.
      if (key !== 'durationMs' && key !== 'data' && typeof entry !== 'string') {
        return invalid(key, 'must be a string');
      }
    }
    if (Object.hasOwn(value, 'data')) {
      const data = value.data;
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return invalid('data', 'must be a JSON object');
      }
      if (!jsonRoundTrips(data)) return invalid('data', 'must be a JSON object');
    }
    const id = value.id === undefined ? '' : String(value.id);
    if (!ID_PATTERN.test(id)) {
      return invalid(
        'id',
        'must contain 1..512 letters, digits, underscores, dots, colons or hyphens',
      );
    }
    for (const field of ['title', 'artist', 'album', 'cover']) {
      if (!Object.hasOwn(value, field)) continue;
      const length = value[field].length;
      const limit = TEXT_LIMITS[field];
      if (length > limit) return invalid(field, `length ${length} exceeds limit ${limit}`);
    }
    if (Object.hasOwn(value, 'durationMs')) {
      const duration = value.durationMs;
      if (typeof duration !== 'number' || !Number.isFinite(duration)) {
        return invalid('durationMs', 'must be a number');
      }
      if (duration < 0 || duration > 86400000) {
        return invalid('durationMs', 'must be finite and within 0..86400000');
      }
    }
    for (const field of ['albumId', 'songId']) {
      if (!Object.hasOwn(value, field)) continue;
      const number = value[field];
      if (typeof number !== 'string' || qtToULongLong(number) === null) {
        return invalid(field, 'must be an unsigned integer string');
      }
    }
    const hash = value.hash === undefined ? '' : String(value.hash);
    if (hash === '') {
      if (!audioSourceCapability) {
        return invalid('sourceId', 'requires audioSource capability for a track without hash');
      }
      const sourceId = value.sourceId === undefined ? '' : String(value.sourceId);
      if (!SOURCE_PATTERN.test(sourceId)) {
        return invalid(
          'sourceId',
          'must contain 1..256 letters, digits, underscores, dots, colons, slashes or hyphens',
        );
      }
    } else if (!HASH_PATTERN.test(hash)) {
      return invalid('hash', 'must contain 32 hexadecimal characters');
    }
  }
  return '';
}

function assertHostTracks(tracks, label, options) {
  const failure = hostParseQueueTracks(tracks, options);
  assert.equal(failure, '', `${label}: 宿主拒绝整批入队 — ${failure}`);
}

/** Mirror of the plugin's own enrichment cover cap (entry.ts:1300). */
function capCover(cover) {
  return cover && cover.length <= QUEUE_COVER_LIMIT ? cover : '';
}

function song(over) {
  const libraryId = over.libraryId ?? 'lib-abc-1';
  const path = over.path ?? '/歌手/专辑/曲名.mp3';
  return {
    id: over.id ?? makeSongId(libraryId, path),
    sourceId: over.sourceId ?? makeSourceId(libraryId, over.id ?? makeSongId(libraryId, path)),
    path,
    libraryId,
    title: over.title ?? '曲名',
    artist: over.artist ?? '歌手',
    album: over.album ?? '专辑',
    durationMs: over.durationMs ?? 213_456,
    size: over.size ?? 8_123_456,
    remoteVersion: over.remoteVersion ?? 'etag',
  };
}

test('buildQueueTrack 的产物过得了宿主队列校验（含全 undefined 的 extras）', () => {
  const base = song({});
  const cases = [
    ['最小白名单', buildQueueTrack(base)],
    ['无 extras 参数', buildQueueTrack(base, undefined)],
    ['extras 为 null', buildQueueTrack(base, null)],
    [
      'extras 字段全 undefined',
      buildQueueTrack(base, { title: undefined, artist: undefined, album: undefined }),
    ],
    [
      'extras 空串',
      buildQueueTrack(base, { title: '', artist: '', album: '', cover: '', durationMs: 0 }),
    ],
    [
      'extras 全量',
      buildQueueTrack(base, {
        title: '标签标题',
        artist: '标签歌手',
        album: '标签专辑',
        cover: capCover('data:image/jpeg;base64,' + 'A'.repeat(9000)),
        durationMs: 198_765.4,
      }),
    ],
    [
      '代理对与 emoji',
      buildQueueTrack(song({ title: '🎵 𠀀 名字', artist: '花*q – _ : .'.repeat(3) })),
    ],
    [
      '超长文本被夹到宿主上限',
      buildQueueTrack(base, {
        title: '标'.repeat(5000),
        artist: 'a'.repeat(4096),
        album: 'z'.repeat(9000),
      }),
    ],
    ['未知时长（0）不写字段', buildQueueTrack(song({ durationMs: 0, title: 'x', artist: 'y' }))],
    ['超大时长恰好卡在上限', buildQueueTrack(base, { durationMs: 86_400_000 })],
  ];
  for (const [label, track] of cases) {
    assertHostTracks([track], label);
    // hash 缺省时宿主按 audioSource 能力走 sourceId 分支，webdav 有此能力。
    assertHostTracks([track], `${label}（无 hash 路径）`, { audioSourceCapability: true });
  }
});

test('批量入队也在宿主计数与字节预算内', () => {
  const tracks = [];
  for (let i = 0; i < MAX_TRACKS; i += 1) {
    tracks.push(buildQueueTrack(song({ path: `/库/${String(i).padStart(5, '0')}.mp3` })));
  }
  assertHostTracks(tracks, '10000 首整批');
  // 封面拉满时同样的条数会越过 4 MiB，这正是 entry.ts 按字节分批的理由。
  const fat = tracks.slice(0, 400).map((track) => ({
    ...track,
    cover: capCover('d'.repeat(QUEUE_COVER_LIMIT)),
  }));
  const fatBytes = Buffer.byteLength(JSON.stringify(fat), 'utf8');
  assert.ok(fatBytes > MAX_JSON_BYTES, `取样应越过宿主预算，实为 ${fatBytes}`);
  assert.ok(
    hostParseQueueTracks(fat).includes('exceeds limit 4194304'),
    '镜像门必须按整批字节数拒绝',
  );
  assertHostTracks(fat.slice(0, 200), '预算内的满封面分批');
});

test('镜像的宿主队列门拒得掉越界曲目', () => {
  const good = buildQueueTrack(song({}));
  const rejects = [
    ['多余字段', { ...good, lyrics: 'x' }, 'unsupported field'],
    ['undefined 值键（FFI 陷阱）', { ...good, title: undefined }, 'must be a string'],
    ['数字标题', { ...good, title: 42 }, 'must be a string'],
    ['null 标题', { ...good, title: null }, 'must be a string'],
    ['id 含空格', { ...good, id: 'webdav 1234' }, 'letters, digits'],
    ['id 含中文', { ...good, id: '曲库-1' }, 'letters, digits'],
    ['id 超 512', { ...good, id: 'w'.repeat(513) }, 'letters, digits'],
    ['空 id', { ...good, id: '' }, 'letters, digits'],
    ['hash 少一位', { ...good, hash: 'f'.repeat(31) }, 'must contain 32 hexadecimal characters'],
    ['hash 含非十六进制', { ...good, hash: 'z'.repeat(32) }, 'must contain 32 hexadecimal'],
    [
      'sourceId 含中文（无 hash 时）',
      { ...good, sourceId: 'webdav:个人云:abc' },
      'letters, digits, underscores, dots, colons, slashes',
    ],
    ['无 audioSource 能力', { ...good }, 'requires audioSource capability'],
    ['albumId 非数字串', { ...good, albumId: '12a' }, 'must be an unsigned integer string'],
    ['albumId 为数字', { ...good, albumId: 12 }, 'must be a string'],
    [
      'albumId 超 64 位',
      { ...good, albumId: '99999999999999999999999' },
      'must be an unsigned integer string',
    ],
    ['durationMs 越上限', { ...good, durationMs: 86_400_001 }, 'within 0..86400000'],
    ['durationMs 负数', { ...good, durationMs: -1 }, 'within 0..86400000'],
    ['durationMs 非数字', { ...good, durationMs: '1000' }, 'must be a number'],
    ['标题超 1024', { ...good, title: 'a'.repeat(1025) }, 'exceeds limit 1024'],
    ['封面超 16384', { ...good, cover: 'a'.repeat(16385) }, 'exceeds limit 16384'],
    ['data 是数组', { ...good, data: ['/a.mp3'] }, 'must be a JSON object'],
    [
      'data 含 undefined 键',
      { ...good, data: { p: '/a.mp3', l: undefined } },
      'must be a JSON object',
    ],
    ['曲目不是对象', ['x'], 'must be an object'],
  ];
  for (const [label, track, needle] of rejects) {
    const message = hostParseQueueTracks([track], {
      audioSourceCapability: label !== '无 audioSource 能力',
    });
    assert.notEqual(message, '', `${label}: 镜像门漏判`);
    assert.ok(message.includes(needle), `${label}: 报错应含「${needle}」，实为「${message}」`);
  }
  assert.ok(
    hostParseQueueTracks(new Array(MAX_TRACKS + 1).fill(good)).includes('exceeds limit 10000'),
    '超出 10000 首要拒',
  );
});

test('插件自留余量钉在宿主上限之内', () => {
  // Widening either constant past the host cap silently breaks whole-batch
  // enqueue, so the margin is part of the contract.
  assert.ok(QUEUE_TEXT_LIMIT <= TEXT_LIMITS.title, '文本夹取必须先于宿主 1024 上限');
  assert.ok(QUEUE_COVER_LIMIT < TEXT_LIMITS.cover, '封面余量必须低于宿主 16384 上限');
  const track = buildQueueTrack(song({}), {
    title: '标'.repeat(4000),
    cover: capCover('x'.repeat(20000)),
  });
  assert.equal(track.title.length, QUEUE_TEXT_LIMIT);
  assert.equal(Object.hasOwn(track, 'cover'), false, '越界封面应整条丢弃而非截断');
  assertHostTracks([track], '夹取后的曲目');
});

test('sourceId 与 id 形态始终过得了宿主格式校验', () => {
  // 用户在 Settings.qml 里随便起「名称」，但入库用的 id 由插件自己铸造
  // （`lib-<base36 时间>-<base36 随机>`），所以宿主字符集与 256 上限都留有余量。
  const minted = (suffix) => /^lib-[0-9a-z]+-[0-9a-z]+$/.test(suffix);
  const libraryIds = ['lib-mk3f7a2b-1f9c', 'lib-0-0', `lib-${'z'.repeat(40)}-${'y'.repeat(12)}`];
  for (const libraryId of libraryIds) {
    const id = makeSongId(libraryId, '/中文/专辑 Ⅱ/track #7.flac');
    const sourceId = makeSourceId(libraryId, id);
    assert.match(id, ID_PATTERN);
    assert.match(sourceId, SOURCE_PATTERN);
    assert.ok(sourceId.length <= 256, `sourceId 超出宿主长度上限：${sourceId.length}`);
    const round = parseSourceId(sourceId);
    assert.deepEqual(round, { libraryId, songId: id }, 'sourceId 必须可反解');
    assertHostTracks([buildQueueTrack(song({ libraryId, id, sourceId }))], `库 ${libraryId}`);
  }
  assert.ok(minted(libraryIds[0]), '库 id 形态即余量前提');
  // 宿主会把无 hash 曲目的 sourceId 改写成「<pluginId>/webdav:…」再交给解析器。
  const rewritten = parseSourceId('webdav-music/webdav:lib-a:webdav-deadbeef');
  assert.deepEqual(rewritten, { libraryId: 'lib-a', songId: 'webdav-deadbeef' });
});
