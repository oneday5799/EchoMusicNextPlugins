// Guard tests for the embedded-tag / LRC formatting boundary of webdav-music:
// ID3v2.2 three-char frames, ID3v2.3 tag-level unsynchronisation, the v2.4
// extended-header offset, v2.4 frame-level unsynchronisation + data length
// indicator, and the non-finite LRC timestamps. Every sample is hand-built from
// bytes so the suite needs no external media.
//
// The two "正例锁定" cases pin pre-fix output literals: files that already
// parsed correctly must stay byte-identical after the unsync work, so the
// expectations below were captured from the parser before the change and are
// written as literals on purpose (a recomputed value would not catch anything).

import assert from 'node:assert/strict';
import test from 'node:test';
import { coverDataUrl, parseAudioTags } from '../plugins/webdav-music/src/tags.ts';
import { buildLrcFromKugou, formatLrcTime } from '../plugins/webdav-music/src/lrc.ts';
import { utf8Encode } from '../plugins/webdav-music/src/codec.ts';

function utf8(text) {
  return utf8Encode(text);
}

function concat(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function syncsafeBytes(value) {
  return new Uint8Array([
    (value >>> 21) & 127,
    (value >>> 14) & 127,
    (value >>> 7) & 127,
    value & 127,
  ]);
}

/** ID3 text frame payload: encoding byte (1 = UTF-16 with BOM) then the text. */
function textPayload(text, encoding) {
  if (encoding === 1) {
    const body = new Uint8Array(3 + text.length * 2);
    body[0] = 1;
    body[1] = 0xff;
    body[2] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      body[3 + i * 2] = text.charCodeAt(i) & 0xff;
      body[4 + i * 2] = text.charCodeAt(i) >> 8;
    }
    return body;
  }
  return concat([new Uint8Array([encoding]), utf8(text)]);
}

/** v2.3 / v2.4 frame: 4-char id, 4-byte size, 2 flag bytes, then content. */
function id3Frame(id, payload, major = 3) {
  const head = new Uint8Array(10);
  for (let i = 0; i < 4; i++) head[i] = id.charCodeAt(i);
  if (major === 4) {
    head.set(syncsafeBytes(payload.length), 4);
  } else {
    head[4] = (payload.length >>> 24) & 0xff;
    head[5] = (payload.length >>> 16) & 0xff;
    head[6] = (payload.length >>> 8) & 0xff;
    head[7] = payload.length & 0xff;
  }
  return concat([head, payload]);
}

/** Same layout for v2.4 where the second flag byte carries format flags. */
function id3Frame24(id, formatFlags, payload) {
  const frame = id3Frame(id, payload, 4);
  frame[9] = formatFlags;
  return frame;
}

/** v2.2 frame: 3-char id plus a 24-bit size, no flag bytes. */
function id3Frame22(id, payload) {
  const head = new Uint8Array(6);
  for (let i = 0; i < 3; i++) head[i] = id.charCodeAt(i);
  head[3] = (payload.length >>> 16) & 0xff;
  head[4] = (payload.length >>> 8) & 0xff;
  head[5] = payload.length & 0xff;
  return concat([head, payload]);
}

function id3Header(major, bodyLength, flags = 0) {
  const header = new Uint8Array(10);
  header[0] = 0x49;
  header[1] = 0x44;
  header[2] = 0x33;
  header[3] = major;
  header[5] = flags;
  header.set(syncsafeBytes(bodyLength), 6);
  return header;
}

/** APIC (v2.3/v2.4) content: encoding, mime, terminator, picture type, empty
 * description terminator, then the image bytes. */
function apicPayload(mime, image) {
  const m = utf8(mime);
  const out = new Uint8Array(1 + m.length + 3 + image.length);
  out[0] = 0;
  out.set(m, 1);
  out[1 + m.length] = 0;
  out[2 + m.length] = 3; // front cover
  out[3 + m.length] = 0; // empty latin-1 description
  out.set(image, 4 + m.length);
  return out;
}

/** PIC (v2.2) content: encoding, fixed 3-char format, picture type, empty
 * description terminator, then the image bytes. */
