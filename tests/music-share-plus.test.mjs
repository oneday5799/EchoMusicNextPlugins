import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { activate } from '../plugins/music-share-plus/src/entry.ts';
import {
  CARD_PROGRESS,
  CARD_TEMPLATES,
  DEFAULT_SHARE_LINK_STYLE,
  DEFAULT_TEMPLATE_ID,
  ECHOMUSIC_SHARE_WEB_BASE_URL,
  ECHOMUSICNEXT_SHARE_SCHEME,
  EXPORT_MAX_RATIO,
  EXPORT_TARGET_HEIGHT,
  SHARE_LINK_STYLES,
  SHARE_PAGE_URL,
  SHARE_SCHEME,
  buildCardData,
  buildKugouAlbumText,
  buildKugouAlbumUrl,
  buildKugouAlbumShortLinkRequest,
  buildKugouChainRequest,
  buildKugouChainUrl,
  buildKugouConceptAlbumText,
  buildKugouConceptAlbumUrl,
  buildKugouConceptPlaylistText,
  buildKugouConceptPlaylistUrl,
  buildKugouConceptSingerText,
  buildKugouConceptSingerUrl,
  buildKugouConceptText,
  buildKugouPlaylistSign,
  buildKugouPlaylistText,
  buildKugouPlaylistUrl,
  buildKugouQrUrl,
  buildKugouSignature,
  buildKugouSignString,
  buildKugouStandardShareFallbackUrl,
  buildKugouStandardText,
  buildKugouStandardUrl,
  buildKugouSingerText,
  buildKugouSingerUrl,
  makeKugouIdentity,
  parseKugouChainResponse,
  parseKugouGenerateCommonResponse,
  KUGOU_CONCEPT_SHORT_HOST,
  KUGOU_SHARE_SONG_API,
  KUGOU_SIGNATURE_SALT,
  buildShareText,
  buildShareTextForTarget,
  buildShareUrl,
  buildShareWebUrl,
  buildSongQrUrl,
  buildSongShareTarget,
  buildSongShareUrl,
  canvasLogicalSize,
  captureLayout,
  captureLayoutAt,
  dataUrlToBase64,
  decodeBase64,
  exportRatio,
  findShareLinkStyle,
  findTemplate,
  formatDateText,
  formatDuration,
  formatShareText,
  isSongShareId,
  isValidShareTarget,
  mergeSong,
  normalizeCover,
  normalizeHash,
  pickAlbumAudioId,
  pickAiSongId,
  pickSourceId,
  shareResourceTextForStyle,
  shareResourceUrlForStyle,
  shareTextForStyle,
  shareUrlForStyle,
  stripTitlePrefix,
  toCardSong,
} from '../plugins/music-share-plus/src/cardData.ts';

const HASH = '0123456789abcdef0123456789abcdef';
const NOW = new Date(2026, 11, 6, 12, 0, 0);
const EMPTY_SONG = {
  title: '',
  artist: '',
  album: '',
  coverUrl: '',
  duration: 0,
  albumAudioId: '',
  albumId: '',
  sourceId: '',
  aiSongId: '',
};

// ---------- 模板与文本 ----------

test('card templates expose all twelve ordered IDs, dimensions and existing QML files', () => {
  assert.deepEqual(
    CARD_TEMPLATES.map(({ id, file, width, height }) => [id, file, width, height]),
    [
      ['aurora', 'cards/AuroraCard.qml', 720, 1146],
      ['banner', 'cards/BannerCard.qml', 720, 1146],
      ['glass', 'cards/GlassCard.qml', 720, 1146],
      ['kugou-album', 'cards/KugouAlbumCard.qml', 720, 1146],
      ['kugou-camera', 'cards/KugouCameraCard.qml', 720, 1146],
      ['kugou-liquid', 'cards/KugouLiquidCard.qml', 720, 1146],
      ['kugou-nature', 'cards/KugouNatureCard.qml', 720, 1146],
      ['kugou-player', 'cards/KugouPlayerCard.qml', 720, 1146],
      ['kugou-simple', 'cards/KugouSimpleCard.qml', 720, 1146],
      ['letter', 'cards/LetterCard.qml', 720, 1146],
      ['tape', 'cards/TapeCard.qml', 720, 1146],
      ['vinyl', 'cards/VinylCard.qml', 720, 1146],
    ],
  );
  for (const template of CARD_TEMPLATES) {
    assert.ok(template.name.trim(), template.id);
    const file = new URL(`../plugins/music-share-plus/qml/${template.file}`, import.meta.url);
    assert.equal(statSync(file).isFile(), true, template.file);
    assert.equal(findTemplate(template.id), template);
  }
  assert.equal(DEFAULT_TEMPLATE_ID, 'aurora');
  for (const id of [null, undefined, 0, {}, '', 'AURORA', ' aurora ', 'missing'])
    assert.equal(findTemplate(id), null);
});

test('normalizeHash accepts only trimmed 32-digit hexadecimal strings', () => {
  assert.equal(normalizeHash(` \t${HASH.toUpperCase()}\n`), HASH);
  assert.equal(normalizeHash('0'.repeat(32)), '0'.repeat(32));
  for (const value of [
    null,
    undefined,
    123,
    {},
    '',
    'a'.repeat(31),
    'a'.repeat(33),
    'g'.repeat(32),
  ])
    assert.equal(normalizeHash(value), '', String(value));
  assert.equal(normalizeHash(`${HASH.slice(0, 16)} ${HASH.slice(16)}`), '');
});

test('formatDuration rounds seconds and preserves minutes beyond an hour', () => {
  for (const [input, expected] of [
    [0, '00:00'],
    [9.49, '00:09'],
    [9.5, '00:10'],
    [59.49, '00:59'],
    [59.5, '01:00'],
    ['125', '02:05'],
    [3600, '60:00'],
    [6001, '100:01'],
    [-30, '00:00'],
    [Number.NaN, '00:00'],
    ['invalid', '00:00'],
    [null, '00:00'],
    [undefined, '00:00'],
  ])
    assert.equal(formatDuration(input), expected, String(input));
});

test('formatDateText uses local calendar fields without zero padding', () => {
  assert.equal(formatDateText(NOW), '2026年12月6日');
  assert.equal(formatDateText(new Date(2024, 1, 29, 12)), '2024年2月29日');
  assert.equal(formatDateText(new Date(2027, 0, 1, 0, 0, 0)), '2027年1月1日');
});

test('stripTitlePrefix removes only the first spaced separator and trims the result', () => {
  assert.equal(stripTitlePrefix(' 海市蜃楼 - 三叔说 '), '三叔说');
  assert.equal(stripTitlePrefix('歌手 - 歌曲 - 现场版'), '歌曲 - 现场版');
  assert.equal(stripTitlePrefix(' 歌手-歌曲 '), '歌手-歌曲');
  assert.equal(stripTitlePrefix('歌曲'), '歌曲');
  assert.equal(stripTitlePrefix('歌手 - '), '歌手 -');
  assert.equal(stripTitlePrefix(123), '123');
  assert.equal(stripTitlePrefix(null), '');
});

// ---------- 分享链接与短链 ----------

test('share and QR URLs use their respective landing pages and encode hash parameters', () => {
  assert.equal(
    buildSongShareUrl(` ${HASH} `),
    `https://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=${HASH}`,
  );
  assert.equal(
    buildSongShareUrl(' a&b /歌曲? '),
    'https://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=a%26b%20%2F%E6%AD%8C%E6%9B%B2%3F',
  );
  assert.equal(
    buildSongQrUrl(` ${HASH} `, ' 12345 '),
    `https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=${HASH}&album_audio_id=12345`,
  );
  const qr = new URL(buildSongQrUrl('a&b /歌曲?', 42));
  assert.equal(qr.searchParams.get('hash'), 'a&b /歌曲?');
  assert.equal(qr.searchParams.get('album_audio_id'), '42');
  assert.equal(qr.searchParams.size, 2);
  assert.equal(new URL(buildSongShareUrl(null)).searchParams.get('id'), '');
});

test('QR URLs omit missing, nonnumeric and nonpositive album audio IDs', () => {
  for (const id of [null, undefined, '', ' ', 0, -1, '0', 'bad', Number.NaN, Infinity]) {
    assert.equal(
      buildSongQrUrl(HASH, id),
      `https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=${HASH}`,
      String(id),
    );
  }
});

// ---------- EchoMusic 分享链接格式可选导出 ----------

const SHARE_SONG = { title: '晴天', hash: HASH, albumAudioId: '978806' };

test('sharer name is used for kugou concept/standard + EchoMusic share text', () => {
  const song = { title: '迷迭香', artist: '周杰伦', hash: HASH, sharer: 'xxx' };
  assert.equal(
    shareTextForStyle(song, 'kugou-concept', 'https://t1.kugou.com/1Gyepc4G8V2'),
    'xxx分享了周杰伦的单曲《迷迭香》，快去听听吧\nhttps://t1.kugou.com/1Gyepc4G8V2 （@酷狗概念版）',
  );
  assert.ok(
    shareTextForStyle(song, 'kugou-standard', 'https://x').startsWith(
      'xxx分享了周杰伦的单曲《迷迭香》，快去听听吧\n',
    ),
  );
  assert.ok(
    shareTextForStyle(song, 'echomusicnext-web').startsWith('xxx 给你分享了歌曲「迷迭香」'),
  );
  assert.ok(shareTextForStyle(song, 'echomusic-web').startsWith('xxx 给你分享了歌曲「迷迭香」'));
});

test('registers Kugou share resolver + sharing permission + request context', async (t) => {
  const f = activateHost(t);
  await flushShareCommands();

  const request = f.permissionRequests.find((item) => item.capability === 'sharing');
  assert.ok(request);
  assert.ok(String(request.purpose || '').includes('Kugou'));

  const registration = f.sharingResolvers.get('kugou-share');
  assert.ok(registration);
  assert.equal(registration.definition.priority, 50);

  const requests = [];
  const result = await registration.definition.resolve({
    text: 'https://t1.kugou.com/1WQVr76G8V2',
    source: 'external',
    request: {
      context: {
        net: {
          request(options) {
            requests.push(options);
            return operation({
              status: 200,
              statusText: 'OK',
              headers: {},
              data: '',
              url:
                'https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=' +
                HASH +
                '&album_id=37861060&album_audio_id=259479795',
            });
          },
        },
      },
    },
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(result, {
    type: 'song',
    id: HASH,
    query: { albumAudioId: '259479795', albumId: '37861060' },
  });
});

test('resolver recognizes standard playlist and singer long links without a request', async (t) => {
  const f = activateHost(t);
  await flushShareCommands();
  const registration = f.sharingResolvers.get('kugou-share');

  // 标准版歌单：m.kugou.com/share/?share_type=songlist&gcid=collection_…
  const playlist = await registration.definition.resolve({
    text: '发现一个很不错的歌单哦《深夜歌单》你也来听听吧!（来自 @酷狗音乐）https://m.kugou.com/share/?share_type=songlist&gcid=collection_3_10001_7654321_0&src_cid=collection_3_10001_7654321_0&uid=10001&chl=message&iszlist=1',
    source: 'external',
    request: { context: null },
  });
  assert.deepEqual(playlist, { type: 'playlist', id: 'collection_3_10001_7654321_0' });
  assert.equal(f.requests.length, 0);

  // 标准版歌手：share_type=singer&singerid=…
  const singer = await registration.definition.resolve({
    text: '分享一位歌手周杰伦，唱歌真的很好听，推荐给你们！（来自 @酷狗音乐）https://m.kugou.com/share/?share_type=singer&singerid=224&keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6&plat=0&privilege=1&showtype=2&chl=link',
    source: 'external',
    request: { context: null },
  });
  assert.deepEqual(singer, { type: 'artist', id: '224' });
  assert.equal(f.requests.length, 0);

  // 旧版 zlist：listid
  const zlist = await registration.definition.resolve({
    text: 'https://m.kugou.com/share/zlist.html?listid=7654321&uid=10001&type=1&_t=1&token=t&sign=abc&chl=link&kugou_code=10001',
    source: 'external',
    request: { context: null },
  });
  assert.deepEqual(zlist, { type: 'playlist', id: '7654321' });
  assert.equal(f.requests.length, 0);

  // 服务端解析后的 songlist 落地页：global_collection_id 为空，抓页面取 specialid
  const landingHost = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        statusText: 'OK',
        headers: {},
        data: '$output = {"encode_gic":"gcid_3zb7tta9zqz087","info":{"listinfo":{"specialid":8266680,"list_create_userid":589524259,"count":269}}};',
        url: 'https://m.kugou.com/songlist/gcid_3zb7tta9zqz087/?src_cid=3zb7tta9zqz087&uid=589524259&chl=message&iszlist=1',
      }),
  });
  await flushShareCommands();
  const landingRegistration = landingHost.sharingResolvers.get('kugou-share');
  const landing = await landingRegistration.definition.resolve({
    text: '发现一个很不错的歌单哦《天依呀｜洛水天依 华夏风韵》你也来听听吧!（来自 @酷狗音乐 海量曲库，极致音质）https://m.kugou.com/songlist/gcid_3zb7tta9zqz087/?src_cid=3zb7tta9zqz087&uid=589524259&chl=message&iszlist=1',
    source: 'external',
    request: { context: landingHost.ctx },
  });
  // 宿主 58ff80e 按 query.userid + query.specialid 走 v1 查询
  assert.deepEqual(landing, {
    type: 'playlist',
    id: '8266680',
    query: { userid: '589524259', specialid: '8266680' },
  });
  assert.equal(landingHost.requests.length, 1);
});

test('resolver recognizes concept playlist / singer activity pages without a request', async (t) => {
  const f = activateHost(t);
  await flushShareCommands();
  const registration = f.sharingResolvers.get('kugou-share');

  // 概念版歌单活动页（v-a00a45b0）：global_specialid 即 collection id
  const playlist = await registration.definition.resolve({
    text: 'https://activity.kugou.com/share/v-a00a45b0/index.html?u=10001&h1=-&h2=-&specialid=-2147483648&global_specialid=collection_3_10001_7654321_0&cType=0',
    source: 'external',
    request: { context: null },
  });
  assert.deepEqual(playlist, { type: 'playlist', id: 'collection_3_10001_7654321_0' });
  assert.equal(f.requests.length, 0);

  // 概念版歌手活动页（v-cb1e85cd）：singerId
  const singer = await registration.definition.resolve({
    text: 'https://activity.kugou.com/share/v-cb1e85cd/index.html?u=10001&h1=-&h2=-&share_type=singer&singerId=224&keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6&plat=0&privilege=1&showtype=2&chl=link',
    source: 'external',
    request: { context: null },
  });
  assert.deepEqual(singer, { type: 'artist', id: '224' });
  assert.equal(f.requests.length, 0);

  // 概念版专辑活动页（v-a00a45b0 + cType=2）：specialid 即 album id
  const album = await registration.definition.resolve({
    text: 'https://activity.kugou.com/share/v-a00a45b0/index.html?u=589524259&h1=-&h2=-&specialid=983267&cType=2',
    source: 'external',
    request: { context: null },
  });
  assert.deepEqual(album, { type: 'album', id: '983267' });
  assert.equal(f.requests.length, 0);
});

test('resolver recognizes standard album share links and album landing pages', async (t) => {
  const f = activateHost(t);
  await flushShareCommands();
  const registration = f.sharingResolvers.get('kugou-share');

  // 标准版专辑：action=single&id=…（App c.h() 模板，generate/common 实际签发模板）
  const album = await registration.definition.resolve({
    text: '分享陶喆的专辑《黑色柳丁》，快来听听吧!（来自 @酷狗音乐）https://m.kugou.com/share?action=single&id=983267&chl=link&microblog=1&share_type=album&isnew=0&suid=0&slid=0',
    source: 'external',
    request: { context: null },
  });
  assert.deepEqual(album, { type: 'album', id: '983267' });
  assert.equal(f.requests.length, 0);

  // 标准版专辑：share_type=album&albumid=…（旧模板仍支持）
  const albumOld = await registration.definition.resolve({
    text: '分享陶喆的专辑《黑色柳丁》，快来听听吧!（来自 @酷狗音乐）https://m.kugou.com/share?share_type=album&albumid=983267&uid=589524259&chl=link',
    source: 'external',
    request: { context: null },
  });
  assert.deepEqual(albumOld, { type: 'album', id: '983267' });
  assert.equal(f.requests.length, 0);

  // 标准版专辑 chain 落地页：抓页面取数字 albumid
  const landingHost = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        statusText: 'OK',
        headers: {},
        data: 'var data = {"info":{"albumid":983267,"album_name":"黑色柳丁","singerid":2626}};',
        url: 'https://m.kugou.com/share/album.html?chain=c_zo6WGu8BcVCT&id=c_zo6WGu8BcVCT',
      }),
  });
  await flushShareCommands();
  const landingRegistration = landingHost.sharingResolvers.get('kugou-share');
  const landing = await landingRegistration.definition.resolve({
    text: '分享陶喆的专辑《黑色柳丁》https://m.kugou.com/share/album.html?chain=c_zo6WGu8BcVCT&id=c_zo6WGu8BcVCT（@酷狗音乐）',
    source: 'external',
    request: { context: landingHost.ctx },
  });
  assert.deepEqual(landing, { type: 'album', id: '983267' });
  assert.equal(landingHost.requests.length, 1);

  // 专辑专属短链（t3.kugou.com/album.html?id=…）→ 302 到 m.kugou.com 落地页
  const t3Host = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        statusText: 'OK',
        headers: {},
        data: '{"info":{"albumid":983267}}',
        url: 'https://m.kugou.com/share/album.html?chain=3Thi9bbG8V2&id=3Thi9bbG8V2',
      }),
  });
  await flushShareCommands();
  const t3Registration = t3Host.sharingResolvers.get('kugou-share');
  const t3 = await t3Registration.definition.resolve({
    text: 'https://t3.kugou.com/album.html?id=3Thi9bbG8V2',
    source: 'external',
    request: { context: t3Host.ctx },
  });
  assert.deepEqual(t3, { type: 'album', id: '983267' });
  assert.equal(t3Host.requests.length, 1);
});

test('resolver follows t1 short links landing on concept playlist / singer activity pages', async (t) => {
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        statusText: 'OK',
        headers: {},
        data: '',
        url: 'https://activity.kugou.com/share/v-a00a45b0/index.html?u=589524259&h1=335729902487657064242485059078861083650&h2=-&specialid=-2147483648&global_specialid=collection_3_589524259_2_0&cType=0',
      }),
  });
  await flushShareCommands();
  const registration = f.sharingResolvers.get('kugou-share');

  const playlist = await registration.definition.resolve({
    text: 'https://t1.kugou.com/3KD9Ra7G8V2',
    source: 'external',
    request: { context: f.ctx },
  });
  assert.deepEqual(playlist, { type: 'playlist', id: 'collection_3_589524259_2_0' });
  assert.equal(f.requests.length, 1);

  // 歌手活动页落地
  const singerHost = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        statusText: 'OK',
        headers: {},
        data: '',
        url: 'https://activity.kugou.com/share/v-cb1e85cd/index.html?u=589524259&h1=335729902487657064242485059078861083650&h2=-&share_type=singer&singerId=3520&keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6&plat=0&privilege=1&showtype=2&chl=sina',
      }),
  });
  await flushShareCommands();
  const singerRegistration = singerHost.sharingResolvers.get('kugou-share');
  const singer = await singerRegistration.definition.resolve({
    text: 'https://t1.kugou.com/3KDvb42G8V2',
    source: 'external',
    request: { context: singerHost.ctx },
  });
  assert.deepEqual(singer, { type: 'artist', id: '3520' });
  assert.equal(singerHost.requests.length, 1);

  // t1 落地到服务端解析后的 songlist 落地页：复用同一次响应的 body 取 specialid，不二次请求
  const landingHost = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        statusText: 'OK',
        headers: {},
        data: '$output = {"encode_gic":"gcid_3zb7tta9zqz087","info":{"listinfo":{"specialid":8266680,"list_create_userid":589524259,"count":269}}};',
        url: 'https://m.kugou.com/songlist/gcid_3zb7tta9zqz087/?src_cid=3zb7tta9zqz087&uid=589524259&chl=message&iszlist=1',
      }),
  });
  await flushShareCommands();
  const landingRegistration = landingHost.sharingResolvers.get('kugou-share');
  const landing = await landingRegistration.definition.resolve({
    text: 'https://t1.kugou.com/3KD9LandingG8V2',
    source: 'external',
    request: { context: landingHost.ctx },
  });
  // 宿主 58ff80e 按 query.userid + query.specialid 走 v1 查询
  assert.deepEqual(landing, {
    type: 'playlist',
    id: '8266680',
    query: { userid: '589524259', specialid: '8266680' },
  });
  assert.equal(landingHost.requests.length, 1);
});

test('分享用户名 setting defaults on and applies to every share style', async (t) => {
  const f = activateHost(t, {
    metadata(name) {
      if (name === 'userDetail') return operation({ nickname: 'Kugou昵称' });
      return operation([]);
    },
  });
  const copy = f.commands.get('copy-link');
  const setShareUsername = f.commands.get('set-share-username');
  const styles = ['echomusicnext-web', 'echomusic-web', 'kugou-standard', 'kugou-concept'];

  await flushShareCommands();
  assert.deepEqual(f.settingsComponents, ['qml/Settings.qml']);
  // 没有 session 时入口刻意不发布：此时 f.states 还是空数组，
  // 旧的 `notEqual(f.states.at(-1)?.shareUsername, false)` 拿到 undefined 永远为真。
  assert.deepEqual(f.states, [], 'activation must not publish before a share session exists');

  selectSong(f, { ...CURRENT_SONG });
  await flushShareCommands();
  assert.equal(f.states.at(-1).shareUsername, true, '默认开启要发布成显式 true');
  for (const style of styles) {
    await copy({ style });
    assert.ok(f.textWrites.at(-1).startsWith('Kugou昵称'), style);
  }

  const userDetailCalls = f.metadataCalls.filter((call) => call.name === 'userDetail').length;
  assert.equal(await setShareUsername({ enabled: false }), false);
  assert.equal(f.ioStore.get('share-username'), false);
  assert.equal(f.states.at(-1).shareUsername, false);
  for (const style of styles) {
    await copy({ style });
    assert.ok(f.textWrites.at(-1).startsWith('EchoMusicNext用户'), style);
  }
  assert.ok(!f.textWrites.at(-1).startsWith('Kugou昵称'));
  assert.equal(
    f.metadataCalls.filter((call) => call.name === 'userDetail').length,
    userDetailCalls,
  );

  assert.equal(await setShareUsername({ enabled: true }), true);
  assert.equal(f.ioStore.get('share-username'), true);
  await copy({ style: 'kugou-standard' });
  assert.ok(f.textWrites.at(-1).startsWith('Kugou昵称'));
});

test('分享用户名 restores saved disabled setting; missing value defaults on', async (t) => {
  const disabled = activateHost(t, { ioValues: { 'share-username': false } });
  await flushShareCommands();
  assert.equal(disabled.states.at(-1).shareUsername, false);

  const defaultOn = activateHost(t);
  await flushShareCommands();
  // 存储缺省 = 开启，但「没有 session 就不发布」，所以空 states 上的 `!== false` 是恒真式。
  assert.deepEqual(defaultOn.states, [], '缺省值不触发任何发布');
  selectSong(defaultOn, CURRENT_SONG);
  await flushShareCommands();
  assert.equal(defaultOn.states.at(-1).shareUsername, true, '缺省值按开启发布');
  assert.ok(
    readFileSync(
      new URL('../plugins/music-share-plus/qml/Settings.qml', import.meta.url),
      'utf8',
    ).includes('checked: settingsRoot.s.shareUsername !== false'),
  );
});

test('设置页注册被宿主拒绝时激活不抛错并留下一条警告', async (t) => {
  const warnings = captureWarnings();
  t.after(warnings.restore);
  const f = activateHost(t, { registerSettingsLease: false });
  await flushShareCommands();
  assert.deepEqual(f.settingsComponents, ['qml/Settings.qml']);
  assert.equal(
    warnings.lines.filter((line) => line.includes('设置页注册失败')).length,
    1,
    warnings.lines.join('\n'),
  );
  // 没有租约也不能影响后续发布
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.ok(f.states.at(-1).share.url);
});

test('被宿主拒绝的 setState 只报一次警告且不影响后续发布', async (t) => {
  const warnings = captureWarnings();
  t.after(warnings.restore);
  const f = activateHost(t, { setStateRejects: true });
  const copy = f.commands.get('copy-link');
  f.commands.get('share-current-card')();
  await flushShareCommands();
  const published = f.states.length;
  assert.ok(published > 0);
  await copy({ style: 'kugou-standard' });
  await copy({ style: 'echomusicnext-web' });
  assert.equal(
    warnings.lines.filter((line) => line.includes('状态发布被宿主拒绝')).length,
    1,
    warnings.lines.join('\n'),
  );
  assert.ok(f.states.length > published);
});

