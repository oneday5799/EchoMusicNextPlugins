import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PNG } from 'pngjs';
import {
  base64Decode,
  decodeDataUrl,
  encodePng,
  toArrayBuffer,
  utf8Decode,
  utf8Encode,
} from '../plugins/echo-remote-win/src/bytes.ts';
import { activate } from '../plugins/echo-remote-win/src/entry.ts';
import { createQtHost } from '../plugins/echo-remote-win/src/host.ts';
import { PAGE_HTML } from '../plugins/echo-remote-win/src/page.ts';
import {
  BRIDGE_VERSION,
  clampNumber,
  formatCoverUrl,
  hashText,
  lanUrl,
  mapSearchSong,
  normalizeAccent,
  placeholderSvg,
  PLAY_MODES,
  playModeIndex,
  PLUGIN_VERSION,
  queryValue,
  SEARCH_PAGE_SIZE,
  trackKeyOf,
  VOLUME_MAX,
} from '../plugins/echo-remote-win/src/protocol.ts';
import { createRemote } from '../plugins/echo-remote-win/src/service.ts';
import {
  clampPort,
  DEFAULT_PORT,
  DEFAULT_SETTINGS,
  normalizeSettings,
} from '../plugins/echo-remote-win/src/settings.ts';

const PLUGIN_ROOT = new URL('../plugins/echo-remote-win/', import.meta.url);
const readPlugin = (name) => readFileSync(new URL(name, PLUGIN_ROOT), 'utf8');
const encode = (value) => new TextEncoder().encode(JSON.stringify(value)).buffer;

// echo:plugin-sdk 的 awaitOperation 只接受 EchoPluginOperation 形状的对象。
const op = (result) => ({ state: 2, result });
const opReject = (message, errorCode = 'test') => ({
  state: 3,
  result: undefined,
  errorMessage: message,
  errorCode,
});

async function drain(turns = 40) {
  for (let n = 0; n < turns; n += 1) await Promise.resolve();
}

function signal() {
  const callbacks = [];
  return {
    connect: (f) => callbacks.push(f),
    disconnect: (f) => {
      const at = callbacks.indexOf(f);
      if (at >= 0) callbacks.splice(at, 1);
    },
    emit: (payload) => callbacks.slice().forEach((f) => f(payload)),
    count: () => callbacks.length,
  };
}

/** 宿主还没给结果的 op：测试显式 resolve，模拟用户停在授权弹窗。 */
function pendingOp() {
  const completed = signal();
  const operation = {
    state: 0,
    result: undefined,
    errorMessage: '',
    errorCode: '',
    completed: {
      connect: (f) => completed.connect(f),
      disconnect: (f) => completed.disconnect(f),
    },
  };
  return {
    operation,
    resolve: (result) => {
      operation.state = 2;
      operation.result = result;
      completed.emit();
    },
  };
}

// ---------- settings.ts ----------

test('clampPort rounds and clamps into 1024..65535, falling back to the default port', () => {
  assert.equal(clampPort(1987.6), 1988);
  assert.equal(clampPort(80), 1024);
  assert.equal(clampPort(70000), 65535);
  assert.equal(clampPort('2400'), 2400);
  assert.equal(clampPort('abc'), DEFAULT_PORT);
  assert.equal(clampPort(undefined), DEFAULT_PORT);
  assert.equal(clampPort(NaN), DEFAULT_PORT);
});

test('normalizeSettings fills defaults for missing or mistyped fields', () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings([]), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings({ port: 2000, autoStart: false }), {
    port: 2000,
    autoStart: false,
  });
  // autoStart 只认布尔：字符串 "true" 不能被当成开启，回退默认的关闭
  assert.deepEqual(normalizeSettings({ port: 10, autoStart: 'true' }), {
    port: 1024,
    autoStart: false,
  });
});

// ---------- protocol.ts ----------

test('clampNumber, queryValue and playModeIndex are strict about their input', () => {
  assert.equal(clampNumber('12.5', 0, 10, 1), 10);
  assert.equal(clampNumber(-3, 0, 10, 1), 0);
  assert.equal(clampNumber('x', 0, 10, 7), 7);
  assert.equal(clampNumber(null, 0, 10, 7), 0);
  assert.equal(queryValue({ a: ['x', 'y'] }, 'a'), 'x');
  assert.equal(queryValue({ a: 1 }, 'a'), undefined);
  assert.equal(queryValue(undefined, 'a'), undefined);
  assert.equal(queryValue({ a: [] }, 'a'), undefined);
  assert.deepEqual(PLAY_MODES, ['list', 'single', 'random', 'sequential']);
  assert.equal(playModeIndex('random'), 2);
  assert.equal(playModeIndex('Random'), -1);
  assert.equal(playModeIndex(0), -1);
});

test('normalizeAccent and formatCoverUrl normalize host values for the page', () => {
  assert.equal(normalizeAccent('#FF31CFA1'), '#31cfa1');
  assert.equal(normalizeAccent('#31CFA1'), '#31cfa1');
  assert.equal(normalizeAccent('red'), '#31cfa1');
  assert.equal(normalizeAccent(undefined), '#31cfa1');
  assert.equal(formatCoverUrl('//img.example/{size}/a.jpg'), 'https://img.example/400/a.jpg');
  assert.equal(formatCoverUrl('http://img/{size}/{size}.jpg'), 'http://img/400/400.jpg');
  assert.equal(formatCoverUrl(null), '');
});

const song = (n, extra = {}) => ({
  id: String(n),
  hash: String(n).padStart(32, '0'),
  title: `歌曲 ${n}`,
  artists: [{ id: 1, name: '甲' }, { name: '乙' }],
  album_id: '900',
  album_title: '专辑',
  duration_ms: 240000,
  cover_url: 'http://img.example/{size}/cover.jpg',
  privilege: 0,
  metadata: {},
  ...extra,
});

test('mapSearchSong maps the Kugou search DTO into a playable queue track', () => {
  const mapped = mapSearchSong(song(7, { privilege: 10, metadata: { payment_type: 3 } }));
  assert.equal(mapped.vip, true);
  assert.equal(mapped.playable, true);
  assert.equal(mapped.artist, '甲, 乙');
  assert.equal(mapped.album, '专辑');
  assert.equal(mapped.durationMs, 240000);
  assert.equal(mapped.coverUrl, 'http://img.example/400/cover.jpg');
  assert.deepEqual(mapped.track, {
    id: '7',
    title: '歌曲 7',
    artist: '甲, 乙',
    album: '专辑',
    hash: '00000000000000000000000000000007',
    cover: 'http://img.example/400/cover.jpg',
    albumId: '900',
    songId: '7',
    durationMs: 240000,
  });
});

test('mapSearchSong rejects entries the host would refuse and marks restricted ones unplayable', () => {
  assert.equal(mapSearchSong(song('bad id')), null);
  assert.equal(mapSearchSong({ title: '没有 id' }), null);
  assert.equal(mapSearchSong(song(1, { privilege: 40 })).playable, false);
  assert.equal(
    mapSearchSong(song(1, { privilege: 5, metadata: { old_copyright_code: 1 } })).playable,
    true,
  );
  assert.equal(mapSearchSong(song(1, { privilege: 5 })).playable, false);
  // 没有 hash 的条目点不了；非数字 album_id 不带 albumId
  const noHash = mapSearchSong(song(2, { hash: 'zz', album_id: 'abc' }));
  assert.equal(noHash.playable, false);
  assert.equal(noHash.track.hash, undefined);
  assert.equal(noHash.track.albumId, undefined);
  // 非数字 id 不能冒充 songId；artists 不是数组、时长为负时逐项回退
  const textId = mapSearchSong(song('kg:abc', { artists: '甲', duration_ms: -1 }));
  assert.equal(textId.artist, '');
  assert.equal(textId.track.songId, undefined);
  assert.equal(textId.track.durationMs, undefined);
  assert.equal(mapSearchSong(song(3)).vip, false);
});

test('trackKeyOf, lanUrl, placeholderSvg and hashText are stable helpers', () => {
  const base = { songId: '9', id: 'x', hash: 'h', title: '', artist: '', coverUrl: '' };
  assert.equal(trackKeyOf(base), '9');
  assert.equal(trackKeyOf({ ...base, songId: '' }), 'x');
  assert.equal(trackKeyOf({ ...base, songId: '', id: '' }), 'h');
  const byTitle = (title) => trackKeyOf({ ...base, songId: '', id: '', hash: '', title });
  assert.notEqual(byTitle('a'), byTitle('b'));
  assert.equal(byTitle('a'), byTitle('a'));
  // FNV-1a 32 位
  assert.equal(hashText(''), '811c9dc5');
  assert.equal(lanUrl('192.168.1.5', 1987), 'http://192.168.1.5:1987');
  assert.match(utf8Decode(placeholderSvg('#FF0000')), /fill="#ff0000"/);
});

// ---------- bytes.ts ----------

test('utf8Encode / utf8Decode round-trip through Buffer for BMP, astral and Latin-1 text', () => {
  const text = '局域网遥控 — Café 🎉 よろしく';
  const encoded = utf8Encode(text);
  assert.ok(encoded instanceof Uint8Array);
  assert.deepEqual(Buffer.from(encoded), Buffer.from(text, 'utf8'));
  assert.equal(utf8Decode(new Uint8Array(Buffer.from(text, 'utf8'))), text);
  assert.equal(utf8Decode(utf8Encode('')), '');
  // 末尾截断的多字节序列不能抛异常，也不能吞掉前面的内容
  assert.equal(utf8Decode(new Uint8Array([0x41, 0xe4])), 'A\ufffd');
  assert.equal(utf8Decode(new Uint8Array([0xe4, 0x41])), '\ufffdA');
});

test('base64Decode matches Buffer and refuses malformed input', () => {
  for (const text of ['', 'Zg==', 'Zm8=', 'Zm9v', '4pyF', '/wD+']) {
    const decoded = base64Decode(text);
    assert.ok(decoded, text);
    assert.deepEqual(Buffer.from(decoded), Buffer.from(text, 'base64'));
  }
  assert.deepEqual(Buffer.from(base64Decode(' Zm 9v\n')), Buffer.from('foo'));
  for (const bad of ['Z', '====', 'ab=c', 'YWJj!', 'é', 'Zm9vZg===']) {
    assert.equal(base64Decode(bad), null, bad);
  }
});