function picPayload(format, image) {
  const out = new Uint8Array(1 + 3 + 2 + image.length);
  out[0] = 0;
  out.set(utf8(format), 1);
  out[4] = 3;
  out[5] = 0;
  out.set(image, 6);
  return out;
}

function usltPayload(text) {
  const lyric = textPayload(text, 1).slice(1); // keep BOM + utf-16 payload
  const out = new Uint8Array(6 + lyric.length);
  out[0] = 1;
  out.set(utf8('chi'), 1);
  out[4] = 0;
  out[5] = 0;
  out.set(lyric, 6);
  return out;
}

/** Writer side of unsynchronisation: a 0x00 follows *every* 0xFF byte, which is
 * why the UTF-16 BOM (FF FE) also grows an escape byte. */
function unsynchronise(bytes) {
  const out = [];
  for (const byte of bytes) {
    out.push(byte);
    if (byte === 0xff) out.push(0x00);
  }
  return new Uint8Array(out);
}

function snapshot(tags) {
  if (!tags) return null;
  return {
    title: tags.title,
    artist: tags.artist,
    album: tags.album,
    durationMs: tags.durationMs,
    coverMime: tags.coverMime,
    coverData: tags.coverData ? Array.from(tags.coverData) : null,
    lyric: tags.lyric,
  };
}

// JPEG-ish stand-in whose markers include the 0xFF 0x00 pair that writers must
// escape: harmless when the tag is not unsynchronised, fatal when it is.
const art = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0x00, 0x4a, 0x46, 0x00, 0xff, 0x00, 0xd9,
]);
const artLiteral = [255, 216, 255, 224, 0, 16, 255, 0, 74, 70, 0, 255, 0, 217];

test('正例锁定：v2.3 无 unsync 标签（封面含 0xFF 0x00）逐字节不变', () => {
  const frames = concat([
    id3Frame('TIT2', textPayload('白噪声练习曲', 1)),
    id3Frame('TPE1', textPayload('Aurora', 1)),
    id3Frame('TALB', textPayload('夜航', 1)),
    id3Frame('TLEN', textPayload('213456', 0)),
    id3Frame('APIC', apicPayload('image/jpeg', art)),
    id3Frame('USLT', usltPayload('[00:01.00]第一段')),
  ]);
  const tags = parseAudioTags(concat([id3Header(3, frames.length, 0x00), frames]));
  assert.deepEqual(snapshot(tags), {
    title: '白噪声练习曲',
    artist: 'Aurora',
    album: '夜航',
    durationMs: 213456,
    coverMime: 'image/jpeg',
    coverData: artLiteral,
    lyric: '[00:01.00]第一段',
  });
  // Unset tag-level flag must not strip the escape bytes from the image.
  assert.deepEqual(Array.from(tags.coverData), Array.from(art));
  assert.ok(coverDataUrl(tags).startsWith('data:image/jpeg;base64,'));
});

test('正例锁定：v2.4 syncsafe 帧尺寸无帧级标志时逐字节不变', () => {
  const frames = concat([
    id3Frame('TIT2', textPayload('Syncsafe title', 3), 4),
    id3Frame('TPE1', textPayload('Syncsafe artist', 3), 4),
    id3Frame('APIC', apicPayload('image/png', art), 4),
  ]);
  const tags = parseAudioTags(concat([id3Header(4, frames.length, 0x00), frames]));
  assert.deepEqual(snapshot(tags), {
    title: 'Syncsafe title',
    artist: 'Syncsafe artist',
    album: '',
    durationMs: 0,
    coverMime: 'image/png',
    coverData: artLiteral,
    lyric: '',
  });
});

test('v2.3 标签级 unsynchronisation：恢复后续帧与封面字节', () => {
  const raw = concat([
    id3Frame('APIC', apicPayload('image/jpeg', art)),
    id3Frame('TIT2', textPayload('未同步标签', 1)),
    id3Frame('TPE1', textPayload('Keeper', 1)),
  ]);
  const body = unsynchronise(raw);
  assert.ok(body.length > raw.length);
  const tags = parseAudioTags(concat([id3Header(3, body.length, 0x80), body]));
  assert.deepEqual(snapshot(tags), {
    title: '未同步标签',
    artist: 'Keeper',
    album: '',
    durationMs: 0,
    coverMime: 'image/jpeg',
    coverData: artLiteral,
    lyric: '',
  });
});