test('酷狗设备标识恢复时校验字符集，畸形存储值不会进入请求', async (t) => {
  const warnings = captureWarnings();
  t.after(warnings.restore);
  const f = activateHost(t, {
    ioValues: {
      'kugou-share-identity': { mid: 'x&injected=1', dfid: 'y', uuid: 'z&more=2' },
    },
    request: () =>
      operation({ status: 200, data: { status: 1, err_code: 0, data: { id: 'zzz111' } } }),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-standard' });

  const sent = f.requests.at(-1);
  assert.ok(sent);
  assert.ok(!sent.url.includes('injected'), sent.url);
  assert.ok(
    !Object.values(sent.headers).some((value) => String(value).includes('injected')),
    JSON.stringify(sent.headers),
  );
  const query = new URL(sent.url).searchParams;
  assert.match(query.get('mid'), /^[0-9a-f]{32}$/);
  assert.match(query.get('dfid'), /^[0-9a-f]{20}$/);
  assert.match(query.get('uuid'), /^[A-Za-z0-9-]+$/);
  // 回退到新生成的标识后必须写回存储，避免下次再被判无效
  assert.ok(f.ioWrites.some((entry) => entry.key === 'kugou-share-identity'));
});

test('酷狗设备标识校验保留合法存储值，不在每次签发时重新生成', async (t) => {
  const stored = { mid: 'a'.repeat(32), dfid: 'b'.repeat(20), uuid: 'c-1' };
  const f = activateHost(t, {
    ioValues: { 'kugou-share-identity': stored },
    request: () =>
      operation({ status: 200, data: { status: 1, err_code: 0, data: { id: 'zzz111' } } }),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-standard' });
  await f.commands.get('copy-link')({ style: 'kugou-concept' });

  for (const sent of f.requests) {
    const query = new URL(sent.url).searchParams;
    assert.equal(query.get('mid'), stored.mid);
    assert.equal(query.get('dfid'), stored.dfid);
    assert.equal(query.get('uuid'), stored.uuid);
  }
  assert.ok(!f.ioWrites.some((entry) => entry.key === 'kugou-share-identity'));
});

test('share link styles expose ids, names and a current default', () => {
  assert.deepEqual(
    SHARE_LINK_STYLES.map((style) => style.id),
    ['echomusicnext-web', 'echomusic-web', 'kugou-standard', 'kugou-concept'],
  );
  assert.equal(DEFAULT_SHARE_LINK_STYLE, 'echomusicnext-web');
  assert.equal(findShareLinkStyle('echomusic-web')?.name, 'EchoMusic');
  assert.equal(findShareLinkStyle('echomusicnext-web')?.name, 'EchoMusicNext');
  assert.equal(findShareLinkStyle('kugou-standard')?.name, '酷狗标准版');
  assert.equal(findShareLinkStyle('kugou-concept')?.name, '酷狗概念版');
  for (const id of [
    null,
    undefined,
    '',
    'echomusic-app',
    'echomusicnext-app',
    'ECHOMUSIC-WEB',
    'echomusic-web ',
    'missing',
    0,
  ])
    assert.equal(findShareLinkStyle(id), null, String(id));
  // 未知格式回退默认
  assert.equal(
    shareUrlForStyle(SHARE_SONG, 'missing'),
    shareUrlForStyle(SHARE_SONG, DEFAULT_SHARE_LINK_STYLE),
  );
});

test('kugou playlist sign matches the offline-signed algorithm (sorted concat + URLEncode + salt)', () => {
  const input = {
    listId: '123456',
    uid: '10001',
    type: 1,
    token: 'testtoken1234567890',
    name: '歌单',
    owner: '创建者',
  };
  // 手算：排序串 k1v1k2v2（key 字典序：_t, listid, token, type, uid），先 URLEncoder 再拼盐
  const t = 1765500000;
  const concat = '_t' + t + 'listid123456token' + input.token + 'type1uid10001';
  const expected = createHash('md5')
    .update(encodeURIComponent(concat) + 'zKHj&*l6')
    .digest('hex');
  assert.equal(buildKugouPlaylistSign(input, t), expected);
});

test('kugou playlist URL: server-style songlist link with gcid, zlist fallback without', () => {
  const input = {
    listId: '123456',
    uid: '10001',
    type: 1,
    token: 'testtoken1234567890',
    name: '歌单',
    owner: '创建者',
  };
  // 无 gcid：回退旧版 zlist 本地签名 URL（参数顺序、签名集、kugou_code 尾追加）
  const url = buildKugouPlaylistUrl(input, 1765500000);
  const t = '1765500000';
  const sign = buildKugouPlaylistSign(input, 1765500000);
  assert.ok(
    url.startsWith(
      'https://m.kugou.com/share/zlist.html?listid=123456&uid=10001&type=1&_t=' +
        t +
        '&token=' +
        encodeURIComponent(input.token) +
        '&sign=' +
        sign +
        '&chl=link&kugou_code=10001',
    ),
    url,
  );
  // 有 global_id：服务端同款 share/?share_type=songlist 格式（真实分享捕获），无签名
  const withGcid = buildKugouPlaylistUrl(
    { ...input, globalCollectionId: 'collection_3_1_2_0' },
    1765500000,
  );
  assert.equal(
    withGcid,
    'https://m.kugou.com/share/?share_type=songlist&gcid=collection_3_1_2_0' +
      '&src_cid=collection_3_1_2_0&uid=10001&chl=message&iszlist=1',
    withGcid,
  );
  // 非 collection_ 形态不进 songlist 解析路径，回退 zlist
  assert.equal(buildKugouPlaylistUrl({ ...input, globalCollectionId: '3_1_2_0' }, 1765500000), url);
  // cover 仅「我喜欢」歌单追加（回退路径）
  assert.ok(!url.includes('cover='));
  const withCover = buildKugouPlaylistUrl({ ...input, cover: 'https://x/y.png' }, 1765500000);
  assert.ok(withCover.includes('&cover='), withCover);
  assert.throws(() => buildKugouPlaylistUrl({ ...input, listId: '' }));
  assert.throws(() => buildKugouPlaylistUrl({ ...input, uid: '' }));
});

test('kugou zlist URL signs over the same _t it publishes even when the clock ticks', () => {
  const input = {
    listId: '123456',
    uid: '10001',
    type: 1,
    token: 'testtoken1234567890',
    name: '歌单',
  };
  // 每次读取跨一秒：URL 的 _t 与签名里的 _t 若各取一次时间就会不一致
  const realNow = Date.now;
  let reads = 0;
  Date.now = () => 1765500000000 + 1000 * reads++;
  let url;
  try {
    url = buildKugouPlaylistUrl(input);
  } finally {
    Date.now = realNow;
  }
  const published = new URL(url).searchParams;
  assert.equal(
    published.get('sign'),
    buildKugouPlaylistSign(input, Number(published.get('_t'))),
    url,
  );
});

test('kugou singer URL is unsigned, keyword is URLEncoded with + replaced by %20', () => {
  const url = buildKugouSingerUrl({ singerId: '224', name: '周杰伦' });
  assert.equal(
    url,
    'https://m.kugou.com/share/?share_type=singer&singerid=224' +
      '&keyword=' +
      encodeURIComponent('周杰伦').replace(/%20/g, '+').replace(/\+/g, '%20') +
      '&plat=0&privilege=1&showtype=2&chl=link',
  );
  assert.ok(!url.includes('sign='));
  // 中文歌手名编码后不含裸 +
  const spaced = buildKugouSingerUrl({ singerId: '1', name: 'a b' });
  assert.ok(spaced.includes('keyword=a%20b'), spaced);
  assert.throws(() => buildKugouSingerUrl({ singerId: '', name: 'x' }));
});

test('kugou playlist / singer share texts match the official templates verbatim', () => {
  const playlist = {
    listId: '123456',
    uid: '10001',
    type: 1,
    token: 'tok',
    name: '歌单名',
    owner: '创建者',
  };
  const url = buildKugouPlaylistUrl(playlist, 1765500000);
  assert.equal(
    buildKugouPlaylistText(playlist, url),
    '发现一个很不错的歌单哦《歌单名》你也来听听吧!（来自 @酷狗音乐）' + url,
  );
  const singerUrl = buildKugouSingerUrl({ singerId: '224', name: '周杰伦' });
  assert.equal(
    buildKugouSingerText({ singerId: '224', name: '周杰伦' }, singerUrl),
    '分享一位歌手周杰伦，唱歌真的很好听，推荐给你们！（来自 @酷狗音乐）' + singerUrl,
  );
});

test('resource share styles: four formats, concept playlist uses the activity template', () => {
  // 歌单：酷狗标准版用本地签名链接，网页格式用宿主落地页
  const kugou = buildKugouPlaylistUrl(
    {
      listId: '1',
      uid: '2',
      type: 1,
      token: 't',
      name: 'n',
    },
    1765500000,
  );
  assert.equal(
    shareResourceUrlForStyle('playlist', 'collection_1', 'kugou-standard', kugou),
    kugou,
  );
  assert.equal(
    shareResourceUrlForStyle('playlist', 'collection_1', 'echomusicnext-web'),
    'https://hoowhoami.github.io/EchoMusicNext/share/?type=playlist&id=collection_1',
  );
  assert.equal(
    shareResourceUrlForStyle('playlist', 'collection_1', 'echomusic-web'),
    'https://hoowhoami.github.io/EchoMusic/share/?type=playlist&id=collection_1',
  );
  // 概念版歌单：活动页长链（global_specialid 用宿主 global_id）
  const conceptPlaylist = buildKugouConceptPlaylistUrl({
    listId: '1',
    uid: '2',
    type: 1,
    token: 't',
    name: '歌单',
    globalCollectionId: 'collection_3_2_1_0',
  });
  assert.equal(
    shareResourceUrlForStyle('playlist', 'collection_3_2_1_0', 'kugou-concept', conceptPlaylist),
    conceptPlaylist,
  );
  assert.equal(
    shareResourceTextForStyle(
      'playlist',
      'collection_3_2_1_0',
      '歌单',
      'kugou-concept',
      conceptPlaylist,
      buildKugouConceptPlaylistText(
        { listId: '1', uid: '2', type: 1, token: 't', name: '歌单' },
        conceptPlaylist,
      ),
    ),
    '发现一个很不错的歌单哦《歌单》你也来听听吧!（来自 @酷狗概念版）' + conceptPlaylist,
  );
  // 无 global_id 时按官方形态拼 global_specialid
  const noGcid = buildKugouConceptPlaylistUrl({
    listId: '26',
    uid: '589524259',
    type: 1,
    token: 't',
    name: 'n',
  });
  assert.ok(noGcid.includes('global_specialid=collection_3_589524259_26_0'), noGcid);
  // 标准版文案用官方模板（入口侧构建好 kugouText 后传入）
  const playlistText = buildKugouPlaylistText(
    { listId: '1', uid: '2', type: 1, token: 't', name: '歌单' },
    kugou,
  );
  assert.equal(
    shareResourceTextForStyle(
      'playlist',
      'collection_1',
      '歌单',
      'kugou-standard',
      kugou,
      playlistText,
    ),
    playlistText,
  );
  assert.ok(playlistText.startsWith('发现一个很不错的歌单哦《歌单》'));
  // 歌手：酷狗标准版无签名链接
  const singerUrl = buildKugouSingerUrl({ singerId: '224', name: '周杰伦' });
  assert.equal(shareResourceUrlForStyle('artist', '224', 'kugou-standard', singerUrl), singerUrl);
  assert.equal(
    shareResourceUrlForStyle('artist', '224', 'echomusicnext-web'),
    'https://hoowhoami.github.io/EchoMusicNext/share/?type=artist&id=224',
  );
  const singerText = buildKugouSingerText({ singerId: '224', name: '周杰伦' }, singerUrl);
  assert.equal(
    shareResourceTextForStyle('artist', '224', '周杰伦', 'kugou-standard', singerUrl, singerText),
    singerText,
  );
  assert.ok(
    singerText.startsWith('分享一位歌手周杰伦，唱歌真的很好听，推荐给你们！（来自 @酷狗音乐）'),
  );
  // 概念版歌手：活动页模板（singerId + keyword 编码）
  const conceptSinger = buildKugouConceptSingerUrl({
    singerId: '224',
    name: '周杰伦',
    uid: '10001',
  });
  assert.equal(
    shareResourceUrlForStyle('artist', '224', 'kugou-concept', conceptSinger),
    conceptSinger,
  );
  assert.ok(
    conceptSinger.startsWith(
      'https://activity.kugou.com/share/v-cb1e85cd/index.html?u=10001&h1=-&h2=-&share_type=singer&singerId=224&keyword=',
    ),
    conceptSinger,
  );
  assert.equal(
    shareResourceTextForStyle(
      'artist',
      '224',
      '周杰伦',
      'kugou-concept',
      conceptSinger,
      buildKugouConceptSingerText({ singerId: '224', name: '周杰伦', uid: '10001' }, conceptSinger),
    ),
    '分享一位歌手周杰伦，唱歌真的很好听，推荐给你们！（来自 @酷狗概念版）' + conceptSinger,
  );
  // 未知格式回退默认
  assert.equal(
    shareResourceUrlForStyle('playlist', 'collection_1', 'missing', kugou),
    shareResourceUrlForStyle('playlist', 'collection_1', 'echomusicnext-web'),
  );
});

test('kugou album share URLs and texts match the verified templates', () => {
  // 标准版：action=single 长链（generate/common 的 url 模板，App c.h() 模板族；
  // 移动 UA 落地页与真实 App 签发的链字节级一致，phpParam 含专辑元数据）
  const albumUrl = buildKugouAlbumUrl({ albumId: '983267', name: '黑色柳丁', uid: '589524259' });
  assert.equal(
    albumUrl,
    'https://m.kugou.com/share?action=single&id=983267&chl=link&microblog=1&share_type=album&isnew=0&suid=589524259&slid=0',
    albumUrl,
  );
  // 无 uid（插件默认）：suid=0，服务端同样存专辑数据（实测 21478B 完整落地页）
  assert.equal(
    buildKugouAlbumUrl({ albumId: '983267', name: '黑色柳丁' }),
    'https://m.kugou.com/share?action=single&id=983267&chl=link&microblog=1&share_type=album&isnew=0&suid=0&slid=0',
  );
  // 标准版文案
  assert.equal(
    buildKugouAlbumText({ albumId: '983267', name: '黑色柳丁' }, albumUrl),
    '分享专辑《黑色柳丁》，快来听听吧!（来自 @酷狗音乐）' + albumUrl,
  );
  // 概念版：v-a00a45b0 + cType=2 活动页
  const conceptAlbum = buildKugouConceptAlbumUrl({ albumId: '983267', name: '黑色柳丁', uid: '0' });
  assert.equal(
    conceptAlbum,
    'https://activity.kugou.com/share/v-a00a45b0/index.html?u=0&h1=-&h2=-&specialid=983267&cType=2',
    conceptAlbum,
  );
  assert.equal(
    shareResourceUrlForStyle('album', '983267', 'kugou-concept', conceptAlbum),
    conceptAlbum,
  );
  assert.equal(shareResourceUrlForStyle('album', '983267', 'kugou-standard', albumUrl), albumUrl);
  assert.equal(
    shareResourceUrlForStyle('album', '983267', 'echomusicnext-web'),
    'https://hoowhoami.github.io/EchoMusicNext/share/?type=album&id=983267',
  );
  // 概念版文案：品牌换成概念版
  assert.equal(
    buildKugouConceptAlbumText({ albumId: '983267', name: '黑色柳丁' }, conceptAlbum),
    '分享专辑《黑色柳丁》，快来听听吧!（来自 @酷狗概念版）' + conceptAlbum,
  );
  assert.equal(
    shareResourceTextForStyle(
      'album',
      '983267',
      '黑色柳丁',
      'kugou-concept',
      conceptAlbum,
      buildKugouConceptAlbumText({ albumId: '983267', name: '黑色柳丁' }, conceptAlbum),
    ),
    '分享专辑《黑色柳丁》，快来听听吧!（来自 @酷狗概念版）' + conceptAlbum,
  );
  // 无效输入抛错
  assert.throws(() => buildKugouAlbumUrl({ albumId: '', name: 'x' }));
  assert.throws(() => buildKugouConceptAlbumUrl({ albumId: '', name: 'x' }));
});

test('kugou album generate/common request signs body with the shared salt', () => {
  const identity = makeKugouIdentity(() => 0.5); // 固定随机源，mid/dfid 可断言形态
  const albumUrl = buildKugouAlbumUrl({ albumId: '983267', name: '黑色柳丁' });
  const request = buildKugouAlbumShortLinkRequest(albumUrl, identity, 1797000000);
  assert.equal(request.method, 'POST');
  assert.equal(request.body, JSON.stringify({ url: albumUrl, type: 'album' }));
  assert.ok(request.url.startsWith('https://gateway.kugou.com/shortlink/v1/generate/common?'));
  // query：appid/clientver/clienttime/dfid/mid/uuid/uid/token + signature
  const query = Object.fromEntries(new URL(request.url).searchParams);
  assert.equal(query.appid, '3116');
  assert.equal(query.clientver, '11440');
  assert.equal(query.clienttime, '1797000000');
  assert.equal(query.uid, '0');
  assert.equal(query.token, '');
  assert.match(query.mid, /^[0-9a-f]{32}$/);
  assert.match(query.dfid, /^[0-9a-f]{20}$/);
  assert.match(query.signature, /^[0-9a-f]{32}$/);
  // 签名 = md5(salt + 排序k=v直拼 + body + salt)
  const signString = ['appid', 'clienttime', 'clientver', 'dfid', 'mid', 'token', 'uid', 'uuid']
    .sort()
    .map((k) => k + '=' + query[k])
    .join('');
  const expected = createHash('md5')
    .update(
      'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA' +
        signString +
        request.body +
        'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA',
    )
    .digest('hex');
  assert.equal(query.signature, expected);
  // 无效身份抛错
  assert.throws(() =>
    buildKugouAlbumShortLinkRequest(albumUrl, { mid: '', dfid: 'x', uuid: '-' }, 1),
  );
});

test('parseKugouGenerateCommonResponse accepts success and rejects failures', () => {
  assert.equal(
    parseKugouGenerateCommonResponse({
      errcode: 0,
      errmsg: '',
      data: 'https://t1.kugou.com/album.html?id=c_zo6WGu8BcVCT',
      status: 1,
    }),
    'https://t1.kugou.com/album.html?id=c_zo6WGu8BcVCT',
  );
  // t3/t4 host 同样接受（服务端轮换）
  assert.equal(
    parseKugouGenerateCommonResponse({
      errcode: 0,
      data: 'https://t4.kugou.com/album.html?id=c_abc',
      status: 1,
    }),
    'https://t4.kugou.com/album.html?id=c_abc',
  );
  // 失败码 / 缺数据 / 非 t 域名 / 非字符串 data
  for (const bad of [
    { errcode: 20006, errmsg: 'error signature', data: 'x', status: 0 },
    { errcode: 0, status: 1 },
    { errcode: 0, data: null, status: 1 },
    { errcode: 0, data: 'https://m.kugou.com/share/x', status: 1 },
    { errcode: 0, data: 123, status: 1 },
    null,
    'x',
  ])
    assert.equal(parseKugouGenerateCommonResponse(bad), '', JSON.stringify(bad));
});

test('host playlist / artist shares are taken over by the plugin handler', async (t) => {
  const f = activateHost(t);
  await flushShareCommands();

  const registration = f.sharingHandlers.get('kugou-resource-share');
  assert.ok(registration);
  assert.deepEqual(registration.definition.types, ['playlist', 'artist', 'album']);

  // 歌单：metadata 提供 creator_list_id / creator_id / global_id
  const playlistMeta = {
    title: '深夜歌单',
    creator_name: '小光',
    creator_id: '10001',
    creator_list_id: '7654321',
    global_id: 'collection_3_10001_7654321_0',
  };
  const handled = await registration.definition.handle({
    target: { type: 'playlist', id: 'collection_3_10001_7654321_0' },
    title: '深夜歌单',
    metadata: playlistMeta,
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  assert.equal(handled, true);
  const state = f.states.at(-1).resource;
  assert.ok(state);
  assert.equal(state.kind, 'playlist');
  assert.equal(state.title, '深夜歌单');
  assert.equal(state.owner, '小光');
  // 默认格式是 EchoMusicNext 网页链接；id 必须是 collection id（宿主识别用），不是创建者名
  assert.ok(
    state.url ===
      'https://hoowhoami.github.io/EchoMusicNext/share/?type=playlist&id=collection_3_10001_7654321_0',
    state.url,
  );
  const selectResourceStyle = f.commands.get('select-resource-style');
  assert.equal(await selectResourceStyle({ id: 'kugou-standard' }), 'kugou-standard');
  const kugouState = f.states.at(-1).resource;
  // 酷狗标准版：服务端同款 share/?share_type=songlist 格式（真实分享捕获），无签名
  assert.equal(
    kugouState.url,
    'https://m.kugou.com/share/?share_type=songlist&gcid=collection_3_10001_7654321_0' +
      '&src_cid=collection_3_10001_7654321_0&uid=10001&chl=message&iszlist=1',
    kugouState.url,
  );
  assert.ok(kugouState.text.startsWith('发现一个很不错的歌单哦《深夜歌单》'));
  // 资源分享对话框异步打开，等待其 Promise 链完成
  await flushShareCommands();
  // 资源分享对话框已打开
  assert.equal(f.dialogs.at(-1).options.component, 'qml/ResourceShareDialog.qml');
  assert.equal(f.dialogs.at(-1).options.title, '分享歌单');

  // 歌手：无签名链接 + 官方「来自 @酷狗音乐」文案
  const singerHandled = await registration.definition.handle({
    target: { type: 'artist', id: '224' },
    title: '周杰伦',
    metadata: null,
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  assert.equal(singerHandled, true);
  const singerState = f.states.at(-1).resource;
  assert.equal(singerState.kind, 'artist');
  // 当前格式仍是酷狗标准版：歌手会话发布即无签名酷狗链接 + 官方文案
  assert.equal(
    singerState.url,
    'https://m.kugou.com/share/?share_type=singer&singerid=224&keyword=' +
      encodeURIComponent('周杰伦').replace(/%20/g, '+').replace(/\+/g, '%20') +
      '&plat=0&privilege=1&showtype=2&chl=link',
  );
  assert.ok(
    singerState.text.startsWith(
      '分享一位歌手周杰伦，唱歌真的很好听，推荐给你们！（来自 @酷狗音乐）',
    ),
  );

  // 网页格式文案的分享者跟随「分享用户名」设置（与歌曲分享同一套）
  await selectResourceStyle({ id: 'echomusicnext-web' });
  const webState = f.states.at(-1).resource;
  assert.ok(webState.text.startsWith('EchoMusic 给你分享了歌手「周杰伦」'), webState.text);
  // 昵称异步补齐后刷新（本测试 mock 无昵称，回退默认 EchoMusic）
  await flushShareCommands();
  assert.ok(f.states.at(-1).resource.text.startsWith('EchoMusic 给你分享了歌手「周杰伦」'));

  // 关闭「使用真实用户名」后，网页格式文案改用 EchoMusicNext用户
  const setShareUsername = f.commands.get('set-share-username');
  assert.equal(await setShareUsername({ enabled: false }), false);
  assert.ok(
    f.states.at(-1).resource.text.startsWith('EchoMusicNext用户 给你分享了歌手「周杰伦」'),
    f.states.at(-1).resource.text,
  );
  assert.equal(await setShareUsername({ enabled: true }), true);
  await flushShareCommands();
  assert.ok(f.states.at(-1).resource.text.startsWith('EchoMusic 给你分享了歌手「周杰伦」'));

  // 专辑：action=single 长链 + 官方「分享专辑《…》」文案（当前格式为网页，先切酷狗标准版）
  await selectResourceStyle({ id: 'kugou-standard' });
  const albumHandled = await registration.definition.handle({
    target: { type: 'album', id: '983267' },
    title: '黑色柳丁',
    metadata: { album_id: '983267', album_title: '黑色柳丁', singer_name: '陶喆' },
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  assert.equal(albumHandled, true);
  const albumState = f.states.at(-1).resource;
  assert.equal(albumState.kind, 'album');
  assert.equal(
    albumState.url,
    'https://m.kugou.com/share?action=single&id=983267&chl=link&microblog=1&share_type=album&isnew=0&suid=0&slid=0',
    albumState.url,
  );
  assert.ok(
    albumState.text.startsWith('分享专辑《黑色柳丁》，快来听听吧!（来自 @酷狗音乐）'),
    albumState.text,
  );
  // 概念版专辑：cType=2 活动页长链
  await selectResourceStyle({ id: 'kugou-concept' });
  const conceptAlbumState = f.states.at(-1).resource;
  assert.equal(
    conceptAlbumState.url,
    'https://activity.kugou.com/share/v-a00a45b0/index.html?u=0&h1=-&h2=-&specialid=983267&cType=2',
    conceptAlbumState.url,
  );
  assert.ok(
    conceptAlbumState.text.startsWith('分享专辑《黑色柳丁》，快来听听吧!（来自 @酷狗概念版）'),
    conceptAlbumState.text,
  );
  // 专辑分享对话框标题
  await flushShareCommands();
  assert.equal(f.dialogs.at(-1).options.title, '分享专辑');

  // 歌曲分享不接管
  const songHandled = await registration.definition.handle({
    target: { type: 'song', id: HASH },
    title: '歌',
    metadata: {},
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  assert.equal(songHandled, false);
});

test('resource share dialog copies the selected style link and persists the choice', async (t) => {
  const f = activateHost(t, { ioValues: { 'share-resource-link-style': 'kugou-standard' } });
  await flushShareCommands();

  const registration = f.sharingHandlers.get('kugou-resource-share');
  await registration.definition.handle({
    target: { type: 'artist', id: '224' },
    title: '周杰伦',
    metadata: null,
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  const state = f.states.at(-1).resource;
  assert.equal(state.style, 'kugou-standard');

  const selectStyle = f.commands.get('select-resource-style');
  assert.equal(await selectStyle({ id: 'echomusic-web' }), 'echomusic-web');
  const webState = f.states.at(-1).resource;
  assert.equal(webState.style, 'echomusic-web');
  assert.ok(webState.url.startsWith('https://hoowhoami.github.io/EchoMusic/share/?type=artist'));

  const copy = f.commands.get('copy-resource-link');
  await copy();
  assert.ok(
    f.textWrites.at(-1).includes('https://hoowhoami.github.io/EchoMusic/share/?type=artist'),
  );
  assert.ok(f.notices.at(-1).message.includes('分享链接已复制'));

  // 概念版现在可选中并走 sharesong.php 签发（下方专项测试覆盖）
  assert.equal(await selectStyle({ id: 'kugou-concept' }), 'kugou-concept');
});

test('concept playlist share issues a t1 short link through sharesong.php', async (t) => {
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        data: {
          status: 1,
          err_code: 0,
          data: { short_path: 'https://t1.kugou.com/3KPlaylistG8V2' },
        },
      }),
  });
  await flushShareCommands();

  const registration = f.sharingHandlers.get('kugou-resource-share');
  await registration.definition.handle({
    target: { type: 'playlist', id: 'collection_3_10001_7654321_0' },
    title: '深夜歌单',
    metadata: {
      title: '深夜歌单',
      creator_name: '小光',
      creator_id: '10001',
      creator_list_id: '7654321',
      global_id: 'collection_3_10001_7654321_0',
    },
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  await flushShareCommands();

  // 会话建立即后台预签发；切到概念版后发布 t1 短链 + 概念版官方文案
  const selectStyle = f.commands.get('select-resource-style');
  assert.equal(await selectStyle({ id: 'kugou-concept' }), 'kugou-concept');
  await flushShareCommands();
  const state = f.states.at(-1).resource;
  assert.equal(state.style, 'kugou-concept');
  assert.equal(state.url, 'https://t1.kugou.com/3KPlaylistG8V2');
  assert.ok(
    state.text.startsWith(
      '发现一个很不错的歌单哦《深夜歌单》你也来听听吧!（来自 @酷狗概念版）https://t1.kugou.com/3KPlaylistG8V2',
    ),
    state.text,
  );

  // 请求走 sharesong.php：url 是概念版活动页长链，hash 是当前播放曲目，clientver 11621
  const req = f.requests.at(-1);
  assert.ok(req.url.startsWith(KUGOU_SHARE_SONG_API + '?'));
  assert.equal(req.method, 'GET');
  const query = new URL(req.url).searchParams;
  assert.equal(query.get('clientver'), '11621');
  assert.equal(
    query.get('url'),
    'https://activity.kugou.com/share/v-a00a45b0/index.html?u=10001&h1=-&h2=-&specialid=-2147483648&global_specialid=collection_3_10001_7654321_0&cType=0',
  );
  assert.equal(query.get('hash'), HASH);
  assert.equal(query.get('bussiness'), '');
  assert.equal(query.get('signature').length, 32);
  // 签名可复算：url 用原文、其余参数取 query
  assert.equal(
    query.get('signature'),
    buildKugouSignature({
      cmid: 5,
      md5: query.get('md5'),
      bussiness: '',
      is_short: 1,
      url: decodeURIComponent(query.get('url')),
      hash: query.get('hash'),
      pid: 'android',
      area_code: '1',
      appid: '3116',
      chl: 'link',
      clienttime: query.get('clienttime'),
      mid: req.headers.mid,
      uuid: query.get('uuid'),
      dfid: req.headers.dfid,
      clientver: '11621',
    }),
  );

  // 复制：短链 + 概念版文案；缓存命中不再发请求
  const copy = f.commands.get('copy-resource-link');
  const requestCount = f.requests.length;
  assert.deepEqual(await copy(), { ok: true });
  assert.ok(f.textWrites.at(-1).includes('https://t1.kugou.com/3KPlaylistG8V2'));
  assert.ok(f.notices.at(-1).message.includes('分享链接已复制'));
  assert.equal(f.requests.length, requestCount);
});

test('concept singer share issues a t1 short link through sharesong.php', async (t) => {
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        data: {
          status: 1,
          err_code: 0,
          data: { short_path: 'https://t1.kugou.com/3KSingerG8V2' },
        },
      }),
  });
  await flushShareCommands();

  const registration = f.sharingHandlers.get('kugou-resource-share');
  await registration.definition.handle({
    target: { type: 'artist', id: '224' },
    title: '周杰伦',
    metadata: null,
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  await flushShareCommands();

  const selectStyle = f.commands.get('select-resource-style');
  assert.equal(await selectStyle({ id: 'kugou-concept' }), 'kugou-concept');
  await flushShareCommands();
  const state = f.states.at(-1).resource;
  assert.equal(state.url, 'https://t1.kugou.com/3KSingerG8V2');
  assert.ok(
    state.text.startsWith(
      '分享一位歌手周杰伦，唱歌真的很好听，推荐给你们！（来自 @酷狗概念版）https://t1.kugou.com/3KSingerG8V2',
    ),
    state.text,
  );

  const query = new URL(f.requests.at(-1).url).searchParams;
  assert.equal(
    query.get('url'),
    'https://activity.kugou.com/share/v-cb1e85cd/index.html?u=0&h1=-&h2=-&share_type=singer&singerId=224&keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6&plat=0&privilege=1&showtype=2&chl=link',
  );
  assert.equal(query.get('hash'), HASH);
});

test('concept resource share falls back to the activity page link when issuance fails', async (t) => {
  const f = activateHost(t); // 默认 request 返回 code:1，签发失败
  await flushShareCommands();

  const registration = f.sharingHandlers.get('kugou-resource-share');
  await registration.definition.handle({
    target: { type: 'playlist', id: 'collection_3_10001_7654321_0' },
    title: '深夜歌单',
    metadata: {
      title: '深夜歌单',
      creator_id: '10001',
      creator_list_id: '7654321',
      global_id: 'collection_3_10001_7654321_0',
    },
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  await flushShareCommands();

  const selectStyle = f.commands.get('select-resource-style');
  assert.equal(await selectStyle({ id: 'kugou-concept' }), 'kugou-concept');
  await flushShareCommands();
  // 回退活动页长链 + 概念版文案
  const state = f.states.at(-1).resource;
  assert.ok(
    state.url.startsWith(
      'https://activity.kugou.com/share/v-a00a45b0/index.html?u=10001&h1=-&h2=-&specialid=-2147483648&global_specialid=collection_3_10001_7654321_0&cType=0',
    ),
    state.url,
  );
  assert.ok(state.text.includes('（来自 @酷狗概念版）'), state.text);

  // 复制同样回退长链，且不因签发失败报错
  assert.deepEqual(await f.commands.get('copy-resource-link')(), { ok: true });
  assert.ok(
    f.textWrites
      .at(-1)
      .startsWith(
        '发现一个很不错的歌单哦《深夜歌单》你也来听听吧!（来自 @酷狗概念版）https://activity.kugou.com/share/v-a00a45b0/index.html?u=10001',
      ),
    f.textWrites.at(-1),
  );
});

test('resource share text uses the kugou nickname when share username is enabled', async (t) => {
  const f = activateHost(t, {
    metadata(name) {
      if (name === 'userDetail') return operation({ nickname: 'Kugou昵称' });
      return operation([]);
    },
  });
  await flushShareCommands();

  const registration = f.sharingHandlers.get('kugou-resource-share');
  await registration.definition.handle({
    target: { type: 'playlist', id: 'collection_1' },
    title: '歌单',
    metadata: { creator_id: '1', creator_list_id: '2', title: '歌单' },
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  // 昵称异步补齐：flush 后文案应带真实昵称
  await flushShareCommands();
  const selectStyle = f.commands.get('select-resource-style');
  await selectStyle({ id: 'echomusicnext-web' });
  assert.ok(
    f.states.at(-1).resource.text.startsWith('Kugou昵称 给你分享了歌单「歌单」'),
    f.states.at(-1).resource.text,
  );
});

test('EchoMusic share protocol constants match the host and EchoMusic-main', () => {
  assert.equal(SHARE_SCHEME, 'echomusic');
  assert.equal(ECHOMUSICNEXT_SHARE_SCHEME, 'echomusicnext');
  assert.equal(ECHOMUSIC_SHARE_WEB_BASE_URL, 'https://hoowhoami.github.io/EchoMusic/share/');
  assert.equal(SHARE_PAGE_URL, 'https://hoowhoami.github.io/EchoMusicNext/share/');
});

test('song share target uses lowercase 32-hex hash and optional numeric albumAudioId', () => {
  assert.deepEqual(
    buildSongShareTarget({ ...SHARE_SONG, hash: HASH.toUpperCase(), title: ' 晴天 ' }),
    {
      type: 'song',
      id: HASH,
      title: '晴天',
      query: { albumAudioId: '978806' },
    },
  );
  // albumAudioId 缺失、非数字或非正数时不带 query
  for (const id of [undefined, null, '', ' ', 'bad', '0', '-1', '1e3x']) {
    assert.deepEqual(buildSongShareTarget({ title: '', hash: HASH, albumAudioId: id }), {
      type: 'song',
      id: HASH,
    });
  }
  assert.throws(() => buildSongShareTarget({ title: '', hash: 'not-a-hash', albumAudioId: '' }));
  assert.equal(isSongShareId(HASH.toUpperCase()), true);
  assert.equal(isSongShareId('g'.repeat(32)), false);
  assert.equal(isValidShareTarget({ type: 'song', id: HASH }), true);
  assert.equal(isValidShareTarget({ type: 'song', id: 'short' }), false);
  assert.equal(isValidShareTarget({ type: 'song', id: HASH, query: {} }), true);
});

test('buildShareUrl emits echomusic://<type>/<id> with trimmed non-empty query', () => {
  assert.equal(buildShareUrl({ type: 'song', id: HASH }), `echomusic://song/${HASH}`);
  assert.equal(
    buildShareUrl({ type: 'song', id: HASH }, ECHOMUSICNEXT_SHARE_SCHEME),
    `echomusicnext://song/${HASH}`,
  );
  assert.equal(
    buildShareUrl({
      type: 'song',
      id: HASH,
      query: { albumAudioId: '978806', empty: '', ' k ': ' v ', skip: '' },
    }),
    `echomusic://song/${HASH}?albumAudioId=978806&k=v`,
  );
  assert.throws(() => buildShareUrl({ type: 'song', id: 'nope' }));
});

test('buildShareWebUrl uses type/id form without query and target= form with query', () => {
  assert.equal(
    buildShareWebUrl({ type: 'song', id: HASH }, ECHOMUSIC_SHARE_WEB_BASE_URL),
    `${ECHOMUSIC_SHARE_WEB_BASE_URL}?type=song&id=${HASH}`,
  );
  const withQuery = buildShareWebUrl(
    { type: 'song', id: HASH, query: { albumAudioId: '978806' } },
    ECHOMUSIC_SHARE_WEB_BASE_URL,
  );
  const parsed = new URL(withQuery);
  assert.equal(parsed.origin + parsed.pathname, ECHOMUSIC_SHARE_WEB_BASE_URL);
  assert.equal(parsed.searchParams.size, 1);
  assert.equal(parsed.searchParams.get('target'), `echomusic://song/${HASH}?albumAudioId=978806`);
  // 解码后的 target 本身也是宿主可识别的 echomusic 链接
  assert.equal(
    new URL(parsed.searchParams.get('target')).searchParams.get('albumAudioId'),
    '978806',
  );
});

test('shareUrlForStyle outputs host-recognizable links per style', () => {
  assert.equal(
    shareUrlForStyle(SHARE_SONG, 'echomusicnext-web'),
    `${SHARE_PAGE_URL}?type=song&id=${HASH}`,
  );
  assert.equal(
    shareUrlForStyle(SHARE_SONG, 'echomusic-web'),
    `${ECHOMUSIC_SHARE_WEB_BASE_URL}?target=` +
      encodeURIComponent(`echomusic://song/${HASH}?albumAudioId=978806`),
  );
  // 未知 / 已移除的格式回退默认
  assert.equal(
    shareUrlForStyle(SHARE_SONG, 'echomusic-app'),
    shareUrlForStyle(SHARE_SONG, DEFAULT_SHARE_LINK_STYLE),
  );
  assert.throws(() =>
    shareUrlForStyle({ title: '', hash: 'bad', albumAudioId: '' }, 'echomusic-web'),
  );
});

test('shareTextForStyle keeps host wording; default style matches existing output', () => {
  const song = { title: ' 晴天 ', hash: HASH, albumAudioId: '978806' };
  // 默认格式与现状完全一致
  assert.equal(
    shareTextForStyle(song, DEFAULT_SHARE_LINK_STYLE),
    `EchoMusic 给你分享了歌曲「晴天」，快去看看吧\n${SHARE_PAGE_URL}?type=song&id=${HASH}`,
  );
  assert.equal(
    shareTextForStyle(song, DEFAULT_SHARE_LINK_STYLE),
    shareTextForStyle(song, undefined),
  );
  {
    const text = shareTextForStyle(song, 'echomusic-web');
    const lines = text.split('\n');
    assert.equal(lines.length, 2);
    assert.equal(lines[0], 'EchoMusic 给你分享了歌曲「晴天」，快去看看吧');
    assert.equal(lines[1], shareUrlForStyle(song, 'echomusic-web'));
  }
  // 歌名缺省时不带「」
  assert.equal(
    shareTextForStyle({ title: ' ', hash: HASH, albumAudioId: '' }, 'echomusic-web'),
    `EchoMusic 给你分享了歌曲，快去看看吧\n${ECHOMUSIC_SHARE_WEB_BASE_URL}?type=song&id=${HASH}`,
  );
});

test('formatShareText and buildShareTextForTarget share the host wording', () => {
  const target = { type: 'song', id: HASH, title: '晴天', sharer: '小明' };
  assert.equal(
    formatShareText(target, 'https://example.com/x'),
    '小明 给你分享了歌曲「晴天」，快去看看吧\nhttps://example.com/x',
  );
  assert.equal(
    buildShareTextForTarget({ type: 'song', id: HASH }, SHARE_PAGE_URL),
    `EchoMusic 给你分享了歌曲，快去看看吧\n${SHARE_PAGE_URL}?type=song&id=${HASH}`,
  );
});

test('share text keeps the host wording and omits brackets when the title is absent', () => {
  assert.equal(
    buildShareText(' 晴天 ', ' https://example.com/song '),
    'EchoMusic 给你分享了歌曲「晴天」，快去看看吧\nhttps://example.com/song',
  );
  assert.equal(buildShareText(' ', 'url'), 'EchoMusic 给你分享了歌曲，快去看看吧\nurl');
  assert.equal(buildShareText(null, null), 'EchoMusic 给你分享了歌曲，快去看看吧\n');
});

test('concept-edition short links are issued by the plugin instead of a third-party service', () => {
  // 旧的第三方服务地址不应再出现在源码里（外层 grep 由 test 覆盖不到，这里断言导出的 API 基址已变）
  assert.equal(KUGOU_SHARE_SONG_API, 'https://gateway.kugou.com/t.service/app/sharesong.php');
  assert.equal(KUGOU_CONCEPT_SHORT_HOST, 'https://t1.kugou.com/');
});

// ---------- 歌曲数据归一化 ----------

test('normalizeCover expands all size placeholders and upgrades legacy Kugou URLs', () => {
  assert.equal(
    normalizeCover(' http://c1.kgimg.com/cover/{size}/album-{size}.jpg '),
    'https://imge.kugou.com/cover/400/album-400.jpg',
  );
  assert.equal(normalizeCover('//c1.kgimg.com/cover.jpg'), 'https://imge.kugou.com/cover.jpg');
  assert.equal(normalizeCover('http://example.com/a.jpg'), 'https://example.com/a.jpg');
  assert.equal(normalizeCover('https://example.com/a.jpg'), 'https://example.com/a.jpg');
  assert.equal(normalizeCover('file:///cover.jpg'), 'file:///cover.jpg');
  assert.equal(normalizeCover(null), '');
  assert.equal(normalizeCover('  '), '');
});

test('pickAlbumAudioId supports host, raw API and nested catalog fields', () => {
  for (const key of ['albumAudioId', 'mixSongId', 'album_audio_id', 'mixsongid'])
    assert.equal(pickAlbumAudioId({ [key]: ' 00123 ' }), '123', key);
  for (const key of ['albumAudioId', 'album_audio_id', 'mixsongid'])
    assert.equal(pickAlbumAudioId({ data: { [key]: 456 } }), '456', `data.${key}`);
  assert.equal(
    pickAlbumAudioId({ albumAudioId: 1, mixSongId: 2, album_audio_id: 3, mixsongid: 4 }),
    '1',
  );
  assert.equal(pickAlbumAudioId({ mixSongId: 2, album_audio_id: 3 }), '2');
  assert.equal(pickAlbumAudioId({ album_audio_id: 3, mixsongid: 4 }), '3');
  assert.equal(pickAlbumAudioId({ mixsongid: 4, data: { albumAudioId: 5 } }), '4');
  assert.equal(
    pickAlbumAudioId({ data: { albumAudioId: 5, album_audio_id: 6, mixsongid: 7 } }),
    '5',
  );
});

test('pickAlbumAudioId skips unusable candidates before falling back to nested metadata', () => {
  assert.equal(
    pickAlbumAudioId({
      albumAudioId: 0,
      mixSongId: Number.NaN,
      album_audio_id: -1,
      mixsongid: 'bad',
      data: { albumAudioId: Infinity, album_audio_id: '42' },
    }),
    '42',
  );
  for (const source of [null, undefined, '42', 42, {}, { data: '42' }])
    assert.equal(pickAlbumAudioId(source), '');
  for (const value of [null, '', ' ', 0, -1, 'bad', Number.NaN, Infinity])
    assert.equal(pickAlbumAudioId({ albumAudioId: value }), '', String(value));
});

test('pickAlbumAudioId reads the host catalog identity without trusting cloud ids', () => {
  // SongSummary.id is the MixSongID (album-audio identity) for every host catalog row.
  assert.equal(pickAlbumAudioId({ id: '978806' }), '978806');
  assert.equal(pickAlbumAudioId({ audio_id: 978806 }), '978806');
  assert.equal(pickAlbumAudioId({ data: { audio_id: '555' } }), '555');
  // Plugin/local rows carry scoped identities, and cloud rows reuse songId for the cloud file id.
  for (const id of ['local:1', 'b81f7da6-c29c', '', ' 0 ', '12abc'])
    assert.equal(pickAlbumAudioId({ id }), '', id);
  assert.equal(pickAlbumAudioId({ songId: '123', albumId: '456' }), '');
  assert.equal(pickAlbumAudioId({ albumAudioId: '1', id: '2' }), '1');
});

test('toCardSong handles host rows and empty sources without mutating input', () => {
  for (const source of [null, undefined, 'song', 1, {}, []])
    assert.deepEqual(toCardSong(source), EMPTY_SONG);
  const source = Object.freeze({
    title: ' 晴天 ',
    artist: ' 周杰伦 ',
    album: ' 叶惠美 ',
    coverUrl: '//c1.kgimg.com/{size}/cover.jpg',
    duration: 269,
    albumAudioId: '00123',
    albumId: '978806',
  });
  assert.deepEqual(toCardSong(source), {
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    coverUrl: 'https://imge.kugou.com/400/cover.jpg',
    duration: 269,
    albumAudioId: '123',
    albumId: '978806',
    sourceId: '',
    aiSongId: '',
  });
});

test('toCardSong joins metadata artists and prioritizes explicit seconds over milliseconds', () => {
  assert.deepEqual(
    toCardSong({
      title: '首选歌名',
      songname: '备用歌名',
      artists: [{ name: ' 甲 ' }, null, {}, { name: ' ' }, { name: '乙' }],
      artist: '不采用的歌手',
      albumName: ' 专辑 ',
      cover: 'http://example.com/first.jpg',
      coverUrl: 'https://example.com/second.jpg',
      duration: '125.5',
      durationMs: 999000,
      data: { album_audio_id: 88, album_id: 520 },
    }),
    {
      title: '首选歌名',
      artist: '甲 / 乙',
      album: '专辑',
      coverUrl: 'https://example.com/first.jpg',
      duration: 125.5,
      albumAudioId: '88',
      albumId: '520',
      sourceId: '',
      aiSongId: '',
    },
  );
});

test('toCardSong extracts a singer prefix and floors raw millisecond durations', () => {
  assert.deepEqual(
    toCardSong({
      filename: ' 歌手 - 歌曲 - 现场版 ',
      artists: [null, { name: '' }],
      album_name: ' 现场专辑 ',
      sizable_cover: '//c1.kgimg.com/{size}/live.jpg',
      timelength: '180999',
      mixsongid: 99,
    }),
    {
      title: '歌曲 - 现场版',
      artist: '歌手',
      album: '现场专辑',
      coverUrl: 'https://imge.kugou.com/400/live.jpg',
      duration: 180,
      albumAudioId: '99',
      albumId: '',
      sourceId: '',
      aiSongId: '',
    },
  );
  assert.equal(toCardSong({ title: '前缀 - 歌曲', artist: '显式歌手' }).artist, '显式歌手');
  assert.equal(
    toCardSong({ title: '无前缀', artists: [{ name: '' }], artist: '歌手' }).artist,
    '歌手',
  );
  assert.equal(toCardSong({ duration: -1, time_length: '61', durationMs: 1000 }).duration, 61);
  assert.equal(toCardSong({ duration: Infinity, durationMs: 12999 }).duration, 12);
  assert.equal(toCardSong({ durationMs: 0, timelength: 'bad', duration_128: 2345 }).duration, 2);
  assert.equal(toCardSong({ duration: 'bad', durationMs: -1000 }).duration, 0);
});

test('toCardSong accepts catalog field aliases and skips blank higher-priority text', () => {
  for (const key of ['title', 'songname', 'audio_name', 'name', 'filename', 'ori_audio_name'])
    assert.equal(toCardSong({ [key]: ' 歌曲 ' }).title, '歌曲', key);
  for (const key of ['artist', 'author_name', 'singername', 'singer', 'AuthorName'])
    assert.equal(toCardSong({ [key]: ' 歌手 ' }).artist, '歌手', key);
  for (const key of ['album', 'albumName', 'album_name', 'albumname', 'album_title', 'AlbumName'])
    assert.equal(toCardSong({ [key]: ' 专辑 ' }).album, '专辑', key);
  for (const key of [
    'cover',
    'coverUrl',
    'cover_url',
    'album_sizable_cover',
    'sizable_cover',
    'pic',
    'imgurl',
    'img',
    'image',
  ])
    assert.equal(
      toCardSong({ [key]: '//example.com/a.jpg' }).coverUrl,
      'https://example.com/a.jpg',
      key,
    );
  assert.equal(toCardSong({ title: ' ', songname: null, audio_name: '备用' }).title, '备用');
});

test('mergeSong overlays only populated fields, normalizes covers and never mutates sources', () => {
  const base = Object.freeze({
    title: '接口歌名',
    artist: '接口歌手',
    album: '接口专辑',
    coverUrl: 'https://example.com/base.jpg',
    duration: 200,
    albumAudioId: '1',
    albumId: '10',
  });
  const overlay = Object.freeze({
    title: ' 行内歌名 ',
    artist: ' 行内歌手 ',
    album: ' 行内专辑 ',
    coverUrl: ' //c1.kgimg.com/{size}/row.jpg ',
    duration: 240,
    albumAudioId: ' 2 ',
    albumId: ' 20 ',
  });
  assert.deepEqual(mergeSong(base, overlay), {
    title: '行内歌名',
    artist: '行内歌手',
    album: '行内专辑',
    coverUrl: 'https://imge.kugou.com/400/row.jpg',
    duration: 240,
    albumAudioId: '2',
    albumId: '20',
  });
  assert.deepEqual(mergeSong(base, EMPTY_SONG), base);
  assert.deepEqual(mergeSong(base, { title: ' ', artist: null, duration: -1 }), base);
  assert.deepEqual(mergeSong(base, { duration: Number.NaN }), base);
  assert.deepEqual(mergeSong(base, null), base);
  assert.notEqual(mergeSong(base, null), base);
  assert.deepEqual(mergeSong(null, null), EMPTY_SONG);
  assert.deepEqual(mergeSong(null, { title: '新歌' }), { ...EMPTY_SONG, title: '新歌' });
});

// ---------- 渲染数据 ----------

test('buildCardData produces normalized labels and fixed decorative playback progress', () => {
  assert.equal(CARD_PROGRESS, 0.42);
  assert.deepEqual(
    buildCardData(
      {
        title: ' 歌手 - 歌曲 ',
        artist: ' 显式歌手 ',
        album: ' 专辑 ',
        coverUrl: '//c1.kgimg.com/{size}/cover.jpg',
        duration: 200,
      },
      '不采用的备用歌名',
      'https://t1.kugou.com/abc',
      NOW,
    ),
    {
      name: '歌曲',
      artist: '显式歌手',
      album: '专辑',
      coverUrl: 'https://imge.kugou.com/400/cover.jpg',
      duration: 200,
      progress: 0.42,
      playedText: '01:24',
      remainText: '-01:56',
      qrUrl: 'https://t1.kugou.com/abc',
      dateText: '2026年12月6日',
    },
  );
});

test('buildCardData uses fallback titles, infers missing artists and tolerates absent metadata', () => {
  assert.deepEqual(buildCardData(null, ' ', '', NOW), {
    name: '未知歌曲',
    artist: '未知歌手',
    album: '',
    coverUrl: '',
    duration: 0,
    progress: 0.42,
    playedText: '00:00',
    remainText: '-00:00',
    qrUrl: '',
    dateText: '2026年12月6日',
  });
  const fallback = buildCardData({ title: ' ' }, ' 歌手 - 备用歌名 - 现场 ', '', NOW);
  assert.equal(fallback.name, '备用歌名 - 现场');
  assert.equal(fallback.artist, '歌手');
  assert.equal(buildCardData({ title: '歌手 - 歌曲' }, '', '', NOW).artist, '歌手');
  assert.equal(buildCardData({ title: '歌曲' }, '', '', NOW).artist, '未知歌手');
  for (const duration of [-1, Number.NaN, undefined]) {
    const data = buildCardData({ duration }, '', '', NOW);
    assert.equal(data.duration, 0);
    assert.equal(data.playedText, '00:00');
    assert.equal(data.remainText, '-00:00');
  }
});

// ---------- 图片字节 ----------

test('dataUrlToBase64 removes only the metadata prefix and leaves raw base64 intact', () => {
  assert.equal(dataUrlToBase64('data:image/png;base64,TWFu'), 'TWFu');
  assert.equal(dataUrlToBase64('TWFu'), 'TWFu');
  assert.equal(dataUrlToBase64('data:image/png;base64, TQ==\n'), ' TQ==\n');
  assert.equal(dataUrlToBase64('data:image/png;base64,a,b'), 'a,b');
  assert.equal(dataUrlToBase64('data:image/png;base64,'), '');
  assert.equal(dataUrlToBase64(''), '');
});

for (const [name, bytes] of [
  ['text length mod 3 = 0', Buffer.from('Man')],
  ['text length mod 3 = 1 (== padding)', Buffer.from('M')],
  ['text length mod 3 = 2 (= padding)', Buffer.from('Ma')],
  ['binary length mod 3 = 0', Buffer.from([0, 127, 128, 253, 254, 255])],
  ['binary length mod 3 = 1 (== padding)', Buffer.from([0, 127, 128, 253, 254, 255, 16])],
  ['binary length mod 3 = 2 (= padding)', Buffer.from([0, 127, 128, 253, 254, 255, 16, 129])],
  ['UTF-8 bytes', Buffer.from('音乐')],
]) {
  test(`decodeBase64 matches Node Buffer for ${name}`, () => {
    const encoded = bytes.toString('base64');
    const decoded = decodeBase64(encoded);
    assert.ok(decoded instanceof ArrayBuffer, encoded);
    assert.equal(decoded.byteLength, bytes.length, encoded);
    assert.deepEqual(Buffer.from(decoded), Buffer.from(encoded, 'base64'), encoded);
  });
}

test('decodeBase64 ignores ASCII whitespace without changing binary bytes', () => {
  const encoded = ' \tAH+A\r\n/f7/ \n';
  const decoded = decodeBase64(encoded);
  assert.ok(decoded instanceof ArrayBuffer);
  assert.deepEqual(Buffer.from(decoded), Buffer.from(encoded, 'base64'));
});

test('decodeBase64 preserves padded bytes when whitespace surrounds the padding', () => {
  const encoded = ' T\tW\rE\n= ';
  const decoded = decodeBase64(encoded);
  assert.ok(decoded instanceof ArrayBuffer);
  assert.deepEqual(Buffer.from(decoded), Buffer.from(encoded, 'base64'));
});

test('decodeBase64 rejects empty, misaligned, illegal-character and misplaced-padding input', () => {
  for (const encoded of [
    '',
    ' \t\r\n',
    'T',
    'TQ',
    'TWE',
    'TWFuA',
    'TW!u',
    'TW_u',
    'TW-u',
    'TW你u',
    '=TQ=',
    'TQ=A',
    'T===',
    '====',
    'TQ==AAAA',
    'AA=AAA==',
    'TWE==',
  ])
    assert.equal(decodeBase64(encoded), null, JSON.stringify(encoded));
});

test('decodeBase64 preserves a padded PNG including the complete IEND trailer', () => {
  // 1×1 PNG，共 68 字节（长度模 3 = 2）；尾部必须逐字节保留，而不仅是 PNG 签名正确。
  const encoded =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const expected = Buffer.from(encoded, 'base64');
  assert.equal(expected.length, 68);
  assert.equal(expected.subarray(-12).toString('hex'), '0000000049454e44ae426082');
  const decoded = decodeBase64(dataUrlToBase64(`data:image/png;base64,${encoded}`));
  assert.ok(decoded instanceof ArrayBuffer);
  const actual = Buffer.from(decoded);
  assert.equal(actual.length, expected.length);
  assert.equal(actual.subarray(-12).toString('hex'), expected.subarray(-12).toString('hex'));
  assert.deepEqual(actual, expected);
});

// ---------- 导出尺寸 ----------

test('exportRatio targets 2048 pixels in height and clamps enlargement to one through three', () => {
  assert.equal(EXPORT_TARGET_HEIGHT, 2048);
  assert.equal(EXPORT_MAX_RATIO, 3);
  assert.equal(exportRatio(1000), 2.048);
  assert.ok(Math.abs(exportRatio(1146) - 1.787085514834206) < 1e-12);
  assert.equal(exportRatio(2048), 1);
  assert.equal(exportRatio(4096), 1);
  assert.equal(exportRatio(100), 3);
  assert.equal(exportRatio(0), 3);
  assert.equal(exportRatio(-1), 3);
});

// 每档列出 [DPR, 统一画布 720×1146 的 [逻辑宽, 逻辑高, 像素宽, 像素高]]，不从待测实现生成期望值。
const CAPTURE_CASES = [
  [1, [1287, 2048, 1287, 2048]],
  [1.25, [1029, 1638, 1286, 2048]],
  [1.5, [858, 1365, 1287, 2048]],
  [1.875, [686, 1092, 1286, 2048]],
  [2, [643, 1024, 1286, 2048]],
  [2.5, [515, 819, 1288, 2048]],
];

function assertCaptureConsistency(plan, width, height, dpr) {
  for (const [logical, pixels] of [
    [plan.logicalWidth, plan.pixelWidth],
    [plan.logicalHeight, plan.pixelHeight],
  ]) {
    assert.ok(Number.isInteger(logical) && logical >= 1);
    assert.ok(Number.isInteger(pixels) && pixels >= 1);
    // 宿主抓图先除 DPR，再由 Qt 乘回来；Canvas 回传也必须得到同一物理像素数。
    assert.equal(Math.round(pixels / dpr), logical);
    assert.equal(Math.round(Math.round(pixels / dpr) * dpr), pixels);
    assert.equal(canvasLogicalSize(pixels, dpr), logical);
    assert.equal(Math.round(canvasLogicalSize(pixels, dpr) * dpr), pixels);
  }
  assert.ok(Math.abs(plan.scaleX * width - plan.logicalWidth) < 1e-9);
  assert.ok(Math.abs(plan.scaleY * height - plan.logicalHeight) < 1e-9);
}

for (const [dpr, unified] of CAPTURE_CASES) {
  test(`capture layout and Canvas round trips stay pixel-exact for all templates at DPR ${dpr}`, () => {
    for (const { id, width, height } of CARD_TEMPLATES) {
      const plan = captureLayout(width, height, dpr);
      assert.deepEqual(
        [plan.logicalWidth, plan.logicalHeight, plan.pixelWidth, plan.pixelHeight],
        unified,
        id,
      );
      assert.deepEqual(captureLayoutAt(width, height, exportRatio(height), dpr), plan, id);
      assertCaptureConsistency(plan, width, height, dpr);
      for (const ratio of [1, 1.2, 1.6]) {
        const retry = captureLayoutAt(width, height, ratio, dpr);
        assertCaptureConsistency(retry, width, height, dpr);
        assert.ok(retry.pixelWidth <= plan.pixelWidth, id);
        assert.ok(retry.pixelHeight <= plan.pixelHeight, id);
        assert.ok(Math.abs(retry.pixelWidth - width * ratio) <= dpr / 2 + 0.5, id);
        assert.ok(Math.abs(retry.pixelHeight - height * ratio) <= dpr / 2 + 0.5, id);
      }
    }
  });
}

test('captureLayoutAt uses the caller ratio for reduced-resolution retries', () => {
  assert.deepEqual(captureLayoutAt(750, 1000, 1.5, 1.25), {
    logicalWidth: 900,
    logicalHeight: 1200,
    pixelWidth: 1125,
    pixelHeight: 1500,
    scaleX: 1.2,
    scaleY: 1.2,
  });
  assert.deepEqual(captureLayoutAt(750, 1000, 0.5, 1.25), {
    logicalWidth: 300,
    logicalHeight: 400,
    pixelWidth: 375,
    pixelHeight: 500,
    scaleX: 0.4,
    scaleY: 0.4,
  });
});

test('captureLayoutAt falls back for invalid ratios and DPRs and keeps a nonempty stage', () => {
  const unscaled = {
    logicalWidth: 750,
    logicalHeight: 1000,
    pixelWidth: 750,
    pixelHeight: 1000,
    scaleX: 1,
    scaleY: 1,
  };
  for (const ratio of [0, -1, Number.NaN, Infinity, undefined])
    assert.deepEqual(captureLayoutAt(750, 1000, ratio, 1), unscaled);
  for (const dpr of [0, 0.75, -1, Number.NaN, Infinity, 8.1, undefined])
    assert.deepEqual(captureLayoutAt(750, 1000, 1, dpr), unscaled);
  assert.deepEqual(captureLayoutAt(0, 0, 1, 1), {
    logicalWidth: 1,
    logicalHeight: 1,
    pixelWidth: 1,
    pixelHeight: 1,
    scaleX: 1,
    scaleY: 1,
  });
  assertCaptureConsistency(captureLayoutAt(750, 1000, 1, 8), 750, 1000, 8);
});

test('canvasLogicalSize rejects impossible pixel sizes instead of silently resampling', () => {
  assert.equal(canvasLogicalSize(1536, 1), 1536);
  assert.equal(canvasLogicalSize(2048, 1.25), 1638);
  assert.equal(canvasLogicalSize(2048, 1.5), 1365);
  assert.equal(canvasLogicalSize(2048, 1.875), 1092);
  assert.equal(canvasLogicalSize(2048, 2), 1024);
  assert.equal(canvasLogicalSize(1535, 2.5), 614);
  assert.equal(canvasLogicalSize(1536, 2.5), 0);
  assert.equal(canvasLogicalSize(3, 2), 0);
  assert.equal(canvasLogicalSize(1, 2), 0);
  assert.equal(canvasLogicalSize(16, 8), 2);
  for (const pixels of [0, -1, 1.5, Number.NaN]) assert.equal(canvasLogicalSize(pixels, 1), 0);
  for (const dpr of [0, -1, 0.5, Number.NaN, Infinity, 8.1])
    assert.equal(canvasLogicalSize(2048, dpr), 0);
});

// ---------- entry.ts：真实 activate 与宿主边界 ----------

const CURRENT_SONG = {
  hash: HASH,
  title: '晴天',
  artist: '周杰伦',
  album: '叶惠美',
  coverUrl: 'https://example.com/current.jpg',
  duration: 269,
  albumAudioId: '12345',
};
const OTHER_HASH = 'abcdef0123456789abcdef0123456789';
const OTHER_SONG = { ...CURRENT_SONG, hash: OTHER_HASH, title: '另一首', albumAudioId: '' };
const operation = (result) => ({ state: 2, result });

function hostSignal() {
  const listeners = new Set();
  return {
    connect: (callback) => listeners.add(callback),
    disconnect: (callback) => listeners.delete(callback),
    emit: () => [...listeners].forEach((callback) => callback()),
    get listenerCount() {
      return listeners.size;
    },
  };
}

function pendingOperation() {
  const op = { state: 0, result: undefined, completed: hostSignal() };
  return {
    op,
    resolve(result) {
      op.result = result;
      op.state = 2;
      op.completed.emit();
    },
  };
}

function activateHost(
  t,
  {
    track = CURRENT_SONG,
    snapshots = [],
    queues = {},
    metadata = () => operation([]),
    request = () => operation({ status: 200, data: { code: 1 } }),
    dialogOperation,
    route = { name: 'search', resourceId: '', query: {} },
    existingParts = [],
    ioValues = {},
    ioRead,
    permissionRequest,
    failRegistrations = [],
    setStateRejects = false,
    registerSettingsLease = true,
  } = {},
) {
  const commands = new Map();
  const menus = new Map();
  const playerbar = new Map();
  const states = [];
  const dialogs = [];
  const notices = [];
  const textWrites = [];
  const imageWrites = [];
  const metadataCalls = [];
  const queueCalls = [];
  const requests = [];
  const disposers = [];
  const models = [];
  const batches = [];
  const contributions = [];
  const sharingResolvers = new Map();
  const sharingHandlers = new Map();
  const permissionRequests = [];
  const settingsComponents = [];
  const observers = [];
  const routeObservers = [];
  const parts = [...existingParts];
  const ioStore = new Map(Object.entries(ioValues));
  const ioWrites = [];
  const matches = (selector, part) =>
    (!selector.owner || selector.owner === part.owner) &&
    (!selector.id || selector.id === part.id) &&
    (!selector.key || selector.key === part.key) &&
    (!selector.role || selector.role === part.role) &&
    (!selector.surface || selector.surface === part.surface) &&
    (!selector.ancestor || selector.ancestor.key === part.ancestorKey);
  let uiState = {};
  const registration = () => ({
    active: true,
    activeChanged: hostSignal(),
    // A3 行为锁要看「同一个租约被 dispose 了几次」：已失活的句柄再被 dispose 一次，
    // 说明入口把它留在了 entryLeases 里没摘干净。
    disposeCalls: 0,
    dispose() {
      this.disposeCalls += 1;
      if (!this.active) return;
      this.active = false;
      this.activeChanged.emit();
    },
  });
  const ctx = {
    player: {
      snapshot: { track },
      currentTrack: track,
      currentTrackChanged: hostSignal(),
      volumeChanged: hostSignal(),
    },
    playlist: {
      snapshot: snapshots,
      tracks(key, offset, count) {
        queueCalls.push({ key, offset, count });
        return (queues[key] ?? []).slice(offset, offset + count);
      },
    },
    kugou: {
      request(name, args) {
        metadataCalls.push({ name, args });
        return metadata(name, args);
      },
    },
    net: {
      request(options) {
        requests.push(options);
        return request(options);
      },
    },
    permissions: {
      granted() {
        return false;
      },
      request(capability, purpose) {
        permissionRequests.push({ capability, purpose });
        if (permissionRequest) return permissionRequest(capability, purpose);
        return operation(true);
      },
    },
    sharing: {
      registerResolver(id, definition) {
        const handle = registration();
        sharingResolvers.set(id, { definition, handle });
        return handle;
      },
      registerHandler(id, definition) {
        const handle = registration();
        sharingHandlers.set(id, { definition, handle });
        return handle;
      },
    },
    ui: {
      state: uiState,
      registerSettings(component) {
        settingsComponents.push(component);
        return registerSettingsLease ? registration() : null;
      },
      navigation: {
        read: () => operation(route),
        observe(id, callback) {
          const handle = registration();
          routeObservers.push({ callback, handle });
          return operation(handle);
        },
      },
      parts: {
        errorMessage: '',
        contribute(id, selector, definition) {
          const handle = {
            ...registration(),
            active: true,
            pending: false,
            revision: '',
            errorMessage: '',
            definition,
            matches: [],
            changed: hostSignal(),
            committed: hostSignal(),
            rejected: hostSignal(),
            update() {
              return true;
            },
            cancel() {},
          };
          contributions.push({ id, selector, definition, handle });
          return handle;
        },
        query(selector = {}) {
          return parts.find((part) => matches(selector, part)) ?? null;
        },
        queryAll(selector = {}) {
          return parts.filter((part) => matches(selector, part));
        },
        contributeModel(id, selector, definition, provider) {
          const handle = registration();
          models.push({ id, selector, definition, provider, handle });
          return handle;
        },
        observeChanges(id, selector, changes, callback, immediate) {
          if (failRegistrations.includes(id)) {
            this.errorMessage = 'A4 injected observeChanges failure';
            return null;
          }
          const handle = registration();
          observers.push({ id, selector, changes, callback, handle });
          if (immediate)
            for (const part of parts)
              if (matches(selector, part)) callback({ type: 'added', part });
          return handle;
        },
        applyBatch(id, entries) {
          const handle = { ...registration(), state: 'active', changed: hostSignal() };
          batches.push({ id, entries, handle });
          return handle;
        },
      },
      setState(state) {
        states.push(state);
        uiState = state;
        this.state = state;
        // 宿主在 scope 非 active / 序列化超 1 MiB / 往返不等价时静默返回 false
        return !setStateRejects;
      },
      registerSongMenuItem(id, definition) {
        // 宿主只在 EchoPluginUiParts 上暴露 errorMessage（EchoPluginUi.h 没有任何 error 面），
        // 所以 ui 级注册失败拿不到原因：这里刻意不设值，防止测试掩盖「借错对象读错误」的写法。
        if (failRegistrations.includes(id)) return null;
        const handle = registration();
        menus.set(id, definition);
        return handle;
      },
      registerPlayerbarActionDefinition: (id, definition) => playerbar.set(id, definition),
      showDialog(options) {
        const handle = {
          closed: hostSignal(),
          closeCount: 0,
          close() {
            this.closeCount += 1;
            this.closed.emit();
          },
        };
        dialogs.push({ options, handle });
        return dialogOperation ?? operation(handle);
      },
    },
    toast: Object.fromEntries(
      ['warning', 'success', 'info', 'danger'].map((level) => [
        level,
        (message) => notices.push({ level, message }),
      ]),
    ),
    io: {
      readValue(key) {
        if (ioRead) return ioRead(key);
        return operation(ioStore.get(key));
      },
      writeValue(key, value) {
        ioStore.set(key, value);
        ioWrites.push({ key, value });
        return operation(undefined);
      },
      removeValue(key) {
        ioStore.delete(key);
        return operation(undefined);
      },
    },
    clipboard: {
      write(text) {
        textWrites.push(text);
        return operation(undefined);
      },
      writeImage(bytes) {
        imageWrites.push(bytes);
        return operation(undefined);
      },
    },
    registerCommand: (id, handler) => commands.set(id, handler),
    onDispose: (callback) => disposers.push(callback),
  };
  const dispose = () => disposers.forEach((callback) => callback());
  activate(ctx);
  t.after(dispose);
  return {
    ctx,
    commands,
    menus,
    playerbar,
    states,
    dialogs,
    notices,
    textWrites,
    imageWrites,
    metadataCalls,
    queueCalls,
    requests,
    ioStore,
    ioWrites,
    models,
    batches,
    contributions,
    sharingResolvers,
    sharingHandlers,
    permissionRequests,
    settingsComponents,
    observers,
    routeObservers,
    emitPart(part, type = 'added', group = 'visuals') {
      if (type === 'added') parts.push(part);
      else if (type === 'removed') parts.splice(parts.indexOf(part), 1);
      for (const { selector, changes, callback, handle } of observers) {
        if (!handle.active || !matches(selector, part)) continue;
        if (type === 'changed' && !changes.includes(group)) continue;
        if (type === 'event' && !changes.includes('event')) continue;
        callback({ type, part });
      }
    },
    changeTrack(track) {
      ctx.player.snapshot.track = track;
      ctx.player.currentTrack = track;
      ctx.player.currentTrackChanged.emit();
    },
    revokeNavigation() {
      // 快照后逐个回收：失活重连会在循环里往 routeObservers 追加新租约，
      // 不快照会把刚建好的那条一并 dispose，测不到「重连后在场」。
      for (const { handle } of [...routeObservers]) handle.dispose();
    },
    changeRoute(next) {
      route = next;
      for (const { callback, handle } of routeObservers) if (handle.active) callback(next);
    },
    dispose,
  };
}

function sharePart(key, id = key) {
  return {
    id,
    key,
    owner: '@host',
    role: 'control.button',
    valid: true,
    visible: true,
    state: { enabled: true },
    visuals: { glyph: 'share', text: '分享' },
    ancestorKey: key === 'detail-share' ? 'songPageHeader' : '',
  };
}

function selectSong(f, track) {
  const [, definition] = [...f.menus.entries()][0];
  definition.onSelect({ track });
}

function clickPlayerShare(f, part = sharePart('playerbar-action-share')) {
  f.emitPart(part);
  const contribution = f.contributions.find((entry) => entry.id === 'player-share');
  contribution.handle.active = true;
  contribution.handle.matches = [{ id: part.id, state: 'active', error: '' }];
  f.commands.get('share-entry')({ partId: part.id });
}

// 入口回调刻意不返回 openShare 的 Promise；让已完成的宿主 operation 的微任务自然跑完。
const flushShareCommands = () => new Promise((resolve) => setImmediate(resolve));

/** 静音测试期间预期内的 console.warn（失败路径会写日志，别污染 TAP 输出）。 */
function muteWarnings(t) {
  const warn = console.warn;
  console.warn = () => {};
  t.after(() => {
    console.warn = warn;
  });
}

/** 收集测试期间的 console.warn；返回数组与恢复函数（配合 t.after）。 */
function captureWarnings() {
  const warn = console.warn;
  const lines = [];
  console.warn = (...args) => {
    lines.push(args.map((entry) => String(entry)).join(' '));
  };
  return {
    lines,
    restore: () => {
      console.warn = warn;
    },
  };
}

test('activate keeps the native menu share and registers one 分享+ entry instead of a model projection', (t) => {
  const f = activateHost(t);
  assert.equal(f.playerbar.size, 0, 'must not add a second playerbar share action');
  assert.equal(f.models.length, 0, 'a menu model projection rebuilds every host menu');
  assert.equal(f.menus.size, 1);
  const [id, definition] = [...f.menus.entries()][0];
  assert.equal(typeof id, 'string');
  assert.equal(definition.label, '分享+');
  assert.equal(typeof definition.onSelect, 'function');
  assert.equal(typeof f.commands.get('share-entry'), 'function');
});

test('song-menu entry is offered only for hashable songs and shares that song', async (t) => {
  const f = activateHost(t);
  const [, definition] = [...f.menus.entries()][0];
  assert.equal(definition.visible({ track: CURRENT_SONG }), true);
  for (const context of [{}, { track: { hash: 'local' } }, { track: { hash: '' } }])
    assert.equal(definition.visible(context), false);
  definition.onSelect({ track: OTHER_SONG });
  await flushShareCommands();
  assert.equal(f.states.at(-1).share.hash, OTHER_HASH);
  assert.equal(f.dialogs.length, 1);
});

test('playerbar uses declarative replace on stable share key; host owns mounting', (t) => {
  const f = activateHost(t, { existingParts: [sharePart('playerbar-action-share')] });
  const contribution = f.contributions.find((entry) => entry.id === 'player-share');
  assert.ok(contribution);
  assert.deepEqual(contribution.selector, { owner: '@host', key: 'playerbar-action-share' });
  assert.deepEqual(contribution.definition, {
    operation: 'replace',
    component: 'qml/ShareAction.qml',
  });
  assert.equal(
    f.observers.some((observer) => observer.id === 'player-share'),
    false,
  );
  assert.equal(f.batches.length, 0);

  const qml = readFileSync(
    new URL('../plugins/music-share-plus/qml/ShareAction.qml', import.meta.url),
    'utf8',
  );
  assert.match(qml, /plugin\.executeCommand\("share-entry", \{partId: part\.id\}\)/);
  assert.doesNotMatch(qml, /part\.invoke\("activate"/);
});

test('overflow sharing stays native without safe keyboard and popup replacement', async (t) => {
  const f = activateHost(t);
  const part = sharePart('playerbarMenuAction-host/share');
  f.emitPart(part);
  f.emitPart(part, 'changed');
  assert.equal(f.batches.length, 0);
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.states.length, 0);
});

function emitPlayerbarReplacement(f, part = sharePart('playerbar-action-share')) {
  f.emitPart(part);
  const contribution = f.contributions.find((entry) => entry.id === 'player-share');
  contribution.handle.active = true;
  contribution.handle.matches = [{ id: part.id, state: 'active', error: '' }];
  return part;
}

test('playerbar replacement restores native share without a valid current song', async (t) => {
  const f = activateHost(t);
  const part = emitPlayerbarReplacement(f);
  const contribution = f.contributions.find((entry) => entry.id === 'player-share');
  assert.equal(contribution.handle.active, true);
  f.changeTrack({ title: '本地音乐' });
  assert.equal(contribution.handle.active, false, 'original share button is restored');
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 0);
  f.changeTrack(CURRENT_SONG);
  assert.equal(f.contributions.filter((entry) => entry.id === 'player-share').length, 2);
  assert.equal(f.contributions.at(-1).handle.active, true);
});

test('replacement uses playback at click time; invalid targets are rejected', async (t) => {
  const f = activateHost(t);
  const part = emitPlayerbarReplacement(f);
  f.changeTrack({ ...CURRENT_SONG, hash: OTHER_HASH, title: '切换后的歌曲' });
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.states.at(-1).share.hash, OTHER_HASH);
  assert.equal(f.dialogs.length, 1);

  f.changeTrack({ title: '本地音乐' });
  const before = f.dialogs.length;
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, before, 'current song must have valid hash');

  f.changeTrack(CURRENT_SONG);
  part.state.enabled = false;
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, before, 'disabled target');

  part.state.enabled = true;
  part.valid = false;
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, before, 'invalid target');

  part.valid = true;
  const contribution = f.contributions.find((entry) => entry.id === 'player-share');
  contribution.handle.matches = [];
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, before, 'unloaded replacement retains host share');
});

for (const name of ['song-detail', 'song-comments']) {
  for (const type of [undefined, '', 'music']) {
    test(`${name} shares its route song when music type is ${String(type)}`, async (t) => {
      const f = activateHost(t, {
        route: {
          name,
          resourceId: '42',
          query: { ...(type === undefined ? {} : { type }), hash: OTHER_HASH, title: '页面歌曲' },
        },
      });
      await flushShareCommands();
      const part = sharePart('detail-share');
      f.emitPart(part);
      assert.equal(f.batches.length, 1);
      f.commands.get('share-entry')({ partId: part.id });
      await flushShareCommands();
      assert.equal(f.dialogs.length, 1);
      assert.equal(f.states.at(-1).share.hash, OTHER_HASH);
      assert.equal(f.states.at(-1).share.title, '页面歌曲');
    });
  }
}

test('comments share restores the host for unrelated routes, non-music and missing hashes', async (t) => {
  const f = activateHost(t, {
    route: { name: 'song-comments', resourceId: '42', query: { hash: OTHER_HASH } },
  });
  await flushShareCommands();
  const part = sharePart('detail-share');
  f.emitPart(part);
  assert.equal(f.batches.length, 1);
  for (const route of [
    { name: 'song-comments', resourceId: '42', query: { type: 'mv', hash: OTHER_HASH } },
    { name: 'song-comments', resourceId: '42', query: {} },
    { name: 'album-detail', resourceId: '42', query: { hash: OTHER_HASH } },
  ]) {
    f.changeRoute(route);
    assert.equal(f.batches.at(-1).handle.active, false);
    f.commands.get('share-entry')({ partId: part.id });
    await flushShareCommands();
    assert.equal(f.dialogs.length, 0);
    f.changeRoute({ name: 'song-comments', resourceId: '42', query: { hash: OTHER_HASH } });
    assert.equal(f.batches.at(-1).handle.active, true);
  }
  f.revokeNavigation();
  assert.equal(f.batches.at(-1).handle.active, false);
});

function sideSharePart(id = 'side-share') {
  return {
    ...sharePart('', id),
    owner: 'apple-music-style',
    surface: 'playback',
    ancestorKey: 'playbackLyricTools',
    visuals: { glyph: 'share', text: '' },
  };
}

test('side share uses the current song independently of the active comments route', async (t) => {
  const part = sideSharePart();
  const f = activateHost(t, {
    existingParts: [part],
    route: { name: 'song-comments', resourceId: '42', query: { hash: OTHER_HASH } },
  });
  await flushShareCommands();
  assert.equal(f.batches.length, 1, 'takes over a pre-existing side action');
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.states.at(-1).share.hash, HASH);
  f.changeTrack(OTHER_SONG);
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1, 'reuses the active dialog');
  assert.equal(f.states.at(-1).share.hash, OTHER_HASH);
});

test('side share only takes over the skin share button on playback lyric tools', async (t) => {
  const f = activateHost(t);
  await flushShareCommands();
  for (const [id, overrides] of [
    ['host-action', { owner: '@host' }],
    ['other-plugin', { owner: 'other-plugin' }],
    ['wrong-surface', { surface: 'mini' }],
    ['wrong-parent', { ancestorKey: 'other-tools' }],
    ['comments-action', { visuals: { glyph: 'message-circle', text: '' } }],
  ]) {
    const part = { ...sideSharePart(id), ...overrides };
    f.emitPart(part);
    f.commands.get('share-entry')({ partId: part.id });
  }
  await flushShareCommands();
  assert.equal(f.batches.length, 0);
  assert.equal(f.dialogs.length, 0);
});

test('side share restores on invalid songs and takes over on same-source metadata completion', async (t) => {
  const f = activateHost(t);
  const part = sideSharePart();
  f.emitPart(part);
  assert.equal(f.batches.length, 1);
  f.changeTrack({ ...CURRENT_SONG, hash: '' });
  assert.equal(f.batches[0].handle.active, false);
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 0);
  f.changeTrack(CURRENT_SONG);
  assert.equal(f.batches.length, 2);
  assert.equal(f.batches.at(-1).handle.active, true);
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.states.at(-1).share.hash, HASH);
});

test('side share refuses disabled, invalid and uncommitted targets and restores on glyph change', async (t) => {
  const f = activateHost(t);
  const part = sideSharePart();
  f.emitPart(part);
  const batch = f.batches[0].handle;
  for (const state of ['disabled', 'invalid', 'loading']) {
    part.state.enabled = state !== 'disabled';
    part.valid = state !== 'invalid';
    batch.state = state === 'loading' ? 'loading' : 'active';
    f.commands.get('share-entry')({ partId: part.id });
    await flushShareCommands();
    assert.equal(f.dialogs.length, 0);
  }
  part.valid = true;
  part.visuals.glyph = 'message-circle';
  f.emitPart(part, 'changed', 'visuals');
  assert.equal(batch.active, false);
  part.visuals.glyph = 'share';
  f.emitPart(part, 'changed', 'visuals');
  assert.equal(f.batches.length, 2);
  part.valid = false;
  f.emitPart(part, 'removed');
  assert.equal(f.batches.at(-1).handle.active, false);
  const next = sideSharePart('side-share-recreated');
  f.emitPart(next);
  assert.equal(f.batches.length, 3);
  f.dispose();
  assert.ok(f.batches.every(({ handle }) => !handle.active));
  assert.equal(f.ctx.player.currentTrackChanged.listenerCount, 0);
});

test('current-track and filtered part notifications do not respond to unrelated volume or geometry', (t) => {
  const f = activateHost(t);
  const part = sideSharePart();
  f.emitPart(part);
  const batch = f.batches[0].handle;
  f.ctx.player.volumeChanged.emit();
  f.emitPart(part, 'changed', 'geometry');
  assert.equal(f.batches.length, 1);
  assert.equal(batch.active, true);
  assert.equal(f.ctx.player.currentTrackChanged.listenerCount, 1);
  f.dispose();
  assert.equal(f.ctx.player.currentTrackChanged.listenerCount, 0);
});

test('detail filtering + replacement uses route song rather than current playback', async (t) => {
  const f = activateHost(t, {
    route: {
      name: 'song-detail',
      resourceId: '42',
      query: {
        type: 'music',
        hash: OTHER_HASH,
        title: '详情歌曲',
        artist: '详情歌手',
        mixSongId: '42',
      },
    },
  });
  const unrelated = sharePart('other-action', 'unrelated');
  unrelated.ancestorKey = 'songPageHeader';
  unrelated.visuals.glyph = 'heart';
  f.emitPart(unrelated);
  assert.equal(f.batches.length, 0, 'glyph filter protects other buttons');

  const part = sharePart('detail-share');
  f.emitPart(part);
  await flushShareCommands();
  assert.equal(f.batches.length, 1);
  const batch = f.batches[0];
  assert.equal(batch.entries.length, 2);
  assert.ok(batch.entries.every((entry) => entry.selector.id === part.id));
  const definitions = batch.entries.map((entry) => entry.definition);
  assert.ok(definitions.some((d) => d.operation === 'hide'));
  assert.ok(
    definitions.some(
      (d) =>
        d.operation === 'insert' &&
        d.position === 'before' &&
        d.component === 'qml/ShareAction.qml',
    ),
  );

  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.states.at(-1).share.hash, OTHER_HASH);
  assert.equal(f.states.at(-1).share.title, '详情歌曲');
  assert.equal(f.states.at(-1).share.albumAudioId, '42');
});

test('detail replacement checks disabled + valid + active + song + route + membership', async (t) => {
  const f = activateHost(t, {
    route: {
      name: 'song-detail',
      resourceId: '42',
      query: { type: 'music', hash: OTHER_HASH },
    },
  });
  await flushShareCommands();
  const part = sharePart('detail-share');
  f.emitPart(part);
  assert.equal(f.batches.length, 1);

  part.state.enabled = false;
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 0, 'disabled target');
  part.state.enabled = true;

  part.valid = false;
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 0, 'invalid target');
  part.valid = true;

  f.commands.get('share-entry')({ partId: 'not-a-share-part' });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 0, 'unknown target');

  f.batches[0].handle.state = 'loading';
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 0, 'replacement not committed');
  f.batches[0].handle.state = 'active';

  f.changeRoute({ name: 'song-detail', resourceId: '42', query: { type: 'music' } });
  assert.equal(f.batches[0].handle.active, false);
  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 0, 'song without valid hash');
});