test('decodeDataUrl handles base64 and URL-encoded payloads; toArrayBuffer copies', () => {
  const binary = decodeDataUrl('data:image/png;base64,iVBORw0KGgo=');
  assert.equal(binary.contentType, 'image/png');
  assert.deepEqual(
    Buffer.from(binary.bytes),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  const svg = decodeDataUrl('data:image/svg+xml,%3Csvg%3E');
  assert.equal(svg.contentType, 'image/svg+xml');
  assert.equal(utf8Decode(svg.bytes), '<svg>');
  assert.equal(decodeDataUrl('data:image/png;base64,%%%'), null);
  assert.equal(decodeDataUrl('data:image/svg+xml,%E4%BD'), null);
  assert.equal(decodeDataUrl('https://img.example/a.jpg'), null);
  assert.equal(decodeDataUrl('data:image/png'), null);
  const source = utf8Encode('ab');
  const copy = toArrayBuffer(source);
  source[0] = 0x7a;
  assert.equal(new Uint8Array(copy)[0], 0x61);
});

test('encodePng produces a PNG that decodes to the exact RGBA pixels', () => {
  const check = (width, height) => {
    const rgba = Array.from({ length: width * height * 4 }, (_, i) => (i * 37 + 11) % 256);
    const png = PNG.sync.read(Buffer.from(encodePng(width, height, rgba)));
    assert.equal(png.width, width);
    assert.equal(png.height, height);
    assert.deepEqual([...png.data], rgba);
  };
  check(1, 1);
  check(3, 2);
  // 64×257 的原始数据超过一个存储块（65535 字节），验证分块拼接
  check(64, 257);
  check(256, 256);
  assert.throws(() => encodePng(0, 1, []), /Invalid RGBA buffer/);
  assert.throws(() => encodePng(2, 2, [1, 2, 3]), /Invalid RGBA buffer/);
  assert.throws(() => encodePng(1.5, 1, [1, 2, 3, 4]), /Invalid RGBA buffer/);
});

// ---------- page.ts ----------

test('the page script compiles and carries the EchoMusicNext adaptations', () => {
  const start = PAGE_HTML.indexOf('<script>') + '<script>'.length;
  const script = PAGE_HTML.slice(start, PAGE_HTML.lastIndexOf('</script>'));
  assert.ok(script.length > 10000);
  assert.doesNotThrow(() => new Function(script));
  assert.match(PAGE_HTML, /<title>EchoMusic 遥控<\/title>/);
  assert.match(PAGE_HTML, /EchoMusicNext · LAN/);
  assert.match(PAGE_HTML, /打开 EchoMusicNext 播放点什么吧/);
  assert.doesNotMatch(PAGE_HTML, /EchoMusic 播放点什么|var qs=| \+ qs/);
  // WS 推送由桥接层透传，页面用与 HTTP 同源的 /ws
  assert.match(script, /new WebSocket\([\s\S]{0,80}location\.host \+ '\/ws'/);
  for (const type of ['state', 'queueMeta', 'lyricMeta', 'cmdres']) {
    assert.ok(script.includes(`m.t === '${type}'`), type);
  }
  // 面板开关只改「想不想要」，由 syncSubs 统一决定订阅还是退订
  assert.match(script, /wsSend\(\{ t: wantQueue \? 'sub' : 'unsub', topic: 'queue' \}\)/);
  assert.match(script, /wsSend\(\{ t: wantLyric \? 'sub' : 'unsub', topic: 'lyric' \}\)/);
  // 封面按曲目键缓存（防浏览器缓存错图），不再用随机查询串
  assert.match(script, /'\/api\/cover\?v=' \+ encodeURIComponent\(coverKey\)/);
  // 进度外推与音量上限按新协议字段
  assert.match(script, /p\.isAdvancing === undefined \? !!p\.isPlaying : !!p\.isAdvancing/);
  assert.match(script, /Number\(state\.volumeMax\) \|\| 100/);
  // 点歌带上队列行号；WS 命令带自增 id，插件回 cmdres
  assert.match(script, /action: 'playQueueSong', songId: s\.id, index: s\.index/);
  // 上游把这段正则写在模板字符串里被吃成 /.?0+$/（0.5x 显示成 0.x）；这里按作者原意保留
  assert.equal((1.5).toFixed(2).replace(/\.?0+$/, ''), '1.5');
  assert.match(script, /replace\(\/\\\.\?0\+\$\/, ''\)/);
});

// 服务未启动时 /api/state 回的是 503 + {ok:false} JSON；refresh 不检查状态码
// 的话这份 JSON 会被当成播放状态渲染，页面还误判为在线
test('the page treats a non-2xx /api/state reply as offline', () => {
  const start = PAGE_HTML.indexOf('function refresh()');
  assert.notEqual(start, -1);
  const fn = PAGE_HTML.slice(start, PAGE_HTML.indexOf('function raf(', start));
  assert.match(fn, /if\s*\(!r\.ok\)\s*throw/);
  assert.match(fn, /catch\s*\([\s\S]*?setOnline\(false\)/);
});

// 手机实测（EdgA/159，innerHeight 647.1）：100vh = 771.1，比可见区高 124px，
// 而 100svh / 100dvh / 100% 都实测等于 647.1。body 拿 100vh 当 flex 居中盒，
// 655.9px 高的内容被整体下推 57.6px，底部 .foot 落到屏外，overflow:hidden 又让它滚不出来。
test('the page centers against the visible viewport, not the large one', () => {
  const bodyRule = PAGE_HTML.slice(PAGE_HTML.indexOf('\nbody {'), PAGE_HTML.indexOf('\n.bg {'));
  assert.match(bodyRule, /min-height:\s*100vh;\s*min-height:\s*100svh;/);
  assert.doesNotMatch(bodyRule, /overflow:\s*hidden/);
  assert.match(bodyRule, /overflow-y:\s*auto/);
  // 溢出时 auto 边距塌成 0，不像 align-items:center 那样把顶部一起裁掉
  const wrapRule = PAGE_HTML.slice(PAGE_HTML.indexOf('\n.wrap {'), PAGE_HTML.indexOf('\n.top {'));
  assert.match(wrapRule, /margin:\s*auto/);
  // 并排列用的是同一条被撑大的 100vh，也要有可见区口径的兜底
  assert.equal(
    (PAGE_HTML.match(/calc\(100vh - 16px\)/g) || []).length,
    (PAGE_HTML.match(/calc\(100svh - 16px\)/g) || []).length,
  );
});

// ---------- 包形态 ----------

test('plugin sources declare the Windows-only package and the bridge the entry launches', () => {
  const manifest = JSON.parse(readPlugin('manifest.json'));
  const config = JSON.parse(readPlugin('plugin.config.json'));
  assert.equal(manifest.id, 'echo-remote-win');
  assert.equal(manifest.name, '局域网遥控 (WIN)');
  assert.equal(manifest.version, PLUGIN_VERSION);
  assert.equal(manifest.entry, 'entry.mjs');
  // 只支持 Windows：其它系统的宿主据此判为不兼容，不执行入口
  assert.ok(manifest.requires.features.includes('manifest.platforms'));
  assert.deepEqual(manifest.requires.platforms, ['windows']);
  assert.equal(config.entry, 'src/entry.ts');
  // 已发布：distribution 指向本版本的 Release 附件，命名沿用 <id>-v<version>
  const expectedArtifact = `https://github.com/oneday5799/EchoMusicNextPlugins/releases/download/${manifest.id}-v${manifest.version}/${manifest.id}-${manifest.version}.echomod`;
  assert.equal(manifest.distribution.artifact, expectedArtifact);
  assert.match(manifest.distribution.sha256, /^[0-9a-f]{64}$/, 'sha256 必须是 64 位小写十六进制');
  // 包文件不进版本库（AGENTS.md），只在本地构建存在时逐字节核对
  const pack = new URL(`../dist/${manifest.id}-${manifest.version}.echomod`, import.meta.url);
  if (existsSync(pack)) {
    const digest = createHash('sha256').update(readFileSync(pack)).digest('hex');
    assert.equal(digest, manifest.distribution.sha256, '清单哈希必须与实际包一致');
  }
  assert.ok(config.assets.includes('bin') && config.assets.includes('qml'));
  // 桥接程序自报的版本号与插件协议版本保持一致
  assert.match(
    readPlugin('bridge-src/bridge.hpp'),
    new RegExp(`kVersion\\[\\]\\s*=\\s*"${BRIDGE_VERSION}"`),
  );
  // 入口没有候选与回退：其它平台的二进制和 sh 启动器已移除
  assert.match(
    readPlugin('src/entry.ts'),
    /const BRIDGE_EXECUTABLE = 'bin\/echo-remote-bridge-x64\.exe';/,
  );
  // 桥接程序是构建产物，不进 Git：插件目录的忽略规则必须挡住 bin/
  assert.match(readPlugin('.gitignore'), /^bin\/\r?$/m);
});

test('the locally built bridge is the Windows x64 binary the entry launches', (t) => {
  const exePath = new URL('bin/echo-remote-bridge-x64.exe', PLUGIN_ROOT);
  if (!existsSync(exePath)) {
    // 没构建过桥接程序的检出上跳过；打包前要先跑 bridge-src/build.ps1
    t.skip('bridge not built locally (run bridge-src/build.ps1)');
    return;
  }
  // 包里只有 Windows x64 的桥接程序（PE32+、x86-64）
  assert.deepEqual(readdirSync(new URL('bin/', PLUGIN_ROOT)), ['echo-remote-bridge-x64.exe']);
  const exe = readFileSync(exePath);
  const peOffset = exe.readUInt32LE(0x3c);
  assert.equal(exe.subarray(0, 2).toString('latin1'), 'MZ');
  assert.equal(exe.subarray(peOffset, peOffset + 4).toString('latin1'), 'PE\0\0');
  assert.equal(exe.readUInt16LE(peOffset + 4), 0x8664);
  // C++ 版只有几百 KB：过小像被截断，超过 1 MiB 说明不是这个构建脚本产出的
  assert.ok(exe.length > 64 * 1024, 'echo-remote-bridge-x64.exe looks truncated');
  assert.ok(
    exe.length < 1024 * 1024,
    `echo-remote-bridge-x64.exe is unexpectedly large: ${exe.length} bytes`,
  );
  // CRT 静态链接：不依赖用户机器上装没装 Visual C++ 运行库
  for (const name of ['VCRUNTIME', 'MSVCP', 'ucrtbase', 'api-ms-win-crt']) {
    assert.ok(
      !exe.includes(Buffer.from(name, 'latin1')),
      `${name} must not be a dependency of the bridge`,
    );
  }

  if (process.platform !== 'win32') {
    // 插件只支持 Windows，这个 exe 在别的系统上跑不起来
    t.skip('Windows-only bridge');
    return;
  }
  const run = (args) =>
    spawnSync(fileURLToPath(new URL('bin/echo-remote-bridge-x64.exe', PLUGIN_ROOT)), args, {
      encoding: 'utf8',
    });
  const version = run(['--version']);
  assert.equal(version.error, undefined);
  assert.equal(version.stdout.trim(), BRIDGE_VERSION);
  // 退出码约定：参数错误 2（不监听端口、不联网）
  assert.equal(run(['--listen', '0', '--target', 'http://example.com']).status, 2);
  assert.equal(run(['--listen', '0', '--target', 'http://127.0.0.1:80', '--extra']).status, 2);
  assert.equal(run(['--listen', 'abc']).status, 2);
  assert.equal(run([]).status, 2);
});

// ---------- 桥接程序：真实二进制 ----------
// 下面几条用例拉起真实的 bin/echo-remote-bridge-x64.exe，对着假的插件服务做协议级断言：
// 桥接程序换实现或改规则时，这套用例就是「对外行为没变」的依据。
// 只监听 127.0.0.1：不碰局域网，也不会触发防火墙提示。

const BRIDGE_EXE = fileURLToPath(new URL('bin/echo-remote-bridge-x64.exe', PLUGIN_ROOT));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition, timeoutMs = 5000, what = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** 没构建桥接程序（或不在 Windows 上）时跳过，返回 false。 */
function bridgeTestable(t) {
  if (process.platform !== 'win32' || !existsSync(BRIDGE_EXE)) {
    t.skip('bridge not built locally (run bridge-src/build.ps1)');
    return false;
  }
  return true;
}

/** 借一个当前空闲的端口（关掉临时监听后返回，竞争窗口很小）。 */
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** chunked 正文的结束位置（含尾块与 trailer 的空行）；还没收完返回 -1。 */
function chunkedEnd(buffer) {
  let at = 0;
  for (;;) {
    const lineEnd = buffer.indexOf('\r\n', at);
    if (lineEnd < 0) return -1;
    const size = parseInt(buffer.subarray(at, lineEnd).toString('latin1'), 16);
    if (!Number.isFinite(size)) return -1;
    at = lineEnd + 2;
    if (size === 0) {
      for (;;) {
        const trailerEnd = buffer.indexOf('\r\n', at);
        if (trailerEnd < 0) return -1;
        const empty = trailerEnd === at;
        at = trailerEnd + 2;
        if (empty) return at;
      }
    }
    if (at + size + 2 > buffer.length) return -1;
    at += size + 2;
  }
}

function dechunk(buffer) {
  const parts = [];
  let at = 0;
  for (;;) {
    const lineEnd = buffer.indexOf('\r\n', at);
    const size = parseInt(buffer.subarray(at, lineEnd).toString('latin1'), 16);
    at = lineEnd + 2;
    if (size === 0) return Buffer.concat(parts);
    parts.push(buffer.subarray(at, at + size));
    at += size + 2;
  }
}

/** 带缓冲的裸 TCP 客户端：能精确控制请求头，也能按 HTTP 分帧读回一整个响应。 */
class RawClient {
  static connect(port) {
    const socket = connect(port, '127.0.0.1');
    // 写出错只表现为连接关闭，断言交给读数据的一方
    socket.on('error', () => {});
    return new Promise((resolve, reject) => {
      socket.once('connect', () => resolve(new RawClient(socket)));
      socket.once('error', reject);
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
    });
    socket.on('close', () => {
      this.closed = true;
    });
  }

  write(data) {
    this.socket.write(data);
  }

  async waitFor(condition, timeoutMs = 5000, what = 'data') {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (this.closed) throw new Error(`connection closed while waiting for ${what}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(5);
    }
  }

  /** 读回接下来的 n 个字节（WebSocket 透传用）。 */
  async nextBytes(count, timeoutMs = 5000) {
    const start = this.buffer.length;
    await this.waitFor(() => this.buffer.length >= start + count, timeoutMs, `${count} bytes`);
    const bytes = this.buffer.subarray(start, start + count);
    this.buffer = this.buffer.subarray(start + count);
    return bytes;
  }

  /** 读一整个 HTTP 响应：按 Content-Length / chunked / 连接关闭三种分帧取正文。 */
  async readResponse(timeoutMs = 5000) {
    const headEnd = () => {
      const at = this.buffer.indexOf('\r\n\r\n');
      return at < 0 ? -1 : at + 4;
    };
    await this.waitFor(() => headEnd() > 0, timeoutMs, 'response head');
    const head = this.buffer.subarray(0, headEnd() - 4).toString('latin1');
    this.buffer = this.buffer.subarray(headEnd());
    const [statusLine, ...lines] = head.split('\r\n');
    const match = /^HTTP\/(\d\.\d) (\d{3})(?: (.*))?$/.exec(statusLine);
    assert.ok(match, `bad status line: ${statusLine}`);
    const [, version, code, reason = ''] = match;
    const headers = new Map();
    for (const line of lines) {
      const colon = line.indexOf(':');
      const name = line.slice(0, colon).toLowerCase();
      if (!headers.has(name)) headers.set(name, line.slice(colon + 1).trim());
    }
    const status = Number(code);
    const noBody = status < 200 || status === 204 || status === 304;
    let body = Buffer.alloc(0);
    const length = Number(headers.get('content-length'));
    if (!noBody && headers.has('transfer-encoding')) {
      await this.waitFor(() => chunkedEnd(this.buffer) >= 0, timeoutMs, 'chunked body');
      const end = chunkedEnd(this.buffer);
      body = dechunk(this.buffer.subarray(0, end));
      this.buffer = this.buffer.subarray(end);
    } else if (!noBody && Number.isInteger(length)) {
      await this.waitFor(() => this.buffer.length >= length, timeoutMs, 'response body');
      body = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(length);
    } else if (!noBody) {
      // 没有长度的响应以连接关闭为界
      await this.waitFor(() => this.closed, timeoutMs, 'connection close');
      body = this.buffer;
      this.buffer = Buffer.alloc(0);
    }
    return { version, status, reason, headers, body, get: (name) => headers.get(name) };
  }
}

/** 假的插件服务：记录收到的请求，按 handler 应答；WebSocket 握手走 upgrade 事件。 */
function startUpstream(t, handler) {
  const requests = [];
  const sockets = new Set();
  const server = createHttpServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
        at: Date.now(),
      });
      handler(request, response);
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        for (const socket of sockets) socket.destroy();
        return new Promise((done) => server.close(() => done()));
      });
      resolve({ port: server.address().port, server, requests, sockets });
    });
  });
}

/** 回环上问一次 /__info；连不上或没应答返回 null。 */
async function fetchInfo(port) {
  let client;
  try {
    client = await RawClient.connect(port);
    client.write(`GET /__info HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    const response = await client.readResponse(1000);
    if (response.status !== 200) return null;
    return { response, json: JSON.parse(response.body.toString()) };
  } catch {
    return null;
  } finally {
    client?.socket.destroy();
  }
}

/**
 * 拉起桥接程序并等 /__info 应答（它不依赖插件服务）。
 * 本机没有物理网卡的 IPv4 地址时桥接程序直接退出（现行 exe 是 5，旧 exe 复用参数错误的 2），
 * 用例跳过并返回 null。
 */
async function startBridge(t, targetPort, { port = null } = {}) {
  const bridgePort = port ?? (await freePort());
  const child = spawn(
    BRIDGE_EXE,
    ['--listen', `127.0.0.1:${bridgePort}`, '--target', `http://127.0.0.1:${targetPort}`],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });
  for (;;) {
    if (child.exitCode !== null) {
      if (child.exitCode === 2 || child.exitCode === 5) {
        t.skip('no usable network interface address on this machine');
        return null;
      }
      throw new Error(`bridge exited with code ${child.exitCode}: ${stderr}`);
    }
    const info = await fetchInfo(bridgePort);
    if (info) return { child, port: bridgePort, info, stderr: () => stderr };
    await sleep(100);
  }
}

const upgradeRequest = (port, path) =>
  `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;

test('bridge: forwards requests, strips hop-by-hop headers and streams the response', async (t) => {
  if (!bridgeTestable(t)) return;
  const upstream = await startUpstream(t, (request, response) => {
    if (request.url === '/api/stream') {
      response.flushHeaders();
      response.write('part-one|');
      setTimeout(() => response.end('part-two|'), 300);
      return;
    }
    response.writeHead(201, {
      'Content-Type': 'text/plain',
      'X-Api': 'yes',
      Connection: 'close, X-Hop',
      'X-Hop': 'drop-me',
    });
    response.end('hello');
  });
  const bridge = await startBridge(t, upstream.port);
  if (!bridge) return;
  const client = await RawClient.connect(bridge.port);
  t.after(() => client.socket.destroy());
  const host = `127.0.0.1:${bridge.port}`;
  client.write(
    `GET /api/state?x=1 HTTP/1.1\r\nHost: ${host}\r\nOrigin: http://${host}\r\nUser-Agent: bridge-test/1\r\nConnection: keep-alive, X-Hop\r\nX-Hop: drop-me\r\nProxy-Connection: drop-me\r\nX-Keep: yes\r\n\r\n`,
  );
  const response = await client.readResponse();
  assert.equal(response.status, 201);
  assert.equal(response.get('x-api'), 'yes');
  assert.equal(response.get('x-hop'), undefined);
  assert.equal(response.get('keep-alive'), undefined);
  assert.equal(response.body.toString(), 'hello');
  // 同一条连接复用
  client.write(`GET /api/info HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  assert.equal((await client.readResponse()).body.toString(), 'hello');
  // 流式转发：上游分两次写，第一段不必等第二段
  client.write(`GET /api/stream HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  await client.waitFor(() => client.buffer.includes('part-one|'), 250, 'the first part');
  assert.equal((await client.readResponse()).body.toString(), 'part-one|part-two|');

  // 上报发往插件服务，也就是这个假上游：只看转发的请求
  const forwarded = upstream.requests.filter((r) => r.url !== '/__bridge-report');
  assert.deepEqual(
    forwarded.map((r) => `${r.method} ${r.url}`),
    ['GET /api/state?x=1', 'GET /api/info', 'GET /api/stream'],
  );
  const seen = forwarded[0].headers;
  assert.equal(seen.host, `127.0.0.1:${upstream.port}`);
  assert.equal(seen['user-agent'], 'bridge-test/1');
  assert.equal(seen['x-keep'], 'yes');
  // Origin 不带给插件；逐跳头与 Connection 里点名的头两个方向都摘掉
  for (const name of ['origin', 'keep-alive', 'x-hop', 'proxy-connection']) {
    assert.equal(seen[name], undefined, `${name} must not reach the plugin server`);
  }
  // 手机给的 Connection 列表不转过去：桥接程序每个请求新建一条上游连接，只告诉插件服务用完即关
  assert.equal(seen.connection, 'close');
});

test('bridge: refuses foreign Host headers and cross-origin requests before forwarding', async (t) => {
  if (!bridgeTestable(t)) return;
  const upstream = await startUpstream(t, (request, response) => response.end('ok'));
  const bridge = await startBridge(t, upstream.port);
  if (!bridge) return;
  const port = bridge.port;
  const exchange = async (head) => {
    const client = await RawClient.connect(port);
    t.after(() => client.socket.destroy());
    client.write(head);
    return await client.readResponse();
  };
  const refused = async (head, text) => {
    const response = await exchange(head);
    assert.equal(response.status, 403);
    assert.equal(response.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(response.body.toString(), `${text}\n`);
  };
  await refused('GET / HTTP/1.1\r\nHost: evil.example\r\n\r\n', 'forbidden host');
  await refused('GET / HTTP/1.1\r\nHost: 8.8.8.8\r\n\r\n', 'forbidden host');
  await refused('GET / HTTP/1.0\r\n\r\n', 'forbidden host');
  await refused(
    `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://evil.example\r\n\r\n`,
    'cross-origin request refused',
  );
  await refused(
    `GET / HTTP/1.1\r\nHost: localhost:${port}\r\nOrigin: http://127.0.0.1:${port}\r\n\r\n`,
    'cross-origin request refused',
  );
  // localhost、回环地址做 Host，以及不分大小写的同源 Origin 都放行
  const client = await RawClient.connect(port);
  t.after(() => client.socket.destroy());
  client.write(`GET /a HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`);
  assert.equal((await client.readResponse()).body.toString(), 'ok');
  client.write(
    `GET /b HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: HTTP://127.0.0.1:${port}\r\n\r\n`,
  );
  assert.equal((await client.readResponse()).body.toString(), 'ok');
  client.write(`GET /c HTTP/1.1\r\nHost: [::1]:${port}\r\n\r\n`);
  assert.equal((await client.readResponse()).body.toString(), 'ok');
  await until(() => upstream.requests.length >= 4);
  assert.deepEqual(
    upstream.requests.map((r) => r.url),
    ['/__bridge-report', '/a', '/b', '/c'],
  );
});

test('bridge: keeps /__ paths away from the plugin server and answers /__info on loopback', async (t) => {
  if (!bridgeTestable(t)) return;
  const upstream = await startUpstream(t, (request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"ok":true}');
  });
  const bridge = await startBridge(t, upstream.port);
  if (!bridge) return;
  const port = bridge.port;
  // 编码过的、带相对段的写法同样不许到达插件服务
  for (const path of [
    '/__bridge-report',
    '/%5F%5Fbridge-report',
    '/__info/',
    '/x/../__bridge-report',
  ]) {
    const client = await RawClient.connect(port);
    t.after(() => client.socket.destroy());
    client.write(
      `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 15\r\n\r\n{"ok":true,"x":1}`,
    );
    const response = await client.readResponse();
    assert.ok(response.status === 404 || response.status === 301, `${path} → ${response.status}`);
  }
  // 插件服务只收到桥接程序自己的那一次上报
  await until(() => upstream.requests.length >= 1);
  assert.deepEqual(
    upstream.requests.map((r) => `${r.method} ${r.url}`),
    ['POST /__bridge-report'],
  );

  const { response, json } = await fetchInfo(port);
  assert.equal(response.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.get('cache-control'), 'no-store');
  assert.equal(json.ok, true);
  assert.equal(json.version, BRIDGE_VERSION);
  assert.equal(json.listen, `127.0.0.1:${port}`);
  assert.equal(json.port, port);
  assert.equal(json.target, `http://127.0.0.1:${upstream.port}`);
  assert.ok(Array.isArray(json.ips) && json.ips.length > 0, 'lists at least one address');
  // 只列物理网卡的 IPv4：IPv6 与虚拟网卡（Hyper-V、VPN 等）的地址手机连不上
  assert.ok(
    json.ips.every((ip) => typeof ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)),
    'lists IPv4 addresses only',
  );
});

