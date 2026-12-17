import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { resolveKugouShare } from '../plugins/music-share-plus/src/kugouShareResolver.ts';

const HASH = 'ab9d058fdb2380a3298bf2f90c0558d3';
const HASH_UPPER = HASH.toUpperCase();
const CHAIN = '1IWix1dG8V2';
const T1 = '1WQVr76G8V2';

const operation = (result) => ({ state: 2, result });
const song = (id, query = null) => (query ? { type: 'song', id, query } : { type: 'song', id });

function ioWith(respond, requests = []) {
  return {
    net: {
      request(options) {
        requests.push(options);
        return operation(respond(options));
      },
    },
    kugou: { request: () => operation([]) },
  };
}

function response(url, data = '') {
  return { status: 200, statusText: 'OK', headers: {}, data, url };
}

function conceptH5(extra = '') {
  return 'https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=' + HASH + (extra ? '&' + extra : '');
}

test('Kugou standard recognizes m.kugou chain share wording and extracts phpParam song hash + album ids', async () => {
  const phpParam = {
    filename: '%u672a%u586b%u8bcd',
    hash: HASH,
    song_info: {
      data: {
        hash: HASH_UPPER,
        songName: '未填词',
        author_name: '邓福如 AFÜ',
        albumid: '37861060',
        album_audio_id: 259479795,
      },
    },
  };
  const html =
    '<script>var phpParam = ' +
    JSON.stringify(phpParam) +
    ';\nphpParam.filename = phpParam.song_info.data.fileName;</script>';
  const requests = [];
  const io = ioWith((options) => response(options.url, html), requests);
  const share =
    '一天分享了邓福如 AFÜ的单曲《未填词》，快去听听吧\n' +
    `https://m.kugou.com/share/song.html?chain=${CHAIN} （@酷狗音乐）`;

  const target = await resolveKugouShare(share, io);
  assert.deepEqual(target, song(HASH, { albumAudioId: '259479795', albumId: '37861060' }));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].responseType, 'text');
  assert.ok(requests[0].url.includes(`chain=${CHAIN}`));
  assert.ok(requests[0].timeoutMs > 0);
});

test('Kugou standard recognizes m.kugou action=single hash + album query without requiring title/artist', async () => {
  const requests = [];
  const io = ioWith(() => response(''), requests);
  const url =
    `https://m.kugou.com/share/?action=single&filename=x&hash=${HASH_UPPER}` +
    '&issoft=1&timelen=227000&chl=link&MicroBlog=2&album_id=37861060&album_audio_id=259479795';
  const share = `一天分享了单曲《x》，快去听听吧\n${url} （@酷狗音乐）`;

  assert.deepEqual(
    await resolveKugouShare(share, io),
    song(HASH, { albumAudioId: '259479795', albumId: '37861060' }),
  );
  assert.equal(requests.length, 0);
});

test('Kugou standard recognizes m.kugou action=single page when query hash is absent + scrapes phpParam', async () => {
  const phpParam = {
    song_info: { data: { hash: HASH_UPPER, albumid: '37861060', album_audio_id: '259479795' } },
  };
  const html = `<script>var phpParam = ${JSON.stringify(phpParam)};</script>`;
  const io = ioWith((options) => response(options.url, html));
  const url = `https://m.kugou.com/share/?action=single&filename=x&hash-bad=1`;
  // `hash-bad` does not satisfy `hash`, but Kugou `phpParam` can still supply it.
  const target = await resolveKugouShare(url, io);
  assert.deepEqual(target, song(HASH, { albumAudioId: '259479795', albumId: '37861060' }));
});

test('Kugou standard recognizes www.kugou share pages and dataFromSmarty hash + album_id', async () => {
  for (const path of [`/share/${CHAIN}.html`, `/share/${CHAIN}`]) {
    const html =
      '<html><script>var dataFromSmarty = ' +
      JSON.stringify([
        {
          hash: HASH_UPPER,
          song_name: '未填词',
          author_name: '邓福如 AFÜ',
          audio_name: '邓福如 AFÜ - 未填词',
          album_id: '37861060',
          timelength: 227474,
          mixsongid: 0,
          encode_album_audio_id: '',
        },
      ]) +
      ',//当前歌曲信息</script></html>';
    const io = ioWith((options) => response(options.url, html));
    assert.deepEqual(
      await resolveKugouShare(`https://www.kugou.com${path}`, io),
      song(HASH, { albumId: '37861060' }),
      path,
    );
  }
});