test('v2.2 三字符 ID：TT2/TP1/TAL/PIC 可解析', () => {
  const frames = concat([
    id3Frame22('TT2', textPayload('Legacy title', 1)),
    id3Frame22('TP1', textPayload('Legacy artist', 1)),
    id3Frame22('TAL', textPayload('Legacy album', 1)),
    id3Frame22('PIC', picPayload('JPG', art)),
  ]);
  const tags = parseAudioTags(concat([id3Header(2, frames.length, 0x00), frames]));
  assert.deepEqual(snapshot(tags), {
    title: 'Legacy title',
    artist: 'Legacy artist',
    album: 'Legacy album',
    durationMs: 0,
    coverMime: 'image/jpg',
    coverData: artLiteral,
    lyric: '',
  });
});

test('v2.2 标签级 unsynchronisation 同样先恢复再走帧', () => {
  const raw = concat([
    id3Frame22('PIC', picPayload('PNG', art)),
    id3Frame22('TT2', textPayload('旧版未同步', 1)),
  ]);
  const body = unsynchronise(raw);
  const tags = parseAudioTags(concat([id3Header(2, body.length, 0x80), body]));
  assert.equal(tags.title, '旧版未同步');
  assert.equal(tags.coverMime, 'image/png');
  assert.deepEqual(Array.from(tags.coverData), Array.from(art));
});

test('v2.4 扩展头声明长度含自身四字节', () => {
  // Declared 6 counts the four length bytes, so the first frame sits at 10+6.
  const ext = concat([syncsafeBytes(6), new Uint8Array([1, 0])]);
  const frame = id3Frame('TIT2', textPayload('扩展头标题', 3), 4);
  const tags = parseAudioTags(concat([id3Header(4, ext.length + frame.length, 0x40), ext, frame]));
  assert.equal(tags.title, '扩展头标题');
});

test('v2.3 扩展头声明长度不含自身四字节', () => {
  // v2.3 keeps a plain 32-bit size that excludes the length bytes themselves:
  // declared 6 = 2 flag bytes + 4 padding bytes, so the frame sits at 10+4+6.
  const size = new Uint8Array([0, 0, 0, 6]);
  const ext = concat([size, new Uint8Array([0, 0, 0, 0, 0, 0])]);
  const frame = id3Frame('TIT2', textPayload('v23扩展头', 1), 3);
  const tags = parseAudioTags(concat([id3Header(3, ext.length + frame.length, 0x40), ext, frame]));
  assert.equal(tags.title, 'v23扩展头');
});

test('v2.4 帧级 unsynchronisation 与数据长度指示器', () => {
  const payload = apicPayload('image/jpeg', art);
  // Frame size counts stored bytes (escape nulls + 4-byte length indicator).
  const body = concat([syncsafeBytes(payload.length), unsynchronise(payload)]);
  const cover = id3Frame24('APIC', 0x03, body);
  const tail = id3Frame('TIT2', textPayload('帧级未同步', 3), 4);
  const tags = parseAudioTags(
    concat([id3Header(4, cover.length + tail.length, 0x00), cover, tail]),
  );
  assert.deepEqual(snapshot(tags), {
    title: '帧级未同步',
    artist: '',
    album: '',
    durationMs: 0,
    coverMime: 'image/jpeg',
    coverData: artLiteral,
    lyric: '',
  });
});

test('损坏或越界的帧尺寸止于首个异常帧并保留已读字段', () => {
  const first = id3Frame('TIT2', textPayload('保留标题', 1));
  const broken = id3Frame('TALB', textPayload('越界专辑', 1));
  broken[4] = 0xff; // declared size far beyond the tag body
  const body = concat([first, broken, id3Frame('TPE1', textPayload('丢失歌手', 1))]);
  const tags = parseAudioTags(concat([id3Header(3, body.length, 0x00), body]));
  assert.equal(tags.title, '保留标题');
  assert.equal(tags.album, '');
  assert.equal(tags.artist, '');
});