test('bridge: answers 502 while the plugin server is down and stays up', async (t) => {
  if (!bridgeTestable(t)) return;
  const bridge = await startBridge(t, await freePort());
  if (!bridge) return;
  const client = await RawClient.connect(bridge.port);
  t.after(() => client.socket.destroy());
  client.write(
    `GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nConnection: close\r\n\r\n`,
  );
  const response = await client.readResponse();
  assert.equal(response.status, 502);
  assert.equal(response.body.length, 0);
  // 上报失败只打一条等待日志并每秒重试，进程不会因此退出
  await until(
    () => /waiting for plugin server/.test(bridge.stderr()),
    5000,
    'the waiting log line',
  );
  assert.equal(bridge.child.exitCode, null);
  assert.equal((await fetchInfo(bridge.port)).json.ok, true);
});

test('bridge: passes WebSocket upgrades through in both directions', async (t) => {
  if (!bridgeTestable(t)) return;
  const upstream = await startUpstream(t, (request, response) => response.end('ok'));
  const upgrades = [];
  // 只跟踪升级后的连接：上报用的 keep-alive 空闲连接会一直留着，不能算进来
  const upgraded = new Set();
  upstream.server.on('upgrade', (request, socket) => {
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    upgrades.push({ url: request.url, headers: request.headers });
    if (request.url === '/ws-refused') {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    if (request.url === '/ws-silent') return;
    // 像 WebSocket 服务端那样：对端读完就收尾
    socket.on('end', () => socket.end());
    socket.on('data', (chunk) => socket.write(chunk));
  });
  const bridge = await startBridge(t, upstream.port);
  if (!bridge) return;
  const port = bridge.port;

  const client = await RawClient.connect(port);
  t.after(() => client.socket.destroy());
  client.write(upgradeRequest(port, '/ws'));
  const switched = await client.readResponse();
  assert.equal(switched.status, 101);
  assert.equal(switched.get('upgrade'), 'websocket');
  assert.equal(switched.get('connection'), 'Upgrade');
  // 手机 → 插件（上游回显）
  client.write(Buffer.from([0x81, 0x03, 0x01, 0x02, 0x03]));
  assert.deepEqual([...(await client.nextBytes(5))], [0x81, 0x03, 0x01, 0x02, 0x03]);
  // 插件 → 手机
  for (const socket of upgraded) socket.write(Buffer.from([0x89, 0x00]));
  assert.deepEqual([...(await client.nextBytes(2))], [0x89, 0x00]);

  assert.equal(upgrades.length, 1);
  assert.equal(upgrades[0].url, '/ws');
  const seen = upgrades[0].headers;
  assert.equal(seen.host, `127.0.0.1:${upstream.port}`);
  assert.equal(seen.connection, 'Upgrade');
  assert.equal(seen.upgrade, 'websocket');
  assert.equal(seen['sec-websocket-key'], 'dGhlIHNhbXBsZSBub25jZQ==');
  assert.equal(seen.origin, undefined);

  // 插件不升级时，它的应答原样交给手机
  const refused = await RawClient.connect(port);
  t.after(() => refused.socket.destroy());
  refused.write(upgradeRequest(port, '/ws-refused'));
  assert.equal((await refused.readResponse()).status, 503);

  // 手机断开后，桥接程序把半关闭传给插件，插件随之收尾，连接两端都放开
  client.socket.end();
  await until(() => upgraded.size === 0, 3000, 'the upstream socket to close');

  // 插件服务不收尾（收到 FIN 后既不关也不回）时连接也不能一直挂着：
  // 桥接程序等约半秒后自己把手机这一侧断开
  const stubborn = await RawClient.connect(port);
  t.after(() => stubborn.socket.destroy());
  stubborn.write(upgradeRequest(port, '/ws-silent'));
  assert.equal((await stubborn.readResponse()).status, 101);
  stubborn.socket.end();
  await until(() => stubborn.closed, 3000, 'the bridge to drop the phone side');
});

test('bridge: forwards request bodies and rejects ones over 1 MiB', async (t) => {
  if (!bridgeTestable(t)) return;
  const upstream = await startUpstream(t, (request, response) => response.end('received'));
  const bridge = await startBridge(t, upstream.port);
  if (!bridge) return;
  const port = bridge.port;
  const post = async (head, body) => {
    const client = await RawClient.connect(port);
    t.after(() => client.socket.destroy());
    client.write(head);
    for (let at = 0; at < body.length; at += 256 * 1024)
      client.write(body.subarray(at, at + 256 * 1024));
    return await client.readResponse();
  };
  const limit = 1024 * 1024;
  const head = (length) =>
    `POST /api/command HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`;

  const json = Buffer.from('{"action":"play"}');
  assert.equal((await post(head(json.length), json)).body.toString(), 'received');
  // chunked 请求体同样转过去
  const chunked = Buffer.from('5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n');
  const client = await RawClient.connect(port);
  t.after(() => client.socket.destroy());
  client.write(
    `POST /api/command HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`,
  );
  client.write(chunked);
  assert.equal((await client.readResponse()).body.toString(), 'received');

  // 正好 1 MiB 放行，多 1 个字节拒绝，且不会把请求交给插件服务
  const full = Buffer.alloc(limit, 0x78);
  assert.equal((await post(head(limit), full)).body.toString(), 'received');
  const oversized = await post(head(limit + 1), Buffer.alloc(limit + 1, 0x78));
  assert.equal(oversized.status, 502);
  assert.equal(oversized.body.length, 0);

  await until(() => upstream.requests.filter((r) => r.url === '/api/command').length >= 3);
  const bodies = upstream.requests.filter((r) => r.url === '/api/command').map((r) => r.body);
  assert.deepEqual(bodies[0], json);
  assert.equal(bodies[1].toString(), 'hello world');
  assert.equal(bodies[2].length, limit);
});

test('bridge: reports its addresses to the plugin server, retrying until accepted', async (t) => {
  if (!bridgeTestable(t)) return;
  let attempts = 0;
  const upstream = await startUpstream(t, (request, response) => {
    if (request.url === '/__bridge-report') {
      attempts += 1;
      // 前两次拒绝：首次上报按 1 秒的节奏重试
      response.writeHead(attempts <= 2 ? 503 : 200, { 'Content-Type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    response.end('ok');
  });
  const bridge = await startBridge(t, upstream.port);
  if (!bridge) return;
  const reports = () => upstream.requests.filter((r) => r.url === '/__bridge-report');
  await until(() => reports().length >= 3, 8000, 'three report attempts');

  const [first, second, third] = reports();
  assert.equal(first.method, 'POST');
  assert.equal(first.headers['content-type'], 'application/json');
  const report = JSON.parse(first.body.toString());
  assert.equal(report.ok, true);
  assert.equal(report.version, BRIDGE_VERSION);
  assert.equal(report.listen, `127.0.0.1:${bridge.port}`);
  assert.equal(report.port, bridge.port);
  assert.equal(report.target, `http://127.0.0.1:${upstream.port}`);
  assert.deepEqual(report.ips, bridge.info.json.ips);
  assert.ok(Array.isArray(report.ips) && report.ips.length > 0, 'reports at least one address');
  for (const [earlier, later] of [
    [first, second],
    [second, third],
  ]) {
    assert.ok(later.at - earlier.at >= 900, 'retries wait about a second');
    assert.ok(later.at - earlier.at < 4000, 'retries do not wait for the 30 second interval');
  }
});

test('bridge: a listen port that is already taken is exit code 3', async (t) => {
  if (!bridgeTestable(t)) return;
  const target = await freePort();
  const first = await startBridge(t, target);
  if (!first) return;
  let stderr = '';
  const second = spawn(
    BRIDGE_EXE,
    ['--listen', `127.0.0.1:${first.port}`, '--target', `http://127.0.0.1:${target}`],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  second.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const code = await Promise.race([
    new Promise((resolve) => second.on('exit', resolve)),
    sleep(10_000).then(() => {
      second.kill();
      throw new Error(`second bridge kept running: ${stderr}`);
    }),
  ]);
  assert.equal(code, 3);
  assert.match(stderr, /cannot listen/);
  // 先来的那个不受影响
  assert.equal((await fetchInfo(first.port)).json.port, first.port);
});

// ---------- service.ts：假宿主 ----------

function fakeHost() {
  const calls = [];
  const published = [];
  const notices = [];
  const state = {
    track: {
      songId: '100',
      id: 'hash-a',
      hash: 'hash-a',
      title: 'Song A',
      artist: 'Singer',
      album: 'Album',
      coverUrl: 'https://img.example/a.jpg',
    },
    clock: { positionMs: 30000, durationMs: 240000, isPlaying: true, isAdvancing: true, speed: 1 },
    volume: 60,
    playMode: 0,
    favorite: false,
    accent: '#31cfa1',
    queues: [],
    rows: {},
    lyric: { key: 'k1', offsetMs: 500, loading: false, error: '', total: 3 },
    lyricLines: [{ time: 1, text: 'la', translated: '' }],
    search: null,
    cover: undefined,
    sample: null,
  };
  const recorded =
    (name) =>
    (...args) => {
      calls.push([name, ...args]);
      return Promise.resolve();
    };
  const host = {
    now: () => 1000,
    track: () => state.track,
    clock: () => state.clock,
    volume: () => state.volume,
    playMode: () => state.playMode,
    isFavorite: () => state.favorite,
    accentColor: () => state.accent,
    toggle: recorded('toggle'),
    play: recorded('play'),
    pause: recorded('pause'),
    next: recorded('next'),
    previous: recorded('previous'),
    seek: recorded('seek'),
    setVolume: recorded('setVolume'),
    setSpeed: recorded('setSpeed'),
    setPlayMode: recorded('setPlayMode'),
    queues: () => state.queues,
    queueTracks: (key, offset, limit) => {
      calls.push(['queueTracks', key, offset, limit]);
      return (state.rows[key] || []).slice(offset, offset + limit);
    },
    queuePlay: recorded('queuePlay'),
    queueAppend: recorded('queueAppend'),
    queueReplace: recorded('queueReplace'),
    lyricInfo: () => state.lyric,
    lyricLines: () => state.lyricLines,
    search: (keyword, page, pageSize) => {
      calls.push(['search', keyword, page, pageSize]);
      return Promise.resolve(
        state.search ? state.search(keyword, page, pageSize) : { total: 0, items: [] },
      );
    },
    fetchCover: (url) => {
      calls.push(['fetchCover', url]);
      if (state.cover instanceof Promise) return state.cover;
      return Promise.resolve(state.cover === undefined ? null : state.cover);
    },
    sampleCover: (url) => {
      calls.push(['sampleCover', url]);
      return Promise.resolve(state.sample);
    },
    publish: (status) => published.push(status),
    notify: (level, message) => notices.push([level, message]),
  };
  return {
    host,
    state,
    calls,
    published,
    notices,
    names: () => calls.map((call) => call[0]),
  };
}

function fakeSocket() {
  const frames = [];
  let onText = () => undefined;
  let onClosed = () => undefined;
  const socket = {
    accept: true,
    closed: false,
    send(frame) {
      // 没被宿主接受的帧不会到达客户端
      const ok =
        typeof socket.accept === 'function'
          ? Boolean(socket.accept(frame))
          : Boolean(socket.accept);
      if (!ok) return false;
      frames.push(frame);
      return true;
    },
    close() {
      socket.closed = true;
    },
  };
  return {
    socket,
    frames,
    hooks: {
      onMessage: (handler) => {
        onText = handler;
      },
      onClosed: (handler) => {
        onClosed = handler;
      },
    },
    types: () => frames.map((frame) => JSON.parse(frame).t),
    data: () => JSON.parse(frames[frames.length - 1]).data,
    receive: (message) => onText(typeof message === 'string' ? message : JSON.stringify(message)),
    drop: () => onClosed(),
  };
}

const get = (remote, path, query) =>
  remote.handleRequest({ method: 'GET', path, query, body: null });
const post = (remote, path, value) =>
  remote.handleRequest({ method: 'POST', path, query: {}, body: encode(value) });
const command = (remote, body) => post(remote, '/api/command', body).then((r) => r.body);
const bodyText = (response) => utf8Decode(new Uint8Array(response.body));

function serving() {
  const fake = fakeHost();
  const remote = createRemote(fake.host);
  remote.setLoopback(54321);
  remote.setPort(1987);
  remote.setStatus({ running: true });
  remote.setServing(true);
  return { ...fake, remote };
}

const row = (id, title) => ({
  id,
  title,
  artist: 'Singer',
  album: 'Album',
  coverUrl: `https://img.example/${id}.jpg`,
  durationMs: 180000,
});

function withQueue() {
  const fake = serving();
  fake.state.queues = [{ key: 'main', title: '主队列', count: 300, currentIndex: 1, active: true }];
  fake.state.rows.main = [row('a', 'A'), row('b', 'B'), row('c', 'C')];
  for (let i = 0; i < 297; i += 1) fake.state.rows.main.push(row(`r${i}`, `R${i}`));
  return fake;
}

test('the service answers 503 until the bridge chain is up', async () => {
  const fake = fakeHost();
  const remote = createRemote(fake.host);
  assert.equal((await get(remote, '/')).status, 503);
  assert.equal((await post(remote, '/api/command', { action: 'toggle' })).status, 503);
  assert.equal((await post(remote, '/__bridge-report', {})).status, 503);
  assert.deepEqual(fake.calls, []);
});

test('GET / serves the page; unknown routes are 404', async () => {
  const { remote } = serving();
  const page = await get(remote, '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.body, PAGE_HTML);
  assert.equal((await get(remote, '/api/nope')).status, 404);
  assert.equal((await post(remote, '/api/state', {})).status, 404);
  assert.deepEqual((await get(remote, '/api/info')).body, {
    ok: true,
    port: 1987,
    urls: [],
    version: PLUGIN_VERSION,
  });
});

test('GET /api/state exposes the upstream protocol shape (seconds, string play mode)', async () => {
  const { remote, state } = serving();
  assert.deepEqual((await get(remote, '/api/state')).body, {
    serverTime: 1000,
    playback: {
      trackId: '100',
      title: 'Song A',
      artist: 'Singer',
      album: 'Album',
      duration: 240,
      currentTime: 30,
      isPlaying: true,
      isAdvancing: true,
      playbackRate: 1,
      updatedAt: 1000,
      isFavorite: false,
    },
    volume: 60,
    volumeMax: VOLUME_MAX,
    playMode: 'list',
    accentColor: '#31cfa1',
    isDark: true,
  });
  Object.assign(state.clock, { positionMs: -5, speed: 1.25 });
  Object.assign(state, { playMode: 3, favorite: true, volume: 66.6, accent: '#ff112233' });
  const next = (await get(remote, '/api/state')).body;
  assert.equal(next.playback.currentTime, 0);
  assert.equal(next.playback.playbackRate, 1.25);
  assert.equal(next.playback.isFavorite, true);
  assert.equal(next.volume, 67);
  assert.equal(next.playMode, 'sequential');
  assert.equal(next.accentColor, '#112233');
  state.track = null;
  state.playMode = 99;
  const idle = (await get(remote, '/api/state')).body;
  assert.equal(idle.playback, null);
  assert.equal(idle.playMode, 'list');
});

test('commands map onto host operations with clamped arguments', async () => {
  const { remote, calls } = serving();
  for (const action of ['toggle', 'play', 'pause', 'next', 'prev']) {
    assert.deepEqual(await command(remote, { action }), { ok: true });
  }
  assert.deepEqual(
    calls.map((call) => call[0]),
    ['toggle', 'play', 'pause', 'next', 'previous'],
  );
  const argsOf = (name) => calls.filter((call) => call[0] === name).map((call) => call.slice(1));

  for (const time of [30.4, 999999, 'x', -4]) await command(remote, { action: 'seek', time });
  // 非法时间（'x'、负数）被拒绝，不会调用宿主，也不会被折算成 0 秒
  assert.deepEqual(argsOf('seek'), [[30400], [86400000]]);
  // 音量夹进 0..150；非数字沿用当前音量
  for (const volume of [500, -5, 'x', 80]) await command(remote, { action: 'volume', volume });
  assert.deepEqual(argsOf('setVolume'), [[150], [0], [60], [80]]);
  for (const rate of [20, 0, 1.25, 'bad']) await command(remote, { action: 'rate', rate });
  // 非法倍速同样拒绝，不再回退成 1x 静默执行
  assert.deepEqual(argsOf('setSpeed'), [[5], [0.1], [1.25]]);
  await command(remote, { action: 'playMode', mode: 'single' });
  await command(remote, { action: 'playMode', mode: 'bogus' });
  await command(remote, { action: 'playMode' });
  assert.deepEqual(argsOf('setPlayMode'), [[1]]);

  // 非法输入与未知操作返回结构化错误，不是 500
  assert.deepEqual(await command(remote, { action: 'nope' }), {
    ok: false,
    error: '未知操作: nope',
  });
  const bad = (body) => remote.handleRequest({ method: 'POST', path: '/api/command', body });
  assert.equal((await bad(null)).status, 400);
  assert.equal((await post(remote, '/api/command', {})).status, 400);
  assert.equal((await post(remote, '/api/command', { action: 1 })).status, 400);
  assert.equal((await post(remote, '/api/command', 'toggle')).status, 400);
  assert.equal((await bad(new Uint8Array([0xff, 0xfe]).buffer)).status, 400);
  assert.equal((await remote.handleRequest({ method: 'PUT', path: '/api/command' })).status, 404);
});

test('seek and rate refuse invalid values without touching the host', async () => {
  const { remote, calls } = serving();
  const playbackCalls = () => calls.filter((call) => call[0] === 'seek' || call[0] === 'setSpeed');
  for (const body of [
    { action: 'seek' },
    { action: 'seek', time: 'abc' },
    { action: 'seek', time: -4 },
    { action: 'seek', time: null },
    { action: 'seek', time: '' },
    { action: 'seek', time: false },
    { action: 'seek', time: [] },
    { action: 'rate' },
    { action: 'rate', rate: 'bad' },
    { action: 'rate', rate: null },
    { action: 'rate', rate: '' },
  ]) {
    const res = await command(remote, body);
    assert.equal(res.ok, false, JSON.stringify(body));
    assert.equal(typeof res.error, 'string');
    assert.notEqual(res.error, '');
  }
  assert.deepEqual(playbackCalls(), []);
  // 合法输入的夹取行为保持逐字节一致
  assert.deepEqual(await command(remote, { action: 'seek', time: 0 }), { ok: true });
  assert.deepEqual(await command(remote, { action: 'seek', time: 30.4 }), { ok: true });
  assert.deepEqual(await command(remote, { action: 'seek', time: 999999 }), { ok: true });
  assert.deepEqual(await command(remote, { action: 'rate', rate: -3 }), { ok: true });
  assert.deepEqual(await command(remote, { action: 'rate', rate: 20 }), { ok: true });
  // 数字字符串按 Number() 语义继续接受：新守卫只挡「折算不出数值」的输入，不缩小改前的宽容面
  assert.deepEqual(await command(remote, { action: 'seek', time: '35' }), { ok: true });
  assert.deepEqual(await command(remote, { action: 'rate', rate: '2' }), { ok: true });
  assert.deepEqual(playbackCalls(), [
    ['seek', 0],
    ['seek', 30400],
    ['seek', 86400000],
    ['setSpeed', 0.1],
    ['setSpeed', 5],
    ['seek', 35000],
    ['setSpeed', 2],
  ]);
});

test('host failures come back as ok:false instead of HTTP 500', async () => {
  const { remote, host } = serving();
  host.toggle = () => Promise.reject(new Error('boom'));
  host.next = () => Promise.reject('plain text');
  host.seek = () => {
    throw new Error('sync failure');
  };
  assert.deepEqual(await command(remote, { action: 'toggle' }), { ok: false, error: 'boom' });
  assert.deepEqual(await command(remote, { action: 'next' }), { ok: false, error: 'plain text' });
  assert.deepEqual(await command(remote, { action: 'seek', time: 1 }), {
    ok: false,
    error: 'sync failure',
  });
});

test('playQueueSong uses the page hint, falls back to scanning, and toggles the current song', async () => {
  const { remote, calls } = withQueue();
  const reads = () =>
    calls.filter((call) => call[0] === 'queueTracks').map((call) => call.slice(1));

  assert.deepEqual(await command(remote, { action: 'playQueueSong', songId: 'c', index: 2 }), {
    ok: true,
  });
  assert.deepEqual(calls.at(-1), ['queuePlay', 'main', 2]);
  assert.deepEqual(reads(), [['main', 2, 1]]);

  // 行号对不上：分页扫描整条队列（每页 500）
  assert.deepEqual(await command(remote, { action: 'playQueueSong', songId: 'a', index: 2 }), {
    ok: true,
  });
  assert.deepEqual(calls.at(-1), ['queuePlay', 'main', 0]);
  assert.deepEqual(reads(), [
    ['main', 2, 1],
    ['main', 2, 1],
    ['main', 0, 500],
  ]);
  // 没给行号：直接扫描；行号是负数或非整数时不采信
  for (const index of [undefined, -1, 1.5, 'x']) {
    assert.deepEqual(await command(remote, { action: 'playQueueSong', songId: 'r296', index }), {
      ok: true,
    });
    assert.deepEqual(calls.at(-1), ['queuePlay', 'main', 299]);
  }

  // 点当前曲目 = 播放/暂停切换（与宿主一致）
  assert.deepEqual(await command(remote, { action: 'playQueueSong', songId: 'b' }), {
    ok: true,
    toggled: true,
  });
  assert.deepEqual(calls.at(-1), ['toggle']);
  assert.deepEqual(await command(remote, { action: 'playQueueSong', songId: 'zzz' }), {
    ok: false,
    error: '队列中未找到该歌曲',
  });
  assert.deepEqual(await command(remote, { action: 'playQueueSong' }), {
    ok: false,
    error: '队列中未找到该歌曲',
  });
});

test('playQueueSong reports an empty queue and user-friendly play failures', async () => {
  const { remote, host, state } = serving();
  assert.deepEqual(await command(remote, { action: 'playQueueSong', songId: 'a' }), {
    ok: false,
    error: '当前没有播放队列',
  });
  state.queues = [{ key: 'q', title: '', count: 1, currentIndex: -1, active: true }];
  state.rows.q = [{ id: 'a', title: 'A', artist: '', album: '', coverUrl: '', durationMs: 0 }];
  host.queuePlay = () => Promise.reject(new Error('kugou: 20010 no copyright'));
  assert.deepEqual(await command(remote, { action: 'playQueueSong', songId: 'a', index: 0 }), {
    ok: false,
    error: '该歌曲暂不可播放(可能无版权或音源不可用)',
  });
});

test('GET /api/queue serves the active queue: meta, window around the current song, paging', async () => {
  const { remote, state, calls } = withQueue();
  assert.deepEqual((await get(remote, '/api/queue', { meta: '1' })).body, {
    ok: true,
    meta: true,
    queueId: 'main',
    total: 300,
    currentIndex: 1,
    currentTrackId: 'b',
  });
  // around=1：以当前曲目为中心取一页，页面据此一次加载并滚动定位
  const around = (await get(remote, '/api/queue', { around: '1', limit: '4' })).body;
  assert.equal(around.ok, true);
  assert.equal(around.offset, 0);
  assert.equal(around.limit, 4);
  assert.deepEqual(around.queue, { id: 'main', title: '主队列', songCount: 300, isActive: true });
  assert.deepEqual(
    around.songs.map((item) => item.id),
    ['a', 'b', 'c', 'r0'],
  );
  assert.deepEqual(
    around.songs.map((item) => item.isCurrent),
    [false, true, false, false],
  );
  assert.deepEqual(around.songs[1], {
    index: 1,
    id: 'b',
    title: 'B',
    artist: 'Singer',
    album: 'Album',
    duration: 180,
    coverUrl: 'https://img.example/b.jpg',
    isCurrent: true,
  });
  assert.equal(around.currentIndex, 1);
  assert.equal(around.currentTrackId, 'b');
  assert.equal(around.hasPrev, false);
  assert.equal(around.hasMore, true);
  // limit 取整、夹进 1..500，默认 100；窗口起点不会为负
  const middle = (await get(remote, '/api/queue', { around: '1', limit: '10.4' })).body;
  assert.equal(middle.offset, 0);
  assert.equal(middle.limit, 10);
  const last = (await get(remote, '/api/queue', { offset: '295', limit: '10' })).body;
  assert.deepEqual(
    last.songs.map((item) => item.index),
    [295, 296, 297, 298, 299],
  );
  assert.equal(last.hasMore, false);
  assert.equal(last.hasPrev, true);
  const tight = (await get(remote, '/api/queue', { offset: '0', limit: '0' })).body;
  assert.equal(tight.limit, 1);
  assert.equal(tight.songs.length, 1);
  const all = (await get(remote, '/api/queue')).body;
  assert.equal(all.limit, 100);
  assert.equal(all.songs.length, 100);

  // 活动队列优先；没有活动队列时取最近在播的队列
  state.queues = [
    { key: 'x', title: '', count: 1, currentIndex: 0, active: false },
    { key: 'y', title: '', count: 0, currentIndex: -1, active: true },
  ];
  state.rows = { x: [row('z', 'Z')] };
  assert.equal((await get(remote, '/api/queue', { meta: '1' })).body.queueId, 'y');
  state.queues[1].active = false;
  assert.deepEqual((await get(remote, '/api/queue', { meta: '1' })).body, {
    ok: true,
    meta: true,
    queueId: 'x',
    total: 1,
    currentIndex: 0,
    currentTrackId: 'z',
  });
  state.queues = [];
  calls.length = 0;
  assert.deepEqual((await get(remote, '/api/queue')).body, {
    ok: true,
    queue: null,
    songs: [],
    total: 0,
    offset: 0,
    limit: 100,
    currentIndex: -1,
    currentTrackId: '',
    hasMore: false,
    hasPrev: false,
  });
  assert.equal(calls.length, 0);
});

test('GET /api/lyric exposes meta, tips and offset-free line times', async () => {
  const { remote, state } = serving();
  assert.deepEqual((await get(remote, '/api/lyric', { meta: '1' })).body, {
    ok: true,
    meta: true,
    hash: 'k1',
    total: 3,
    timeOffset: 500,
    loading: false,
  });
  assert.deepEqual((await get(remote, '/api/lyric')).body, {
    ok: true,
    hash: 'k1',
    tips: '暂无歌词',
    total: 3,
    timeOffset: 500,
    lines: [{ time: 1, text: 'la', translated: '' }],
  });
  Object.assign(state.lyric, { loading: true, error: '歌词加载失败' });
  assert.equal((await get(remote, '/api/lyric')).body.tips, '歌词加载中…');
  state.lyric.loading = false;
  assert.equal((await get(remote, '/api/lyric')).body.tips, '歌词加载失败');
});

const searchPage = (items, total = null) => ({ total, items });

test('search feeds the song cache; searchPlay enqueues the whole result list from the tapped song', async () => {
  const { remote, state, calls } = serving();
  assert.equal((await get(remote, '/api/search')).status, 400);
  assert.deepEqual((await get(remote, '/api/search', { keywords: '   ' })).body, {
    ok: false,
    error: '缺少搜索关键词',
  });
  assert.equal((await get(remote, '/api/search', { keywords: 'x'.repeat(101) })).status, 400);

  state.search = (keyword, page) =>
    keyword === '周杰伦'
      ? page === 1
        ? searchPage([song(1), song(2, { privilege: 40 }), song(3)], 60)
        : searchPage([song(4), song(5)], 60)
      : searchPage([song(7)]);
  const first = (await get(remote, '/api/search', { keywords: ' 周杰伦 ', page: '1' })).body;
  assert.deepEqual(calls.at(-1), ['search', '周杰伦', 1, SEARCH_PAGE_SIZE]);
  assert.equal(first.ok, true);
  assert.equal(first.page, 1);
  assert.equal(first.total, 60);
  assert.equal(first.hasMore, true);
  assert.equal(first.songs.length, 3);
  assert.equal(first.songs[1].playable, false);
  assert.equal(first.songs[1].vip, false);
  assert.deepEqual(Object.keys(first.songs[0]).sort(), [
    'album',
    'artist',
    'coverUrl',
    'duration',
    'id',
    'playable',
    'title',
    'vip',
  ]);
  assert.equal(first.songs[0].duration, 240);

  // 第 2 页（以及未知 total 时按满页判断）追加进同一个列表
  assert.equal(
    (await get(remote, '/api/search', { keywords: '周杰伦', page: '2' })).body.hasMore,
    false,
  );
  assert.deepEqual(await command(remote, { action: 'searchPlay', songId: '4' }), { ok: true });
  assert.equal(calls.at(-1)[0], 'queueReplace');
  assert.deepEqual(calls.at(-1).slice(1, 3), ['search', '局域网点歌']);
  // 不可播的第 2 首被跳过，其余保持搜索结果顺序；从点的那首开始播
  assert.deepEqual(
    calls.at(-1)[3].map((track) => track.id),
    ['1', '3', '4', '5'],
  );
  assert.equal(calls.at(-1)[4], 2);
  assert.deepEqual(calls.at(-1)[3][0], mapSearchSong(song(1)).track);

  // 换关键词开新列表；多台手机各点各的列表互不串台
  assert.equal((await get(remote, '/api/search', { keywords: '林俊杰' })).body.hasMore, false);
  await command(remote, { action: 'searchPlay', songId: '7' });
  assert.deepEqual(calls.at(-1).slice(1), [
    'search',
    '局域网点歌',
    [mapSearchSong(song(7)).track],
    0,
  ]);
  await command(remote, { action: 'searchPlay', songId: '3' });
  assert.deepEqual(
    calls.at(-1)[3].map((track) => track.id),
    ['1', '3', '4', '5'],
  );
  assert.equal(calls.at(-1)[4], 1);

  // 搜索接口抛错 → 结构化 500
  state.search = () => Promise.reject(new Error('kugou offline'));
  const failed = await get(remote, '/api/search', { keywords: 'x' });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { ok: false, error: 'kugou offline' });
});

test('search lists are capped at 4: an evicted list degrades to the single tapped song', async () => {
  const { remote, state, calls } = serving();
  let n = 20;
  state.search = (keyword) => searchPage([song(n++, { title: keyword }), song(n++)]);
  await get(remote, '/api/search', { keywords: 'first' });
  for (const keyword of ['a', 'b', 'c', 'd', 'e'])
    await get(remote, '/api/search', { keywords: keyword });
  // first / a / b 三个列表已被淘汰，但曲目还在缓存里
  await command(remote, { action: 'searchPlay', songId: '20' });
  assert.deepEqual(calls.at(-1).slice(1), [
    'search',
    '局域网点歌',
    [mapSearchSong(song(20, { title: 'first' })).track],
    0,
  ]);
  // 还在保留范围内的列表照常整列表入队
  await command(remote, { action: 'searchPlay', songId: '27' });
  assert.deepEqual(
    calls.at(-1)[3].map((track) => track.id),
    ['26', '27'],
  );
  assert.equal(calls.at(-1)[4], 1);
});

test('searchPlayNext / searchPlayLast insert into the active queue without disturbing playback', async () => {
  const { remote, state, calls } = withQueue();
  state.search = () => searchPage([song(11)]);
  await get(remote, '/api/search', { keywords: 'k' });
  const track = mapSearchSong(song(11)).track;
  assert.deepEqual(await command(remote, { action: 'searchPlayNext', songId: '11' }), { ok: true });
  assert.deepEqual(calls.at(-1), ['queueAppend', 'main', [track], 'next']);
  await command(remote, { action: 'searchPlayLast', songId: '11' });
  assert.deepEqual(calls.at(-1), ['queueAppend', 'main', [track], 'last']);
  assert.equal(calls.filter((call) => call[0] === 'queuePlay').length, 0);

  // 没有在播曲目：插进去也不会响，补一次定位播放
  state.track = null;
  state.queues[0].currentIndex = -1;
  state.rows.main[0] = row('11', '歌曲 11');
  await command(remote, { action: 'searchPlayNext', songId: '11' });
  assert.deepEqual(calls.at(-1), ['queuePlay', 'main', 0]);

  // 没有队列时「下一首播放」无从插入，直接立刻播放
  state.queues = [];
  await command(remote, { action: 'searchPlayLast', songId: '11' });
  assert.deepEqual(calls.at(-1).slice(0, 4), ['queueReplace', 'search', '局域网点歌', [track]]);
  assert.equal(calls.at(-1)[4], 0);
});

test('play failures and expired search records surface as readable errors', async () => {
  const { remote, state, host } = serving();
  state.search = () => searchPage([song(1), song(2)]);
  await get(remote, '/api/search', { keywords: 'k' });
  host.queueReplace = () => Promise.reject(new Error('kugou: 20010'));
  host.queueAppend = () => Promise.reject(new Error('kugou: 20010'));
  for (const action of ['searchPlay', 'searchPlayNext', 'searchPlayLast']) {
    assert.deepEqual(await command(remote, { action, songId: '1' }), {
      ok: false,
      error: '该歌曲暂不可播放(可能无版权或音源不可用)',
    });
    assert.deepEqual(await command(remote, { action, songId: '404' }), {
      ok: false,
      error: '点歌记录已过期，请重新搜索后再试',
    });
  }
  assert.deepEqual(await command(remote, { action: 'searchPlay' }), {
    ok: false,
    error: '点歌记录已过期，请重新搜索后再试',
  });
});

const jpegOf = (text) => ({ bytes: utf8Encode(text), contentType: 'image/jpeg' });
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

test('covers: stale keys are 404, remote covers are cached, missing covers become a placeholder', async () => {
  const { remote, state, calls } = serving();
  // 请求的是别的曲目：不能把当前封面冒充下去（浏览器会缓存到错的键上）
  const stale = await get(remote, '/api/cover', { v: '999' });
  assert.equal(stale.status, 404);
  assert.equal(stale.headers['cache-control'], 'no-store');
  assert.equal(calls.length, 0);

  state.cover = jpegOf('JPEGDATA');
  const hit = await get(remote, '/api/cover', { v: '100' });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers['content-type'], 'image/jpeg');
  assert.equal(hit.headers['cache-control'], 'public, max-age=3600');
  assert.equal(bodyText(hit), 'JPEGDATA');
  await get(remote, '/api/cover', { v: '100' });
  assert.equal(calls.filter((call) => call[0] === 'fetchCover').length, 1);

  // 没有封面：随主题色变化的占位 SVG，不缓存
  state.track = { ...state.track, coverUrl: '' };
  const blank = await get(remote, '/api/cover', { v: '100' });
  assert.equal(blank.status, 200);
  assert.equal(blank.headers['content-type'], 'image/svg+xml');
  assert.equal(blank.headers['cache-control'], 'no-store');
  assert.match(bodyText(blank), /#31cfa1/);
  // 没有曲目：占位图；带 v 的请求按「不是这首」处理
  state.track = null;
  assert.equal((await get(remote, '/api/cover')).status, 200);
  assert.equal((await get(remote, '/api/cover', { v: '100' })).status, 404);
  assert.equal(bodyText(await get(remote, '/api/cover')), bodyText(blank));
});

test('covers: data: URLs decode inline, local covers are sampled, remote failures fall back', async () => {
  const { remote, state, calls } = serving();
  state.track = {
    ...state.track,
    coverUrl: 'data:image/png;base64,' + Buffer.from(PNG_SIGNATURE).toString('base64'),
  };
  const inline = await get(remote, '/api/cover', { v: '100' });
  assert.equal(inline.headers['content-type'], 'image/png');
  assert.deepEqual([...new Uint8Array(inline.body)], PNG_SIGNATURE);
  assert.equal(calls.length, 0);

  // 宿主本地的 file:// 封面手机加载不了，只能走宿主采样
  state.track = { ...state.track, coverUrl: 'file:///D:/music/cover.jpg' };
  state.sample = { bytes: utf8Encode('SAMPLED'), contentType: 'image/png' };
  assert.equal(bodyText(await get(remote, '/api/cover', { v: '100' })), 'SAMPLED');
  assert.deepEqual(
    calls.map((call) => call[0]),
    ['sampleCover'],
  );

  // 远程封面取不到（超时、过大、非图片）→ 采样；采样也没有 → 占位图
  state.track = { ...state.track, coverUrl: 'https://img.example/a.jpg' };
  state.sample = null;
  calls.length = 0;
  const fallback = await get(remote, '/api/cover', { v: '100' });
  assert.deepEqual(
    calls.map((call) => call[0]),
    ['fetchCover', 'sampleCover'],
  );
  assert.equal(fallback.headers['content-type'], 'image/svg+xml');
  assert.equal(fallback.headers['cache-control'], 'no-store');
  assert.match(bodyText(fallback), /<svg/);
  // 占位图也按曲目缓存：同一首歌不会每次打开页面都去撞失败的网络
  assert.equal(bodyText(await get(remote, '/api/cover', { v: '100' })), bodyText(fallback));
  assert.equal(calls.length, 2);
  state.track = { ...state.track, songId: '101' };
  calls.length = 0;
  assert.equal((await get(remote, '/api/cover', { v: '101' })).status, 200);
  assert.deepEqual(
    calls.map((call) => call[0]),
    ['fetchCover', 'sampleCover'],
  );
});

test('covers: concurrent requests share one load; a track change mid-load does not poison the cache', async () => {
  const { remote, state, calls } = serving();
  let release;
  state.cover = new Promise((resolve) => {
    release = resolve;
  });
  const pending = [
    get(remote, '/api/cover', { v: '100' }),
    get(remote, '/api/cover', { v: '100' }),
  ];
  assert.equal(calls.filter((call) => call[0] === 'fetchCover').length, 1);
  release(jpegOf('SHARED'));
  const responses = await Promise.all(pending);
  assert.deepEqual(responses.map(bodyText), ['SHARED', 'SHARED']);
  assert.ok(responses.every((r) => r.headers['cache-control'] === 'public, max-age=3600'));

  // 加载途中换了曲：拿到的仍是请求时那首歌的封面，照常下发给请求方（页面按 v 缓存是对的），
  // 但不占「当前曲目」的缓存位
  state.track = { ...state.track, songId: '102' };
  state.cover = new Promise((resolve) => {
    release = resolve;
  });
  const slow = get(remote, '/api/cover', { v: '102' });
  state.track = { ...state.track, songId: '103' };
  release(jpegOf('LATE'));
  assert.equal(bodyText(await slow), 'LATE');
  state.cover = jpegOf('CURRENT');
  assert.equal(bodyText(await get(remote, '/api/cover', { v: '103' })), 'CURRENT');
  assert.equal(calls.filter((call) => call[0] === 'fetchCover').length, 3);
});

test('bridge reports update the LAN urls once per start and reject foreign payloads', async () => {
  const { remote, published, notices } = serving();
  const publishedBefore = published.length;
  const report = {
    ok: true,
    version: BRIDGE_VERSION,
    listen: '0.0.0.0:1987',
    port: 1987,
    target: 'http://127.0.0.1:54321',
    ips: ['192.168.1.8', '127.0.0.1', '169.254.3.4', '::1', 'fe80::1', 'fd00::12', '10.0.0.5', 42],
  };
  // 只认本次桥接实例的上报：目标端口对不上的（上一轮遗留的进程）直接丢弃
  assert.equal(remote.reportBridge({ ...report, target: 'http://127.0.0.1:1' }), false);
  assert.equal(remote.reportBridge({ ...report, ok: 1 }), false);
  assert.equal(remote.reportBridge({ ...report, ips: '192.168.1.8' }), false);
  assert.equal(remote.reportBridge(null), false);
  assert.deepEqual(remote.status().urls, []);
  assert.equal(published.length, publishedBefore);
  assert.equal(notices.length, 0);

  assert.equal(remote.reportBridge(report), true);
  // 回环、链路本地地址与 IPv6 字面量一律剔除（桥接只在 IPv4 上监听）
  assert.deepEqual(remote.status().urls, ['http://192.168.1.8:1987', 'http://10.0.0.5:1987']);
  assert.equal(remote.status().message, '');
  assert.deepEqual(published.at(-1).urls, remote.status().urls);
  assert.deepEqual(notices, [['success', '局域网遥控已启动: http://192.168.1.8:1987']]);
  // 周期上报（切换 Wi-Fi 后地址会变）更新面板，但不重复弹提示
  remote.reportBridge({ ...report, ips: ['192.168.1.9'] });
  assert.deepEqual(remote.status().urls, ['http://192.168.1.9:1987']);
  assert.equal(notices.length, 1);
  // status() 是副本：改它不会影响内部状态
  remote.status().urls.push('x');
  assert.equal(remote.status().urls.length, 1);

  // 通过 HTTP 上报：合法 200，不合法 400；没有任何可用地址时给出排查提示
  assert.deepEqual((await post(remote, '/__bridge-report', { ...report, ips: [] })).body, {
    ok: true,
  });
  assert.match(remote.status().message, /ipconfig/);
  assert.equal((await post(remote, '/__bridge-report', { ok: true })).status, 400);
  assert.equal((await get(remote, '/__bridge-report')).status, 404);
});

test('setServing(false) drops clients and caches; connections are refused while not serving', () => {
  const fake = fakeHost();
  const remote = createRemote(fake.host);
  const refused = fakeSocket();
  remote.attachSocket(refused.socket, refused.hooks);
  assert.equal(refused.socket.closed, true);
  assert.deepEqual(refused.frames, []);

  remote.setServing(true);
  const a = fakeSocket();
  const b = fakeSocket();
  remote.attachSocket(a.socket, a.hooks);
  remote.attachSocket(b.socket, b.hooks);
  a.receive({ t: 'sub', topic: 'queue' });
  assert.deepEqual(a.types(), ['state', 'queueMeta']);
  remote.setServing(false);
  assert.equal(a.socket.closed, true);
  assert.equal(b.socket.closed, true);
  remote.setServing(false);
  assert.equal(b.socket.closed, true);

  const c = fakeSocket();
  remote.attachSocket(c.socket, c.hooks);
  assert.equal(c.socket.closed, true, 'still not serving');
  remote.setServing(true);
  const d = fakeSocket();
  remote.attachSocket(d.socket, d.hooks);
  assert.deepEqual(d.types(), ['state']);
  d.receive({ t: 'sub', topic: 'queue' });
  // 缓存已清：重新按当前状态生成
  assert.equal(d.types().at(-1), 'queueMeta');
});

test('WebSocket: state pushes on connect, only on change, and resends dropped frames', () => {
  const { remote, state } = serving();
  const a = fakeSocket();
  remote.attachSocket(a.socket, a.hooks);
  assert.deepEqual(a.types(), ['state']);
  assert.equal(a.data().playback.currentTime, 30);
  for (let i = 0; i < 5; i += 1) remote.tick();
  assert.equal(a.frames.length, 1, 'unchanged state is not re-pushed');

  state.clock = { ...state.clock, positionMs: 45000 };
  remote.tick();
  assert.equal(a.data().playback.currentTime, 45);

  // 暂停：进度不再变化，不应持续推送
  state.clock = { ...state.clock, isPlaying: false, isAdvancing: false };
  remote.tick();
  assert.equal(a.data().playback.isPlaying, false);
  const paused = a.frames.length;
  for (let i = 0; i < 10; i += 1) remote.tick();
  assert.equal(a.frames.length, paused);

  // 这一帧没被宿主接受：下一拍即使状态没变也要重发
  a.socket.accept = false;
  state.favorite = true;
  remote.tick();
  assert.equal(a.frames.length, paused);
  a.socket.accept = true;
  remote.tick();
  assert.equal(a.frames.length, paused + 1);
  assert.equal(a.data().playback.isFavorite, true);

  // 宿主侧连接回收后不再推送
  a.drop();
  a.drop();
  state.favorite = false;
  remote.tick();
  assert.equal(a.data().playback.isFavorite, true);
});

test('WebSocket: subscriptions push meta immediately; periodic meta follows the 4-tick cadence', () => {
  const { remote, state } = withQueue();
  const a = fakeSocket();
  const b = fakeSocket();
  remote.attachSocket(a.socket, a.hooks);
  remote.attachSocket(b.socket, b.hooks);
  a.receive({ t: 'sub', topic: 'queue' });
  a.receive({ t: 'sub', topic: 'lyric' });
  assert.deepEqual(a.types(), ['state', 'queueMeta', 'lyricMeta']);
  assert.deepEqual(b.types(), ['state'], 'only subscribers receive meta');
  assert.deepEqual(JSON.parse(a.frames[1]).data, {
    ok: true,
    meta: true,
    queueId: 'main',
    total: 300,
    currentIndex: 1,
    currentTrackId: 'b',
  });
  assert.deepEqual(JSON.parse(a.frames[2]).data, {
    ok: true,
    meta: true,
    hash: 'k1',
    total: 3,
    timeOffset: 500,
    loading: false,
  });

  state.queues[0].currentIndex = 5;
  for (let i = 0; i < 3; i += 1) remote.tick();
  assert.equal(a.frames.length, 3, 'meta is pushed every 4th tick only');
  remote.tick();
  // 队列变了才发；歌词没变不重发
  assert.deepEqual(a.types(), ['state', 'queueMeta', 'lyricMeta', 'queueMeta']);
  assert.equal(JSON.parse(a.frames[3]).data.currentIndex, 5);
  assert.equal(JSON.parse(a.frames[3]).data.currentTrackId, 'r2');
  assert.equal(b.frames.length, 1);

  // 退订后不再收到该主题
  a.receive({ t: 'unsub', topic: 'queue' });
  a.receive({ t: 'unsub', topic: 'lyric' });
  state.queues[0].currentIndex = 6;
  Object.assign(state.lyric, { key: 'k2', offsetMs: 900 });
  for (let i = 0; i < 8; i += 1) remote.tick();
  assert.equal(a.frames.length, 4);
  // 重新订阅立即补推最新值
  a.receive({ t: 'sub', topic: 'lyric' });
  assert.equal(JSON.parse(a.frames[4]).data.timeOffset, 900);
});

test('WebSocket: commands answer with cmdres by id and trigger a state push; junk frames are ignored', async () => {
  const { remote, host, state } = serving();
  const a = fakeSocket();
  remote.attachSocket(a.socket, a.hooks);
  for (const junk of [
    'not json',
    { t: 'nope' },
    { t: 'sub', topic: 'other' },
    { t: 'sub' },
    [1, 2],
    null,
    'x'.repeat(70 * 1024),
  ]) {
    a.receive(junk);
  }
  await drain();
  assert.equal(a.frames.length, 1);

  a.receive({ t: 'cmd', id: 7, body: { action: 'pause' } });
  await drain();
  assert.deepEqual(
    a.frames.slice(1).map((f) => JSON.parse(f)),
    [{ t: 'cmdres', id: 7, data: { ok: true } }],
  );
  // 没有 id 的命令不回包（页面走乐观更新）
  a.receive({ t: 'cmd', body: { action: 'volume', volume: 120 } });
  await drain();
  assert.equal(a.frames.length, 2);
  // 命令落地后补推真实状态，纠正页面的乐观更新
  state.volume = 120;
  a.receive({ t: 'cmd', id: 8, body: { action: 'toggle' } });
  await drain();
  assert.deepEqual(
    a.frames.slice(2).map((f) => {
      const parsed = JSON.parse(f);
      return [parsed.t, parsed.id ?? parsed.data.volume];
    }),
    [
      ['cmdres', 8],
      ['state', 120],
    ],
  );

  host.toggle = () => Promise.reject(new Error('boom'));
  a.receive({ t: 'cmd', id: 10, body: { action: 'toggle' } });
  await drain();
  assert.deepEqual(a.frames.at(-1) && JSON.parse(a.frames.at(-1)), {
    t: 'cmdres',
    id: 10,
    data: { ok: false, error: 'boom' },
  });
  a.receive({ t: 'cmd', id: 11, body: { action: 'nope' } });
  await drain();
  assert.deepEqual(JSON.parse(a.frames.at(-1)), {
    t: 'cmdres',
    id: 11,
    data: { ok: false, error: '未知操作: nope' },
  });
  a.receive({ t: 'cmd', id: 12 });
  await drain();
  assert.equal(JSON.parse(a.frames.at(-1)).id, 12);
  assert.equal(JSON.parse(a.frames.at(-1)).data.ok, false);
});

test('WebSocket: heartbeat every 40 ticks; nothing is pushed while not serving', () => {
  const fake = fakeHost();
  const remote = createRemote(fake.host);
  const a = fakeSocket();
  remote.attachSocket(a.socket, a.hooks);
  for (let i = 0; i < 40; i += 1) remote.tick();
  assert.deepEqual(a.frames, []);

  remote.setServing(true);
  const b = fakeSocket();
  const detach = remote.attachSocket(b.socket, b.hooks);
  for (let i = 0; i < 39; i += 1) remote.tick();
  assert.equal(b.frames.includes('{"t":"ping"}'), false);
  remote.tick();
  assert.equal(b.frames.at(-1), '{"t":"ping"}');
  // 宿主侧连接回收：detach 后不再收到任何帧
  detach();
  detach();
  const before = b.frames.length;
  for (let i = 0; i < 80; i += 1) remote.tick();
  assert.equal(b.frames.length, before);
});

test('WebSocket: stale is cleared only by a delivered snapshot, not by an accepted ping', () => {
  const { remote } = serving();
  const a = fakeSocket();
  a.socket.accept = false;
  remote.attachSocket(a.socket, a.hooks);
  assert.deepEqual(a.frames, []);

  // 只有心跳送达、状态帧全部丢弃：ping 不能被当成「快照已送达」而清掉补发标记
  a.socket.accept = (frame) => frame === '{"t":"ping"}';
  for (let i = 0; i < 40; i += 1) remote.tick();
  assert.deepEqual(a.frames, ['{"t":"ping"}']);
  a.socket.accept = true;
  remote.tick();
  assert.deepEqual(a.types(), ['ping', 'state']);
  const settled = a.frames.length;
  for (let i = 0; i < 10; i += 1) remote.tick();
  assert.equal(a.frames.length, settled, '补发成功后内容未变就不再重发');
});

// ---------- host.ts：SDK 形状 → RemoteHost ----------

function sdkContext() {
  const calls = [];
  const notices = [];
  const track = {
    id: 'h1',
    songId: '7',
    hash: 'h1',
    title: 'T',
    artist: 'A',
    album: 'B',
    cover: '',
  };
  const record =
    (name) =>
    (...args) => {
      calls.push([name, ...args]);
      return op(undefined);
    };
  const ctx = {
    active: true,
    accent: { toString: () => '#ff31cfa1' },
    player: {
      hasTrack: true,
      snapshot: { track, playMode: 2, favorite: true },
      title: 'Now T',
      artist: '',
      album: '',
      coverUrl: { toString: () => 'https://img.example/now.jpg' },
      clock: { positionMs: 1000, durationMs: 2000, isPlaying: true, isAdvancing: false },
      samplePosition: () => 9999,
      speed: 1.25,
      volume: 33,
      toggle: record('toggle'),
      play: record('play'),
      pause: record('pause'),
      next: record('next'),
      previous: record('previous'),
      seek: record('seek'),
      setVolume: record('setVolume'),
      setSpeed: record('setSpeed'),
      control: record('control'),
    },
    playlist: {
      snapshot: [
        { key: 'plugin/x/main', title: '主队列', count: 2, currentIndex: 1, active: true },
        { key: 'plugin/y/other', title: '', count: 0, currentIndex: -1, active: false },
      ],
      tracks: (key, offset, limit) =>
        [
          { id: 'r1', title: 'R1', artist: 'a', album: 'b', cover: 'file:///c.jpg', durationMs: 5 },
          { id: 'r2', title: '', artist: '', album: '', cover: 'https://img/2.jpg' },
        ].slice(offset, offset + limit),
      play: record('queue.play'),
      append: record('queue.append'),
      replace: record('queue.replace'),
    },
    lyrics: {
      snapshot: {
        revision: 3,
        offsetMs: 500,
        loading: false,
        errorMessage: '',
        lines: [
          { startMs: 1500, lineText: 'la', translation: ' sing' },
          { startMs: 0, lineText: '' },
          { startMs: 3000, lineText: '  yo  ' },
        ],
      },
    },
    kugou: {
      request: (name, payload) => {
        calls.push(['kugou', name, payload]);
        return op({
          kind: 'songs',
          page: { page: 1, page_size: 30, total: '5', items: [{ id: 1 }, { id: 2 }] },
        });
      },
    },
    net: {
      request: (options) => {
        calls.push(['net', options]);
        return op(ctx.netResponse);
      },
    },
    assets: {
      sampleImage: (url, w, h) => {
        calls.push(['sampleImage', url, w, h]);
        return op(ctx.sample);
      },
    },
    ui: {
      state: null,
      setState(value) {
        this.state = value;
      },
    },
    toast: Object.fromEntries(
      ['danger', 'success', 'warning', 'info'].map((level) => [
        level,
        (message) => {
          notices.push(`${level}:${message}`);
          return op(undefined);
        },
      ]),
    ),
    netResponse: {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
      data: new ArrayBuffer(2),
    },
    sample: { width: 1, height: 1, format: 'rgba8', pixels: [1, 2, 3, 4] },
  };
  return { ctx, calls, notices };
}

test('createQtHost maps player, queue and lyric snapshots onto the host abstraction', async () => {
  const { ctx, calls, notices } = sdkContext();
  const host = createQtHost(ctx);
  assert.deepEqual(host.track(), {
    songId: '7',
    id: 'h1',
    hash: 'h1',
    title: 'Now T',
    artist: 'A',
    album: 'B',
    coverUrl: 'https://img.example/now.jpg',
  });
  ctx.player.hasTrack = false;
  assert.equal(host.track(), null);
  ctx.player.hasTrack = true;
  ctx.player.title = '';
  assert.equal(host.track().title, 'T', 'falls back to the snapshot title');

  // 不在前进（缓冲、跳转中）时进度停在锚点，不用外推值
  assert.deepEqual(host.clock(), {
    positionMs: 1000,
    durationMs: 2000,
    isPlaying: true,
    isAdvancing: false,
    speed: 1.25,
  });
  ctx.player.clock.isAdvancing = true;
  assert.equal(host.clock().positionMs, 9999);
  assert.equal(host.volume(), 33);
  assert.equal(host.playMode(), 2);
  assert.equal(host.isFavorite(), true);
  assert.equal(host.accentColor(), '#ff31cfa1');
  assert.equal(typeof host.now(), 'number');

  assert.deepEqual(host.queues(), [
    { key: 'plugin/x/main', title: '主队列', count: 2, currentIndex: 1, active: true },
    { key: 'plugin/y/other', title: '', count: 0, currentIndex: -1, active: false },
  ]);
  // 手机浏览器只能直接加载 http(s) 封面，file:// 不下发
  assert.deepEqual(host.queueTracks('plugin/x/main', 0, 2), [
    { id: 'r1', title: 'R1', artist: 'a', album: 'b', coverUrl: '', durationMs: 5 },
    { id: 'r2', title: '', artist: '', album: '', coverUrl: 'https://img/2.jpg', durationMs: 0 },
  ]);

  assert.deepEqual(host.lyricInfo(), {
    key: '7|3',
    offsetMs: 500,
    loading: false,
    error: '',
    total: 3,
  });
  // 行时间已含显示偏移：交出不含偏移的秒数 + timeOffset，由页面相加；空行不占版面
  assert.deepEqual(host.lyricLines(), [
    { time: 1, text: 'la', translated: 'sing' },
    { time: 2.5, text: 'yo', translated: '' },
  ]);

  await Promise.all([host.toggle(), host.play(), host.pause(), host.next(), host.previous()]);
  await host.seek(1500);
  await host.setVolume(80);
  await host.setSpeed(1.5);
  await host.setPlayMode(1);
  await host.queuePlay('plugin/x/main', 1);
  await host.queueAppend('k', [{ id: '1' }], 'next');
  await host.queueReplace('search', '局域网点歌', [{ id: '2' }], 0);
  assert.deepEqual(calls, [
    ['toggle'],
    ['play'],
    ['pause'],
    ['next'],
    ['previous'],
    ['seek', 1500],
    ['setVolume', 80],
    ['setSpeed', 1.5],
    ['control', 'mode', { value: 1 }],
    ['queue.play', 'plugin/x/main', 1],
    ['queue.append', 'k', [{ id: '1' }], 'next'],
    ['queue.replace', 'search', '局域网点歌', [{ id: '2' }], 0],
  ]);

  host.publish({ running: true });
  assert.deepEqual(ctx.ui.state, { running: true });
  host.notify('info', 'hello');
  assert.deepEqual(notices, ['info:[局域网遥控 (WIN)] hello']);
  // 插件停用后不再发布状态、不再弹提示
  ctx.active = false;
  ctx.ui.state = null;
  host.publish({ running: false });
  host.notify('info', 'quiet');
  assert.equal(ctx.ui.state, null);
  assert.equal(notices.length, 1);
});

test('createQtHost only passes image responses through as covers and encodes samples as PNG', async () => {
  const { ctx, calls } = sdkContext();
  const host = createQtHost(ctx);
  const url = 'https://img.example/a.jpg';
  // CDN 出错时可能 200 + HTML，不能当封面
  assert.equal(await host.fetchCover(url), null);
  ctx.netResponse = {
    status: 404,
    headers: { 'content-type': 'image/jpeg' },
    data: new ArrayBuffer(2),
  };
  assert.equal(await host.fetchCover(url), null);
  ctx.netResponse = { status: 200, headers: { 'content-type': 'image/jpeg' }, data: 'text' };
  assert.equal(await host.fetchCover(url), null);
  ctx.netResponse = {
    status: 200,
    headers: { 'content-type': 'image/jpeg' },
    data: new ArrayBuffer(0),
  };
  assert.equal(await host.fetchCover(url), null);

  const bytes = new Uint8Array([1, 2, 3]);
  ctx.netResponse = {
    status: 200,
    headers: { 'CONTENT-TYPE': 'Image/JPEG; charset=binary' },
    data: bytes.buffer,
  };
  const cover = await host.fetchCover(url);
  assert.equal(cover.contentType, 'image/jpeg');
  assert.deepEqual([...cover.bytes], [1, 2, 3]);
  assert.equal(calls.at(-1)[1].url, url);
  assert.equal(calls.at(-1)[1].responseType, 'arrayBuffer');
  assert.equal(calls.at(-1)[1].maxResponseBytes, 6 * 1024 * 1024);
  // 网络操作本身失败：reject，由 service 决定回退
  ctx.net.request = () => opReject('offline', 'NetworkError');
  await assert.rejects(host.fetchCover(url), /offline/);

  // 宿主采样（≤256px）→ PNG
  ctx.sample = {
    width: 3,
    height: 1,
    format: 'rgba8',
    pixels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  };
  const sampled = await host.sampleCover('file:///c.jpg');
  assert.equal(sampled.contentType, 'image/png');
  assert.deepEqual([...PNG.sync.read(Buffer.from(sampled.bytes)).data], ctx.sample.pixels);
  assert.deepEqual(calls.at(-1), ['sampleImage', 'file:///c.jpg', 256, 256]);
  ctx.sample = { width: 1, height: 1, format: 'rgb', pixels: [] };
  assert.equal(await host.sampleCover('file:///c.jpg'), null);
  ctx.assets.sampleImage = () => opReject('no', 'Assets');
  await assert.rejects(host.sampleCover('file:///c.jpg'), /no/);
});

test('createQtHost normalizes kugou search results', async () => {
  const { ctx, calls } = sdkContext();
  const host = createQtHost(ctx);
  assert.deepEqual(await host.search('周杰伦', 2, 30), { total: 5, items: [{ id: 1 }, { id: 2 }] });
  assert.deepEqual(calls, [
    ['kugou', 'search', { kind: 'song', keyword: '周杰伦', page: 2, pageSize: 30 }],
  ]);
  ctx.kugou.request = () => op({ kind: 'songs', page: { total: 'x', items: 'nope' } });
  assert.deepEqual(await host.search('a', 1, 30), { total: null, items: [] });
  ctx.kugou.request = () => op({ kind: 'playlist', page: {} });
  assert.deepEqual(await host.search('a', 1, 30), { total: null, items: [] });
  ctx.kugou.request = () => op(undefined);
  assert.deepEqual(await host.search('a', 1, 30), { total: null, items: [] });
});

// ---------- entry.ts：生命周期 ----------

function hostSocket(sendState = 0) {
  const sent = [];
  const message = signal();
  const closed = signal();
  const socket = {
    readyState: 1,
    message,
    closed,
    sendText: (text) => {
      sent.push(text);
      return { state: sendState };
    },
    close: () => {
      socket.readyState = 3;
    },
  };
  return {
    socket,
    sent,
    last: () => JSON.parse(sent[sent.length - 1]),
    lastType: () => JSON.parse(sent[sent.length - 1]).t,
  };
}
/** 构造完整 EchoPluginContext 假实现；launch / listen / terminate 可注入挂起或拒绝的 op。 */
function context({
  stored,
  launch,
  listen,
  terminate,
  listenPort = 54321,
  registerSettings = true,
} = {}) {
  const timers = new Map();
  const commands = new Map();
  const notices = [];
  const writes = [];
  const launches = [];
  const terminates = [];
  const clipboardWrites = [];
  const http = new Map();
  const upgrades = new Map();
  const connections = new Map();
  const listeners = [];
  const playerCalls = [];
  const exited = signal();
  const sessionInvalidated = signal();
  // retired：宿主 beginRetire 之后，同一个上下文不再接受任何注册与操作
  const scope = { retired: false };
  let closes = 0;
  let dispose = () => undefined;
  const accept = () => !scope.retired;
  const ctx = {
    active: true,
    sessionInvalidated,
    accent: { toString: () => '#31cfa1' },
    io: {
      readValue: () => op(stored),
      writeValue: (key, value) => {
        writes.push([key, value]);
        return op(undefined);
      },
    },
    ui: {
      state: {},
      setState(value) {
        this.state = value;
      },
      registerSettings: () => registerSettings,
    },
    toast: Object.fromEntries(
      ['danger', 'success', 'warning', 'info'].map((level) => [
        level,
        (text) => {
          notices.push(`${level}:${text}`);
          return op(undefined);
        },
      ]),
    ),
    registerCommand: (key, handler) => {
      if (!accept()) return false;
      commands.set(key, handler);
      return true;
    },
    setTimer: (id, ms, repeat, fn) => {
      if (!accept()) return null;
      timers.set(id, fn);
      return {
        id,
        dispose: () => {
          timers.delete(id);
        },
      };
    },
    onDispose: (fn) => {
      dispose = fn;
      return {};
    },
    clipboard: {
      write: (text) => {
        clipboardWrites.push(text);
        return op(undefined);
      },
    },
    webServer: {
      onRequest: (id, handler) => {
        if (!accept()) return false;
        http.set(id, handler);
        return true;
      },
      onUpgrade: (id, handler) => {
        if (!accept()) return false;
        upgrades.set(id, handler);
        return true;
      },
      onConnection: (id, handler) => {
        if (!accept()) return false;
        connections.set(id, handler);
        return true;
      },
      listen: (options) => {
        if (!accept()) return opReject('context retired', 'Retired');
        listeners.push(options);
        return listen ? listen(options) : op({ port: listenPort });
      },
      close: () => {
        closes += 1;
        return op(undefined);
      },
    },
    process: {
      launch: (request) => {
        if (!accept()) return opReject('context retired', 'Retired');
        launches.push(request);
        return launch ? launch(request) : op({ id: `p${launches.length}` });
      },
      terminate: (id) => {
        terminates.push(id);
        return terminate ? terminate(id) : op(undefined);
      },
      exited,
    },
    player: {
      hasTrack: false,
      snapshot: { track: null, playMode: 0, favorite: false },
      clock: { positionMs: 0, durationMs: 0, isPlaying: false, isAdvancing: false },
      volume: 0,
      speed: 1,
      control: (name, payload) => {
        playerCalls.push([name, payload]);
        return op(undefined);
      },
    },
    playlist: { snapshot: [], tracks: () => [] },
    lyrics: {
      snapshot: { revision: 0, offsetMs: 0, loading: false, errorMessage: '', lines: [] },
    },
    kugou: { request: () => opReject('offline', 'Network') },
    net: { request: () => opReject('offline', 'Network') },
    assets: { sampleImage: () => opReject('unsupported', 'Assets') },
  };
  return {
    ctx,
    timers,
    commands,
    notices,
    writes,
    launches,
    terminates,
    clipboardWrites,
    http,
    upgrades,
    connections,
    listeners,
    playerCalls,
    exited,
    sessionInvalidated,
    closes: () => closes,
    state: () => ctx.ui.state,
    /** 宿主 beginRetire：active 置 false、回收激活作用域内的注册，然后才发 sessionInvalidated。 */
    invalidate: () => {
      scope.retired = true;
      ctx.active = false;
      timers.clear();
      sessionInvalidated.emit();
    },
    dispose: () => {
      ctx.active = false;
      dispose();
    },
  };
}

/** 走完「激活 → 提交后定时器 → 启动链路」后的夹具。存有 autoStart: true（默认是关的）。 */
async function started(options) {
  const f = context({ stored: { autoStart: true }, ...options });
  await activate(f.ctx);
  f.timers.get('remote-start')?.();
  await drain();
  return f;
}

test('autoStart defaults to off: a fresh install stays down until the user starts it', async () => {
  const f = context();
  await activate(f.ctx);
  assert.equal(f.state().autoStart, false);
  assert.equal(f.timers.has('remote-start'), false);
  await drain();
  assert.equal(f.launches.length, 0);
  assert.equal(f.listeners.length, 0);
  await f.commands.get('remote.toggle')();
  assert.equal(f.state().running, true);

  // 存过的值不是布尔，同样回退为关闭
  const g = context({ stored: { port: 2400, autoStart: 'true' } });
  await activate(g.ctx);
  assert.equal(g.state().autoStart, false);
  assert.equal(g.timers.has('remote-start'), false);
});

test('activation registers commands but starts nothing until after commit', async () => {
  const f = context({ stored: { autoStart: true } });
  await activate(f.ctx);
  assert.deepEqual(
    [...f.commands.keys()],
    ['remote.start', 'remote.stop', 'remote.toggle', 'remote.save', 'remote.copy'],
  );
  // 授权弹窗与端口监听都要等激活提交之后
  assert.equal(f.launches.length, 0);
  assert.equal(f.listeners.length, 0);
  assert.deepEqual(f.state(), {
    running: false,
    busy: false,
    port: 1987,
    autoStart: true,
    urls: [],
    message: '',
    version: PLUGIN_VERSION,
  });

  f.timers.get('remote-start')();
  await drain();
  // 本地服务只监听回环随机端口；局域网端口由桥接程序监听
  assert.deepEqual(f.listeners, [{ port: 0, path: '/ws' }]);
  assert.deepEqual(f.launches, [
    {
      executable: 'bin/echo-remote-bridge-x64.exe',
      args: ['--listen', '0.0.0.0:1987', '--target', 'http://127.0.0.1:54321'],
    },
  ]);
  assert.equal(f.state().running, true);
  assert.equal(f.state().busy, false);
  assert.equal(f.timers.has('remote-tick'), true);
  assert.ok(f.notices.includes('info:[局域网遥控 (WIN)] 正在启动局域网服务(端口 1987)…'));

  await f.commands.get('remote.stop')();
  assert.deepEqual(f.terminates, ['p1']);
  assert.equal(f.closes(), 1);
  assert.equal(f.state().running, false);
  assert.equal(f.timers.has('remote-tick'), false);
  assert.ok(f.notices.includes('info:[局域网遥控 (WIN)] 局域网遥控已停止'));
});

test('stored settings are honored; autoStart off keeps the service down until a command', async () => {
  const f = context({ stored: { port: 2400, autoStart: false } });
  await activate(f.ctx);
  assert.equal(f.timers.has('remote-start'), false);
  assert.equal(f.state().port, 2400);
  assert.equal(f.state().autoStart, false);

  await f.commands.get('remote.toggle')();
  assert.equal(f.launches[0].args[1], '0.0.0.0:2400');
  assert.equal(f.state().running, true);
  await f.commands.get('remote.toggle')();
  assert.deepEqual(f.terminates, ['p1']);
  assert.equal(f.state().running, false);

  // start / stop 对当前阶段是幂等的
  await f.commands.get('remote.stop')();
  assert.equal(f.closes(), 1);
  await f.commands.get('remote.start')();
  await f.commands.get('remote.start')();
  assert.equal(f.launches.length, 2);
  assert.equal(f.state().running, true);
});

test('HTTP and WebSocket handlers are wired to the service while running, 503 after stop', async () => {
  const f = await started();
  const handler = f.http.get('remote-http');
  const state = await handler({ method: 'GET', path: '/api/state', query: {}, body: null });
  assert.equal(state.status, 200);
  assert.equal(state.headers['cache-control'], 'no-store');
  assert.equal(state.body.playback, null);
  const page = await handler({ method: 'GET', path: '/', query: {}, body: null });
  assert.equal(page.body, PAGE_HTML);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  const cover = await handler({ method: 'GET', path: '/api/cover', query: {}, body: null });
  assert.equal(cover.headers['content-type'], 'image/svg+xml');
  assert.ok(cover.body instanceof ArrayBuffer);

  assert.deepEqual(f.upgrades.get('remote-ws')({ path: '/ws' }), { accept: true });
  const played = await handler({
    method: 'POST',
    path: '/api/command',
    query: {},
    body: encode({ action: 'playMode', mode: 'single' }),
  });
  assert.deepEqual(played.body, { ok: true });
  assert.deepEqual(f.playerCalls, [['mode', { value: 1 }]]);

  const socket = hostSocket();
  const cleanup = f.connections.get('remote-ws')(socket.socket);
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.lastType(), 'state');
  socket.socket.message.emit(JSON.stringify({ t: 'sub', topic: 'queue' }));
  assert.equal(socket.lastType(), 'queueMeta');
  // 推送节拍由插件自己的定时器驱动
  f.ctx.player.volume = 55;
  f.timers.get('remote-tick')();
  assert.equal(socket.lastType(), 'state');
  assert.equal(socket.last().data.volume, 55);
  // 宿主侧连接回收：断开信号，之后再来消息也不推送
  cleanup();
  assert.equal(socket.socket.message.count(), 0);
  assert.equal(socket.socket.closed.count(), 0);
  f.ctx.player.volume = 56;
  f.timers.get('remote-tick')();
  socket.socket.message.emit(JSON.stringify({ t: 'cmd', id: 1, body: { action: 'next' } }));
  assert.equal(socket.sent.length, 3);

  // 未就绪的 socket（宿主背压或关闭中）不下发
  const closing = hostSocket();
  closing.socket.readyState = 3;
  f.connections.get('remote-ws')(closing.socket);
  assert.deepEqual(closing.sent, []);

  const live = hostSocket();
  f.connections.get('remote-ws')(live.socket);
  assert.equal(live.sent.length, 1);
  await f.commands.get('remote.stop')();
  assert.equal((await handler({ method: 'GET', path: '/', query: {}, body: null })).status, 503);
  assert.equal(live.socket.readyState, 3, 'clients are closed when the service stops');
  assert.equal(live.socket.message.count(), 1, 'signals are disconnected on cleanup only');
});

test('a WS frame whose send op ends in Failed or Canceled is treated as dropped', async () => {
  for (const state of [0, 1, 2, 3, 4]) {
    const f = await started();
    const ws = hostSocket(state);
    f.connections.get('remote-ws')(ws.socket);
    assert.equal(ws.sent.length, 1, 'attach 立刻补推一帧');
    ws.sent.length = 0;
    // 内容没变：只有被判定为「没发出去」的帧才会在下一拍重发
    f.timers.get('remote-tick')();
    assert.equal(ws.sent.length, state > 2 ? 1 : 0, `sendText 终态 ${state} 的送达判定`);
  }
});

test('a missing bridge is reported without a crash and the local server is released', async () => {
  const g = await started({ launch: () => opReject('missing', 'InvalidArgument') });
  assert.deepEqual(
    g.launches.map((request) => request.executable),
    ['bin/echo-remote-bridge-x64.exe'],
  );
  assert.equal(g.state().running, false);
  assert.equal(
    g.state().message,
    '没有可运行的桥接程序：安装包缺少 bin/echo-remote-bridge-x64.exe，请重新安装插件',
  );
  assert.equal(g.closes(), 1, 'the loopback server is released');
  assert.ok(g.notices.some((n) => n.startsWith('warning:') && n.includes('没有可运行的桥接程序')));
});

test('cancelled authorizations are reported as such and the local server is released', async () => {
  const f = await started({ launch: () => opReject('request canceled', 'Cancelled') });
  assert.equal(f.state().running, false);
  assert.match(f.state().message, /已取消启动桥接程序/);
  assert.equal(f.closes(), 1);
  assert.ok(f.notices.some((n) => n.startsWith('warning:') && n.includes('已取消启动桥接程序')));

  const g = await started({ listen: () => opReject('request canceled', 'Canceled') });
  assert.equal(g.state().running, false);
  assert.equal(
    g.state().message,
    '已拒绝「启动本机 HTTP / WebSocket 服务」的授权，局域网遥控不可用',
  );
  assert.equal(g.launches.length, 0);
  const h = await started({ listen: () => opReject('port busy', 'Internal') });
  assert.equal(h.state().message, 'port busy');
});

test('an unexpected bridge exit tears the service down and explains the exit code', async () => {
  const f = await started();
  // 别的进程退出与本插件无关
  f.exited.emit({ id: 'other', exitCode: 3 });
  assert.equal(f.state().running, true);
  f.exited.emit({ id: 'p1', exitCode: 3 });
  await drain();
  assert.equal(f.state().running, false);
  assert.match(f.state().message, /端口 1987 无法监听/);
  assert.equal(f.closes(), 1);
  assert.deepEqual(f.terminates, [], 'the process is already gone');
  assert.equal(f.timers.has('remote-tick'), false);
  assert.ok(f.notices.some((n) => n.startsWith('warning:') && n.includes('端口 1987 无法监听')));
  // 面板上保留原因，直到下一次启动
  await f.commands.get('remote.start')();
  assert.equal(f.state().running, true);
  assert.equal(f.state().message, '');

  for (const [exitCode, expected] of [
    [4, /插件本地服务无响应/],
    [2, /桥接程序参数错误/],
    [5, /没有可用的网卡/],
    [9, /代码 9/],
    [undefined, /代码 未知/],
  ]) {
    const g = await started();
    g.exited.emit({ id: 'p1', exitCode });
    await drain();
    assert.equal(g.state().running, false);
    assert.match(g.state().message, expected);
  }

  // 退出码 5 是「本机没有网卡 IPv4」，不是参数错误：把用户引导去重装插件解决不了断网。
  {
    const g = await started();
    g.exited.emit({ id: 'p1', exitCode: 5 });
    await drain();
    assert.doesNotMatch(g.state().message, /重新安装/);
  }
});

test('session invalidation leaves the teardown to the host; a retired context starts nothing', async () => {
  const f = await started();
  f.invalidate();
  assert.equal(f.timers.size, 0);
  // 退休的上下文不再发布状态：插件只清本地引用，不再调用 terminate / close（宿主已回收）
  assert.deepEqual(f.terminates, []);
  assert.equal(f.closes(), 0);
  assert.equal(f.launches.length, 1);
  // 旧的命令处理器还在插件里：退休的上下文上什么都不能再起
  await f.commands.get('remote.start')();
  assert.equal(f.listeners.length, 1);
  await f.commands.get('remote.stop')();
  assert.deepEqual(f.terminates, []);

  // 插件被重新激活时走的是全新的 activate：autoStart 在那里生效
  const next = context({ stored: { autoStart: true } });
  await activate(next.ctx);
  next.timers.get('remote-start')();
  await drain();
  assert.equal(next.state().running, true);
  assert.equal(next.launches.length, 1);
});

test('a start that is overtaken by stop terminates the bridge as soon as the user approves it', async () => {
  const pending = pendingOp();
  const f = await started({ launch: () => pending.operation });
  assert.equal(f.state().busy, true);
  assert.equal(f.state().running, false);
  assert.equal(f.timers.has('remote-tick'), false);
  await f.commands.get('remote.stop')();
  assert.equal(f.closes(), 1);
  pending.resolve({ id: 'p7' });
  await drain();
  assert.deepEqual(f.terminates, ['p7']);
  assert.equal(f.state().running, false);
  assert.equal(f.launches.length, 1);
});

test('a bridge that exits before the launch op resolves fails the start instead of faking running', async () => {
  const pending = pendingOp();
  const f = await started({ launch: () => pending.operation });
  assert.equal(f.state().busy, true);
  // 端口被占：桥接进程在 launch 操作回包之前就退了，这条退出不能被吞掉
  f.exited.emit({ id: 'p1', exitCode: 3 });
  await drain();
  pending.resolve({ id: 'p1' });
  await drain();
  assert.equal(f.state().running, false, '退出先到时不能照常进入 running');
  assert.equal(f.state().busy, false);
  assert.match(f.state().message, /端口 1987 无法监听/);
  assert.equal(f.timers.has('remote-tick'), false);
  assert.deepEqual(f.terminates, [], '已退出的进程不再被 terminate');
  // 生命周期没有卡死：还能从头再启动
  await f.commands.get('remote.start')();
  await drain();
  assert.equal(f.launches.length, 2);
  assert.equal(f.state().running, true);
});

test('a failed settings write leaves the running service and the panel untouched', async () => {
  const f = await started();
  f.ctx.io.writeValue = () => opReject('disk full');
  await assert.rejects(f.commands.get('remote.toggle')({ port: 2600 }), /disk full/);
  assert.equal(f.launches.length, 1, '写失败不该触发新一轮启动');
  assert.deepEqual(f.terminates, [], '运行中的进程不被误杀');
  assert.equal(f.closes(), 0, '本地监听没有被误关');
  assert.equal(f.state().running, true);
  assert.equal(f.state().port, 1987, '面板保持旧端口');

  // 落盘队列没被一次失败卡死：恢复写入后仍能改端口并重启
  f.ctx.io.writeValue = () => op(undefined);
  await f.commands.get('remote.toggle')({ port: 2600 });
  await drain();
  assert.equal(f.state().running, false, 'toggle 带着设置时改完端口即停');
  assert.equal(f.state().port, 2600);
  await f.commands.get('remote.toggle')();
  await drain();
  assert.equal(f.state().running, true);
  assert.equal(f.launches.length, 2);
});

test('a listen approved after stop closes the stale port only when no newer run owns one', async () => {
  const stale = pendingOp();
  let listens = 0;
  const f = context({
    stored: { autoStart: true },
    listen: () => (listens++ === 0 ? stale.operation : op({ port: 55555 })),
  });
  await activate(f.ctx);
  f.timers.get('remote-start')();
  await drain();
  assert.equal(f.listeners.length, 1);
  assert.equal(f.state().busy, true);
  await f.commands.get('remote.stop')();
  assert.equal(f.closes(), 0, 'nothing was listening yet');
  assert.equal(f.state().busy, false);
  // 用户随后才批准授权：端口开出来了也没人用，立即关掉
  stale.resolve({ port: 54321 });
  await drain();
  assert.equal(f.closes(), 1);
  assert.equal(f.launches.length, 0);
  assert.equal(f.state().running, false);

  // 停止后马上又启动：新一轮先拿到端口，迟到的旧授权不能把新监听关掉
  const late = pendingOp();
  let round = 0;
  const g = context({
    stored: { autoStart: true },
    listen: () => (round++ === 0 ? late.operation : op({ port: 55555 })),
  });
  await activate(g.ctx);
  g.timers.get('remote-start')();
  await drain();
  const stopped = g.commands.get('remote.stop')();
  await stopped;
  await g.commands.get('remote.start')();
  assert.equal(g.state().running, true);
  assert.equal(g.launches[0].args[3], 'http://127.0.0.1:55555');
  late.resolve({ port: 54321 });
  await drain();
  assert.equal(g.closes(), 0);
  assert.equal(g.state().running, true);
  assert.equal(g.listeners.length, 2);
});

test('rapid toggles share one teardown and never interleave two chains', async () => {
  const firstTerminate = pendingOp();
  const secondTerminate = pendingOp();
  let terminations = 0;
  const f = await started({
    terminate: () => (++terminations === 1 ? firstTerminate.operation : secondTerminate.operation),
  });
  const stoppedNotices = () => f.notices.filter((n) => n.includes('局域网遥控已停止')).length;

  // 收尾还没完成就按启动：排队等收尾结束，再起新链路
  const firstStop = f.commands.get('remote.stop')();
  await drain();
  assert.equal(f.state().busy, true);
  assert.equal(f.state().running, false);
  assert.equal(f.closes(), 1, 'the local server is closed without waiting for the process');
  const restart = f.commands.get('remote.start')();
  await drain();
  assert.equal(f.listeners.length, 1);
  assert.equal(f.launches.length, 1);
  firstTerminate.resolve(undefined);
  await Promise.all([firstStop, restart]);
  assert.equal(f.state().running, true);
  assert.equal(f.launches.length, 2);
  assert.equal(stoppedNotices(), 1);

  // 收尾期间连按停止与开关：并入同一个收尾，进程只结束一次，提示只出一次
  const stopA = f.commands.get('remote.stop')();
  const stopB = f.commands.get('remote.stop')();
  const toggle = f.commands.get('remote.toggle')();
  await drain();
  assert.equal(f.state().busy, true);
  assert.equal(f.closes(), 2);
  secondTerminate.resolve(undefined);
  await Promise.all([stopA, stopB, toggle]);
  assert.deepEqual(f.terminates, ['p1', 'p2']);
  assert.equal(f.state().running, false);
  assert.equal(f.state().busy, false);
  assert.equal(stoppedNotices(), 2);
  assert.equal(f.listeners.length, 2);
});

test('remote.save persists settings and stops the bridge only when the port changed', async () => {
  const f = await started();
  // 运行中改端口：落盘后把服务停下，不自动重启
  await f.commands.get('remote.save')({ port: 2500, autoStart: true });
  assert.deepEqual(f.writes, [['settings', { port: 2500, autoStart: true }]]);
  assert.deepEqual(f.terminates, ['p1']);
  assert.equal(f.closes(), 1);
  assert.equal(f.launches.length, 1);
  assert.equal(f.state().running, false);
  assert.equal(f.state().port, 2500);
  assert.ok(f.notices.includes('success:[局域网遥控 (WIN)] 设置已保存'));
  assert.ok(f.notices.includes('info:[局域网遥控 (WIN)] 局域网遥控已停止'));

  // 只改 autoStart 不动服务，但面板状态要跟着变
  await f.commands.get('remote.save')({ port: 2500, autoStart: false });
  assert.equal(f.state().autoStart, false);
  // 缺的字段沿用当前值；非法端口被夹回范围
  await f.commands.get('remote.save')({ port: 80 });
  assert.deepEqual(f.writes.at(-1), ['settings', { port: 1024, autoStart: false }]);
  // 内容没变的保存不重写
  await f.commands.get('remote.save')({});
  assert.equal(f.writes.length, 3);

  // 服务停着时改端口：只落盘，不启动
  await f.commands.get('remote.save')({ port: 2600, autoStart: false });
  assert.equal(f.writes.length, 4);
  assert.equal(f.state().port, 2600);
  assert.equal(f.launches.length, 1);
  assert.equal(f.state().running, false);

  // 新端口等手动启动才生效
  await f.commands.get('remote.start')();
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].args[1], '0.0.0.0:2600');
  assert.equal(f.state().running, true);

  // 写入失败：设置不生效，正在运行的服务不受影响
  f.ctx.io.writeValue = () => opReject('disk full');
  await assert.rejects(f.commands.get('remote.save')({ port: 2700, autoStart: true }), /disk full/);
  assert.equal(f.state().port, 2600);
  assert.equal(f.state().autoStart, false);
  assert.equal(f.launches.length, 2);
  assert.equal(f.state().running, true);
});

test('saves queue up in submission order; a repeat of what was just written writes nothing', async () => {
  const f = await started();
  const first = pendingOp();
  const written = [];
  f.ctx.io.writeValue = (key, value) => {
    written.push([key, value]);
    return written.length === 1 ? first.operation : op(undefined);
  };
  // 改完端口直接切开关：按下时输入框失焦保存一次，松开又保存一次，后提交的必须后落盘
  const a = f.commands.get('remote.save')({ port: 2500, autoStart: true });
  const b = f.commands.get('remote.save')({ port: 2500, autoStart: false });
  const c = f.commands.get('remote.save')({ port: 2500, autoStart: false });
  await drain();
  assert.equal(written.length, 1, 'later saves wait for the one in flight');
  first.resolve(undefined);
  await Promise.all([a, b, c]);
  assert.deepEqual(written, [
    ['settings', { port: 2500, autoStart: true }],
    ['settings', { port: 2500, autoStart: false }],
  ]);
  assert.equal(f.state().port, 2500);
  assert.equal(f.state().autoStart, false);
  assert.equal(
    f.launches.length,
    1,
    'the port change stopped the bridge; a new port starts by hand',
  );
  assert.equal(f.state().running, false);
});

test('back-to-back saves raise a single notice', async () => {
  const f = await started();
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await f.commands.get('remote.save')({ port: 2500, autoStart: true });
    await f.commands.get('remote.save')({ port: 2500, autoStart: false });
    now += 500;
    await f.commands.get('remote.save')({ port: 2500, autoStart: true });
  } finally {
    Date.now = realNow;
  }
  assert.equal(f.writes.length, 3);
  assert.equal(f.notices.filter((notice) => notice.endsWith('设置已保存')).length, 2);
});

test('remote.toggle with unchanged settings writes nothing and raises no notice', async () => {
  const f = await started();
  await f.commands.get('remote.toggle')({ port: 1987, autoStart: true });
  assert.equal(f.writes.length, 0);
  assert.equal(f.state().running, false);
  assert.ok(!f.notices.some((notice) => notice.endsWith('设置已保存')));
});

test('remote.toggle saves the settings it is given first, then applies the running state itself', async () => {
  const f = await started();
  // 运行中改了端口直接点「停止服务」：落盘、停下
  await f.commands.get('remote.toggle')({ port: 2500, autoStart: false });
  assert.deepEqual(f.writes, [['settings', { port: 2500, autoStart: false }]]);
  assert.deepEqual(f.terminates, ['p1']);
  assert.equal(f.launches.length, 1);
  assert.equal(f.state().running, false);
  assert.equal(f.state().port, 2500);
  assert.equal(f.state().autoStart, false);

  // 失焦保存还在落盘时点了「启动服务」：等它写完直接用新端口起，不重复写盘，
  // 也不会刚起来又被「端口变了自动停止」停掉
  const busy = pendingOp();
  let held = true;
  f.ctx.io.writeValue = (key, value) => {
    f.writes.push([key, value]);
    return held ? busy.operation : op(undefined);
  };
  const saving = f.commands.get('remote.save')({ port: 2600, autoStart: false });
  const toggling = f.commands.get('remote.toggle')({ port: 2600, autoStart: false });
  await drain();
  assert.equal(f.launches.length, 1);
  busy.resolve(undefined);
  held = false;
  await Promise.all([saving, toggling]);
  assert.equal(f.writes.length, 2);
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].args[1], '0.0.0.0:2600');
  assert.equal(f.state().running, true);

  // 不带设置就是纯启停
  await f.commands.get('remote.toggle')();
  assert.equal(f.writes.length, 2);
  assert.equal(f.state().running, false);
});