test('invalid or unrelated detail routes restore native sharing; no playback fallback', async (t) => {
  const f = activateHost(t, {
    route: {
      name: 'song-detail',
      resourceId: '42',
      query: { type: 'music', hash: OTHER_HASH },
    },
  });
  const part = sharePart('detail-share');
  f.emitPart(part);
  await flushShareCommands();
  assert.equal(f.batches.length, 1);
  for (const route of [
    { name: 'song-detail', resourceId: '99', query: { type: 'music' } },
    { name: 'album-detail', resourceId: '99', query: { hash: HASH } },
  ]) {
    f.changeRoute(route);
    f.commands.get('share-entry')({ partId: part.id });
    await flushShareCommands();
    assert.equal(f.batches[0].handle.active, false);
    assert.equal(f.dialogs.length, 0);
  }
});

test('unrelated song, route, part and settings notifications do not repeat takeover', async (t) => {
  const initialRoute = {
    name: 'song-detail',
    resourceId: '42',
    query: { type: 'music', hash: OTHER_HASH, title: '详情歌曲' },
  };
  const f = activateHost(t, { route: initialRoute });
  await flushShareCommands();
  const part = sharePart('detail-share');
  f.emitPart(part);
  assert.equal(f.batches.length, 1);
  const originalBatch = f.batches[0].handle;

  f.emitPart(part, 'changed');
  f.emitPart(part, 'event');
  f.changeRoute({
    ...initialRoute,
    query: { ...initialRoute.query, title: '只改标题', artist: '不影响' },
  });
  f.commands.get('set-share-username')({ enabled: false });
  await flushShareCommands();
  assert.equal(f.batches.length, 1);
  assert.equal(originalBatch.active, true);

  f.changeRoute({ ...initialRoute, query: { ...initialRoute.query, hash: HASH } });
  assert.equal(f.batches.length, 1, 'existing replacement stays');
  assert.equal(originalBatch.active, true);
});