test('formatLrcTime 拒绝非有限时间戳', () => {
  assert.equal(formatLrcTime(0), '[00:00.00]');
  assert.equal(formatLrcTime(65432), '[01:05.43]');
  assert.equal(formatLrcTime('1000'), '[00:01.00]'); // numeric strings still work
  for (const value of [NaN, Infinity, -Infinity, undefined, null, 'abc', {}]) {
    const stamp = formatLrcTime(value);
    assert.ok(!stamp.includes('NaN'), `unexpected NaN stamp for ${String(value)}`);
    assert.ok(!stamp.includes('Infinity'), `unexpected Infinity stamp for ${String(value)}`);
  }
  assert.equal(formatLrcTime(NaN), '');
});

test('buildLrcFromKugou 对无效行时间戳退回纯文本行', () => {
  const built = buildLrcFromKugou({
    lines: [
      { start_ms: NaN, text: '无时间戳', translation: 'no stamp', words: [] },
      { start_ms: Infinity, text: '', words: [] },
      { start_ms: 1000, text: '有时间戳', translation: 'kept', words: [] },
    ],
  });
  assert.ok(!built.content.includes('NaN'));
  assert.ok(!built.content.includes('Infinity'));
  assert.equal(built.content, '无时间戳\n\n[00:01.00]有时间戳');
  assert.equal(built.translation, 'no stamp\n\n[00:01.00]kept');
});

test('buildLrcFromKugou 对无效字时间戳跳过字级 body', () => {
  const all = buildLrcFromKugou({
    lines: [{ start_ms: 1000, text: '句子', words: [{ start_ms: undefined, text: '字' }] }],
  });
  assert.equal(all.content, '[00:01.00]句子');
  const partial = buildLrcFromKugou({
    lines: [
      {
        start_ms: 1000,
        text: '句子',
        words: [
          { start_ms: 1000, text: '句' },
          { start_ms: Infinity, text: '子' },
        ],
      },
    ],
  });
  assert.equal(partial.content, '[00:01.00]句子');
  assert.ok(!partial.content.includes('NaN'));
  assert.ok(!partial.content.includes('Infinity'));
  // Word tracks whose stamps are all usable keep the per-word body.
  const good = buildLrcFromKugou({
    lines: [
      {
        start_ms: 1000,
        text: '句子',
        words: [
          { start_ms: 1000, text: '句' },
          { start_ms: 1400, text: '子' },
        ],
      },
    ],
  });
  assert.equal(good.content, '[00:01.00]<[00:01.00]>句<[00:01.40]>子');
});

/** APIC content with an explicit UTF-16LE description and optional terminator. */
function apicUtf16(mime, description, image, terminated) {
  const m = utf8(mime);
  const desc = new Uint8Array(description.length * 2);
  for (let i = 0; i < description.length; i += 1) {
    desc[i * 2] = description.charCodeAt(i) & 0xff;
    desc[i * 2 + 1] = 0;
  }
  const tail = terminated ? new Uint8Array([0, 0]) : new Uint8Array(0);
  return concat([new Uint8Array([2]), m, new Uint8Array([0, 3]), desc, tail, image]);
}

test('APIC UTF-16 描述缺 00 00 终止符时判为不可读，不把描述当图像', () => {
  const image = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
  const broken = parseAudioTags(
    concat([
      id3Header(3, id3Frame('APIC', apicUtf16('image/jpeg', 'Cov', image, false)).length),
      id3Frame('APIC', apicUtf16('image/jpeg', 'Cov', image, false)),
    ]),
  );
  assert.notEqual(broken, null);
  assert.equal(broken.coverData, null);
  assert.equal(broken.coverMime, '');

  const intact = parseAudioTags(
    concat([
      id3Header(3, id3Frame('APIC', apicUtf16('image/jpeg', 'Cov', image, true)).length),
      id3Frame('APIC', apicUtf16('image/jpeg', 'Cov', image, true)),
    ]),
  );
  assert.deepEqual([...intact.coverData], [0x01, 0x02, 0x03, 0x04]);
  assert.equal(intact.coverMime, 'image/jpeg');
});