const STANDARD_PLAYLIST_URL =
  'https://m.kugou.com/songlist/gcid_3zb7tta9zqz087/?src_cid=3zb7tta9zqz087&uid=589524259&chl=message&iszlist=1';
const STANDARD_PLAYLIST_TEXT =
  '发现一个很不错的歌单哦《天依呀｜洛水天依 华夏风韵》你也来听听吧!（来自 @酷狗音乐 海量曲库，极致音质）' +
  STANDARD_PLAYLIST_URL;
const PLAYLIST_GLOBAL_ID = 'collection_3_589524259_26_0';
const PLAYLIST_LANDING_HTML =
  '<script>window.$output = ' +
  JSON.stringify({
    encode_gic: 'gcid_3zb7tta9zqz087',
    info: {
      listinfo: {
        global_collection_id: '',
        specialid: 8266680,
        list_create_userid: 589524259,
        count: 269,
      },
    },
  }) +
  ';</script>';

function playlistIo(detail, requests = [], metadataCalls = []) {
  const io = ioWith((options) => response(options.url, PLAYLIST_LANDING_HTML), requests);
  io.kugou.request = (name, args) => {
    metadataCalls.push({ name, args });
    return operation(detail);
  };
  return io;
}

test('standard APP playlist resolves the public specialid into a routable collection id', async () => {
  const requests = [];
  const metadataCalls = [];
  const io = playlistIo(
    [
      {
        public_id: '8266680',
        global_id: '',
        creator_global_id: '',
        creator_id: '589524259',
        creator_list_id: '26',
      },
    ],
    requests,
    metadataCalls,
  );
  assert.deepEqual(await resolveKugouShare(STANDARD_PLAYLIST_TEXT, io), {
    type: 'playlist',
    id: PLAYLIST_GLOBAL_ID,
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(metadataCalls, [
    { name: 'playlistDetails', args: { creatorId: '589524259', specialId: '8266680' } },
  ]);
});

test('standard APP playlist prefers the confirmed global identity over creator-list fallback', async () => {
  for (const detail of [
    { global_id: ' ' + PLAYLIST_GLOBAL_ID + ' ', creator_global_id: 'collection_other' },
    { global_id: '', creator_global_id: PLAYLIST_GLOBAL_ID },
  ]) {
    const io = playlistIo([{ public_id: '8266680', creator_id: '589524259', ...detail }]);
    assert.deepEqual(await resolveKugouShare(STANDARD_PLAYLIST_URL, io), {
      type: 'playlist',
      id: PLAYLIST_GLOBAL_ID,
    });
  }
});

test('non-collection global ids do not hide a routable creator collection', async () => {
  for (const detail of [
    { global_id: 'gcid_3zb7tta9zqz087', creator_global_id: PLAYLIST_GLOBAL_ID },
    { global_id: '8266680', creator_id: '589524259', creator_list_id: '26' },
  ]) {
    assert.deepEqual(
      await resolveKugouShare(
        STANDARD_PLAYLIST_URL,
        playlistIo([{ public_id: '8266680', ...detail }]),
      ),
      { type: 'playlist', id: PLAYLIST_GLOBAL_ID },
    );
  }
});

test('slow playlist metadata is canceled within the remaining resolver budget', async () => {
  const listeners = new Set();
  let canceled = false;
  let disposed = false;
  let timeout;
  let interval;
  const pending = {
    state: 1,
    result: null,
    completed: {
      connect: (callback) => listeners.add(callback),
      disconnect: (callback) => listeners.delete(callback),
    },
    cancel() {
      canceled = true;
      this.state = 4;
      this.errorMessage = 'canceled';
      for (const callback of [...listeners]) callback();
    },
  };
  const io = playlistIo([]);
  io.kugou.request = () => pending;
  io.setTimer = (_id, intervalMs, repeat, callback) => {
    assert.equal(repeat, false);
    interval = intervalMs;
    timeout = callback;
    return {
      dispose: () => {
        disposed = true;
      },
    };
  };
  const resolution = resolveKugouShare(STANDARD_PLAYLIST_URL, io);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof timeout, 'function', 'metadata requests must have a deadline');
  assert.ok(interval > 0 && interval <= 8000);
  timeout();
  assert.deepEqual(await resolution, {
    type: 'playlist',
    id: '8266680',
    query: { userid: '589524259', specialid: '8266680' },
  });
  assert.equal(canceled, true);
  assert.equal(disposed, true);
  assert.equal(listeners.size, 0);
});

test('t1 playlist redirects use the same collection lookup without refetching the landing page', async () => {
  const requests = [];
  const io = playlistIo([{ public_id: '8266680', global_id: PLAYLIST_GLOBAL_ID }], requests);
  io.net.request = (options) => {
    requests.push(options);
    return operation(response(STANDARD_PLAYLIST_URL, PLAYLIST_LANDING_HTML));
  };
  assert.deepEqual(await resolveKugouShare(`https://t1.kugou.com/${T1}`, io), {
    type: 'playlist',
    id: PLAYLIST_GLOBAL_ID,
  });
  assert.equal(requests.length, 1);
});

test('playlist landing identifiers accept decimal strings but reject invalid specialids', async () => {
  const io = playlistIo([{ public_id: '8266680', global_id: PLAYLIST_GLOBAL_ID }]);
  io.net.request = (options) =>
    operation(
      response(
        options.url,
        '<script>window.$output = {"info":{"listinfo":{"specialid":"8266680","list_create_userid":"589524259"}}};</script>',
      ),
    );
  assert.deepEqual(await resolveKugouShare(STANDARD_PLAYLIST_URL, io), {
    type: 'playlist',
    id: PLAYLIST_GLOBAL_ID,
  });
  for (const specialid of [0, -1, 1.5, 'invalid', '8266680x']) {
    io.net.request = (options) =>
      operation(
        response(
          options.url,
          'window.$output = ' +
            JSON.stringify({ info: { listinfo: { specialid, list_create_userid: 589524259 } } }) +
            ';',
        ),
      );
    assert.equal(await resolveKugouShare(STANDARD_PLAYLIST_URL, io), null, String(specialid));
  }
});

test('playlist metadata failures or mismatched records retain the public-id fallback', async () => {
  const fallback = {
    type: 'playlist',
    id: '8266680',
    query: { userid: '589524259', specialid: '8266680' },
  };
  for (const detail of [
    [],
    [{ public_id: '999', global_id: 'collection_wrong' }],
    [{ public_id: '8266680', creator_id: '999', creator_list_id: '26' }],
    [{ public_id: '8266680', creator_id: '589524259', creator_list_id: 'invalid' }],
  ]) {
    assert.deepEqual(await resolveKugouShare(STANDARD_PLAYLIST_URL, playlistIo(detail)), fallback);
  }
  const io = playlistIo([]);
  io.kugou.request = () => {
    throw new Error('metadata offline');
  };
  assert.deepEqual(await resolveKugouShare(STANDARD_PLAYLIST_URL, io), fallback);
});

test('Kugou concept recognizes concept h5 hash + optional album ids', async () => {
  const requests = [];
  const io = ioWith(() => response(''), requests);
  assert.deepEqual(
    await resolveKugouShare(
      `一天分享了邓福如 AFÜ的单曲《未填词》，快去听听吧\n${conceptH5(
        'album_id=37861060&album_audio_id=259479795&source_id=1&ai_song_id=2',
      )} （@酷狗概念版）`,
      io,
    ),
    song(HASH, { albumAudioId: '259479795', albumId: '37861060' }),
  );
  assert.equal(requests.length, 0);

  // hashOnly concept share is valid.
  assert.deepEqual(await resolveKugouShare(conceptH5(), io), song(HASH));
});

test('Kugou concept recognizes t1 short links by reading response.url final concept h5', async () => {
  const requests = [];
  const finalUrl = conceptH5('album_id=37861060&album_audio_id=259479795');
  const io = ioWith((options) => response(finalUrl, '<html>concept</html>'), requests);
  assert.deepEqual(
    await resolveKugouShare(`https://t1.kugou.com/${T1} （@酷狗概念版）`, io),
    song(HASH, { albumAudioId: '259479795', albumId: '37861060' }),
  );
  assert.equal(requests.length, 1);
});

test('Kugou concept t1 accepts share wording attached directly to URL without whitespace', async () => {
  const finalUrl = conceptH5('album_id=37861060&album_audio_id=259479795');
  const io = ioWith(() => response(finalUrl));
  const link = `https://t1.kugou.com/${T1}`;
  const rest = '一天分享了邓福如 AFÜ的单曲《未填词》，快去听听吧';
  const inputs = [
    link + rest,
    link + rest + '\n' + link + ' （@酷狗概念版）',
    link + ' （@酷狗概念版）没有弹出识别',
    link + '（@酷狗概念版）没有弹出识别',
  ];
  for (const input of inputs) {
    assert.deepEqual(
      await resolveKugouShare(input, io),
      song(HASH, { albumAudioId: '259479795', albumId: '37861060' }),
      input,
    );
  }
});

test('JSON scanner handles nested values + escaped braces/strings without eval', async () => {
  const data = {
    hash: HASH,
    song_info: {
      data: { hash: HASH_UPPER, songName: '}; [x] " \\ 未填词', albumid: '1' },
    },
  };
  const html = `<script>var phpParam = ${JSON.stringify(data)};</script>`;
  const io = ioWith((options) => response(options.url, html));
  assert.deepEqual(
    await resolveKugouShare(`https://m.kugou.com/share/song.html?chain=${CHAIN}`, io),
    song(HASH, { albumId: '1' }),
  );
});

test('rejects invalid hash/chain/id, malformed pages, unsafe URLs, duplicates, unsupported Kugou links', async () => {
  const invalidDirect = [
    '',
    'https://m.kugou.com/share/song.html?chain=',
    `https://m.kugou.com/share/song.html?chain=${CHAIN}&chain=${CHAIN}`,
    `https://m.kugou.com/share/song.html?chain=${CHAIN}&chain=x`,
    `http://m.kugou.com/share/song.html?chain=${CHAIN}`,
    `https://m.kugou.com/share/song.html?chain=${CHAIN}#x`,
    `https://m.kugou.com/share/song.html?chain=${CHAIN}`.replace('m.kugou.com', 'm.kugou.com.evil'),
    `https://m.kugou.com/share/song.html?chain=${CHAIN}`.replace('m.kugou.com', 'm.kugou.com@evil'),
    `https://m.kugou.com/share/song.html?chain=${CHAIN}`.replace('m.kugou.com', 'm.kugou.com:443'),
    `https://m.kugou.com/share/song.html?hash=${HASH}`,
    `https://m.kugou.com/share/song.html?chain=${CHAIN}`.replace('chain', 'CHAIN'),
    `https://m.kugou.com/weibo/?action=single&hash=${HASH}`,
    `https://m.kugou.com/songlist/${CHAIN}`,
    `https://www.kugou.com/share/${CHAIN}.html`.replace('share/', 'share/X/'),
    `https://www.kugou.com/share/${CHAIN}.html`.replace('www.kugou.com', 'evil.kugou.com'),
    `https://t1.kugou.com/${T1}/x`,
    `https://t1.kugou.com/${T1}?x=1`,
    `https://t1.kugou.com/${T1}#x`,
    `https://t1.kugou.com.evil/${T1}`,
    conceptH5().replace(HASH, 'not-a-hash'),
    conceptH5().replace(HASH, HASH.slice(1)),
    conceptH5().replace('h5.kugou.com', 'h5.kugou.com.evil'),
    conceptH5().replace('v-5a15aeb1', 'wrong'),
    conceptH5().replace('hash=' + HASH, 'hash=' + HASH + '&hash=' + HASH),
    conceptH5('album_id=1&album_id=2'),
    `https://m.kugou.com/share/?action=single&hash=${HASH}&hash=${HASH}`,
    `https://m.kugou.com/share/?action=single&hash=${HASH.slice(1)}&hash=${HASH}`,
  ];

  for (const input of invalidDirect) {
    assert.equal(
      await resolveKugouShare(
        input,
        ioWith(() => response('')),
      ),
      null,
      input,
    );
  }
});

test('资源 id 超长度或含非法字符时视为未识别，不会带进 ShareTarget', async () => {
  const longDigits = '9'.repeat(40);
  const longText = 'a'.repeat(90);
  const invalid = [
    `https://m.kugou.com/share/?share_type=singer&singerid=${longDigits}`,
    `https://m.kugou.com/share/?share_type=singer&singerid=224%20OR%201=1`,
    `https://m.kugou.com/share/?share_type=album&albumid=${longDigits}`,
    `https://m.kugou.com/share/?share_type=album&albumid=1/../../etc`,
    `https://m.kugou.com/share/?share_type=songlist&gcid=${longText}`,
    'https://m.kugou.com/share/?share_type=songlist&gcid=collection_3_1%20OR%201=1',
    `https://m.kugou.com/share/zlist.html?listid=${longDigits}`,
    'https://m.kugou.com/share/zlist.html?listid=1%26uid=2',
    `https://activity.kugou.com/share/v-a00a45b0/index.html?cType=0&global_specialid=${longText}`,
    'https://activity.kugou.com/share/v-a00a45b0/index.html?cType=2&specialid=1%2F..%2F..',
    'https://activity.kugou.com/share/v-cb1e85cd/index.html?singerId=3.5',
  ];
  for (const input of invalid) {
    assert.equal(
      await resolveKugouShare(
        input,
        ioWith(() => response('')),
      ),
      null,
      input,
    );
  }
});

test('资源 id 上限之内仍按原样识别（数字与 collection/gcid 形态）', async () => {
  const cases = [
    ['https://m.kugou.com/share/?share_type=singer&singerid=224', { type: 'artist', id: '224' }],
    ['https://m.kugou.com/share/?share_type=album&albumid=983267', { type: 'album', id: '983267' }],
    [
      'https://m.kugou.com/share/?share_type=songlist&gcid=collection_3_10001_7654321_0',
      { type: 'playlist', id: 'collection_3_10001_7654321_0' },
    ],
    ['https://m.kugou.com/share/zlist.html?listid=7654321', { type: 'playlist', id: '7654321' }],
    [
      'https://activity.kugou.com/share/v-cb1e85cd/index.html?singerId=3520',
      { type: 'artist', id: '3520' },
    ],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(
      await resolveKugouShare(
        input,
        ioWith(() => response('')),
      ),
      expected,
      input,
    );
  }
});

test('uppercase valid hash is normalized to lowercase', async () => {
  const target = await resolveKugouShare(
    conceptH5().replace('hash=' + HASH, 'hash=' + HASH_UPPER),
    ioWith(() => response('')),
  );
  assert.deepEqual(target, song(HASH));
});

test('malformed Kugou page JSON + no hash returns null', async () => {
  const malformed = [
    `<script>var phpParam = {</script>`,
    `<script>var phpParam = {"song_info":{"data":{"hash":"${HASH}"}}</script>`,
    `<script>var phpParam = {"song_info":{"data":{"hash":"nope"}}};</script>`,
    `<script>var dataFromSmarty = [{"hash":"${HASH}"};</script>`,
    `<script>var dataFromSmarty = [];</script>`,
  ];
  // First malformed form is served to an m.kugou chain; other cases to www.
  assert.equal(
    await resolveKugouShare(
      `https://m.kugou.com/share/song.html?chain=${CHAIN}`,
      ioWith((options) => response(options.url, malformed[0])),
    ),
    null,
  );
  assert.equal(
    await resolveKugouShare(
      `https://m.kugou.com/share/song.html?chain=${CHAIN}`,
      ioWith((options) => response(options.url, malformed[1])),
    ),
    null,
  );
  assert.equal(
    await resolveKugouShare(
      `https://m.kugou.com/share/song.html?chain=${CHAIN}`,
      ioWith((options) => response(options.url, malformed[2])),
    ),
    null,
  );
  for (const html of malformed.slice(3)) {
    assert.equal(
      await resolveKugouShare(
        `https://www.kugou.com/share/${CHAIN}.html`,
        ioWith((options) => response(options.url, html)),
      ),
      null,
    );
  }
});

test('network errors + invalid responses return null, not throw', async () => {
  await assert.doesNotReject(async () => {
    assert.equal(
      await resolveKugouShare(
        `https://t1.kugou.com/${T1}`,
        ioWith(() => {
          throw new Error('offline');
        }),
      ),
      null,
    );
  });
  assert.equal(
    await resolveKugouShare(
      `https://t1.kugou.com/${T1}`,
      ioWith(() => response(conceptH5().replace(HASH, 'nope'))),
    ),
    null,
  );
  assert.equal(
    await resolveKugouShare(`https://m.kugou.com/share/song.html?chain=${CHAIN}`, null),
    null,
  );
});

test('invalid optional album ids are omitted without rejecting valid song hash', async () => {
  for (const extra of [
    'album_id=abc',
    'album_id=-1',
    'album_id=0',
    'album_id=1.5',
    'album_audio_id=abc',
    'album_audio_id=-1',
    'album_audio_id=0',
    'album_audio_id=1.5',
  ]) {
    const target = await resolveKugouShare(conceptH5(extra), null);
    assert.deepEqual(target, song(HASH), extra);
  }
  assert.deepEqual(
    await resolveKugouShare(conceptH5('album_id=1&album_audio_id=2'), null),
    song(HASH, { albumAudioId: '2', albumId: '1' }),
  );
});

test('complete concept h5 wins over concept t1 regardless of share wording order', async () => {
  const complete = conceptH5('album_id=1&album_audio_id=2');
  const short = `https://t1.kugou.com/${T1}`;
  let requested = '';
  const io = ioWith((options) => {
    requested = options.url;
    return response(conceptH5());
  });
  const target = await resolveKugouShare(`${short}\n${complete}`, io);
  assert.deepEqual(target, song(HASH, { albumAudioId: '2', albumId: '1' }));
  assert.equal(requested, '', 'already complete concept h5 needs no short-link request');
});

test('Kugou candidate scan is stable and bounded', async () => {
  let requestCount = 0;
  const io = ioWith(() => {
    requestCount += 1;
    return response('');
  });
  const links = ['AAAA', 'AAAB', 'AAAC', 'AAAD', 'AAAE', 'AAAF', 'AAAG', 'AAAH'].map(
    (chain) => `https://m.kugou.com/share/song.html?chain=${chain}`,
  );
  await resolveKugouShare(links.join('\n'), io);
  assert.equal(requestCount, 4);
});

test('manifest declares every sharing feature the entry calls; source contains no eval', () => {
  const root = new URL('../plugins/music-share-plus/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  assert.ok(manifest.requires.features.includes('sharing.resolvers'));
  assert.ok(manifest.capabilities.includes('sharing'));
  const source = readFileSync(new URL('src/kugouShareResolver.ts', root), 'utf8');
  assert.ok(!source.includes('eval('));

  // 宿主按 requires.features 授予能力；套件里的假 ctx 无条件提供 ctx.sharing，
  // 所以「调用了 registerHandler 却没声明 sharing.handlers」只有静态比对才拦得住。
  const entry = readFileSync(new URL('src/entry.ts', root), 'utf8');
  const REQUIRED_FEATURES = [
    ['ctx.sharing.registerResolver(', 'sharing.resolvers'],
    ['ctx.sharing.registerHandler(', 'sharing.handlers'],
  ];
  const undeclared = REQUIRED_FEATURES.filter(
    ([call, feature]) => entry.includes(call) && !manifest.requires.features.includes(feature),
  ).map(([call, feature]) => `${call} → ${feature}`);
  assert.deepEqual(undeclared, [], 'requires.features 缺项：' + undeclared.join(', '));
  // 单独钉住资源分享接管所需的那一条，避免上面的表被误删后静默失效
  assert.ok(
    manifest.requires.features.includes('sharing.handlers'),
    'resource share takeover needs sharing.handlers declared',
  );
});

test('entry PLUGIN_VERSION equals manifest.version', () => {
  const root = new URL('../plugins/music-share-plus/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  const entry = readFileSync(new URL('src/entry.ts', root), 'utf8');
  const match = entry.match(/\r?\nconst PLUGIN_VERSION = '([^']+)';/);
  assert.ok(match, 'entry.ts must keep the const PLUGIN_VERSION declaration');
  assert.equal(match[1], manifest.version, 'entry.ts version drifted from manifest.json');
});