test('revoking navigation restores detail sharing; cached song not reused', async (t) => {
  const f = activateHost(t, {
    route: {
      name: 'song-detail',
      resourceId: '42',
      query: { type: 'music', hash: OTHER_HASH },
    },
  });
  const part = sharePart('detail-share');
  f.emitPart(part);
  await flushShareCommands();
  assert.equal(f.batches.length, 1);
  f.revokeNavigation();
  assert.equal(f.batches[0].handle.active, false);
  f.changeRoute({ name: 'song-detail', resourceId: '99', query: { type: 'music', hash: HASH } });
  const next = sharePart('detail-share', 'new-detail');
  f.emitPart(next);
  f.commands.get('share-entry')({ partId: next.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 0, 'navigation lease revoked');

  clickPlayerShare(f);
  await flushShareCommands();
  assert.equal(f.states.at(-1).share.hash, HASH);
});

test('removed + recreated controls and disposal restore everything', async (t) => {
  const f = activateHost(t);
  await flushShareCommands();
  emitPlayerbarReplacement(f, sharePart('playerbar-action-share', 'old-instance'));

  const detail = sharePart('detail-share', 'detail-instance');
  f.changeRoute({
    name: 'song-detail',
    resourceId: '42',
    query: { type: 'music', hash: OTHER_HASH },
  });
  f.emitPart(detail);
  assert.equal(f.batches.length, 1);
  detail.valid = false;
  f.emitPart(detail, 'removed');
  assert.equal(f.batches[0].handle.active, false);

  f.dispose();
  assert.ok(f.batches.every((batch) => !batch.handle.active));
  assert.ok(f.models.every((model) => !model.handle.active));
  assert.ok(f.observers.every((observer) => !observer.handle.active));
  assert.ok(f.contributions.every((contribution) => !contribution.handle.active));
  f.emitPart(sharePart('playerbar-action-share', 'after-dispose'));
  assert.equal(f.batches.length, 1);
});

test('activate registers native-entry commands without opening a dialog', (t) => {
  const f = activateHost(t);
  assert.deepEqual([...f.commands.keys()].sort(), [
    'copy-link',
    'copy-resource-link',
    'export-failed',
    'export-image',
    'select-resource-style',
    'select-share-link-style',
    'select-template',
    'set-share-username',
    'share-current-card',
    'share-entry',
    'short-link',
  ]);
  assert.deepEqual(f.states, []);
  assert.deepEqual(f.dialogs, []);
  assert.deepEqual(f.metadataCalls, []);
  assert.deepEqual(f.requests, []);
});

test('invalid native contexts stay untouched while the explicit current-song command warns', async (t) => {
  const f = activateHost(t);
  for (const track of [undefined, { title: '本地音乐' }, { hash: 'invalid' }]) {
    f.changeTrack(track);
    assert.equal(f.commands.get('share-current-card')(), null);
    clickPlayerShare(f);
    selectSong(f, track);
  }
  await flushShareCommands();
  assert.equal(f.batches.length, 0);
  assert.equal(f.notices.length, 3);
  for (const notice of f.notices)
    assert.deepEqual(notice, { level: 'warning', message: '当前没有正在播放的歌曲' });
  assert.deepEqual(f.dialogs, []);
  assert.deepEqual(f.states, []);
  assert.deepEqual(f.metadataCalls, []);
  assert.deepEqual(f.queueCalls, []);
});

test('playerbar opens the current song and publishes share text without unnecessary lookups', async (t) => {
  const f = activateHost(t);
  clickPlayerShare(f);
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  assert.deepEqual(f.dialogs[0].options, {
    component: 'qml/ShareDialog.qml',
    width: 900,
    title: '分享歌曲卡片',
    modal: true,
    closeOnMask: true,
    loading: true,
    loadingText: '正在加载分享卡片…',
    loadingComponent: 'qml/ShareLoading.qml',
  });
  assert.ok(f.states.length >= 2, 'shell first + enriched final');
  const state = f.states.at(-1);
  assert.equal(state.templateId, 'aurora');
  assert.equal(state.templates.length, 12);
  assert.equal(state.card.name, '晴天');
  assert.equal(state.card.artist, '周杰伦');
  assert.equal(state.card.coverUrl, 'https://example.com/current.jpg');
  assert.equal(state.card.duration, 269);
  assert.equal(
    state.card.qrUrl,
    `https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=${HASH}&album_audio_id=12345`,
  );
  assert.deepEqual(state.share, {
    hash: HASH,
    albumAudioId: '12345',
    title: '晴天',
    url: `https://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=${HASH}`,
    text: `EchoMusic 给你分享了歌曲「晴天」，快去看看吧\nhttps://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=${HASH}`,
  });
  assert.deepEqual(f.queueCalls, []);
  assert.deepEqual(
    f.metadataCalls.filter((c) => c.name === 'songMetadata'),
    [],
  );
  assert.deepEqual(f.notices, []);
});

test('the QR url carries album_audio_id taken from the host catalog identity', async (t) => {
  const f = activateHost(t, {
    track: {
      hash: HASH,
      id: '978806',
      title: '晴天',
      artist: '周杰伦',
      coverUrl: 'https://example.com/current.jpg',
      duration: 269,
    },
  });
  clickPlayerShare(f);
  await flushShareCommands();
  assert.equal(
    f.states.at(-1).card.qrUrl,
    `https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=${HASH}&album_audio_id=978806`,
  );
  assert.equal(f.states.at(-1).share.albumAudioId, '978806');
});

test('metadata enrichment uses the numeric album-audio id and is skipped without one', async (t) => {
  const withoutId = activateHost(t, { track: { hash: HASH, title: '缺封面', artist: '歌手' } });
  clickPlayerShare(withoutId);
  await flushShareCommands();
  assert.deepEqual(
    withoutId.metadataCalls.filter((c) => c.name === 'songMetadata'),
    [],
    'songMetadata rejects hash arguments',
  );

  const withId = activateHost(t, {
    track: { hash: HASH, id: '978806', title: '晴天', artist: '周杰伦' },
    metadata: () =>
      operation([
        {
          album_audio_id: 978806,
          songname: '接口歌名',
          imgurl: 'https://example.com/m.jpg',
          duration: 269,
        },
      ]),
  });
  clickPlayerShare(withId);
  await flushShareCommands();
  assert.deepEqual(
    withId.metadataCalls.filter((c) => c.name === 'songMetadata'),
    [{ name: 'songMetadata', args: { ids: ['978806'] } }],
  );
  assert.equal(withId.states.at(-1).card.coverUrl, 'https://example.com/m.jpg');
});

test('song menu merges preferred, current, active queue and matching metadata before publishing', async (t) => {
  const f = activateHost(t, {
    track: { hash: HASH, title: '当前歌名', artist: '当前歌手' },
    snapshots: [
      { key: 'inactive', active: false, count: 1 },
      { key: 'active', active: true, count: 2 },
    ],
    queues: {
      inactive: [{ ...CURRENT_SONG, album: '不能采用的非活跃队列' }],
      active: [
        { hash: OTHER_HASH, album: '无关歌曲' },
        {
          hash: HASH.toUpperCase(),
          title: '队列歌名',
          artist: '队列歌手',
          album: '队列专辑',
          albumAudioId: '77',
        },
      ],
    },
    metadata: () =>
      operation([
        {
          hash: OTHER_HASH,
          title: '不能采用的元信息',
          duration: 999,
          coverUrl: 'https://example.com/wrong.jpg',
        },
        {
          album_audio_id: 77,
          title: '接口歌名',
          artist: '接口歌手',
          album: '接口专辑',
          cover: '//c1.kgimg.com/{size}/metadata.jpg',
          durationMs: 200000,
        },
      ]),
  });
  const track = { hash: ` ${HASH.toUpperCase()} `, title: '菜单歌名', albumAudioId: '00042' };
  selectSong(f, track);
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  assert.ok(f.states.length >= 2, 'shell first + enriched final');
  assert.deepEqual(f.queueCalls, [{ key: 'active', offset: 0, count: 500 }]);
  assert.deepEqual(
    f.metadataCalls.filter((c) => c.name === 'songMetadata'),
    [{ name: 'songMetadata', args: { ids: ['77'] } }],
  );
  const { dateText, ...card } = f.states.at(-1).card;
  assert.match(dateText, /^\d{4}年\d{1,2}月\d{1,2}日$/);
  assert.deepEqual(card, {
    name: '菜单歌名',
    artist: '当前歌手',
    album: '队列专辑',
    coverUrl: 'https://imge.kugou.com/400/metadata.jpg',
    duration: 200,
    progress: 0.42,
    playedText: '01:24',
    remainText: '-01:56',
    qrUrl: `https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=${HASH}&album_audio_id=42`,
  });
  assert.deepEqual(f.states.at(-1).share, {
    hash: HASH,
    albumAudioId: '42',
    title: '菜单歌名',
    url: `https://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=${HASH}`,
    text: `EchoMusic 给你分享了歌曲「菜单歌名」，快去看看吧\nhttps://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=${HASH}`,
  });
});

test('song menu switches an open dialog to the selected hash instead of the current song', async (t) => {
  const f = activateHost(t, {
    snapshots: [{ key: 'active', active: true, count: 1 }],
    queues: {
      active: [{ ...CURRENT_SONG, hash: OTHER_HASH, artist: '另一位歌手', duration: 180 }],
    },
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(f.states.at(-1).share.hash, HASH);
  const statesBefore = f.states.length;
  selectSong(f, { hash: OTHER_HASH, title: '菜单另选' });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  assert.ok(f.states.length > statesBefore);
  const state = f.states.at(-1);
  assert.equal(state.share.hash, OTHER_HASH);
  assert.equal(state.share.title, '菜单另选');
  assert.equal(state.card.name, '菜单另选');
  assert.equal(state.card.artist, '另一位歌手');
  assert.equal(state.card.duration, 180);
  assert.deepEqual(
    f.metadataCalls.filter((c) => c.name === 'songMetadata'),
    [],
  );
});

test('repeated entrypoint clicks do not duplicate metadata work or an opening dialog', async (t) => {
  const metadata = pendingOperation();
  const dialog = pendingOperation();
  const f = activateHost(t, {
    track: { hash: HASH, title: '晴天', albumAudioId: '77' },
    metadata: () => metadata.op,
    dialogOperation: dialog.op,
  });
  f.commands.get('share-current-card')();
  f.commands.get('share-current-card')();
  clickPlayerShare(f);
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  assert.equal(f.metadataCalls.filter((c) => c.name === 'songMetadata').length, 1);
  assert.equal(f.dialogs.length, 1, 'shell dialog opens before metadata');
  // 元数据未回来时只有 shell 那一次发布，且 shell 只带队列字段（封面还是空串）
  assert.equal(f.states.length, 1, 'only the shell publish exists while metadata is pending');
  assert.equal(f.states[0].card.coverUrl, '', 'shell card carries the queue track fields only');

  metadata.resolve([CURRENT_SONG]);
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  // shell 发布 + 异步恢复「分享用户名」的回填发布 + 元数据补全发布 = 3 次
  assert.equal(f.states.length, 3, 'metadata enrichment adds exactly the final publish');
  assert.equal(
    f.states.at(-1).card.coverUrl,
    'https://example.com/current.jpg',
    'the final state carries the metadata cover',
  );
  f.commands.get('share-current-card')();
  clickPlayerShare(f);
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.metadataCalls.filter((c) => c.name === 'songMetadata').length, 1);
  assert.equal(f.states.length, 3, 'repeated entry clicks must not publish again');
  dialog.resolve(f.dialogs[0].handle);
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  assert.deepEqual(f.notices, []);
});

test('select-template remembers valid choices when the dialog closes and reopens', async (t) => {
  const f = activateHost(t);
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(f.states.at(-1).templateId, 'aurora');
  const select = f.commands.get('select-template');
  assert.equal(select({ id: 'tape' }), 'tape');
  assert.equal(select({ id: 'missing' }), 'tape');
  assert.equal(select(), 'tape');
  f.dialogs[0].handle.close();
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(f.dialogs.length, 2);
  assert.equal(f.states.at(-1).templateId, 'tape');
  assert.equal(f.states.at(-1).share.hash, HASH);
});

test('copy-link writes the published share text rather than just its URL', async (t) => {
  const f = activateHost(t);
  const copy = f.commands.get('copy-link');
  assert.deepEqual(await copy(), { ok: false });
  assert.deepEqual(f.textWrites, []);
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.deepEqual(await copy(), { ok: true });
  assert.deepEqual(f.textWrites, [
    `EchoMusic 给你分享了歌曲「晴天」，快去看看吧\nhttps://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=${HASH}`,
  ]);
  assert.equal(f.textWrites[0], f.states.at(-1).share.text);
  assert.notEqual(f.textWrites[0], f.states.at(-1).share.url);
  assert.deepEqual(f.notices.at(-1), { level: 'success', message: '分享链接已复制' });
});

test('select-share-link-style switches published format; copy-link uses it and accepts a one-shot style', async (t) => {
  const f = activateHost(t);
  const copy = f.commands.get('copy-link');
  const select = f.commands.get('select-share-link-style');
  f.commands.get('share-current-card')();
  await flushShareCommands();

  // 首次安装：无保存记录，默认 EchoMusicNext；EchoMusicNext / EchoMusic 网页链接 + 酷狗概念版短链
  assert.equal(f.states.at(-1).linkStyle, 'echomusicnext-web');
  assert.deepEqual(
    f.states.at(-1).linkStyles.map((style) => style.id),
    ['echomusicnext-web', 'echomusic-web', 'kugou-standard', 'kugou-concept'],
  );

  // 切换 EchoMusic 分享链接：发布 share.url / share.text 变为宿主可识别的 EchoMusic 网页链接
  const echoUrl =
    `https://hoowhoami.github.io/EchoMusic/share/?target=` +
    encodeURIComponent(`echomusic://song/${HASH}?albumAudioId=12345`);
  assert.equal(select({ id: 'echomusic-web' }), 'echomusic-web');
  assert.equal(f.states.at(-1).linkStyle, 'echomusic-web');
  assert.equal(f.states.at(-1).share.url, echoUrl);
  assert.ok(f.states.at(-1).share.text.endsWith(echoUrl));
  assert.deepEqual(await copy(), { ok: true });
  assert.equal(f.textWrites.at(-1), f.states.at(-1).share.text);
  // 卡片二维码不受链接格式影响
  assert.ok(f.states.at(-1).card.qrUrl.startsWith('https://h5.kugou.com/'));
  // 写入宿主私有存储
  assert.deepEqual(f.ioWrites.at(-1), { key: 'share-link-style', value: 'echomusic-web' });

  // 未知 id / 已移除的应用链接格式不改变；copy-link 可一次性覆盖
  assert.equal(select({ id: 'missing' }), 'echomusic-web');
  assert.equal(select({ id: 'echomusic-app' }), 'echomusic-web');
  assert.equal(f.states.at(-1).linkStyle, 'echomusic-web');
  assert.deepEqual(await copy({ style: 'echomusicnext-web' }), { ok: true });
  assert.ok(
    f.textWrites
      .at(-1)
      .endsWith(`https://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=${HASH}`),
  );
  // 一次性覆盖：本次发布 share 按覆盖格式重算，但不改当前选中、不写入持久化
  assert.ok(
    String(f.states.at(-1).share.url).endsWith(
      `https://hoowhoami.github.io/EchoMusicNext/share/?type=song&id=${HASH}`,
    ),
  );
  assert.equal(f.states.at(-1).linkStyle, 'echomusic-web');
  assert.equal(f.ioWrites.length, 1);

  // 弹窗重新打开沿用上次选择
  f.dialogs[0].handle.close();
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(f.states.at(-1).linkStyle, 'echomusic-web');
  assert.equal(f.states.at(-1).share.url, echoUrl);
});

test('kugou share triggers kugou metadata enrichment when share-only fields are missing, per style', async (t) => {
  // kugou-standard：album_id 缺失时补查；echomusicnext-web：不查
  const base = {
    hash: HASH,
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    coverUrl: 'https://example.com/c.jpg',
    duration: 269,
    albumAudioId: '12345',
  };
  const kugou = activateHost(t, {
    track: { ...base }, // albumId 缺
    metadata: () => operation([{ album_audio_id: 12345, album_id: '978806', artist: '周杰伦' }]),
  });
  kugou.commands.get('select-share-link-style')({ id: 'kugou-standard' });
  selectSong(kugou, { hash: HASH, title: '晴天' });
  await flushShareCommands();
  assert.ok(
    kugou.metadataCalls.some((c) => c.name === 'songMetadata' && c.args.ids[0] === '12345'),
  );

  const plain = activateHost(t, { track: { ...base } }); // albumId 缺
  plain.commands.get('select-share-link-style')({ id: 'echomusicnext-web' });
  selectSong(plain, { hash: HASH, title: '晴天' });
  await flushShareCommands();
  assert.deepEqual(
    plain.metadataCalls.filter((c) => c.name === 'songMetadata'),
    [],
  );

  // kugou-concept：album_audio_id / album_id / artist 缺也补；
  const concept = activateHost(t, {
    track: { ...base, artist: '' }, // albumId/artist 缺；albumAudioId 在
    metadata: () => operation([{ album_audio_id: 12345, album_id: '978806', artist: '周杰伦' }]),
  });
  concept.commands.get('select-share-link-style')({ id: 'kugou-concept' });
  selectSong(concept, { hash: HASH, title: '晴天' });
  await flushShareCommands();
  // 只写 `metadataCalls.length >= 1` 会把 sharerName 的 userDetail 也算进来，永远为真；
  // 这里要断的是「概念版同样触发 songMetadata 补查」。
  assert.equal(
    concept.metadataCalls.filter((c) => c.name === 'songMetadata' && c.args.ids[0] === '12345')
      .length,
    1,
    JSON.stringify(concept.metadataCalls.map((c) => c.name)),
  );
});

test('kugou-standard builds the official 20.9.0 intermediate url and text template', () => {
  const song = {
    title: '只是感觉',
    artist: '逃跑计划',
    hash: HASH,
    albumAudioId: '12345',
    albumId: '978806',
    duration: 269,
  };

  // 中间长链严格按官方模板参数顺序；filename 走 Kugou `q6.c()` 编码
  assert.equal(
    buildKugouStandardUrl(song),
    `http://m.kugou.com/weibo/?action=single&filename=%u53ea%u662f%u611f%u89c9` +
      `&hash=${HASH}&issoft=1&timelen=269000&chl=link&MicroBlog=2&album_id=978806`,
  );
  // 无专辑 id 时省略 album_id
  assert.equal(
    buildKugouStandardUrl({ ...song, albumId: '' }),
    `http://m.kugou.com/weibo/?action=single&filename=%u53ea%u662f%u611f%u89c9` +
      `&hash=${HASH}&issoft=1&timelen=269000&chl=link&MicroBlog=2`,
  );
  // 非法专辑 id / "0" 同样省略；时长缺失或非法按 0
  for (const albumId of ['abc', '0', -1, null, undefined])
    assert.ok(!buildKugouStandardUrl({ ...song, albumId }).includes('album_id='), String(albumId));
  for (const duration of [null, undefined, -5, Number.NaN, 'bad'])
    assert.ok(
      buildKugouStandardUrl({ ...song, duration }).includes('timelen=0&'),
      String(duration),
    );
  // 非法 hash 抛错
  assert.throws(() => buildKugouStandardUrl({ ...song, hash: 'bad' }));

  // chain 短链：只接受字母数字，非法码返回空串
  assert.equal(
    buildKugouChainUrl('1zcgf3eG8V2'),
    'https://m.kugou.com/share/song.html?chain=1zcgf3eG8V2',
  );
  for (const bad of ['', '  ', 'ab', 'has space', 'a/b', null, undefined, 123])
    assert.equal(buildKugouChainUrl(bad), '', String(bad));

  // 文案：官方结构（全角书名号/括号，链接前有半角空格）
  assert.equal(
    buildKugouStandardText(song, 'https://m.kugou.com/share/song.html?chain=1zcgf3eG8V2'),
    'EchoMusic分享了逃跑计划的单曲《只是感觉》，快去听听吧\nhttps://m.kugou.com/share/song.html?chain=1zcgf3eG8V2 （@酷狗音乐）',
  );
  // 未注入链接时回退**用户可点**分享长链（`m.kugou.com/share/?action=single…`, 不用 `m.kugou.com/weibo` `ifs`）
  assert.equal(
    buildKugouStandardText(song),
    `EchoMusic分享了逃跑计划的单曲《只是感觉》，快去听听吧\n${buildKugouStandardShareFallbackUrl(song)} （@酷狗音乐）`,
  );
  // 歌手缺失 / 官方「未知歌手」占位降级
  for (const artist of ['', '  ', '未知歌手', null, undefined])
    assert.equal(
      buildKugouStandardText(
        { ...song, artist },
        'https://m.kugou.com/share/song.html?chain=abc123',
      ),
      'EchoMusic分享了单曲《只是感觉》，快去听听吧\nhttps://m.kugou.com/share/song.html?chain=abc123 （@酷狗音乐）',
      String(artist),
    );

  // shareUrlForStyle / shareTextForStyle：注入 chain 时优先用短链
  const chain = 'https://m.kugou.com/share/song.html?chain=1zcgf3eG8V2';
  assert.equal(shareUrlForStyle(song, 'kugou-standard', chain), chain);
  assert.equal(
    shareTextForStyle(song, 'kugou-standard', chain),
    buildKugouStandardText(song, chain),
  );
  // 未注入时回退用户可点分享长链
  assert.equal(shareUrlForStyle(song, 'kugou-standard'), buildKugouStandardShareFallbackUrl(song));
  assert.equal(shareTextForStyle(song, 'kugou-standard'), buildKugouStandardText(song));
  assert.ok(shareTextForStyle(song, 'kugou-standard').includes('（@酷狗音乐）'));
  assert.ok(!shareUrlForStyle(song, 'kugou-standard').includes('h5.kugou.com'));

  // 概念版文案与标准版同模板，只换品牌标识
  assert.equal(
    buildKugouConceptText(song, 'https://t1.kugou.com/1zcgf3eG8V2'),
    'EchoMusic分享了逃跑计划的单曲《只是感觉》，快去听听吧\nhttps://t1.kugou.com/1zcgf3eG8V2 （@酷狗概念版）',
  );
  for (const artist of ['', '  ', '未知歌手', null, undefined])
    assert.equal(
      buildKugouConceptText({ ...song, artist }, 'https://t1.kugou.com/abc123'),
      'EchoMusic分享了单曲《只是感觉》，快去听听吧\nhttps://t1.kugou.com/abc123 （@酷狗概念版）',
      String(artist),
    );
  const t1 = 'https://t1.kugou.com/1zcgf3eG8V2';
  assert.equal(shareUrlForStyle(song, 'kugou-concept', t1), t1);
  assert.equal(shareTextForStyle(song, 'kugou-concept', t1), buildKugouConceptText(song, t1));
  // 未注入短链时回退 h5 落地页长链
  assert.equal(shareUrlForStyle(song, 'kugou-concept'), buildKugouQrUrl(song));
  assert.equal(shareTextForStyle(song, 'kugou-concept'), buildKugouConceptText(song));
  assert.ok(shareTextForStyle(song, 'kugou-concept').includes('（@酷狗概念版）'));
});

test('kugou-standard filename uses Qt-compatible Kugou q6.c Unicode encoding', () => {
  const filename = (title) =>
    /[?&]filename=([^&]*)/.exec(buildKugouStandardUrl({ title, hash: HASH, duration: 0 }))?.[1] ||
    '';
  const cases = [
    ['未填词', '%u672a%u586b%u8bcd'],
    ['邓福如 AFÜ', '%u9093%u798f%u5982%20AFÜ'],
    ['AFÜ', 'AFÜ'],
    ['abcABC123', 'abcABC123'],
    ['a b', 'a%20b'],
    ['! %-_+', '%21%20%25%2d%5f%2b'],
    ['。，！？', '%u3002%uff0c%uff01%uff1f'],
    ['ǅǄǆ', '%u1c5Ǆǆ'],
    ['ßİ', 'ßİ'],
    ['١٢٣', '١٢٣'],
    ['１２３', '１２３'],
    ['🙂', '%ud83d%ude42'],
    ['éÜ中', 'éÜ%u4e2d'],
  ];
  for (const [title, expected] of cases) assert.equal(filename(title), expected, title);

  const source = readFileSync(
    new URL('../plugins/music-share-plus/src/cardData.ts', import.meta.url),
    'utf8',
  );
  assert.ok(!source.includes('\\p{'), 'Qt QML JS does not support Unicode regex property escapes');
});

test('kugou-standard preserves official m.kugou chain links', () => {
  const song = { title: '迷迭香', artist: '周杰伦', hash: HASH, duration: 200 };
  const mKugou = 'https://m.kugou.com/share/song.html?chain=1GF8360G8V2';
  assert.equal(shareUrlForStyle(song, 'kugou-standard', mKugou), mKugou);
});

test('kugou-standard outputs working m.kugou share pages', () => {
  const song = { title: '迷迭香', artist: '周杰伦', hash: HASH, duration: 200 };
  const mKugou = 'https://m.kugou.com/share/song.html?chain=1GC2Ff5G8V2';
  assert.equal(shareUrlForStyle(song, 'kugou-standard', mKugou), mKugou);
  assert.equal(
    shareTextForStyle(song, 'kugou-standard', mKugou),
    buildKugouStandardText(song, mKugou),
  );
  assert.ok(buildKugouStandardText(song, mKugou).includes(mKugou));
});

test('kugou-standard signature matches the APK algorithm (sorted k=v, no separator, salt-wrapped md5)', () => {
  // APK：ParamGenerator.t0 -> x0：按 key 升序，k=v 直接相连，无 & 分隔
  assert.equal(buildKugouSignString({ b: 2, a: 1, c: 'x' }), 'a=1b=2c=x');
  assert.equal(buildKugouSignString({}), '');
  // 空 key 被跳过（APK 的 TextUtils.isEmpty 判断）
  assert.equal(buildKugouSignString({ '': 'ignored', a: '1' }), 'a=1');

  // 签名 = md5(salt + 排序串 + salt)
  const params = { appid: '3116', mid: 'abc' };
  const expected = createHash('md5')
    .update(KUGOU_SIGNATURE_SALT + 'appid=3116mid=abc' + KUGOU_SIGNATURE_SALT)
    .digest('hex');
  assert.equal(buildKugouSignature(params), expected);
  assert.equal(KUGOU_SIGNATURE_SALT, 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA');

  // 设备标识：mid 32 位、dfid 20 位十六进制，uuid 固定 "-"
  const identity = makeKugouIdentity(() => 0.5);
  assert.match(identity.mid, /^[0-9a-f]{32}$/);
  assert.match(identity.dfid, /^[0-9a-f]{20}$/);
  assert.equal(identity.uuid, '-');
});

test('kugou-standard chain request carries the full official parameter set', () => {
  const song = {
    title: '只是感觉',
    artist: '逃跑计划',
    hash: HASH,
    albumId: '978806',
    duration: 269,
  };
  const identity = { mid: 'a'.repeat(32), dfid: 'b'.repeat(20), uuid: '-' };
  const request = buildKugouChainRequest(song, identity, 1700000000);

  assert.ok(request.url.startsWith(KUGOU_SHARE_SONG_API + '?'));
  const query = new URL(request.url).searchParams;
  // 官方必需参数
  assert.equal(query.get('cmid'), '5');
  assert.equal(query.get('bussiness'), 'song');
  assert.equal(query.get('is_short'), '1');
  assert.equal(query.get('pid'), 'android');
  assert.equal(query.get('area_code'), '1');
  assert.equal(query.get('appid'), '3116');
  assert.equal(query.get('clientver'), '11440');
  assert.equal(query.get('clienttime'), '1700000000');
  assert.equal(query.get('hash'), HASH);
  assert.equal(query.get('mid'), identity.mid);
  assert.equal(query.get('dfid'), identity.dfid);
  assert.equal(query.get('uuid'), '-');
  // md5 = md5("kgclientshare"+hash)
  assert.equal(
    query.get('md5'),
    createHash('md5')
      .update('kgclientshare' + HASH)
      .digest('hex'),
  );
  // url 参数出网时被编码；searchParams 解码一次后等于官方模板长链
  assert.equal(query.get('url'), buildKugouStandardUrl(song));
  // 原始 query 中确实是百分号编码过的
  assert.ok(
    request.url.includes('url=' + encodeURIComponent(buildKugouStandardUrl(song))),
    'url must be percent-encoded on the wire',
  );
  // 签名可复算：用解码后的 url 原文参与签名
  const signParams = {
    cmid: 5,
    md5: query.get('md5'),
    bussiness: 'song',
    is_short: 1,
    url: buildKugouStandardUrl(song),
    hash: HASH,
    pid: 'android',
    area_code: '1',
    appid: '3116',
    clienttime: '1700000000',
    mid: identity.mid,
    uuid: '-',
    dfid: identity.dfid,
    clientver: '11440',
  };
  assert.equal(query.get('signature'), buildKugouSignature(signParams));

  // 请求头带设备标识（APK 的 WeiXinLinkFetcher$b.getHttpHeaders）
  assert.equal(request.headers.mid, identity.mid);
  assert.equal(request.headers.dfid, identity.dfid);
  assert.equal(request.headers.uuid, '-');
  assert.equal(request.headers.clienttime, '1700000000');

  // 空 mid/dfid 直接拒绝（服务端返回 "error mid"）
  assert.throws(() => buildKugouChainRequest(song, { mid: '', dfid: 'x', uuid: '-' }));
  assert.throws(() => buildKugouChainRequest(song, { mid: 'x', dfid: '', uuid: '-' }));
  // 非法 hash 抛错
  assert.throws(() => buildKugouChainRequest({ ...song, hash: 'bad' }, identity, 1700000000));
});

test('parseKugouChainResponse accepts the official envelope and rejects failures', () => {
  // 官方成功响应（实测）
  assert.equal(
    parseKugouChainResponse({
      status: 1,
      err_code: 0,
      data: {
        id: '1Acn38bG8V2',
        short_path: 'https://m.kugou.com/share/song.html?chain=1Acn38bG8V2',
      },
    }),
    'https://m.kugou.com/share/song.html?chain=1Acn38bG8V2',
  );
  // 只有 id 时自己拼
  assert.equal(
    parseKugouChainResponse({ status: 1, err_code: 0, data: { id: 'abc123' } }),
    'https://m.kugou.com/share/song.html?chain=abc123',
  );
  // 概念版响应：short_path 是 t1.kugou.com 短链，优先原样返回
  assert.equal(
    parseKugouChainResponse({
      status: 1,
      err_code: 0,
      data: { id: '1An5FaeG8V2', short_path: 'https://t1.kugou.com/1An5FaeG8V2' },
    }),
    'https://t1.kugou.com/1An5FaeG8V2',
  );
  // 标准版专辑：short_path 是 t<1|3|4> 专辑专属短链（实测真实 App 20.9.0 给 t1；原样保留，不能当歌曲 chain 拼）
  for (const host of ['t1', 't3', 't4']) {
    assert.equal(
      parseKugouChainResponse({
        status: 1,
        err_code: 0,
        data: {
          id: '3TEgLecG8V2',
          short_path: `https://${host}.kugou.com/album.html?id=3TEgLecG8V2`,
        },
      }),
      `https://${host}.kugou.com/album.html?id=3TEgLecG8V2`,
    );
  }
  // 概念版专辑短链（t1.kugou.com/<chain>）同样原样保留
  assert.equal(
    parseKugouChainResponse({
      status: 1,
      err_code: 0,
      data: { id: '3TEgLecG8V2', short_path: 'https://t1.kugou.com/3TEgLecG8V2' },
    }),
    'https://t1.kugou.com/3TEgLecG8V2',
  );
  // m.kugou.com/share/album.html?chain=… 形态归一到 t1 专辑短链
  assert.equal(
    parseKugouChainResponse({
      status: 1,
      err_code: 0,
      data: {
        id: 'c_zo6WGu8BcVCT',
        short_path: 'https://m.kugou.com/share/album.html?chain=c_zo6WGu8BcVCT',
      },
    }),
    'https://t1.kugou.com/album.html?id=c_zo6WGu8BcVCT',
  );
  // 失败码 / 缺数据 / 非对象
  for (const bad of [
    { status: 0, err_code: 20010, errmsg: 'params error', data: null },
    { status: 0, err_code: 20006, errmsg: 'invalid signature', data: null },
    { status: 1, err_code: 0, data: null },
    { status: 1, err_code: 0, data: { id: 'ab' } },
    null,
    undefined,
    'x',
  ])
    assert.equal(parseKugouChainResponse(bad), '', JSON.stringify(bad));
});

test('kugou-concept includes source_id + ai_song_id when provided + caches/picks them', () => {
  const song = {
    title: '世界未末日',
    artist: '周杰伦',
    hash: HASH,
    albumAudioId: '32241293',
    albumId: '982406',
    sourceId: '589524259',
    aiSongId: '123',
    duration: 263,
  };
  const url = buildKugouQrUrl(song);
  assert.ok(url.includes('source_id=589524259'));
  assert.ok(url.includes('ai_song_id=123'));
  // pick + merge
  assert.equal(pickSourceId({ source_id: '589524259' }), '589524259');
  assert.equal(pickSourceId({ data: { sourceId: 589524259 } }), '589524259');
  assert.equal(pickAiSongId({ ai_song_id: '123' }), '123');
  // pickSourceId etc. invalid
  assert.equal(pickSourceId({ source_id: 'x' }), '');
  assert.equal(pickAiSongId({ ai_song_id: '-1' }), '');
});

test('kugou-concept chain request swaps only the url template and clientver', () => {
  const song = {
    title: '处暑',
    artist: '音阙诗听、王梓钰',
    hash: HASH,
    albumId: '36895840',
    albumAudioId: '12345678',
    duration: 231,
  };
  const identity = { mid: 'a'.repeat(32), dfid: 'b'.repeat(20), uuid: '-' };
  const concept = buildKugouChainRequest(song, identity, 1700000000, 'concept');
  const standard = buildKugouChainRequest(song, identity, 1700000000);

  const cq = new URL(concept.url).searchParams;
  const sq = new URL(standard.url).searchParams;

  // url 参数 = 概念版 h5 落地页（hash + album_id + album_audio_id），且出网时百分号编码
  assert.equal(cq.get('url'), buildKugouQrUrl(song));
  assert.ok(cq.get('url').includes('h5.kugou.com/v2/v-5a15aeb1/index.html?hash=' + HASH));
  assert.ok(cq.get('url').includes('album_id=36895840'));
  assert.ok(cq.get('url').includes('album_audio_id=12345678'));
  assert.ok(concept.url.includes('url=' + encodeURIComponent(buildKugouQrUrl(song))));

  // clientver 用概念版 5.3.21 的 versionCode
  assert.equal(cq.get('clientver'), '11621');
  assert.equal(sq.get('clientver'), '11440');

  // 其余参数与标准版完全一致
  for (const key of [
    'cmid',
    'bussiness',
    'is_short',
    'hash',
    'pid',
    'area_code',
    'appid',
    'mid',
    'dfid',
    'uuid',
    'md5',
  ])
    assert.equal(cq.get(key), sq.get(key), key);
  assert.equal(cq.get('appid'), '3116');

  // 概念版把 chl 放进签名参数（标准版不放）
  assert.equal(cq.get('chl'), 'link');
  assert.equal(sq.get('chl'), null);

  // 签名可复算：url 用原文参与签名
  const signParams = {
    cmid: 5,
    md5: cq.get('md5'),
    bussiness: 'song',
    is_short: 1,
    url: buildKugouQrUrl(song),
    hash: HASH,
    pid: 'android',
    area_code: '1',
    appid: '3116',
    chl: 'link',
    clienttime: '1700000000',
    mid: identity.mid,
    uuid: '-',
    dfid: identity.dfid,
    clientver: '11621',
  };
  assert.equal(cq.get('signature'), buildKugouSignature(signParams));

  // UA 反映概念版版本号
  assert.ok(concept.headers['User-Agent'].includes('-11621-'));
});

test('kugou-standard issues a chain link and copies the official text', async (t) => {
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        data: {
          status: 1,
          err_code: 0,
          data: {
            id: '1Acn38bG8V2',
            short_path: 'https://m.kugou.com/share/song.html?chain=1Acn38bG8V2',
          },
        },
      }),
  });
  const copy = f.commands.get('copy-link');
  const select = f.commands.get('select-share-link-style');
  f.commands.get('share-current-card')();
  await flushShareCommands();

  assert.equal(select({ id: 'kugou-standard' }), 'kugou-standard');
  assert.equal(f.states.at(-1).linkStyle, 'kugou-standard');
  assert.deepEqual(f.ioWrites.at(-1), { key: 'share-link-style', value: 'kugou-standard' });

  // 切到标准版后预签发 chain
  await flushShareCommands();
  assert.equal(f.requests.length, 1);
  assert.ok(f.requests[0].url.startsWith(KUGOU_SHARE_SONG_API));
  assert.equal(f.requests[0].method, 'GET');
  assert.equal(f.states.at(-1).share.url, 'https://m.kugou.com/share/song.html?chain=1Acn38bG8V2');

  // 复制：官方文案 + chain 短链
  assert.deepEqual(await copy(), { ok: true });
  const text = f.textWrites.at(-1);
  assert.equal(
    text,
    'EchoMusic分享了周杰伦的单曲《晴天》，快去听听吧\nhttps://m.kugou.com/share/song.html?chain=1Acn38bG8V2 （@酷狗音乐）',
  );
  assert.equal(f.states.at(-1).share.text, text);
  // 同曲复用缓存，不再请求
  assert.equal(f.requests.length, 1);
  // 卡片二维码仍是酷狗官方卡片页，不受链接格式影响
  assert.ok(f.states.at(-1).card.qrUrl.startsWith('https://h5.kugou.com/'));

  // copy-link 一次性覆盖为概念版仍然正常
  assert.deepEqual(await copy({ style: 'kugou-concept' }), { ok: true });
  assert.equal(f.states.at(-1).linkStyle, 'kugou-standard');
});