test('a port change while the chain is still starting stops it', async () => {
  const pending = pendingOp();
  let attempts = 0;
  const f = await started({
    launch: () => (++attempts === 1 ? pending.operation : op({ id: 'p8' })),
  });
  assert.equal(f.state().busy, true);
  await f.commands.get('remote.save')({ port: 2500, autoStart: true });
  assert.equal(f.launches.length, 1);
  assert.equal(f.closes(), 1, 'the loopback server was closed');
  assert.equal(f.state().running, false);
  assert.equal(f.state().port, 2500);
  // 被取代的那次启动授权迟到：进程一起来就收掉
  pending.resolve({ id: 'p7' });
  await drain();
  assert.deepEqual(f.terminates, ['p7']);
  assert.equal(f.launches.length, 1);
  assert.equal(f.state().running, false);
  assert.equal(f.state().busy, false);
});

test('remote.copy puts a LAN url on the clipboard once the bridge has reported', async () => {
  const f = await started();
  await f.commands.get('remote.copy')({});
  assert.deepEqual(f.clipboardWrites, []);
  assert.ok(f.notices.includes('info:[局域网遥控 (WIN)] 暂未获取到局域网地址，请稍候'));

  const handler = f.http.get('remote-http');
  const report = await handler({
    method: 'POST',
    path: '/__bridge-report',
    query: {},
    body: encode({
      ok: true,
      version: BRIDGE_VERSION,
      target: 'http://127.0.0.1:54321',
      ips: ['192.168.1.8', '10.0.0.5'],
    }),
  });
  assert.deepEqual(report.body, { ok: true });
  assert.deepEqual(f.state().urls, ['http://192.168.1.8:1987', 'http://10.0.0.5:1987']);
  assert.ok(
    f.notices.includes('success:[局域网遥控 (WIN)] 局域网遥控已启动: http://192.168.1.8:1987'),
  );
  // 只复制面板上列出的地址：别的 url 回退到第一个
  await f.commands.get('remote.copy')({});
  await f.commands.get('remote.copy')({ url: 'http://10.0.0.5:1987' });
  await f.commands.get('remote.copy')({ url: 'http://evil.example:1987' });
  assert.deepEqual(f.clipboardWrites, [
    'http://192.168.1.8:1987',
    'http://10.0.0.5:1987',
    'http://192.168.1.8:1987',
  ]);
  // 目标端口对不上的上报被忽略（上一轮遗留的桥接进程）
  await handler({
    method: 'POST',
    path: '/__bridge-report',
    query: {},
    body: encode({ ok: true, target: 'http://127.0.0.1:1', ips: ['10.1.1.1'] }),
  });
  assert.equal(f.state().urls.length, 2);
  // 改端口后旧地址作废
  await f.commands.get('remote.save')({ port: 2500, autoStart: true });
  assert.deepEqual(f.state().urls, []);
});