test('kugou-standard falls back to the template url when chain issuance fails', async (t) => {
  const f = activateHost(t, {
    request: () =>
      operation({ status: 200, data: { status: 0, err_code: 20010, errmsg: 'params error' } }),
  });
  const copy = f.commands.get('copy-link');
  f.commands.get('share-current-card')();
  await flushShareCommands();

  assert.deepEqual(await copy({ style: 'kugou-standard' }), { ok: true });
  assert.equal(
    f.textWrites.at(-1),
    `EchoMusic分享了周杰伦的单曲《晴天》，快去听听吧\n${buildKugouStandardShareFallbackUrl(CURRENT_SONG)} （@酷狗音乐）`,
  );
});

test('kugou-standard signs chains with the stored device identity and never mints a new one', async (t) => {
  const stored = { mid: 'c'.repeat(32), dfid: 'd'.repeat(20), uuid: '-' };
  const f = activateHost(t, {
    ioValues: { 'kugou-share-identity': stored },
    request: () =>
      operation({ status: 200, data: { status: 1, err_code: 0, data: { id: 'zzz111' } } }),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-standard' });

  const sent = new URL(f.requests[0].url).searchParams;
  assert.equal(sent.get('mid'), stored.mid);
  assert.equal(sent.get('dfid'), stored.dfid);
  // 已有记录时不应再写新身份
  assert.ok(!f.ioWrites.some((entry) => entry.key === 'kugou-share-identity'));
});

test('kugou-concept issues a t1.kugou.com short link through sharesong.php', async (t) => {
  // 概念版短链由插件自己向 sharesong.php 签发（GET + 签名），不再依赖第三方服务
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        data: {
          status: 1,
          err_code: 0,
          data: { id: '1An5FaeG8V2', short_path: 'https://t1.kugou.com/1An5FaeG8V2' },
        },
      }),
  });
  const copy = f.commands.get('copy-link');
  const select = f.commands.get('select-share-link-style');
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(select({ id: 'kugou-concept' }), 'kugou-concept');
  await flushShareCommands();

  assert.deepEqual(await copy(), { ok: true });
  // 与标准版同模板的官方文案，品牌标识换成概念版
  assert.equal(
    f.textWrites.at(-1),
    'EchoMusic分享了周杰伦的单曲《晴天》，快去听听吧\nhttps://t1.kugou.com/1An5FaeG8V2 （@酷狗概念版）',
  );
  assert.ok(!f.textWrites.at(-1).includes('给你分享了'));

  // 请求走 sharesong.php，url 参数是概念版 h5 落地页
  const request = f.requests.at(-1);
  assert.ok(request.url.startsWith(KUGOU_SHARE_SONG_API + '?'));
  assert.equal(request.method, 'GET');
  const query = new URL(request.url).searchParams;
  assert.equal(query.get('clientver'), '11621');
  assert.ok(
    query.get('url').startsWith('https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=' + HASH),
  );
  assert.equal(query.get('signature').length, 32);

  // 发布信息与复制一致（短链缓存后同步）
  assert.equal(f.states.at(-1).share.url, 'https://t1.kugou.com/1An5FaeG8V2');
  assert.equal(
    f.states.at(-1).share.text,
    'EchoMusic分享了周杰伦的单曲《晴天》，快去听听吧\nhttps://t1.kugou.com/1An5FaeG8V2 （@酷狗概念版）',
  );

  // 短链签发失败：回退 h5 落地页长链
  const fallback = activateHost(t); // 默认 request 返回 code:1
  fallback.commands.get('share-current-card')();
  await flushShareCommands();
  fallback.commands.get('select-share-link-style')({ id: 'kugou-concept' });
  await flushShareCommands();
  assert.deepEqual(await fallback.commands.get('copy-link')(), { ok: true });
  assert.equal(
    fallback.textWrites.at(-1),
    `EchoMusic分享了周杰伦的单曲《晴天》，快去听听吧\nhttps://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=${HASH}&album_audio_id=12345 （@酷狗概念版）`,
  );
  fallback.dispose();
});

test('short-link prefers caller-passed albumAudioId for concept signing', async (t) => {
  let captured = '';
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        data: { err_code: 0, data: { id: 'x', short_path: 'https://t1.kugou.com/abc123' } },
      }),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  await f.commands.get('short-link')({ hash: HASH, albumAudioId: '999' });
  const kugouReq = f.requests.filter((r) => String(r.url).includes('sharesong.php')).at(-1);
  assert.ok(kugouReq);
  const inner = new URL(kugouReq.url).searchParams.get('url') || '';
  assert.ok(inner.includes('album_audio_id=999'), inner);
  assert.ok(!inner.includes('album_audio_id=12345'), inner);
});

test('kugou-concept retries without album_audio_id when the server rejects it (31001)', async (t) => {
  // 宿主给的 album_audio_id 过期时，服务端返回 31001；插件应去掉它重签一次
  const requests = [];
  const f = activateHost(t, {
    request: (options) => {
      requests.push(options);
      const url = new URL(options.url).searchParams.get('url');
      if (url.includes('album_audio_id=')) {
        return operation({
          status: 200,
          data: { status: 0, err_code: 31001, errmsg: 'song not found', data: null },
        });
      }
      return operation({
        status: 200,
        data: {
          status: 1,
          err_code: 0,
          data: { short_path: 'https://t1.kugou.com/1AhashOnlyG8V2' },
        },
      });
    },
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  f.commands.get('select-share-link-style')({ id: 'kugou-concept' });
  await flushShareCommands();
  assert.deepEqual(await f.commands.get('copy-link')(), { ok: true });
  assert.equal(
    f.textWrites.at(-1),
    'EchoMusic分享了周杰伦的单曲《晴天》，快去听听吧\nhttps://t1.kugou.com/1AhashOnlyG8V2 （@酷狗概念版）',
  );
  // 第一次带 album_audio_id，第二次只剩 hash
  assert.equal(requests.length, 2);
  assert.ok(new URL(requests[0].url).searchParams.get('url').includes('album_audio_id=12345'));
  assert.equal(
    new URL(requests[1].url).searchParams.get('url'),
    `https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=${HASH}`,
  );
  // 两次签名都合法（各自可复算）
  for (const { url } of requests) {
    const q = new URL(url).searchParams;
    assert.equal(q.get('signature').length, 32);
    assert.equal(q.get('clientver'), '11621');
  }
});

test('share link style persists across restarts via host private storage', async (t) => {
  // 上次选择 EchoMusic：新 activate 从宿主私有存储恢复
  const saved = activateHost(t, { ioValues: { 'share-link-style': 'echomusic-web' } });
  await flushShareCommands();
  saved.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(saved.states.at(-1).linkStyle, 'echomusic-web');
  assert.equal(
    saved.states.at(-1).share.url,
    `https://hoowhoami.github.io/EchoMusic/share/?target=${encodeURIComponent(`echomusic://song/${HASH}?albumAudioId=12345`)}`,
  );

  // 非法 / 已移除的保存值回退首次安装默认 EchoMusicNext
  for (const value of [
    'echomusic-app',
    'echomusicnext-app',
    'missing',
    '',
    null,
    123,
    { id: 'echomusic-web' },
  ]) {
    const f = activateHost(t, { ioValues: { 'share-link-style': value } });
    await flushShareCommands();
    f.commands.get('share-current-card')();
    await flushShareCommands();
    assert.equal(f.states.at(-1).linkStyle, 'echomusicnext-web', JSON.stringify(value));
    f.dispose();
  }
});

test('short-link issues one t1 short link per hash and caches it across calls', async (t) => {
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        data: {
          status: 1,
          err_code: 0,
          // 服务端同时给 id 与 short_path；概念版用 short_path
          data: { id: '1AfirstG8V2', short_path: 'https://t1.kugou.com/1AfirstG8V2' },
        },
      }),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  const shortLink = f.commands.get('short-link');
  // 非法 hash 不发请求
  assert.deepEqual(await shortLink({ hash: 'invalid' }), { url: '' });
  assert.deepEqual(f.requests, []);
  // 当前会话的 hash 才签发（short-link 命令只在导出图时被调用）
  assert.deepEqual(await shortLink({ hash: ` ${HASH.toUpperCase()} ` }), {
    url: 'https://t1.kugou.com/1AfirstG8V2',
  });
  const issued = f.requests.length;
  assert.ok(issued >= 1);
  // 命中缓存，不再发请求
  assert.deepEqual(await shortLink({ hash: HASH }), { url: 'https://t1.kugou.com/1AfirstG8V2' });
  assert.equal(f.requests.length, issued);
  // 请求形态：GET + 设备标识头 + 5s 超时
  const { url, method, headers, timeoutMs, responseType } = f.requests.at(-1);
  assert.ok(url.startsWith(KUGOU_SHARE_SONG_API + '?'));
  assert.equal(method, 'GET');
  assert.equal(responseType, 'json');
  assert.equal(timeoutMs, 5000);
  assert.match(headers.mid, /^[0-9a-f]{32}$/);
  assert.match(headers.dfid, /^[0-9a-f]{20}$/);
  assert.equal(headers.uuid, '-');
});

test('short-link failures stay retryable and never poison the QR fallback', async (t) => {
  // 概念版在失败时会用「仅 hash」再试一次，因此每次都应答两个失败响应
  let mode = 'fail';
  const f = activateHost(t, {
    request: () =>
      mode === 'fail'
        ? operation({ status: 200, data: { status: 0, err_code: 20010, data: null } })
        : operation({
            status: 200,
            data: {
              status: 1,
              err_code: 0,
              data: { short_path: 'https://t1.kugou.com/1AretryG8V2' },
            },
          }),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  const shortLink = f.commands.get('short-link');
  const args = { hash: HASH, albumAudioId: '12345' };
  const longQrUrl = `https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=${HASH}&album_audio_id=12345`;
  const before = f.requests.length;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    assert.deepEqual(await shortLink(args), { url: '' });
    assert.ok(f.requests.length > before, 'each failure must actually attempt a request');
  }
  mode = 'ok';
  assert.deepEqual(await shortLink(args), { url: 'https://t1.kugou.com/1AretryG8V2' });
  assert.deepEqual(await shortLink(args), { url: 'https://t1.kugou.com/1AretryG8V2' });
  assert.equal(f.states.at(-1).card.qrUrl, longQrUrl);
});

test('export-image writes the complete padded PNG bytes to the host clipboard', async (t) => {
  const f = activateHost(t);
  const encoded =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const result = await f.commands.get('export-image')({
    dataUrl: `data:image/png;base64,${encoded}`,
    width: 1536.4,
    height: 2047.6,
  });
  assert.deepEqual(result, { ok: true, width: 1536, height: 2048 });
  assert.equal(f.imageWrites.length, 1);
  assert.ok(f.imageWrites[0] instanceof ArrayBuffer);
  const actual = Buffer.from(f.imageWrites[0]);
  assert.equal(actual.length, 68);
  assert.deepEqual(actual, Buffer.from(encoded, 'base64'));
  assert.equal(actual.subarray(-12).toString('hex'), '0000000049454e44ae426082');
  assert.deepEqual(f.textWrites, []);
  assert.deepEqual(f.notices, [{ level: 'success', message: '分享图片已复制，去粘贴吧' }]);
});

test('export-image rejects malformed Base64 without writing clipboard image bytes', async (t) => {
  const f = activateHost(t);
  for (const encoded of ['', 'TQ', 'TW!u', 'TQ=A', 'TQ==AAAA']) {
    assert.deepEqual(
      await f.commands.get('export-image')({
        dataUrl: `data:image/png;base64,${encoded}`,
        width: 750,
        height: 1000,
      }),
      { ok: false, width: 750, height: 1000 },
      encoded,
    );
  }
  assert.deepEqual(f.imageWrites, []);
  assert.equal(f.notices.length, 5);
  for (const notice of f.notices)
    assert.deepEqual(notice, { level: 'warning', message: '复制分享图片失败' });
});

test('export-image rejects decoded payloads over 8 MiB without writing the clipboard', async (t) => {
  const f = activateHost(t);
  const encoded = Buffer.alloc(8 * 1024 * 1024 + 1, 0x80).toString('base64');
  assert.deepEqual(
    await f.commands.get('export-image')({
      dataUrl: `data:image/png;base64,${encoded}`,
      width: 1536,
      height: 2048,
    }),
    { ok: false, width: 1536, height: 2048 },
  );
  assert.deepEqual(f.imageWrites, []);
  assert.deepEqual(f.notices, [{ level: 'warning', message: '复制分享图片失败：图片超过 8 MiB' }]);
});

test('dispose closes the active dialog, clears the share session and blocks every open entrypoint', async (t) => {
  const f = activateHost(t);
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  const handle = f.dialogs[0].handle;
  assert.equal(handle.closeCount, 0);
  const statesAtDispose = f.states.length;
  f.dispose();
  assert.equal(handle.closeCount, 1);
  f.commands.get('share-current-card')();
  clickPlayerShare(f);
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.states.length, statesAtDispose);
  assert.deepEqual(await f.commands.get('copy-link')(), { ok: false });
  assert.deepEqual(f.textWrites, []);
  assert.deepEqual(
    f.metadataCalls.filter((c) => c.name === 'songMetadata'),
    [],
  );
  assert.deepEqual(f.notices, []);
  f.dispose();
  assert.equal(handle.closeCount, 1);
});