test('nothing is registered when the plugin is inactive; a missing settings panel rejects', async () => {
  const f = context();
  f.ctx.active = false;
  await activate(f.ctx);
  assert.equal(f.commands.size, 0);
  assert.equal(f.timers.size, 0);

  const g = context({ registerSettings: false });
  await assert.rejects(activate(g.ctx), /无法注册设置面板/);
  assert.equal(g.timers.size, 0);
});

test('handler registration failures stop the start before anything listens', async () => {
  const cases = [
    ['onRequest', /无法注册遥控 HTTP 处理器/],
    ['onUpgrade', /无法注册遥控 WebSocket 升级处理器/],
    ['onConnection', /无法注册遥控 WebSocket 连接处理器/],
  ];
  for (const [name, expected] of cases) {
    const f = context({ stored: { autoStart: true } });
    f.ctx.webServer[name] = () => false;
    await activate(f.ctx);
    f.timers.get('remote-start')();
    await drain();
    assert.equal(f.listeners.length, 0, name);
    assert.equal(f.state().running, false, name);
    assert.match(f.state().message, expected);
    assert.ok(
      f.notices.some((n) => n.startsWith('warning:')),
      name,
    );
  }
});

// ---------- manifest ↔ 实际调用面（R5-06） ----------

const CONTRACT = JSON.parse(
  readFileSync(new URL('../packages/sdk/host-contract.json', import.meta.url), 'utf8'),
);
const declaredManifest = () => JSON.parse(readPlugin('manifest.json'));
const pluginSources = () =>
  readdirSync(fileURLToPath(new URL('src/', PLUGIN_ROOT)))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => [name, readPlugin(`src/${name}`)]);