test('dispose during metadata lookup prevents late final state + extra dialogs; shell already opened', async (t) => {
  const metadata = pendingOperation();
  const f = activateHost(t, {
    track: { hash: HASH, albumAudioId: '77' },
    metadata: (name) => (name === 'songMetadata' ? metadata.op : operation([])),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();

  const songMetadataCalls = f.metadataCalls.filter((c) => c.name === 'songMetadata').length;
  assert.equal(songMetadataCalls, 1);
  // shell 发布 + 恢复「分享用户名」的回填发布；旧的 `>= 1` 任何情况都成立
  assert.equal(f.states.length, 2, 'shell state is published while metadata is pending');
  assert.equal(f.states[0].card.name, '未知歌曲', 'shell has no enriched title yet');
  assert.equal(f.dialogs.length, 1, 'dialog is already opened');
  const handle = f.dialogs[0].handle;
  const statesAtDispose = f.states.length;
  const statesSnapshot = JSON.stringify(f.states.at(-1));
  f.dispose();
  assert.equal(handle.closeCount, 1);

  metadata.resolve([CURRENT_SONG]);
  await flushShareCommands();
  clickPlayerShare(f);
  await flushShareCommands();
  assert.equal(f.metadataCalls.filter((c) => c.name === 'songMetadata').length, songMetadataCalls);
  assert.equal(f.states.length, statesAtDispose, 'no late final / reopening state');
  // 旧的 `notEqual(JSON.stringify(...), 'null')` 恒真：states 里全是对象，永远不会序列化成 'null'。
  // 改成确认快照本身确实是「带 hash 的 shell 状态」，否则 3957 那条比对会被空快照蒙过去。
  assert.ok(statesSnapshot.includes(HASH), statesSnapshot);
  assert.ok(statesSnapshot.includes('"card"'), statesSnapshot);
  assert.equal(JSON.stringify(f.states.at(-1)), statesSnapshot);
  assert.equal(f.dialogs.length, 1, 'no reopening; disposed dialog object remains in test log');
  assert.deepEqual(f.notices, []);
});

test('dispose during showDialog closes the late handle and never reopens it', async (t) => {
  const dialog = pendingOperation();
  const f = activateHost(t, { dialogOperation: dialog.op });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  const handle = f.dialogs[0].handle;
  const statesAtDispose = f.states.length;
  assert.ok(statesAtDispose >= 1, 'shell already rendered state');
  f.dispose();
  dialog.resolve(handle);
  await flushShareCommands();
  assert.equal(handle.closeCount, 1);
  f.commands.get('share-current-card')();
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.states.length, statesAtDispose);
  assert.deepEqual(f.notices, []);
});

// ---------- review regressions: session atomicity / async cleanup / cache ----------

const shareMenuOf = (f) => [...f.menus.values()][0];
const kugouChainOk = (id = '1AbC1234') =>
  operation({
    status: 200,
    statusText: 'OK',
    headers: {},
    data: { err_code: 0, data: { id } },
    url: '',
  });

test('copy-link session switch copies original session and never publishes it over replacement', async (t) => {
  const pending = pendingOperation();
  const f = activateHost(t, { request: () => pending.op });
  selectSong(f, { ...CURRENT_SONG, title: '晴天', artist: '周杰伦', hash: HASH });
  await flushShareCommands();

  const copyPromise = f.commands.get('copy-link')({ style: 'kugou-standard' });
  await flushShareCommands();
  shareMenuOf(f).onSelect({
    track: { ...OTHER_SONG, title: '另一首', artist: '其他歌手', hash: OTHER_HASH },
  });
  await flushShareCommands();

  pending.resolve({ status: 200, data: { err_code: 0, data: { id: '1AbC1234' } } });
  assert.deepEqual(await copyPromise, { ok: true });

  const copied = String(f.textWrites.at(-1));
  assert.ok(copied.includes('晴天'), copied);
  assert.ok(copied.includes('周杰伦'), copied);
  assert.ok(copied.includes('https://m.kugou.com/share/song.html?chain=1AbC1234'), copied);
  assert.ok(!copied.includes('另一首'), copied);
  assert.ok(!copied.includes('其他歌手'), copied);
  assert.ok(!copied.includes(OTHER_HASH), copied);
  assert.equal(f.states.at(-1).card.name, '另一首', 'must not publish original over replacement');
});

test('copy-link dispose while Kugou pending returns without error, clipboard, or late output', async (t) => {
  const pending = pendingOperation();
  const f = activateHost(t, { request: () => pending.op });
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();

  const copyPromise = f.commands.get('copy-link')({ style: 'kugou-concept' });
  await flushShareCommands();
  f.dispose();
  pending.resolve({ status: 200, data: { err_code: 0, data: { id: '1AbC1234' } } });

  assert.deepEqual(await copyPromise, { ok: false });
  assert.deepEqual(f.textWrites, []);
  assert.deepEqual(f.notices, []);
});

test('openShare opens shell + dialog before async session enrichment', async (t) => {
  const metadata = pendingOperation();
  const f = activateHost(t, {
    track: { hash: HASH, title: '晴天', artist: '周杰伦', albumAudioId: '77' },
    metadata: (name) => (name === 'songMetadata' ? metadata.op : operation([])),
  });
  selectSong(f, { hash: HASH, title: '晴天', artist: '周杰伦', albumAudioId: '77' });
  await flushShareCommands();

  assert.equal(f.dialogs.length, 1, 'dialog shell opens without waiting for async enrichment');
  // shell 发布 + 恢复「分享用户名」的回填发布；两次都还是 shell 会话（元数据在途）
  assert.equal(f.states.length, 2, 'shell published twice while enrichment is pending');
  const shell = f.states[0];
  assert.equal(shell.card.name, '晴天');
  assert.equal(shell.card.artist, '周杰伦');
  assert.equal(shell.share.title, '晴天');
  assert.equal(shell.share.hash, HASH);
  assert.equal(f.states[1].card.coverUrl, '', 'the refill publish must not carry metadata yet');
  assert.equal(f.states[1].share.albumAudioId, '77');
});

test('openSession runs resolveSong + sharerName in parallel', async (t) => {
  const metadata = pendingOperation();
  const user = pendingOperation();
  let songMetadataCalled = false;
  let userDetailCalled = false;
  const f = activateHost(t, {
    track: { hash: HASH, title: '晴天', albumAudioId: '77' },
  });
  f.ctx.kugou.request = (name) => {
    if (name === 'songMetadata') {
      songMetadataCalled = true;
      return metadata.op;
    }
    if (name === 'userDetail') {
      userDetailCalled = true;
      return user.op;
    }
    return operation([]);
  };
  selectSong(f, { hash: HASH, title: '晴天', albumAudioId: '77' });
  await flushShareCommands();

  assert.equal(songMetadataCalled, true);
  assert.equal(userDetailCalled, true, 'sharerName started before songMetadata resolved');
  metadata.resolve([]);
  user.resolve({ nickname: '并行用户' });
  await flushShareCommands();
  assert.ok(f.states.at(-1).share.text.startsWith('并行用户'));
});

test('openShare dialogActive unified error handling reports rejection', async (t) => {
  const f = activateHost(t);
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();

  f.ctx.playlist.snapshot = [{ key: 'broken', active: true, count: 1 }];
  f.ctx.playlist.tracks = () => {
    throw new Error('review queue failure');
  };
  shareMenuOf(f).onSelect({ track: { hash: OTHER_HASH, title: 'x' } });
  await flushShareCommands();
  await flushShareCommands();

  assert.ok(
    f.notices.some((n) => n.level === 'warning' && n.message === '分享卡片打开失败'),
    JSON.stringify(f.notices),
  );
});

test('openSession rechecks disposed after sharerName and does not issue Kugou chain', async (t) => {
  const pendingUser = pendingOperation();
  const f = activateHost(t);
  let userDetailCalled = false;
  f.ctx.kugou.request = (name) => {
    if (name === 'userDetail') {
      userDetailCalled = true;
      return pendingUser.op;
    }
    return operation([]);
  };
  f.commands.get('select-share-link-style')({ id: 'kugou-standard' });
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  assert.equal(userDetailCalled, true);

  f.dispose();
  pendingUser.resolve({ nickname: 'review user' });
  await flushShareCommands();
  await flushShareCommands();

  assert.ok(!f.requests.some((request) => String(request.url).includes('sharesong.php')));
});

test('set-share-username async revision prevents stale sharer + persistence', async (t) => {
  const first = pendingOperation();
  let userDetailCalls = 0;
  // 署名默认关闭：selectSong 的 sharerName 走同步回退，昵称 memo 保持冷态，才能测到迟到响应
  const f = activateHost(t, { ioValues: { 'share-username': false } });
  await flushShareCommands();
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  f.ctx.kugou.request = (name) => {
    if (name !== 'userDetail') return operation([]);
    userDetailCalls += 1;
    return first.op;
  };

  const older = f.commands.get('set-share-username')({ enabled: true });
  await flushShareCommands();
  assert.equal(userDetailCalls, 1, 'the older toggle asks the host for a nickname');
  const newer = f.commands.get('set-share-username')({ enabled: false });
  assert.equal(await newer, false);
  first.resolve({ nickname: '迟到的昵称' });
  assert.equal(await older, false);
  await flushShareCommands();

  assert.equal(userDetailCalls, 1, 'the newer toggle reuses the disabled fallback');
  const writes = f.ioWrites.filter((write) => write.key === 'share-username');
  assert.deepEqual(writes.at(-1), { key: 'share-username', value: false });
  const state = f.states.at(-1);
  assert.equal(state.shareUsername, false);
  assert.ok(!String(state.share.text).startsWith('迟到的昵称'), state.share.text);
});

test('reopening the share panel for the same song skips memoized metadata and sharer IPC', async (t) => {
  const f = activateHost(t);
  f.commands.get('share-current-card')();
  await flushShareCommands();
  const firstUserDetail = f.metadataCalls.filter((c) => c.name === 'userDetail').length;
  assert.ok(firstUserDetail > 0, 'first open issues sharer IPC');

  // 同歌重开：metadata / sharer 都在会话级 memo 里，不再发请求
  f.commands.get('share-current-card')();
  await flushShareCommands();
  assert.equal(f.metadataCalls.filter((c) => c.name === 'userDetail').length, firstUserDetail);
});

test('set-share-username rechecks disposed after sharerName before session + persistence', async (t) => {
  const pendingUser = pendingOperation();
  const f = activateHost(t, {
    request: (name) => (name === 'userDetail' ? pendingUser.op : operation([])),
  });
  selectSong(f, CURRENT_SONG);
  // openSession 的 sharerName 在途（memo）：命令停在同一 promise 上，dispose 后不得写存储
  const promise = f.commands.get('set-share-username')({ enabled: true });
  f.dispose();
  pendingUser.resolve({ nickname: 'review user' });
  assert.equal(await promise, true);
  assert.ok(!f.ioWrites.some((write) => write.key === 'share-username'));
});

test('kugou-standard cache key tracks title + duration + albumId', async (t) => {
  const f = activateHost(t, { request: () => kugouChainOk() });
  const base = { ...CURRENT_SONG, title: 'A', duration: 100, albumId: '1' };
  selectSong(f, base);
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-standard' });
  const firstRequests = f.requests.length;

  shareMenuOf(f).onSelect({ track: { ...base, title: 'B', duration: 200 } });
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-standard' });
  assert.equal(f.requests.length, firstRequests + 1, 'title/duration changes require new chain');
});

test('kugou-standard cache key excludes concept-only ids', async (t) => {
  const f = activateHost(t, { request: () => kugouChainOk() });
  const base = {
    ...CURRENT_SONG,
    title: 'A',
    duration: 100,
    albumId: '1',
    albumAudioId: '9',
    sourceId: '2',
    aiSongId: '3',
  };
  selectSong(f, base);
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-standard' });
  const firstRequests = f.requests.length;

  shareMenuOf(f).onSelect({
    track: { ...base, albumAudioId: '99', sourceId: '99', aiSongId: '99' },
  });
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-standard' });
  assert.equal(
    f.requests.length,
    firstRequests,
    'concept-only ids do not affect Kugou standard key',
  );
});

test('kugou-concept cache key includes hash + album ids + source_id + ai_song_id', async (t) => {
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        statusText: 'OK',
        headers: {},
        data: { err_code: 0, data: { short_path: 'https://t1.kugou.com/1AbC1234' } },
        url: '',
      }),
  });
  const base = {
    ...CURRENT_SONG,
    albumAudioId: '1',
    albumId: '2',
    sourceId: '3',
    aiSongId: '4',
  };
  selectSong(f, base);
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-concept' });
  const firstRequests = f.requests.length;

  shareMenuOf(f).onSelect({ track: { ...base, sourceId: '99' } });
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-concept' });
  assert.equal(f.requests.length, firstRequests + 1);
});

test('kugouChain cache is a 128-entry LRU that refreshes recency on a hit', async (t) => {
  const f = activateHost(t, { request: () => kugouChainOk() });
  const trackOf = (i) => ({
    ...CURRENT_SONG,
    hash: String(i).padStart(32, '0'),
    title: 'song ' + i,
    duration: 1,
  });
  // 返回本次操作新发出的 sharesong 请求数：1 = 走网络签发，0 = 命中缓存
  const signFor = async (i) => {
    const before = f.requests.length;
    shareMenuOf(f).onSelect({ track: trackOf(i) });
    await flushShareCommands();
    await f.commands.get('copy-link')({ style: 'kugou-standard' });
    return f.requests.length - before;
  };

  // 恰好填满 128 个 key：一个都不能被提前淘汰
  for (let i = 0; i < 128; i += 1) assert.equal(await signFor(i), 1, `fill key ${i} signs`);
  assert.equal(await signFor(0), 0, 'a hit within the cap must not re-sign');

  // 第 129 个 key 挤出「最久未用」的那个。刚访问过 key 0，所以该被淘汰的是 key 1；
  // 只做 FIFO（命中不刷新新近度）的实现会把 0 挤掉，于是下面两条一前一后各红一次。
  assert.equal(await signFor(128), 1, 'the 129th distinct key has to sign');
  assert.equal(await signFor(0), 0, 'a cache hit must refresh the entry recency');
  assert.equal(await signFor(1), 1, 'the least-recently-used key is evicted at the cap');
  assert.equal(f.requests.length, 130, 'exactly one request per uncached key');
});

test('kugou in-flight dispose cancels operation; late completion cannot repopulate cache', async (t) => {
  const pending = pendingOperation();
  let cancelled = 0;
  pending.op.cancel = () => {
    cancelled += 1;
  };
  const f = activateHost(t, { request: () => pending.op });
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  const copyPromise = f.commands
    .get('copy-link')({ style: 'kugou-standard' })
    .catch(() => null);
  await flushShareCommands();

  const originalSet = Map.prototype.set;
  const cacheWrites = [];
  Map.prototype.set = function (key, value) {
    cacheWrites.push({ key, value });
    return originalSet.call(this, key, value);
  };
  try {
    f.dispose();
    assert.ok(cancelled > 0);
    cacheWrites.length = 0;
    pending.resolve({ status: 200, data: { err_code: 0, data: { id: '1AbC1234' } } });
    await copyPromise;
    await flushShareCommands();
    assert.ok(
      !cacheWrites.some((x) => typeof x.value === 'string' && x.value.includes('m.kugou.com')),
      JSON.stringify(cacheWrites),
    );
  } finally {
    Map.prototype.set = originalSet;
  }
});

test('non-finite durations + invalid numeric ids are sanitized', () => {
  assert.equal(formatDuration(Infinity), '00:00');
  assert.equal(formatDuration(-Infinity), '00:00');
  assert.equal(formatDuration(NaN), '00:00');
  assert.equal(formatDuration(1e300), formatDuration(Number.MAX_SAFE_INTEGER));

  const hash = HASH;
  for (const invalid of ['abc', '-1', '0', '1.5', Infinity, NaN]) {
    const url = buildKugouQrUrl({
      hash,
      albumAudioId: invalid,
      albumId: invalid,
      sourceId: invalid,
      aiSongId: invalid,
    });
    assert.ok(!url.includes('album_audio_id='), url);
    assert.ok(!url.includes('album_id='), url);
    assert.ok(!url.includes('source_id='), url);
    assert.ok(!url.includes('ai_song_id='), url);
  }
  assert.ok(buildKugouStandardUrl({ hash, duration: Infinity }).includes('timelen=0'));
  assert.ok(
    buildKugouStandardUrl({ hash, duration: 1e300 }).includes('timelen=' + Number.MAX_SAFE_INTEGER),
  );
  assert.ok(buildKugouStandardShareFallbackUrl({ hash, duration: Infinity }).includes('timelen=0'));
  assert.ok(
    buildKugouStandardShareFallbackUrl({ hash, duration: 1e300 }).includes(
      'timelen=' + Number.MAX_SAFE_INTEGER,
    ),
  );
});

// ---------- 复核补充用例：状态互踩 / 会话生命周期 / 守卫覆盖 ----------

test('song publish keeps the resource session in the published state', async (t) => {
  const f = activateHost(t);
  await flushShareCommands();
  const registration = f.sharingHandlers.get('kugou-resource-share');
  await registration.definition.handle({
    target: { type: 'playlist', id: 'collection_3_10001_7654321_0' },
    title: '深夜歌单',
    metadata: {
      title: '深夜歌单',
      creator_name: '小光',
      creator_id: '10001',
      creator_list_id: '7654321',
      global_id: 'collection_3_10001_7654321_0',
    },
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });
  assert.ok(f.states.at(-1).resource, 'resource session published');

  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  const state = f.states.at(-1);
  assert.ok(state.resource, 'song publish must not drop the resource key');
  assert.equal(state.resource.kind, 'playlist');
  assert.equal(state.share.hash, HASH, 'song keys are still published');
});

test('closing the share dialog drops the song session so late chain results stop publishing', async (t) => {
  const chain = pendingOperation();
  const chainResult = { status: 200, data: { err_code: 0, data: { id: '1AbC1234' } } };
  const f = activateHost(t, {
    ioValues: { 'share-link-style': 'kugou-standard' },
    request: (options) =>
      String(options.url).includes('sharesong.php')
        ? chain.op
        : operation({ status: 200, statusText: 'OK', headers: {}, data: '', url: '' }),
  });
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  await flushShareCommands();
  assert.ok(
    f.requests.some((request) => String(request.url).includes('sharesong.php')),
    'background signing started',
  );
  assert.equal(f.dialogs.length, 1);

  f.dialogs[0].handle.close();
  const statesBeforeResolve = f.states.length;
  chain.resolve(chainResult);
  await flushShareCommands();
  assert.equal(f.states.length, statesBeforeResolve, 'no republish after the dialog closed');
});

test('detail share observer takes over a header part that already exists at activation', async (t) => {
  const part = sharePart('detail-share');
  const f = activateHost(t, {
    existingParts: [part],
    route: { name: 'song-detail', resourceId: '42', query: { type: 'music', hash: HASH } },
  });
  await flushShareCommands();
  assert.equal(f.batches.length, 1, 'pre-existing parts are announced on observe');
  assert.deepEqual(f.batches[0].entries[0].selector, { id: part.id });
  assert.equal(f.batches[0].entries[0].definition.component, 'qml/ShareAction.qml');
});

test('failed songMetadata lookups are retried while resolved misses stay cached', async (t) => {
  const stripped = { hash: HASH, title: '晴天', artist: '周杰伦', albumAudioId: '77' };
  const failed = { state: 3, errorMessage: 'network down', errorCode: 'Network' };
  muteWarnings(t);

  const broken = activateHost(t, {
    track: stripped,
    metadata: (name) => (name === 'songMetadata' ? failed : operation([])),
  });
  selectSong(broken, stripped);
  await flushShareCommands();
  assert.equal(broken.metadataCalls.filter((c) => c.name === 'songMetadata').length, 1);
  selectSong(broken, stripped);
  await flushShareCommands();
  assert.equal(
    broken.metadataCalls.filter((c) => c.name === 'songMetadata').length,
    2,
    'a transport failure must not be cached as a permanent miss',
  );

  const missing = activateHost(t, { track: stripped, metadata: () => operation([]) });
  selectSong(missing, stripped);
  await flushShareCommands();
  selectSong(missing, stripped);
  await flushShareCommands();
  assert.equal(
    missing.metadataCalls.filter((c) => c.name === 'songMetadata').length,
    1,
    'a confirmed empty lookup stays cached',
  );
});

test('ShareAction detail button pins the full icon-only geometry expression', () => {
  const qml = readFileSync(
    new URL('../plugins/music-share-plus/qml/ShareAction.qml', import.meta.url),
    'utf8',
  );
  const start = qml.indexOf('id: detailAction');
  assert.ok(start >= 0, 'ShareAction.qml lost the detailAction component');
  // 只截 detailAction 这一个 Component，避免 iconAction 里的其它绑定混进来
  const detail = qml.slice(
    start,
    qml.indexOf('Component', start) > 0 ? qml.indexOf('Component', start) : qml.length,
  );

  // 宽度门：够宽才放文案。比较方向、常量 8、三元两个分支都必须在场，
  // 把 >= 写成 <=（或换成 > / <）都会让下面的整式匹配失败。
  assert.match(
    detail,
    /display:\s*width \+ 8 >= labelExtent \? AbstractButton\.TextBesideIcon : AbstractButton\.IconOnly/,
    'detailAction 的 display 绑定不再是「够宽才带文案」那条整式',
  );
  // labelExtent 定义式：漏掉任一项（glyph 间距 / 左右内边距 / 图标尺寸）都会低估所需宽度，
  // 文案重新被挤裁；这条把「退让判断」的另一半钉住。
  assert.match(
    detail,
    /readonly property real labelExtent:\s*labelMetrics\.implicitWidth \+ glyphSize \+ 8 \+ leftPadding \+ rightPadding/,
    'detailAction 的 labelExtent 定义式被改动',
  );
  // 量宽用的隐藏 Text 必须绑回同一按钮的 text/font，否则 labelExtent 量的是默认字体
  assert.match(
    detail,
    /Text\s*\{\s*id: labelMetrics\b[\s\S]*?text: soft\.text[\s\S]*?font: soft\.font/,
  );
  assert.match(detail, /visible: false/);
  // 图标-only 退让只属于详情页按钮；播放器条的 icon 按钮不该带这套几何门
  assert.ok(!qml.slice(0, start).includes('labelExtent'), 'labelExtent 泄漏到了 detailAction 之外');
});

// ---------- 第三轮加固：B 组行为锁 ----------

/** 资源分享会话用的歌单入参（B3/B4/B6 共用，避免整段 metadata 字面量重复）。 */
const RESOURCE_PLAYLIST = {
  target: { type: 'playlist', id: 'collection_3_10001_7654321_0' },
  title: '深夜歌单',
  metadata: {
    title: '深夜歌单',
    creator_name: '小光',
    creator_id: '10001',
    creator_list_id: '7654321',
    global_id: 'collection_3_10001_7654321_0',
  },
  text: '',
  url: '',
  appUrl: '',
  request: { context: null },
};

const conceptShortOk = (short) =>
  operation({ status: 200, data: { status: 1, err_code: 0, data: { short_path: short } } });

/** 打开资源分享会话（handler 已注册后）。 */
async function openResource(f, args) {
  await f.sharingHandlers.get('kugou-resource-share').definition.handle(args);
  await flushShareCommands();
}

test('standard album resource share signs the t3 link with a generate/common POST, not sharesong.php', async (t) => {
  // 分支门：`edition === 'standard' && kind === 'album'` → POST gateway.kugou.com/shortlink/v1/generate/common。
  // 把该条件短路成 false 会让标准版专辑退到 sharesong.php（GET），
  // 签回来的是概念版 t1 短链（落地页错、签名集也少一个 body），这里逐条钉住。
  const ALBUM_ID = '983267';
  const albumLongUrl =
    'https://m.kugou.com/share?action=single&id=' +
    ALBUM_ID +
    '&chl=link&microblog=1&share_type=album&isnew=0&suid=0&slid=0';
  const conceptAlbumLongUrl =
    'https://activity.kugou.com/share/v-a00a45b0/index.html?u=0&h1=-&h2=-&specialid=' +
    ALBUM_ID +
    '&cType=2';
  const f = activateHost(t, {
    ioValues: { 'share-resource-link-style': 'kugou-standard' },
    request: (options) =>
      options.method === 'POST'
        ? operation({
            status: 200,
            data: { errcode: 0, status: 1, data: 'https://t3.kugou.com/AlbumStdG8V2' },
          })
        : conceptShortOk('https://t1.kugou.com/ConceptOnlyG8V2'),
  });
  await flushShareCommands();

  await openResource(f, {
    target: { type: 'album', id: ALBUM_ID },
    title: '黑色柳丁',
    metadata: { album_id: ALBUM_ID, album_title: '黑色柳丁', singer_name: '陶喆' },
    text: '',
    url: '',
    appUrl: '',
    request: { context: null },
  });

  const posts = f.requests.filter((entry) => entry.method === 'POST');
  const gets = f.requests.filter((entry) => entry.method !== 'POST');
  assert.equal(
    posts.length,
    1,
    '标准版专辑必须发一次 POST：' + JSON.stringify(f.requests.map((e) => e.method + ' ' + e.url)),
  );
  const post = posts[0];
  assert.ok(
    post.url.startsWith('https://gateway.kugou.com/shortlink/v1/generate/common?'),
    post.url,
  );
  assert.equal(post.responseType, 'json');
  assert.equal(post.headers['Content-Type'], 'application/json;charset=utf-8');
  assert.ok(post.timeoutMs > 0, String(post.timeoutMs));
  // body 参与签名（与 sharesong.php 的唯一区别），整条请求可用 buildKugouAlbumShortLinkRequest 复算
  const body = JSON.parse(post.body);
  assert.deepEqual(body, { url: albumLongUrl, type: 'album' }, post.body);
  const identity = {
    mid: post.headers.mid,
    dfid: post.headers.dfid,
    uuid: new URL(post.url).searchParams.get('uuid'),
  };
  assert.equal(
    buildKugouAlbumShortLinkRequest(body.url, identity, Number(post.headers.clienttime)).url,
    post.url,
  );
  // 概念版那次 GET 的落地页必须是活动页：标准版专辑长链一旦漏进 sharesong.php 就是走错分支
  assert.equal(gets.length, 1, JSON.stringify(f.requests.map((e) => e.method)));
  assert.equal(new URL(gets[0].url).searchParams.get('url'), conceptAlbumLongUrl);

  // 发布与复制都必须用 POST 签回的 t3 短链，不能被概念版 t1 短链顶掉
  const state = f.states.at(-1).resource;
  assert.equal(state.style, 'kugou-standard');
  assert.equal(state.url, 'https://t3.kugou.com/AlbumStdG8V2', state.url);
  assert.ok(state.text.includes('https://t3.kugou.com/AlbumStdG8V2'), state.text);
  assert.ok(!state.text.includes('t1.kugou.com'), state.text);

  // 复制命中 album-standard 缓存键：不再发任何请求
  const requestCount = f.requests.length;
  assert.deepEqual(await f.commands.get('copy-resource-link')(), { ok: true });
  assert.equal(f.requests.length, requestCount, '标准版专辑短链必须进 album-standard 缓存');
  assert.ok(f.textWrites.at(-1).includes('https://t3.kugou.com/AlbumStdG8V2'), f.textWrites.at(-1));
});

test('kugou concept chain does not re-sign when the server rejects with an error other than 31001', async (t) => {
  // 只有 31001（album_audio_id 与 hash 不匹配）值得去掉 album_audio_id 重签；
  // 把 `result.errCode === 31001` 放宽成恒真会让每个失败都多打一发 sharesong.php。
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        data: { status: 0, err_code: 31002, errmsg: 'sign invalid', data: null },
      }),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  f.commands.get('select-share-link-style')({ id: 'kugou-concept' });
  await flushShareCommands();

  assert.equal(f.requests.length, 1, JSON.stringify(f.requests.map((e) => e.url)));
  // 带 album_audio_id 的首发请求即失败态：直接回退活动页长链，文案不得出现短链
  assert.ok(
    new URL(f.requests[0].url).searchParams.get('url').includes('album_audio_id=12345'),
    f.requests[0].url,
  );
  assert.deepEqual(await f.commands.get('copy-link')(), { ok: true });
  assert.ok(f.textWrites.at(-1).includes('h5.kugou.com'), f.textWrites.at(-1));
  assert.ok(!f.textWrites.at(-1).includes('t1.kugou.com'), f.textWrites.at(-1));
});

test('kugou concept chain retries the hash-only re-sign exactly once when the server reports 31001', async (t) => {
  // 两个方向都在这里：31001 必须重试（去掉重试 → 只剩 1 发），且只重试一次
  // （把 `if` 改成循环 → 3 发以上）。
  const f = activateHost(t, {
    request: () =>
      operation({
        status: 200,
        data: { status: 0, err_code: 31001, errmsg: 'song not found', data: null },
      }),
  });
  f.commands.get('share-current-card')();
  await flushShareCommands();
  f.commands.get('select-share-link-style')({ id: 'kugou-concept' });
  await flushShareCommands();

  assert.equal(f.requests.length, 2, JSON.stringify(f.requests.map((e) => e.url)));
  const landed = f.requests.map((entry) => new URL(entry.url).searchParams.get('url'));
  assert.ok(landed[0].includes('album_audio_id=12345'), landed[0]);
  assert.ok(!landed[1].includes('album_audio_id='), landed[1]);
  assert.ok(!landed[2], '31001 之后不得无限重签');
});

test('a host-canceled dialog open stays silent; any other failure still warns the user', async (t) => {
  // reportOpenShareError 的门：`!disposed && code !== 'Canceled'`。
  // 去掉 Canceled 门后，用户按 Esc / 点遮罩关弹窗都会看到一条「分享卡片打开失败」。
  const warnings = captureWarnings();
  t.after(warnings.restore);

  const canceled = activateHost(t, {
    dialogOperation: {
      state: 3,
      errorMessage: 'User dismissed the dialog',
      errorCode: 'Canceled',
    },
  });
  canceled.commands.get('share-current-card')();
  await flushShareCommands();
  assert.deepEqual(canceled.notices, [], JSON.stringify(canceled.notices));
  assert.deepEqual(
    warnings.lines.filter((line) => line.includes('分享弹窗打开失败')),
    [],
    'Canceled 不该写日志',
  );

  const failed = activateHost(t, {
    dialogOperation: {
      state: 3,
      errorMessage: 'No window available',
      errorCode: 'Unavailable',
    },
  });
  failed.commands.get('share-current-card')();
  await flushShareCommands();
  assert.ok(
    failed.notices.some(
      (entry) => entry.level === 'warning' && entry.message === '分享卡片打开失败',
    ),
    JSON.stringify(failed.notices),
  );
  assert.ok(
    warnings.lines.some((line) => line.includes('分享弹窗打开失败')),
    '非 Canceled 失败必须留下日志',
  );
});

test('closing the resource dialog drops the session so a late short link cannot republish', async (t) => {
  // openResourceDialog 的 closed 回调里 `resourceSession = null`：删掉它，
  // 迟到的签发结果会继续对已经没人看的弹窗 setState，且 copy-resource-link 仍可复制。
  const chain = pendingOperation();
  const f = activateHost(t, { request: () => chain.op });
  await flushShareCommands();

  await openResource(f, RESOURCE_PLAYLIST);
  const dialog = f.dialogs.at(-1);
  assert.equal(dialog.options.component, 'qml/ResourceShareDialog.qml');
  assert.equal(f.requests.length, 1, '建会话即预签发，请求应挂在途');

  const statesAtClose = f.states.length;
  dialog.handle.close();
  chain.resolve({
    status: 200,
    data: { status: 1, err_code: 0, data: { short_path: 'https://t1.kugou.com/LATEG8V2' } },
  });
  await flushShareCommands();

  assert.equal(f.states.length, statesAtClose, '弹窗关闭后不得再发布资源状态');
  assert.ok(!JSON.stringify(f.states.at(-1)).includes('LATEG8V2'), JSON.stringify(f.states.at(-1)));
  // 会话随弹窗丢弃：复制入口直接拒绝，不再回退长链写剪贴板
  const writesBefore = f.textWrites.length;
  assert.deepEqual(await f.commands.get('copy-resource-link')(), { ok: false });
  assert.equal(f.textWrites.length, writesBefore, '关闭后不应再写剪贴板');
});

test('set-share-username drops the stale resource republish once a newer toggle wins', async (t) => {
  // 资源分支的门：`revision !== shareUsernameRevision || resourceSession !== resourceCurrent`。
  // 整段简化成只看 disposed 后，被覆盖的旧请求会用迟到的昵称重新发布资源状态并回写设置。
  muteWarnings(t);
  let userDetailCalls = 0;
  let late = null;
  const f = activateHost(t, {
    metadata: (name) => {
      if (name !== 'userDetail') return operation([]);
      userDetailCalls += 1;
      if (userDetailCalls === 1) {
        // 首次取昵称失败：不写 memo，后面才会再起一次慢请求
        return { state: 3, errorMessage: 'ipc down', errorCode: 'Unavailable' };
      }
      late = pendingOperation();
      return late.op;
    },
  });
  await flushShareCommands();

  await openResource(f, RESOURCE_PLAYLIST);
  await f.commands.get('select-resource-style')({ id: 'echomusicnext-web' });
  await flushShareCommands();
  assert.ok(
    f.states.at(-1).resource.text.startsWith('EchoMusic 给你分享了歌单'),
    f.states.at(-1).resource.text,
  );

  const setShareUsername = f.commands.get('set-share-username');
  // A：开启 → 挂在慢昵称 IPC 上（停在资源分支的 sharerName()）
  const stale = setShareUsername({ enabled: true });
  await flushShareCommands();
  assert.equal(userDetailCalls, 2, '旧请求应挂在第二次 userDetail IPC 上');
  // B：关闭 → 同步拿到固定分享者，revision 前进
  assert.equal(await setShareUsername({ enabled: false }), false);
  await flushShareCommands();
  assert.ok(
    f.states.at(-1).resource.text.startsWith('EchoMusicNext用户 给你分享了歌单'),
    f.states.at(-1).resource.text,
  );
  const statesBeforeLate = f.states.length;
  const usernameWrites = () => f.ioWrites.filter((w) => w.key === 'share-username').length;
  const writesBeforeLate = usernameWrites();

  late.resolve({ nickname: '迟到的昵称' });
  await flushShareCommands();
  await stale;

  assert.equal(f.states.length, statesBeforeLate, '被覆盖的旧请求不得重新发布资源状态');
  assert.ok(
    !JSON.stringify(f.states.at(-1)).includes('迟到的昵称'),
    JSON.stringify(f.states.at(-1)),
  );
  assert.equal(usernameWrites(), writesBeforeLate, '旧请求不得再回写一次分享用户名设置');
});