/** 每条 capability 的真实调用面；新增声明就得在这里补证据，否则「声明了没人用」不会被发现。 */
const CAPABILITY_SURFACES = {
  webServer: [
    'ctx.webServer.listen',
    'ctx.webServer.close',
    'ctx.webServer.onRequest',
    'ctx.webServer.onUpgrade',
    'ctx.webServer.onConnection',
  ],
  process: ['ctx.process.launch', 'ctx.process.terminate', 'ctx.process.exited'],
  kugouApi: ['ctx.kugou.request'],
  // 出网请求点：封面与远端正文都走这里，回环之外的地址由桥接程序转发
  unrestrictedNetwork: ['ctx.net.request'],
};

/** ctx.<接口> → 它需要的 feature / capability；`features: []` 即「宿主文档把它列为不受 feature 门控的 Context 成员」。 */
const CONTEXT_SURFACES = {
  active: { features: ['lifecycle'], capabilities: [] },
  onDispose: { features: ['lifecycle'], capabilities: [] },
  sessionInvalidated: { features: ['events'], capabilities: [] },
  registerCommand: { features: ['commands'], capabilities: [] },
  setTimer: { features: ['timers'], capabilities: [] },
  io: { features: ['storage'], capabilities: [] },
  net: { features: ['net.request'], capabilities: ['unrestrictedNetwork'] },
  webServer: { features: ['net.webServer', 'net.webSocket'], capabilities: ['webServer'] },
  process: { features: ['process.launch'], capabilities: ['process'] },
  player: { features: ['playback.clock', 'playback.controls'], capabilities: [] },
  playlist: { features: ['playback.queue', 'playback.queues'], capabilities: [] },
  lyrics: { features: ['playback.lyrics'], capabilities: [] },
  kugou: { features: ['kugou.api'], capabilities: ['kugouApi'] },
  ui: { features: ['ui.settings', 'ui.state'], capabilities: [] },
  toast: { features: ['ui.toast'], capabilities: [] },
  clipboard: { features: ['clipboard.write'], capabilities: [] },
  assets: { features: ['assets.sampleImage'], capabilities: [] },
  // 豁免：docs/sdk.md 把 accent / dark 列在 Context 只读属性一节，与 active 同组但本插件不读 dark。
  accent: { features: [], capabilities: [] },
};

/** 不经 `ctx.` 取用的接口面，逐个给出判据。 */
const EXTRA_SURFACE_PROOFS = {
  // awaitOperation(...) 是 echo:plugin-sdk 的助手，落在 feature operations
  operations: /\bawaitOperation\(/,
};

test('manifest 的每条 feature 与 capability 都是宿主契约里的名字', () => {
  const manifest = declaredManifest();
  const knownFeatures = new Set(CONTRACT.features);
  const knownCapabilities = new Set(CONTRACT.capabilities);
  assert.ok(Array.isArray(manifest.requires.features) && manifest.requires.features.length > 0);
  assert.ok(Array.isArray(manifest.capabilities) && manifest.capabilities.length > 0);
  assert.deepEqual(
    manifest.requires.features.filter((name) => !knownFeatures.has(name)),
    [],
    '未知 feature：宿主会把整个包判为不兼容',
  );
  assert.deepEqual(
    manifest.capabilities.filter((name) => !knownCapabilities.has(name)),
    [],
    '未知 capability：宿主会把整个包判为不兼容',
  );
  // 重复项不会报错，只会让清单与真机的比对结果失去意义
  assert.deepEqual(
    manifest.requires.features.filter((name, i) => manifest.requires.features.indexOf(name) !== i),
    [],
  );
  assert.deepEqual(
    manifest.capabilities.filter((name, i) => manifest.capabilities.indexOf(name) !== i),
    [],
  );
});

test('每条 capability 都能回到 src/ 的实际调用面，调用面也不会超出声明', () => {
  const manifest = declaredManifest();
  const sources = pluginSources();
  const callsInterface = (face) =>
    sources.some(([, text]) => text.includes(face + '(') || text.includes(face + '.'));

  const declared = new Set(manifest.capabilities);
  for (const capability of declared) {
    const faces = CAPABILITY_SURFACES[capability];
    assert.ok(faces, `capability ${capability} 没登记调用面映射，无法证明它不是多报`);
    assert.ok(
      faces.some(callsInterface),
      `capability ${capability} 声明了，但 src/ 里没有 ${faces.join(' / ')} 的任何一处`,
    );
  }
  const missing = Object.entries(CAPABILITY_SURFACES)
    .filter(([capability, faces]) => faces.some(callsInterface) && !declared.has(capability))
    .map(([capability]) => capability);
  assert.deepEqual(missing, [], 'src/ 用了受 capability 门控的接口却没声明，真机直接拒绝该调用');
});

test('src/*.ts 摸到的每个 ctx.<接口> 都被 manifest 覆盖，且接口映射表没有暗增或留死条目', () => {
  const manifest = declaredManifest();
  const features = new Set(manifest.requires.features);
  const capabilities = new Set(manifest.capabilities);
  const sources = pluginSources();

  const used = new Set();
  for (const [, text] of sources)
    for (const hit of text.matchAll(/\bctx\.([a-z][a-zA-Z0-9_]*)\b/g)) used.add(hit[1]);
  assert.ok(used.size >= 15, `只扫到 ${used.size} 个 ctx 接口面，抓取口径可能变了`);

  const unmapped = [...used].filter((face) => !(face in CONTEXT_SURFACES));
  assert.deepEqual(
    unmapped,
    [],
    `新增的接口面 ${unmapped.join(', ')} 要先在这里登记它需要的 feature/capability，否则漏报无人发现`,
  );
  const stale = Object.keys(CONTEXT_SURFACES).filter((face) => !used.has(face));
  assert.deepEqual(stale, [], `映射表里 ${stale.join(', ')} 已无调用点，请一并清掉`);

  const missing = [];
  const extraFeatures = new Set();
  for (const face of used) {
    const requirement = CONTEXT_SURFACES[face];
    for (const feature of requirement.features) {
      if (!features.has(feature)) missing.push(`ctx.${face} 需要 feature ${feature}`);
      extraFeatures.add(feature);
    }
    for (const capability of requirement.capabilities)
      if (!capabilities.has(capability)) missing.push(`ctx.${face} 需要 capability ${capability}`);
  }
  assert.deepEqual(missing, [], 'manifest 少报，真机会把对应调用判为无权执行');

  // 反方向：声明了却没有任何调用面支撑的 feature 也是错（授权面虚胖）
  const justified = new Set([...extraFeatures, 'manifest.platforms']);
  for (const [feature, proof] of Object.entries(EXTRA_SURFACE_PROOFS))
    if (sources.some(([, text]) => proof.test(text))) justified.add(feature);
  if (manifest.requires.platforms?.length) justified.add('manifest.platforms');
  assert.deepEqual(
    manifest.requires.features.filter((feature) => !justified.has(feature)),
    [],
    '这些 feature 在 src/ 里找不到对应调用面',
  );
});