test('concurrent copies of one song share a single sharesong request', async (t) => {
  // resolveKugouChain 的 in-flight 去重：`if (pending) return pending;`。
  const chain = pendingOperation();
  const f = activateHost(t, { request: () => chain.op });
  selectSong(f, CURRENT_SONG);
  await flushShareCommands();

  const first = f.commands.get('copy-link')({ style: 'kugou-concept' });
  const second = f.commands.get('copy-link')({ style: 'kugou-concept' });
  await flushShareCommands();
  assert.equal(f.requests.length, 1, JSON.stringify(f.requests.map((e) => e.url)));

  chain.resolve({
    status: 200,
    data: { status: 1, err_code: 0, data: { short_path: 'https://t1.kugou.com/SharedG8V2' } },
  });
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });
  assert.equal(f.requests.length, 1, '同 key 并发不得各发一次请求');
  assert.equal(f.textWrites.length, 2);
  for (const text of f.textWrites)
    assert.ok(text.includes('https://t1.kugou.com/SharedG8V2'), text);
});

test('concurrent resource copies share a single short-link request', async (t) => {
  // resolveKugouResourceChain 自己的 in-flight key（resource|edition|cacheKey）：
  // 建会话时的后台预签发必须被随后的两次复制复用。
  const chain = pendingOperation();
  const f = activateHost(t, {
    request: () => chain.op,
    ioValues: { 'share-resource-link-style': 'kugou-concept' },
  });
  await flushShareCommands();

  await openResource(f, RESOURCE_PLAYLIST);
  assert.equal(f.requests.length, 1, '会话建立应只发一次预签发');

  const first = f.commands.get('copy-resource-link')();
  const second = f.commands.get('copy-resource-link')();
  await flushShareCommands();
  assert.equal(f.requests.length, 1, JSON.stringify(f.requests.map((e) => e.url)));

  chain.resolve({
    status: 200,
    data: { status: 1, err_code: 0, data: { short_path: 'https://t1.kugou.com/SharedResG8V2' } },
  });
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });
  assert.equal(f.requests.length, 1, '并发复制必须并入同一次签发');
  assert.ok(
    f.textWrites.at(-1).includes('https://t1.kugou.com/SharedResG8V2'),
    f.textWrites.at(-1),
  );
});

test('kugou device identity is read from storage once per activation and reused by later chains', async (t) => {
  // loadKugouIdentity 的记忆化：`if (kugouIdentity) return kugouIdentity;`。
  // 删掉它后每次签发都要重读宿主私有存储（并可能重新写回）。
  const f = activateHost(t);
  const reads = [];
  const readValue = f.ctx.io.readValue;
  f.ctx.io.readValue = (key) => {
    reads.push(key);
    return readValue(key);
  };
  const identityReads = () => reads.filter((key) => key === 'kugou-share-identity').length;
  const identityWrites = () => f.ioWrites.filter((w) => w.key === 'kugou-share-identity').length;

  selectSong(f, CURRENT_SONG);
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-concept' });
  await flushShareCommands();
  assert.equal(identityReads(), 1, JSON.stringify(reads));
  assert.equal(identityWrites(), 1, JSON.stringify(f.ioWrites));

  selectSong(f, OTHER_SONG);
  await flushShareCommands();
  await f.commands.get('copy-link')({ style: 'kugou-concept' });
  await flushShareCommands();
  assert.equal(f.requests.length, 2, JSON.stringify(f.requests.map((e) => e.url)));
  assert.equal(identityReads(), 1, '同会话第二次签发不得重读设备标识');
  assert.equal(identityWrites(), 1, '同会话第二次签发不得重新写回设备标识');
  const params = f.requests.map((entry) => new URL(entry.url).searchParams);
  for (const key of ['mid', 'dfid', 'uuid']) {
    assert.equal(params[0].get(key), params[1].get(key), key + ' 必须在两次签发间保持一致');
  }
});

test('onDispose clears every closure cache (source lock; reactivate cannot be observed)', () => {
  // 行为锁做不到：metadataCache / kugouResource*Cache / kugouNickname* / kugouIdentity*
  // 都是 activate(ctx) 的闭包状态（grep 锚：entry.ts 里的 const kugouResourceConceptCache，
  // 该声明在 export function activate 内部；行号会随改动漂移，故不写行号），重新激活天然拿到空 Map，
  // 停用→再启用的「缓存为空」在两种实现下都可观察不到差别。这里只钉住意图本身。
  const source = readFileSync(
    new URL('../plugins/music-share-plus/src/entry.ts', import.meta.url),
    'utf8',
  );
  const start = source.indexOf('ctx.onDispose(() => {');
  assert.ok(start > 0, 'entry.ts lost the onDispose block');
  const end = source.indexOf('\n  });', start);
  assert.ok(end > start, 'onDispose block not terminated');
  const body = source.slice(start, end);
  for (const line of [
    'kugouChainCache.clear();',
    'kugouConceptCache.clear();',
    'kugouInFlight.clear();',
    'metadataCache.clear();',
    'kugouResourceConceptCache.clear();',
    'kugouResourceStandardCache.clear();',
    "kugouNickname = '';",
    'kugouNicknameLoaded = false;',
    'kugouNicknameLoading = null;',
    'kugouIdentity = null;',
    'kugouIdentityLoading = null;',
  ]) {
    assert.ok(body.includes('\n    ' + line), 'onDispose 丢了 ' + line);
  }
  // kugouPendingOperations 必须是「逐个 cancel 后再 clear」，且单个 cancel 抛错不能中断
  assert.ok(/for \(const operation of kugouPendingOperations\) \{/.test(body), 'cancel loop lost');
  assert.ok(/kugouPendingOperations\.clear\(\);/.test(body), 'pending set never drained');
});

// ---------- 2026-12-22 修复轮 A 组行为锁 ----------

const RESOURCE_ARTIST = {
  target: { type: 'artist', id: '27365' },
  title: '陶喆',
  metadata: null,
  text: '',
  url: '',
  appUrl: '',
  request: { context: null },
};

test('A1 旧弹窗补发 closed 时不得丢弃现役句柄与会话', async (t) => {
  // 门：closed 回调无条件 `resourceDialogHandle = null; resourceSession = null;` →
  //       旧句柄再发一次 closed 就把现役句柄连带会话一起丢掉，
  //       之后切格式不再发布、复制入口直接拒绝。
  // 叠窗本身由 D1 消掉（换资源类型时关旧窗再重建，见下面的 D1 用例）；本用例只锁
  // closed 回调的身份门，因为「旧句柄补发 closed」在重建路径里同样会发生。
  const f = activateHost(t, { request: () => conceptShortOk('https://t1.kugou.com/ReuseG8V2') });
  await flushShareCommands();

  await openResource(f, RESOURCE_PLAYLIST);
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.states.at(-1).resource.kind, 'playlist');

  await openResource(f, RESOURCE_ARTIST);
  await flushShareCommands();
  assert.equal(f.dialogs.length, 2, '换资源类型要重建弹窗（宿主无 title 属性，只能新建）');

  const staleHandle = f.dialogs[0].handle;
  const liveHandle = f.dialogs[1].handle;
  // 已被替换的旧句柄补发一次 closed（Qt 信号可以重复触发）
  staleHandle.closed.emit();
  await flushShareCommands();
  const statesBefore = f.states.length;
  await f.commands.get('select-resource-style')({ id: 'echomusic-web' });
  await flushShareCommands();
  assert.ok(f.states.length > statesBefore, '迟到的 closed 不得让现役会话失声');
  assert.equal(f.states.at(-1).resource.kind, 'artist');

  // 守卫不能过宽：关掉现役弹窗仍要丢会话
  liveHandle.close();
  await flushShareCommands();
  const statesAfterClose = f.states.length;
  await f.commands.get('select-resource-style')({ id: 'echomusicnext-web' });
  await flushShareCommands();
  assert.equal(f.states.length, statesAfterClose, '真正的关闭仍须丢弃会话');
});

test('D1 换资源类型时关掉旧弹窗再重建，标题不定格、会话不被误清', async (t) => {
  // 门：宿主 EchoPluginDialog 只有 close()/closed 信号，没有 title 属性
  // （EchoPluginDialog.h:14-18 声明的是 active/loading/loadingText/errorMessage/contentReady），
  // 所以窗口标题只能在 showDialog 那一刻定。旧实现既不关旧窗也不复用：
  // 连续分享歌单→歌手会在宿主里叠两个模态（上限 8，EchoPluginUi.cpp:82-84），
  // 且新弹窗若被旧标题复用就永远显示「分享歌单」。
  // 先摘引用再 close 是必须的：句柄还挂在 resourceDialogHandle 上时直接 close()，
  // closed 回调的身份门会放行，把刚建好的新会话当现役会话清掉。
  // 时序口径：测试桩里 handle.close() 同步 emit closed（见本文件 showDialog），真机是异步的——
  // 宿主 EchoDialog.qml:236-237 挂了 exit 过渡，closed 要等动画结束经 EchoPluginDialogOwner.qml
  // 的 onClosed 才走到 EchoPluginDialog.cpp 的 emit closed()。桩比真机更严，
  // 「先 close 再摘引用」在真机上同样会踩（只是晚一拍），所以修法两种时序都对，
  // 但这条变异锁的判别力来自那个同步桩。
  const f = activateHost(t, { request: () => conceptShortOk('https://t1.kugou.com/ReuseG8V2') });
  await flushShareCommands();

  await openResource(f, RESOURCE_PLAYLIST);
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.dialogs[0].options.title, '分享歌单');
  const first = f.dialogs[0].handle;
  assert.equal(first.closeCount, 0, '新弹窗打开前旧弹窗必须还在场');

  await openResource(f, RESOURCE_ARTIST);
  assert.equal(f.dialogs.length, 2);
  assert.equal(f.dialogs[1].options.title, '分享歌手', '重建后的标题要按新 kind 取');
  assert.equal(first.closeCount, 1, '旧弹窗必须被关掉，不能在宿主里叠着');
  assert.equal(f.states.at(-1).resource.kind, 'artist', '旧窗的 closed 不得清掉新会话');

  // 新会话仍然可用：切格式照样发布
  const statesBefore = f.states.length;
  await f.commands.get('select-resource-style')({ id: 'echomusic-web' });
  await flushShareCommands();
  assert.ok(f.states.length > statesBefore, '新会话失声，复制入口会拿到旧状态');
  assert.equal(f.states.at(-1).resource.kind, 'artist');

  // 同类型重复分享也要走「关旧开新」，不能靠 closed 回调以外的路径漏窗
  const second = f.dialogs[1].handle;
  await openResource(f, RESOURCE_ARTIST);
  assert.equal(f.dialogs.length, 3);
  assert.equal(second.closeCount, 1, '同类型重复分享同样先关旧窗');
  assert.equal(f.dialogs[2].handle.closeCount, 0);

  // 关掉现役弹窗仍要丢会话（重建逻辑不能把身份门放宽成「永不清理」）
  const third = f.dialogs[2].handle;
  third.close();
  await flushShareCommands();
  const statesAfterClose = f.states.length;
  await f.commands.get('select-resource-style')({ id: 'echomusicnext-web' });
  await flushShareCommands();
  assert.equal(f.states.length, statesAfterClose, '关掉现役弹窗仍须丢弃会话');

  // 被关掉一次的旧句柄再补发 closed，也不得影响后续新开的弹窗
  await openResource(f, RESOURCE_PLAYLIST);
  assert.equal(f.dialogs.length, 4);
  third.closed.emit();
  await flushShareCommands();
  const liveStates = f.states.length;
  await f.commands.get('select-resource-style')({ id: 'kugou-standard' });
  await flushShareCommands();
  assert.ok(f.states.length > liveStates, '迟到的 closed 不得让现役会话失声');
  assert.equal(f.states.at(-1).resource.kind, 'playlist');
});

test('D3 资源弹窗打开失败补 toast；Canceled 仍保持静默', async (t) => {
  // 门：handler 已 return true 拦掉宿主默认复制，弹窗又没开起来时，
  // 旧实现只 console.warn，用户看到的是「点了没反应」。
  // 同时保留歌曲路径 reportOpenShareError 的 Canceled 豁免：按 Esc / 点遮罩不算失败。
  const warnings = captureWarnings();
  t.after(warnings.restore);

  const failed = activateHost(t, {
    dialogOperation: { state: 3, errorMessage: 'No window available', errorCode: 'Unavailable' },
  });
  await flushShareCommands();
  await openResource(failed, RESOURCE_PLAYLIST);
  assert.equal(failed.dialogs.length, 1, 'harness 会记下被拒绝的 showDialog 调用');
  assert.ok(
    failed.notices.some(
      (entry) => entry.level === 'warning' && entry.message === '分享面板打开失败',
    ),
    '资源弹窗打开失败必须有一条 warning 级 toast「分享面板打开失败」，实得：' +
      JSON.stringify(failed.notices),
  );
  assert.ok(
    warnings.lines.some((line) => line.includes('分享弹窗打开失败')),
    '资源弹窗打开失败必须同时写一条日志，实得：' + JSON.stringify(warnings.lines),
  );

  const canceled = activateHost(t, {
    dialogOperation: { state: 3, errorMessage: 'User dismissed', errorCode: 'Canceled' },
  });
  const logsBeforeCancel = warnings.lines.length;
  await flushShareCommands();
  await openResource(canceled, RESOURCE_PLAYLIST);
  assert.deepEqual(
    canceled.notices,
    [],
    'Canceled（按 Esc / 点遮罩）不该弹 toast，实得：' + JSON.stringify(canceled.notices),
  );
  assert.deepEqual(
    warnings.lines.slice(logsBeforeCancel).filter((line) => line.includes('分享弹窗打开失败')),
    [],
    'Canceled 不该写日志',
  );
});

test('A2 navigation 租约失活后重连，详情页分享不再恒 null', async (t) => {
  // 门：lease.activeChanged 只有 `if (!lease.active)` 的失活分支，没有重连。
  // 宿主在页面回收时确实会 dispose（EchoPluginNavigation.cpp:143-146），此后
  // navigationLease?.active 永远为 false → detailSong() 恒 null，详情页分享彻底哑掉。
  const f = activateHost(t, {
    route: { name: 'song-detail', resourceId: '42', query: { type: 'music', hash: HASH } },
  });
  await flushShareCommands();
  assert.equal(f.routeObservers.length, 1, '激活时应 observe 一次路由');

  const part = sharePart('detail-share');
  f.emitPart(part);
  await flushShareCommands();
  assert.equal(f.batches.length, 1, '详情页分享入口应被接管');

  f.revokeNavigation();
  assert.equal(f.batches.at(-1).handle.active, false, '失活即释放批次');
  await flushShareCommands();
  assert.equal(f.routeObservers.length, 2, '租约失活后必须重新 observe 一次');
  assert.equal(f.routeObservers[1].handle.active, true, '重连拿到的租约应在场');

  f.commands.get('share-entry')({ partId: part.id });
  await flushShareCommands();
  assert.equal(f.dialogs.length, 1, '重连后 detailSong() 不再恒 null，点击要能开弹窗');

  // 重连不得无限自我放大：再失活一次只再多一个观察器
  f.revokeNavigation();
  await flushShareCommands();
  assert.equal(f.routeObservers.length, 3, '每次失活最多重连一次');

  // 旧租约的失活信号必须整体忽略：既不能清掉现役路由，也不能再起一个观察器
  const stale = f.routeObservers[0].handle;
  assert.equal(stale.active, false);
  const liveBatch = f.batches.at(-1);
  stale.activeChanged.emit();
  await flushShareCommands();
  assert.equal(f.routeObservers.length, 3, '旧租约不得再触发重连');
  assert.equal(liveBatch.handle.active, true, '旧租约不得清掉现役详情页批次');
});

test('A3 播放栏替换租约交替多次后不被重复 dispose（不堆积在 onDispose 表里）', async (t) => {
  // 门：`entryLeases.push(playerbarReplacement)` 单调增长，失活分支只 dispose 不回滚数组，
  // 于是停用插件时会对早已失活的句柄再 dispose 一次；长会话下这张表只增不减。
  const f = activateHost(t);
  await flushShareCommands();
  for (const track of [EMPTY_SONG, CURRENT_SONG, EMPTY_SONG, CURRENT_SONG]) {
    f.changeTrack(track);
    await flushShareCommands();
  }
  const playerShares = f.contributions.filter((entry) => entry.id === 'player-share');
  assert.equal(playerShares.length, 3, '交替三次可分享应起三个替换句柄');
  assert.equal(playerShares[0].handle.active, false);
  assert.equal(playerShares[1].handle.active, false);
  assert.equal(playerShares[2].handle.active, true);

  f.dispose();
  for (const [index, entry] of playerShares.entries())
    assert.equal(
      entry.handle.disposeCalls,
      1,
      '替换句柄只能被 dispose 一次（第 ' + (index + 1) + ' 个重复回收）',
    );
});

test('A4 菜单项与两处 observeChanges 注册失败各留一条告警（宿主原因只有 parts 侧可读）', async (t) => {
  // 门：三处都直接 entryLeases.push(...)，注册失败（返回 null）完全静默。
  // 对照同文件播放栏替换的判空 + errorMessage 写法（grep 锚：播放栏分享替换未注册）。
  // 三处注册都在 activate() 里同步发生，必须先装捕获再激活
  const { lines, restore } = captureWarnings();
  const f = activateHost(t, {
    failRegistrations: ['share-card', 'detail-share', 'playback-side-share'],
  });
  await flushShareCommands();
  restore();
  assert.equal(f.observers.length, 0, '注册失败不应记下观察者');
  const relevant = lines.filter((line) => /注册失败|未注册/.test(line));
  assert.equal(relevant.length, 3, '三处失败各一条日志，实得：' + lines.join(' | '));
  // detail-share / playback-side-share 走 ctx.ui.parts，宿主在那上面挂了 errorMessage
  // （EchoPluginUiParts.h:21），所以这两条能带上宿主给的原因。
  for (const id of ['detail-share', 'playback-side-share'])
    assert.ok(
      relevant.some((line) => line.includes(id) && line.includes('A4 injected')),
      '日志需点明失败项 ' + id + ' 并带宿主原因',
    );
  // share-card 走 ctx.ui，而 EchoPluginUi 上没有任何 error 面 —— 借 parts.errorMessage 冒充本次原因
  // 会写出 `undefined`（菜单注册早于两处 observeChanges 失败）或上一次的部件错误（晚于）。
  // 所以这里用逐字相等，而不是「不含 A4 injected」：后者在早退路径上会被 undefined 版绕过。
  const menuLine = relevant.find((line) => line.includes('share-card'));
  assert.ok(menuLine, '菜单项注册失败也要留日志');
  assert.equal(
    menuLine,
    '[music-share-plus] 歌曲右键菜单项 share-card 注册失败，右键无「分享+」',
    '菜单项失败没有宿主原因可读，行尾不得再接任何 error 值：' + menuLine,
  );
});

test('A5 停用插件后在途的读取与注册失败不得再打日志', async (t) => {
  // 门：restoreShareLinkStyle / restoreResourceStyle / persistResourceStyle /
  // registerResourceShareHandler / registerKugouShareResolver 的 catch 漏了 `if (!disposed)`，
  // 禁用插件时把「操作被取消」当成真实故障刷进宿主日志。
  const reads = {
    'share-link-style': pendingOperation(),
    'share-resource-link-style': pendingOperation(),
  };
  const perms = [pendingOperation(), pendingOperation()];
  let permIndex = 0;
  const fail = (chain) => {
    chain.op.state = 3;
    chain.op.errorMessage = 'A5 injected rejection';
    chain.op.errorCode = 'Unavailable';
    chain.op.completed.emit();
  };
  const f = activateHost(t, {
    ioRead: (key) => (reads[key] ? reads[key].op : operation(undefined)),
    permissionRequest: () => (permIndex < perms.length ? perms[permIndex++].op : operation(true)),
  });
  await flushShareCommands();

  const { lines, restore } = captureWarnings();
  f.dispose();
  for (const chain of Object.values(reads)) fail(chain);
  for (const chain of perms) fail(chain);
  await flushShareCommands();
  restore();
  assert.deepEqual(lines, [], 'dispose 之后不得再打日志：' + lines.join(' | '));
});

test('A6 资源短链缓存按酷狗账号分档：换账号后不得复用上一账号的短链', async (t) => {
  // 门：resourceConceptCacheKey / resourceStandardCacheKey 只有 kind+targetId，
  // 而 signResource 里的 shareUid 进了 URL 却没进 key → 一次 activate 内切账号会串档。
  const f = activateHost(t, { request: () => conceptShortOk('https://t1.kugou.com/UidG8V2') });
  f.ctx.kugou.account = { userId: '10001' };
  await flushShareCommands();

  await openResource(f, RESOURCE_PLAYLIST);
  await flushShareCommands();
  assert.equal(f.requests.length, 1, '首次打开应签发一次');
  // 读侧必须能用同一个 key 命中写侧的条目，否则短链永远不会出现在文案里
  await f.commands.get('select-resource-style')({ id: 'kugou-concept' });
  await flushShareCommands();
  assert.ok(f.states.at(-1).resource.url.includes('UidG8V2'), f.states.at(-1).resource.url);

  // 同账号重复打开同一歌单：必须仍命中缓存
  await openResource(f, RESOURCE_PLAYLIST);
  await f.commands.get('select-resource-style')({ id: 'kugou-concept' });
  await flushShareCommands();
  assert.equal(f.requests.length, 1, '同账号同目标不得重签');

  // 换酷狗账号后再开同一歌单：旧条目不得复用
  f.ctx.kugou.account = { userId: '20002' };
  await openResource(f, RESOURCE_PLAYLIST);
  await flushShareCommands();
  assert.equal(f.requests.length, 2, '换账号必须重新签发（key 需含 uid 维度）');
});

const entrySource = () =>
  readFileSync(new URL('../plugins/music-share-plus/src/entry.ts', import.meta.url), 'utf8');

const cardDataSource = () =>
  readFileSync(new URL('../plugins/music-share-plus/src/cardData.ts', import.meta.url), 'utf8');

test('A7 javaUrlEncode 的 +→%20 反向替换已合并为 encodeURIComponent，且 URL 逐字不变', () => {
  // 门一（源码锁）：:955 / :1038 的 `javaUrlEncode(...).replace(/\+/g, '%20')` 是
  //   `encodeURIComponent → %20 换成 + → + 再换回 %20` 的往返，结果恒等于 encodeURIComponent，
  //   留着只会让人误以为这里真在做 Java 归一化。
  // 门二（注释准确性）：:874 的「等价实现」说法对 `!'()*~` 不成立，改掉。
  const source = cardDataSource();
  assert.ok(
    !source.includes(`javaUrlEncode(trim(input.name)).replace(/\\+/g, '%20')`),
    '仍存在 javaUrlEncode(...) 再 replace(+, %20) 的往返调用',
  );
  assert.ok(!/Java `URLEncoder\.encode` 的等价实现/.test(source), '「等价实现」注释未改口');
  // 保留字符必须仍按 encodeURIComponent 的原样输出（不编码 !'()*~），这是可见效果不变的证据
  const singer = buildKugouSingerUrl({ singerId: '27365', name: "陶喆 David+X (Y!)*'" });
  assert.equal(
    singer,
    'https://m.kugou.com/share/?share_type=singer&singerid=27365' +
      "&keyword=%E9%99%B6%E5%96%86%20David%2BX%20(Y!)*'&plat=0&privilege=1&showtype=2&chl=link",
  );
  const concept = buildKugouConceptSingerUrl({ singerId: '27365', name: 'A B+C', uid: '8899' });
  assert.ok(concept.includes('&keyword=A%20B%2BC&'), concept);
});

test('A8 t1 短链域名字面量收口到 KUGOU_CONCEPT_SHORT_HOST，输出逐字不变', () => {
  // 门：:716 的 m.kugou 归一分支就地写死 'https://t1.kugou.com/…'，绕开 :441 的常量。
  // （工作单另点的 :706 / :1235 是正则字面量，且 :1235 匹配的是 t\d+ 而非 t1，
  //   换成常量需要改成动态 RegExp，属语义重写，本轮不做——见报告「拒绝实施」小节。）
  const source = cardDataSource();
  assert.ok(
    !/return 'https:\/\/t1\.kugou\.com\/album\.html\?id=' \+/.test(source),
    ':716 仍在就地硬编码 t1 域名',
  );
  assert.ok(source.includes("KUGOU_CONCEPT_SHORT_HOST + 'album.html?id='"), '归一分支未改用常量');
  assert.equal(
    parseKugouChainResponse({
      status: 1,
      err_code: 0,
      data: { id: '', short_path: 'https://m.kugou.com/share/album.html?chain=c_AbCd1234' },
    }),
    'https://t1.kugou.com/album.html?id=c_AbCd1234',
  );
});

test('A13 A14 注释归位：存储键注释回到 RESOURCE_STYLE_KEY，失效的 SDK 同步说明改掉', () => {
  const source = entrySource();
  assert.match(
    source,
    /\/\*\* 宿主私有存储键：资源分享链接格式。 \*\/\n  const RESOURCE_STYLE_KEY = 'share-resource-link-style';/,
    '存储键注释没挂在 RESOURCE_STYLE_KEY 上',
  );
  assert.ok(
    !/\/\*\* 宿主私有存储键：资源分享链接格式。 \*\/\n  const RESOURCE_SHARE_IDS/.test(source),
    '注释仍错挂在 RESOURCE_SHARE_IDS 上',
  );
  assert.ok(!source.includes('新宿主接口尚未同步到共享 SDK'), 'A14 的失效注释未改写');
});

test('A15 RESOURCE_SHARE_IDS 与 ShareLinkStyle 同源，两个网页格式仍判为资源样式', async (t) => {
  const source = entrySource();
  const block = source.slice(
    source.indexOf('const RESOURCE_SHARE_IDS = new Set'),
    source.indexOf('];', source.indexOf('const RESOURCE_SHARE_IDS = new Set')),
  );
  assert.ok(!/'echomusicnext-web'/.test(block), '集合里仍写死 echomusicnext-web 字面量');
  assert.ok(!/'echomusic-web'/.test(block), '集合里仍写死 echomusic-web 字面量');

  // 行为侧：两个 id 依旧被认成资源样式（切格式会发布），否则这条 Set 是死的
  const f = activateHost(t, { request: () => conceptShortOk('https://t1.kugou.com/StyleG8V2') });
  await flushShareCommands();
  await openResource(f, RESOURCE_PLAYLIST);
  await flushShareCommands();
  for (const id of ['echomusicnext-web', 'echomusic-web']) {
    const statesBefore = f.states.length;
    assert.equal(await f.commands.get('select-resource-style')({ id }), id, id);
    await flushShareCommands();
    assert.ok(f.states.length > statesBefore, id + ' 必须仍触发资源状态发布');
    assert.equal(f.states.at(-1).resource.style, id);
  }
});

test('A16 测试注释锚点改为可 grep 符号，不再写死行号', () => {
  const self = readFileSync(new URL('./music-share-plus.test.mjs', import.meta.url), 'utf8');
  assert.ok(!/闭包状态（entry\.ts:218 起）/.test(self), '仍在用会漂移的 entry.ts:218 行号锚');
  // 把注释里声明的锚符号抠出来再去源文件里真找 —— 避免「断言字面量就在被测文本里」的自指恒真。
  const anchor = self.match(/闭包状态（grep 锚：entry\.ts 里的 (const [\w$]+)/);
  assert.ok(anchor, '闭包状态的注释里没有留下可 grep 的符号锚');
  const entry = readFileSync(
    new URL('../plugins/music-share-plus/src/entry.ts', import.meta.url),
    'utf8',
  );
  assert.ok(
    entry.includes(anchor[1] + ' = new Map'),
    '注释声明的锚 ' + anchor[1] + ' 在 entry.ts 里 grep 不到',
  );
});
