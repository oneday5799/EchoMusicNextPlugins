// 音乐分享+ —— 纯数据函数：模板清单、歌曲数据归一化、链接与文案构造、导出尺寸换算。
// 不依赖 SDK，也不被 QML 直接导入（入口会转出其中几个给分享弹窗用）。

import { md5Hex } from './md5.ts';
import { isKugouDigit, isKugouLowerCase, isKugouUpperCase } from './kugouUnicodeRanges.ts';

export interface CardTemplate {
  id: string;
  name: string;
  /** 相对插件 qml/ 目录的模板文件 */
  file: string;
  /** 卡片逻辑画布尺寸 */
  width: number;
  height: number;
}

/** 卡片模板（字母序即弹窗里的排列顺序，与原版目录扫描的顺序一致）。 */
export const CARD_TEMPLATES: readonly CardTemplate[] = [
  { id: 'aurora', name: '氛围', file: 'cards/AuroraCard.qml', width: 720, height: 1146 },
  { id: 'banner', name: '横幅', file: 'cards/BannerCard.qml', width: 720, height: 1146 },
  { id: 'glass', name: '毛玻璃', file: 'cards/GlassCard.qml', width: 720, height: 1146 },
  {
    id: 'kugou-album',
    name: '实体专辑',
    file: 'cards/KugouAlbumCard.qml',
    width: 720,
    height: 1146,
  },
  { id: 'kugou-camera', name: '相机', file: 'cards/KugouCameraCard.qml', width: 720, height: 1146 },
  {
    id: 'kugou-liquid',
    name: '液态玻璃',
    file: 'cards/KugouLiquidCard.qml',
    width: 720,
    height: 1146,
  },
  { id: 'kugou-nature', name: '自然', file: 'cards/KugouNatureCard.qml', width: 720, height: 1146 },
  {
    id: 'kugou-player',
    name: '播放器',
    file: 'cards/KugouPlayerCard.qml',
    width: 720,
    height: 1146,
  },
  {
    id: 'kugou-simple',
    name: '简洁卡片',
    file: 'cards/KugouSimpleCard.qml',
    width: 720,
    height: 1146,
  },
  { id: 'letter', name: '信笺', file: 'cards/LetterCard.qml', width: 720, height: 1146 },
  { id: 'tape', name: '磁带', file: 'cards/TapeCard.qml', width: 720, height: 1146 },
  { id: 'vinyl', name: '黑胶', file: 'cards/VinylCard.qml', width: 720, height: 1146 },
];

export const DEFAULT_TEMPLATE_ID = 'aurora';

export function findTemplate(id: unknown): CardTemplate | null {
  const wanted = typeof id === 'string' ? id : '';
  for (const template of CARD_TEMPLATES) if (template.id === wanted) return template;
  return null;
}

const SONG_HASH_RE = /^[a-f0-9]{32}$/i;

/** 酷狗歌曲 hash（32 位十六进制）；不是这个形状时返回空串。 */
export function normalizeHash(value: unknown): string {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SONG_HASH_RE.test(text) ? text : '';
}

// ---------- 文本 ----------

/** 秒数 → mm:ss；负数、NaN、Infinity 一律按 0 处理。 */
export function formatDuration(seconds: unknown): string {
  const numeric = Number(seconds);
  const finite = Number.isFinite(numeric) ? numeric : 0;
  const total = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(finite)));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return twoDigits(minutes) + ':' + twoDigits(rest);
}

/** 正整数 ID；空值、非法数字、小数、非正数、超出 JS safe integer 都返回空串。 */
export function positiveIntegerString(value: unknown): string {
  if (value == null || value === '') return '';
  const numeric = Number(trim(value));
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return '';
  return String(numeric);
}

/** 秒数 duration → 非负安全整数毫秒；非法 / 非有限数按 0，溢出钳制到 MAX_SAFE_INTEGER。 */
export function safeDurationSecondsToMs(value: unknown): number {
  const numeric = Number(trim(value));
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  const rawMilliseconds = numeric * 1000;
  if (!Number.isFinite(rawMilliseconds)) return Number.MAX_SAFE_INTEGER;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(rawMilliseconds));
}

function twoDigits(value: number): string {
  return value < 10 ? '0' + value : String(value);
}

/** 「2026年12月6日」 */
export function formatDateText(date: Date): string {
  return date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

function trim(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

/**
 * 歌名统一过滤：剥掉「任意文本 - 」前缀只保留后缀（与主程序 processSongTitle 同规则）。
 * `海市蜃楼 - 三叔说` → `三叔说`；无 ` - ` 分隔或仅剩一段时不处理。
 */
export function stripTitlePrefix(title: unknown): string {
  const text = trim(title);
  if (text.indexOf(' - ') >= 0) {
    const parts = text.split(' - ');
    if (parts.length > 1) {
      const rest = parts.slice(1).join(' - ').trim();
      if (rest) return rest;
    }
  }
  return text;
}

// ---------- 链接与文案 ----------

/** 宿主自有的分享页（与主程序「分享」复制出的链接同一落地页）。 */
export const SHARE_PAGE_URL = 'https://hoowhoami.github.io/EchoMusicNext/share/';
/** 卡片二维码用酷狗官方分享活动页（与官方歌曲卡片二维码同款）。 */
const KUGOU_SONG_PAGE_URL = 'https://h5.kugou.com/v2/v-5a15aeb1/index.html';

export function buildSongShareUrl(hash: unknown): string {
  return SHARE_PAGE_URL + '?type=song&id=' + encodeURIComponent(trim(hash));
}

/** album_audio_id 缺失或非法时仅带 hash。 */
export function buildSongQrUrl(hash: unknown, albumAudioId: unknown): string {
  const params = ['hash=' + encodeURIComponent(trim(hash))];
  const audioId = positiveIntegerString(albumAudioId);
  if (audioId) params.push('album_audio_id=' + audioId);
  return KUGOU_SONG_PAGE_URL + '?' + params.join('&');
}

/** 与宿主 ShareTarget::shareText 同一格式；歌名为空时不带「」。 */
export function buildShareText(title: unknown, url: unknown, sharer?: unknown): string {
  // 与 formatShareText 同一模板；不需要 share target id（分享文案只用 title + url）
  const target: ShareTarget = { type: 'song', id: '', title: trim(title) };
  const name = trim(sharer);
  if (name) target.sharer = name;
  return formatShareText(target, trim(url));
}

// ---------- EchoMusic 分享链接（参考 EchoMusic-main src/shared/share.ts） ----------
//
// 宿主 `parseShareTarget` 同时识别 `echomusic://` 与 `echomusicnext://` 协议，
// 以及 https://hoowhoami.github.io/EchoMusic/share/ 与 .../EchoMusicNext/share/ 两个网页基址。
// 这里提供纯函数构造各种链接格式；`SHARE_LINK_STYLES` 是弹窗「链接格式」可选项。

/** EchoMusic 自己的分享协议（EchoMusicNext 宿主也识别）。 */
export const SHARE_SCHEME = 'echomusic';
/** EchoMusicNext 宿主的分享协议。 */
export const ECHOMUSICNEXT_SHARE_SCHEME = 'echomusicnext';
/** EchoMusic 自己的分享落地页（宿主也识别 EchoMusicNext 的 SHARE_PAGE_URL）。 */
export const ECHOMUSIC_SHARE_WEB_BASE_URL = 'https://hoowhoami.github.io/EchoMusic/share/';

export type ShareResourceType =
  'song' | 'playlist' | 'artist' | 'album' | 'plugin' | 'listen-together';

export type ShareTargetQuery = Record<string, string>;

export interface ShareTarget {
  type: ShareResourceType;
  id: string;
  title?: string;
  sharer?: string;
  query?: ShareTargetQuery;
}

const SHARE_TYPE_LABELS: Record<ShareResourceType, string> = {
  song: '歌曲',
  playlist: '歌单',
  artist: '歌手',
  album: '专辑',
  plugin: '插件',
  'listen-together': '一起听房间',
};

const PLUGIN_SHARE_ID_RE = /^[a-zA-Z0-9._-]+$/;

function isShareResourceType(value: string): value is ShareResourceType {
  return (
    value === 'song' ||
    value === 'playlist' ||
    value === 'artist' ||
    value === 'album' ||
    value === 'plugin' ||
    value === 'listen-together'
  );
}

/** 酷狗歌曲分享 id：32 位十六进制 hash（与宿主 isSongShareId 同规则）。 */
export function isSongShareId(value: unknown): boolean {
  return normalizeHash(value) !== '';
}

/** 与宿主 validShareTarget 同规则：id 非空、≤512、不含 `/` 与 NUL；歌曲只认 32 位 hash；插件 id 限定字符集。 */
export function isValidShareTarget(target: ShareTarget): boolean {
  const id = trim(target.id);
  if (!id || id.length > 512 || id.indexOf('/') >= 0 || id.indexOf('\0') >= 0) return false;
  if (!isShareResourceType(target.type)) return false;
  if (target.type === 'song') return isSongShareId(id);
  if (target.type === 'plugin') return PLUGIN_SHARE_ID_RE.test(id);
  return true;
}

function normalizeShareQuery(query: Record<string, unknown> | undefined): ShareTargetQuery {
  const result: ShareTargetQuery = {};
  if (!query) return result;
  for (const key of Object.keys(query)) {
    const name = trim(key);
    const text = trim(query[key]);
    if (name && text) result[name] = text;
  }
  return result;
}

function encodeQuery(pairs: ReadonlyArray<readonly [string, string]>): string {
  return pairs
    .map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value))
    .join('&');
}

/**
 * `echomusic://song/<hash>` 形式（scheme 默认 echomusic，可换 echomusicnext）；
 * query 只保留非空项。与宿主 shareAppUrl / EchoMusic-main buildShareUrl 同规则。
 */
export function buildShareUrl(target: ShareTarget, scheme: string = SHARE_SCHEME): string {
  const id = trim(target.id);
  if (!isValidShareTarget(target)) throw new Error('Invalid share target');
  const urlScheme = trim(scheme) || SHARE_SCHEME;
  const query = normalizeShareQuery(target.query);
  const pairs = Object.keys(query).map((key) => [key, query[key]] as const);
  return (
    urlScheme +
    '://' +
    target.type +
    '/' +
    encodeURIComponent(id) +
    (pairs.length ? '?' + encodeQuery(pairs) : '')
  );
}

/**
 * 网页分享链接：无 query 时 `<base>?type=X&id=Y`；有 query 时 `<base>?target=<buildShareUrl 编码>`。
 * 与宿主 shareWebUrl / EchoMusic-main buildShareWebUrl 同规则。
 */
export function buildShareWebUrl(target: ShareTarget, webBaseUrl: string): string {
  const id = trim(target.id);
  if (!isValidShareTarget(target)) throw new Error('Invalid share target');
  const base = trim(webBaseUrl);
  const query = normalizeShareQuery(target.query);
  const appUrl = buildShareUrl(target);
  const pairs: ReadonlyArray<readonly [string, string]> =
    Object.keys(query).length === 0
      ? [
          ['type', target.type],
          ['id', id],
        ]
      : [['target', appUrl]];
  const joiner = base.indexOf('?') >= 0 ? '&' : '?';
  return base + joiner + encodeQuery(pairs);
}

/** 与宿主 shareText / EchoMusic-main buildShareText 同格式；sharer 默认 EchoMusic。 */
export function buildShareTextForTarget(target: ShareTarget, webBaseUrl: string): string {
  return formatShareText(target, buildShareWebUrl(target, webBaseUrl));
}

/** 分享文案 + 已选链接。 */
export function formatShareText(target: ShareTarget, url: string): string {
  const title = trim(target.title);
  const sharer = trim(target.sharer) || 'EchoMusic';
  const label = SHARE_TYPE_LABELS[target.type];
  const headline =
    sharer + ' 给你分享了' + label + (title ? '「' + title + '」' : '') + '，快去看看吧';
  return headline + '\n' + trim(url);
}

// ---------- 歌曲分享链接格式可选导出 ----------

/** 歌曲分享链接输出格式：EchoMusicNext / EchoMusic 网页分享链接（宿主均可识别）+ 酷狗标准版 / 概念版。 */
export type ShareLinkStyle =
  'echomusicnext-web' | 'echomusic-web' | 'kugou-standard' | 'kugou-concept';

/** EchoMusicNext 网页分享格式 id（宿主识别 collection/… 目标 id）。 */
export const ECHOMUSICNEXT_WEB_STYLE: ShareLinkStyle = 'echomusicnext-web';
/** EchoMusic 官方网页分享格式 id。 */
export const ECHOMUSIC_WEB_STYLE: ShareLinkStyle = 'echomusic-web';

/**
 * 酷狗概念版：复制与二维码相同的短链。插件自签 sharesong.php 换 `t1.kugou.com` 短链
 * （`kugouConceptCache`）；签发失败回退二维码长链（h5.kugou.com `?hash=…&album_audio_id=…`），
 * 与 QR 长链回退一致；官方「酷狗概念版」文案模板 `分享…（@酷狗概念版）`。
 */
export const KUGOU_CONCEPT_STYLE = 'kugou-concept';

/**
 * 酷狗标准版：官方 20.9.0 客户端的「复制链接」行为——官方原文案 `分享…（@酷狗音乐）`。
 * 插件自签 sharesong.php（`buildKugouChainRequest` + `buildKugouSignature` + md5；
 * 设备 mid/dfid 持久化，服务端不校验真实性）换 `m.kugou.com/share/song.html?chain=…` chain 短链
 * （`kugouChainCache`）；签发失败回退 `buildKugouStandardShareFallbackUrl`.
 */
export const KUGOU_STANDARD_STYLE = 'kugou-standard';

export interface ShareLinkStyleInfo {
  id: ShareLinkStyle;
  name: string;
}

export const SHARE_LINK_STYLES: readonly ShareLinkStyleInfo[] = [
  { id: ECHOMUSICNEXT_WEB_STYLE, name: 'EchoMusicNext' },
  { id: ECHOMUSIC_WEB_STYLE, name: 'EchoMusic' },
  { id: KUGOU_STANDARD_STYLE, name: '酷狗标准版' },
  { id: KUGOU_CONCEPT_STYLE, name: '酷狗概念版' },
];

/** 首次安装默认 EchoMusicNext；之后由入口从宿主私有存储恢复上次设置。 */
export const DEFAULT_SHARE_LINK_STYLE: ShareLinkStyle = ECHOMUSICNEXT_WEB_STYLE;

export function findShareLinkStyle(id: unknown): ShareLinkStyleInfo | null {
  const wanted = typeof id === 'string' ? id : '';
  for (const style of SHARE_LINK_STYLES) if (style.id === wanted) return style;
  return null;
}

/** 参与分享链接构造的歌曲字段（title/artist 用于分享文案，hash/albumAudioId/albumId/duration 用于链接）。 */
export interface SongShareInput {
  title?: unknown;
  artist?: unknown;
  hash: unknown;
  albumAudioId?: unknown;
  albumId?: unknown;
  /** 时长（秒）；kugou-standard `ifs`.`timelen`. */
  duration?: unknown;
  /** kugou-concept `source_id`. */
  sourceId?: unknown;
  /** kugou-concept `ai_song_id`. */
  aiSongId?: unknown;
  /** 分享者；空时 `EchoMusic`. */
  sharer?: unknown;
}

/** 歌曲 → ShareTarget：id 为小写 32 位 hash；albumAudioId 为正数时放入 query（与宿主 shareSong 同规则）。 */
export function buildSongShareTarget(song: SongShareInput): ShareTarget {
  const hash = normalizeHash(song.hash);
  if (!hash) throw new Error('Invalid song share target');
  const query: ShareTargetQuery = {};
  const albumAudioId = positiveIntegerString(song.albumAudioId);
  if (albumAudioId) query.albumAudioId = albumAudioId;
  const target: ShareTarget = { type: 'song', id: hash };
  const title = trim(song.title);
  if (title) target.title = title;
  if (Object.keys(query).length) target.query = query;
  return target;
}

/**
 * 酷狗概念版长链（h5 落地页）。
 * 它既是 `url` 签发参数的原型，也是短链签发失败时的回退值。
 * 反查 5.3.21 `com.kugou.framework.share.protocol.q.f()`：
 *   https://h5.kugou.com/v2/v-5a15aeb1/index.html?hash=…&album_id=…&album_audio_id=…
 * （前半段可被 KGConfigKeys.Qc/Rc 覆盖，默认即此地址）
 */
export function buildKugouQrUrl(song: SongShareInput): string {
  const hash = normalizeHash(song.hash);
  if (!hash) throw new Error('Invalid song share target');
  const params: string[] = ['hash=' + encodeURIComponent(hash)];
  const albumId = positiveIntegerString(song.albumId);
  if (albumId) params.push('album_id=' + albumId);
  const audioId = positiveIntegerString(song.albumAudioId);
  if (audioId) params.push('album_audio_id=' + audioId);
  const sourceId = positiveIntegerString(song.sourceId);
  if (sourceId) params.push('source_id=' + sourceId);
  const aiSongId = positiveIntegerString(song.aiSongId);
  if (aiSongId) params.push('ai_song_id=' + aiSongId);
  return KUGOU_SONG_PAGE_URL + '?' + params.join('&');
}

// ---------- 酷狗标准版 ----------
//
// **MCP 真实反查** standard APK `com.kugou.android` 20.9.0（versionCode 20909）：
// 反查 `SongShareDelegate.b0()`：它用 `ShareUtils.buildShareSongLink` 在 kugou 资源 `igf` 的 `ifs` 模板上追加；
// 资源 `igf`（resource 0x7f122fe2）模板**逐字核实**：
//   http://m.kugou.com/weibo/?action=single&filename=%1$s&hash=%2$s&issoft=1&timelen=%3$d&chl=%4$s&MicroBlog=2&album_id=%5$s
//   %1$s filename(q6.c(title))  %2$s hash  %3$d timelen(shareSong.n=getDuration)
//   %4$s chl="link"  %5$s album_id
// `m.kugou.com/weibo` 前缀、`ifs` 模板与 `timelen` 参数**均已核实**；**这条长链**
// 只是**请求 sharesong.php 之前的中间长链**，官方客户端从不展示它：客户端把它发给
// gateway.kugou.com/t.service/app/sharesong.php 换回 chain 短链后再贴进文案。
//
// 实测（2026-12）各形态的可访问性：
//   m.kugou.com/share/?action=single&…     手机 200 能解析歌名；桌面 302 → www.kugou.com/song/.html
//                                          （id 为空）→ 404「网址不正确或已过期」
//   m.kugou.com/share/song.html?hash=…&album_audio_id=…   触发「酷狗安全验证」，拿不到歌曲
//   www.kugou.com/mixsong/<id>.html        302 到首页
//   www.kugou.com/song/#hash=…             SPA 壳，无歌曲数据
//   m.kugou.com/share/song.html?chain=…    官方 `sharesong` 签发回来的短链形态。
//   www.kugou.com/share/<chain>.html      ✅ 可用.
//
// chain 由 sharesong.php 签发，签名算法已从 APK 完整还原（见下），且实测**不需要真实设备指纹**：
// mid/dfid 只要非空且参与签名即可，服务端不校验其真实性。因此插件可以自行签发 chain。
//
// 官方请求参数（WeiXinLinkFetcher.h）：
//   cmid=5  md5=md5("kgclientshare"+hash)  bussiness=song  is_short=1  url=<长链>
//   hash=<hash>  pid=android  area_code=1  appid=3116  clientver=11440
//   clienttime=<unix 秒>  mid  uuid  dfid  signature
// 签名 = md5(salt + 排序串 + salt)，salt=LnT6xpN3khm36zse0QzvmgTZ3waWdRSA，
// 排序串 = 按 key 升序把 k=v **直接相连（无分隔符）**；url 参与签名时用原文，传输时才编码。
//
// **MCP 真实反查** concept APK `com.kugou.android.lite` 5.3.21（versionCode 11621）：
// `q.f(hash, album_id, album_audio_id, ai_song_id)` 生成 h5 v-5a15aeb1 `url`：
//   hash=…&album_id=…&album_audio_id=…（album_audio_id>0）&ai_song_id=…（>0）&source_id=…
// `&album_id=` 恒拼接（未知时留空）；`album_id` + 纯 hash + `source_id` 的组合官方也会用到
// `q.e(ShareSong)` uses `shareSong.g/hash`, `shareSong.k()/album_id`, `shareSong.F/album_audio_id`, `shareSong.H/ai_song_id`;
// `WeiXinLinkFetcher.c(url, hash, j2.a(), "song", chl)` → sharesong.php；文案后缀固定 `（@酷狗概念版）`。
// **插件目前只带 hash + album_audio_id；`album_id` / `ai_song_id` / `source_id` 未验证服务端需求。**
//
// 概念版 5.3.21（com.kugou.android.lite）走**同一个** sharesong.php，签名算法完全相同：
//   - 盐来自 SystemUtils.e0()，读取 CommonConfigKeys.iE，**为空时回退同一个常量**
//   - 签名 = m2.i(e0 + 排序串 + e0)（m2.i 即 MD5 hex），排序串来自 ParamGenerator.X(Map)，规则同上
//   - 参数集一致（cmid/md5/bussiness/is_short/url/hash/pid/area_code/appid/clienttime/mid/uuid/dfid/clientver），
//     另外把 chl 也放进签名参数；appid 默认 0xc2c=3116，area_code 默认 "1"，clientver=11621
//   - `url` 换成概念版落地页（q.f），出网前再套一次 URLEncoder(+=%20)
// 服务端**按 url 模板决定返回哪种短链**：标准版 `short_path=m.kugou.com/share/song.html?chain=…`.
// 概念版 → short_path=https://t1.kugou.com/<id>。所以插件只需换 url 就能拿到 t1 短链。

/** 酷狗标准版分享页（chain 短链的落地页）。 */
const KUGOU_STANDARD_SHARE_URL = 'https://m.kugou.com/share/song.html';
/** 酷狗概念版短链域名（sharesong.php 按 url 模板决定返回 t1 还是 chain）。 */
export const KUGOU_CONCEPT_SHORT_HOST = 'https://t1.kugou.com/';
/** 官方客户端复制链接时固定传的渠道标识。 */
const KUGOU_STANDARD_CHANNEL = 'link';
/** 官方模板里歌手缺失时的占位串（资源 2131899637）；相等时降级为无歌手模板。 */
const KUGOU_UNKNOWN_SINGER = '未知歌手';

/** 签发 chain 的接口（APK 反查：WeiXinLinkFetcher$b.getUrl）。 */
export const KUGOU_SHARE_SONG_API = 'https://gateway.kugou.com/t.service/app/sharesong.php';
/** 签名盐（APK 反查：CommonConfigKeys.d11，与宿主 signature.rs 的 android salt 一致）。 */
export const KUGOU_SIGNATURE_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
/** 官方 20.9.0 的 appid / clientver。 */
const KUGOU_STANDARD_APPID = '3116';
const KUGOU_STANDARD_CLIENTVER = '11440';

/** Kugou `q6.c()` 的字符串编码；之后 `WeiXinLinkFetcher` 会再做一层 URL 编码。 */
function kugouPercentEncode(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charAt(i);
    const code = value.charCodeAt(i);
    if (isKugouDigit(code) || isKugouLowerCase(code) || isKugouUpperCase(code)) {
      out += ch;
      continue;
    }
    if (code < 256) {
      const hex = code.toString(16);
      out += '%' + (hex.length === 1 ? '0' : '') + hex;
    } else {
      out += '%u' + code.toString(16);
    }
  }
  return out;
}

/**
 * 官方 `ifs` 模板长链（内部用：**只**作为 sharesong.php 的 `url` 参数）。
 * 参数顺序与官方一致；`album_id` 缺失时省略（官方模板该位为空串）。
 * 注意：这是 sharesong.php 的**中间链接**，不作为可展示链接；
 * sharesong.php 签发失败时 `shareUrlForStyle` / `buildKugouStandardText` 回退 `buildKugouStandardShareFallbackUrl`.
 */
export function buildKugouStandardUrl(song: SongShareInput): string {
  const hash = normalizeHash(song.hash);
  if (!hash) throw new Error('Invalid song share target');
  // `timelen` 单位=毫秒（真实 kugou 分享 `timelen=263444` 对应 4m23s）；`SongShareInput.duration` 为秒
  const durationMs = safeDurationSecondsToMs(song.duration);
  const params: string[] = [
    'action=single',
    'filename=' + kugouPercentEncode(trim(song.title)),
    'hash=' + hash,
    'issoft=1',
    'timelen=' + durationMs,
    'chl=' + KUGOU_STANDARD_CHANNEL,
    'MicroBlog=2',
  ];
  const albumId = positiveIntegerString(song.albumId);
  if (albumId) params.push('album_id=' + albumId);
  return 'http://m.kugou.com/weibo/?' + params.join('&');
}

/**
 * sharesong.php 签发失败时的用户可点长链（**不用 `m.kugou.com/weibo`**）。
 * `m.kugou.com/share/?action=single&filename&hash&issoft=1&timelen&chl&MicroBlog=2&album_id`：
 * 移动 UA + 正确 `filename` 已实测可出歌；`filename` `<歌手>-<歌名>`, `timelen`.
 */
export function buildKugouStandardShareFallbackUrl(song: SongShareInput): string {
  const hash = normalizeHash(song.hash);
  if (!hash) throw new Error('Invalid song share target');
  const title = trim(song.title);
  const singer = trim(song.artist);
  const knownSinger = singer && singer !== KUGOU_UNKNOWN_SINGER;
  const filename = (knownSinger ? singer + '-' : '') + title;
  const durationMs = safeDurationSecondsToMs(song.duration);
  const params: string[] = [
    'action=single',
    'filename=' + encodeURIComponent(filename),
    'hash=' + hash,
    'issoft=1',
    'timelen=' + durationMs,
    'chl=' + KUGOU_STANDARD_CHANNEL,
    'MicroBlog=2',
  ];
  const albumId = positiveIntegerString(song.albumId);
  if (albumId) params.push('album_id=' + albumId);
  return 'https://m.kugou.com/share/?' + params.join('&');
}

/** 把官方 chain 落地页（m.kugou.com/share/song.html?chain=…）重拼成规范形态；其它链接原样返回。 */
function normalizeKugouChainShareUrl(url: unknown): string {
  const path = trim(url);
  const match = /^https:\/\/m\.kugou\.com\/share\/song\.html\?chain=([0-9A-Za-z]{4,32})$/i.exec(
    path,
  );
  if (match) return buildKugouChainUrl(match[1]);
  return path;
}

/** 长链 → chain 短链；服务端失败时返回空串（调用方回退）。 */
export function buildKugouChainUrl(chain: unknown): string {
  const code = trim(chain);
  if (!/^[0-9A-Za-z]{4,32}$/.test(code)) return '';
  return KUGOU_STANDARD_SHARE_URL + '?chain=' + code;
}

/** 设备标识：签名要求非空，服务端不校验真实性；插件无宿主指纹，故用随机串。 */
export interface KugouDeviceIdentity {
  mid: string;
  dfid: string;
  uuid: string;
}

/**
 * 生成一套设备标识。32 位十六进制的 mid 是酷狗客户端的常见形态；
 * dfid 是 20 位十六进制。uuid 固定 "-"（与宿主的 Android lite 传输一致）。
 */
export function makeKugouIdentity(random?: () => number): KugouDeviceIdentity {
  const next = random || Math.random;
  const hex = (length: number): string => {
    let out = '';
    while (out.length < length) out += Math.floor(next() * 16).toString(16);
    return out.slice(0, length);
  };
  return { mid: hex(32), dfid: hex(20), uuid: '-' };
}

/** 签名排序串：按 key 升序把 k=v 直接相连（无分隔符，APK 的 ParamGenerator.x0）。 */
export function buildKugouSignString(params: Record<string, string | number>): string {
  const keys = Object.keys(params)
    .filter((key) => key !== '')
    .sort();
  let out = '';
  for (const key of keys) out += key + '=' + String(params[key]);
  return out;
}

/** 计算 sharesong.php 的 signature. */
export function buildKugouSignature(params: Record<string, string | number>): string {
  return md5Hex(KUGOU_SIGNATURE_SALT + buildKugouSignString(params) + KUGOU_SIGNATURE_SALT);
}

/** 一次 chain 签发所需的完整请求（GET，query 已排好序；专辑 generate/common 为 POST+JSON body）。 */
export interface KugouChainRequest {
  url: string;
  headers: Record<string, string>;
  /** POST body（generate/common 用；GET 请求省略）。 */
  body?: string;
  /** HTTP 方法（默认 GET）。 */
  method?: 'GET' | 'POST';
}

/** 酷狗客户端版本：决定 url 模板与 clientver，进而决定签发哪种短链。 */
export type KugouEdition = 'standard' | 'concept';

/** 概念版落地页参数前缀（`q.f()` 模板 + `WeiXinLinkFetcher.d()` 追加的固定尾串）。 */
const KUGOU_CONCEPT_CLIENTVER = '11621';

/**
 * 构造 sharesong.php 的签发请求（URL 级：任意落地页 + 任意真实歌曲 hash）。
 * `url` 参数参与签名时用原文，出网时用 encodeURIComponent 编码（与 APK 顺序一致）。
 *
 * 两个版本只有 `url` 模板与 `clientver` 不同：
 *   - standard：`url` = m.kugou.com/weibo 中间长链 → 返回 `id`，落地页 `m.kugou.com/share/song.html?chain=`.
 *   - concept ：`url` = h5.kugou.com/v2/v-5a15aeb1 概念版落地页 → 返回 `id`，落地页 `t1.kugou.com/<id>`
 * 签名盐、排序串规则、其余参数完全一致。
 *
 * `bussiness`：单曲分享官方传 `song`；歌单/歌手分享官方传空串（实测两者均可签发，
 * 服务端只按 url 模板决定返回哪种短链，hash 必须是真实存在的歌曲 hash——随机串会
 * 报 err_code=31001「no storage file」）。
 */
export function buildKugouShortLinkRequest(
  targetUrl: string,
  hash: string,
  identity: KugouDeviceIdentity,
  nowSeconds?: number,
  edition: KugouEdition = 'concept',
  bussiness = '',
): KugouChainRequest {
  const signedHash = normalizeHash(hash);
  if (!signedHash) throw new Error('Invalid song share target');
  const mid = trim(identity.mid);
  const dfid = trim(identity.dfid);
  if (!mid || !dfid) throw new Error('Invalid kugou device identity');
  const clienttime = String(Math.floor(nowSeconds ?? Date.now() / 1000));
  const concept = edition === 'concept';

  // 参与签名的参数：url 用原文
  const signParams: Record<string, string | number> = {
    cmid: 5,
    md5: md5Hex('kgclientshare' + signedHash),
    bussiness,
    is_short: 1,
    url: targetUrl,
    hash: signedHash,
    pid: 'android',
    area_code: '1',
    appid: KUGOU_STANDARD_APPID,
    clienttime,
    mid,
    uuid: trim(identity.uuid) || '-',
    dfid,
    clientver: concept ? KUGOU_CONCEPT_CLIENTVER : KUGOU_STANDARD_CLIENTVER,
  };
  // 概念版 APK 还会把 chl 放进签名参数（标准版不放）；两版实测均可省略，
  // 但保持与官方一致以便服务端行为稳定。
  if (concept) signParams.chl = KUGOU_STANDARD_CHANNEL;
  const signature = buildKugouSignature(signParams);

  // 出网参数：url 编码
  const query: Record<string, string> = {};
  for (const key of Object.keys(signParams)) query[key] = String(signParams[key]);
  query.url = encodeURIComponent(targetUrl);
  query.signature = signature;

  const search = Object.keys(query)
    .sort()
    .map((key) => key + '=' + query[key])
    .join('&');
  return {
    url: KUGOU_SHARE_SONG_API + '?' + search,
    headers: {
      clienttime,
      mid,
      uuid: query.uuid,
      dfid,
      'User-Agent': concept
        ? 'Android9-AndroidPhone-11621-130-0-link-0-System_Utils'
        : 'Android9-AndroidPhone-20900-130-0-link-0-System_Utils',
    },
  };
}

/**
 * 构造 sharesong.php 的签发请求（歌曲级便捷封装）。
 *
 * `hashOnly` 只对概念版有效：落地页省略 `album_audio_id`。
 * `album_audio_id` 与 hash 不匹配时服务端会报 err_code=31001；`hashOnly` 重试去掉 `album_audio_id`。
 * 概念版落地页由 APK `q.f` 拼装，`album_id` 恒带（未知时为空串）。
 */
export function buildKugouChainRequest(
  song: SongShareInput,
  identity: KugouDeviceIdentity,
  nowSeconds?: number,
  edition: KugouEdition = 'standard',
  hashOnly = false,
): KugouChainRequest {
  const hash = normalizeHash(song.hash);
  if (!hash) throw new Error('Invalid song share target');
  const concept = edition === 'concept';
  const target = concept
    ? hashOnly
      ? KUGOU_SONG_PAGE_URL + '?hash=' + hash
      : buildKugouQrUrl(song)
    : buildKugouStandardUrl(song);
  return buildKugouShortLinkRequest(target, hash, identity, nowSeconds, edition, 'song');
}

/** 解析 sharesong.php 响应：成功返回短链，失败返回空串。歌曲与专辑短链都识别。 */
export function parseKugouChainResponse(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const envelope = data as { status?: unknown; err_code?: unknown; data?: unknown };
  if (Number(envelope.err_code) !== 0) return '';
  const inner = envelope.data;
  if (!inner || typeof inner !== 'object') return '';
  const record = inner as { id?: unknown; short_path?: unknown };
  // 概念版：服务端直接给 t1.kugou.com 短链
  const path = trim(record.short_path);
  if (/^https:\/\/t1\.kugou\.com\/[0-9A-Za-z]{4,32}$/i.test(path)) return path;
  // 标准版专辑：服务端给 t<1|3|4>.kugou.com/album.html?id=<短码>（专辑专属短链，原样保留；
  // 实测 t1/t3/t4 随参数轮换，真实 App 20.9.0 捕获为 t1 形态）
  const albumShort = /^https:\/\/t\d+\.kugou\.com\/album\.html\?id=([0-9A-Za-z_]{4,40})$/i.exec(
    path,
  );
  if (albumShort) return albumShort[0];
  // m.kugou.com/share/album.html?chain=… 形态归一到 t 域 album 短链
  const mAlbumChain =
    /^https:\/\/m\.kugou\.com\/share\/album\.html\?chain=([0-9A-Za-z_]{4,40})$/i.exec(path);
  if (mAlbumChain) return KUGOU_CONCEPT_SHORT_HOST + 'album.html?id=' + mAlbumChain[1];
  // 标准版歌曲：用 id 拼 chain 落地页
  const byId = buildKugouChainUrl(record.id);
  if (byId) return byId;
  // 标准版歌曲短链：m.kugou.com/share/song.html?chain=… 与 www.kugou.com/share/<chain>.html
  // 两种形态都归一到 chain 落地页
  const mKugou = /^https:\/\/m\.kugou\.com\/share\/song\.html\?chain=([0-9A-Za-z]{4,32})$/i.exec(
    path,
  );
  if (mKugou) return buildKugouChainUrl(mKugou[1]);
  const webKugou = /^https:\/\/www\.kugou\.com\/share\/([0-9A-Za-z]{4,32})(?:\.html)?$/i.exec(path);
  return webKugou ? buildKugouChainUrl(webKugou[1]) : '';
}

/**
 * 酷狗分享文案共用模板：`{sharer}分享了{singer}的单曲《{title}》，快去听听吧
{link} {suffix}`.
 * 链接优先用 `url`，为空时回退 `fallbackLink()`；歌手缺失或为官方占位「未知歌手」时降级为「单曲《…》」。
 */
function buildKugouShareText(
  song: SongShareInput,
  url: string | undefined,
  suffix: string,
  fallbackLink: () => string,
): string {
  const link = trim(url) || fallbackLink();
  const title = trim(song.title);
  const singer = trim(song.artist);
  const sharer = trim(song.sharer) || 'EchoMusic';
  const singerPart = singer && singer !== KUGOU_UNKNOWN_SINGER ? singer + '的单曲' : '单曲';
  const headline = sharer + '分享了' + singerPart + '《' + title + '》，快去听听吧\n';
  return headline + link + ' ' + suffix;
}

/**
 * 酷狗标准版分享文案：官方 `SongShareDelegate.shareLink()` 同一模板。
 *   `%sharer分享了%s的单曲《%s》，快去听听吧
%s （@酷狗音乐）`
 *   `%sharer分享了单曲《%s》，快去听听吧
%s （@酷狗音乐）`   ← 歌手为空或「未知歌手」时
 * 注意全角《》（）与「》」后无空格、「（」前有半角空格。
 */
export function buildKugouStandardText(song: SongShareInput, url?: string): string {
  return buildKugouShareText(
    song,
    url ? normalizeKugouChainShareUrl(url) : undefined,
    '（@酷狗音乐）',
    () => buildKugouStandardShareFallbackUrl(song),
  );
}

/**
 * 酷狗概念版分享文案：与标准版同一模板，只把品牌标识换成概念版。
 *   `%sharer分享了%s的单曲《%s》，快去听听吧
%s （@酷狗概念版）`
 *   `%sharer分享了单曲《%s》，快去听听吧
%s （@酷狗概念版）`   ← 歌手为空或「未知歌手」时
 * 反查 5.3.21 `com.kugou.android.lite`：`jr.a.Y1()` 的歌词分享用
 * `（@酷狗概念版）`（全角括号，与标准版 `（@酷狗音乐）` 同构）。
 */
export function buildKugouConceptText(song: SongShareInput, url?: string): string {
  return buildKugouShareText(song, url, '（@酷狗概念版）', () => buildKugouQrUrl(song));
}

/**
 * 按链接格式输出分享链接。酷狗概念版/标准版的短链需异步请求，
 * 这里返回同步回退值（概念版=二维码长链，标准版=用户可点 `buildKugouStandardShareFallbackUrl`）。
 * 需要真正短链时由入口异步补发后重新发布。
 */
export function shareUrlForStyle(
  song: SongShareInput,
  styleId: unknown,
  kugouChain?: string,
): string {
  const style = findShareLinkStyle(styleId)?.id ?? DEFAULT_SHARE_LINK_STYLE;
  const hash = normalizeHash(song.hash);
  if (!hash) throw new Error('Invalid song share target');
  if (style === KUGOU_STANDARD_STYLE)
    return kugouChain
      ? normalizeKugouChainShareUrl(kugouChain)
      : buildKugouStandardShareFallbackUrl(song);
  // 概念版：短链签发成功后用它，否则退回 h5 落地页长链
  if (style === KUGOU_CONCEPT_STYLE) return trim(kugouChain) || buildKugouQrUrl(song);
  if (style === 'echomusicnext-web') return buildSongShareUrl(hash);
  return buildShareWebUrl(buildSongShareTarget(song), ECHOMUSIC_SHARE_WEB_BASE_URL);
}

/** 按链接格式输出分享文案；与宿主 shareText 同格式。酷狗两版用官方原文案。 */
export function shareTextForStyle(
  song: SongShareInput,
  styleId: unknown,
  kugouChain?: string,
): string {
  const style = findShareLinkStyle(styleId)?.id ?? DEFAULT_SHARE_LINK_STYLE;
  if (style === KUGOU_STANDARD_STYLE) return buildKugouStandardText(song, kugouChain);
  if (style === KUGOU_CONCEPT_STYLE) return buildKugouConceptText(song, kugouChain);
  if (style === 'echomusicnext-web')
    return buildShareText(trim(song.title), shareUrlForStyle(song, style, kugouChain), song.sharer);
  const target = buildSongShareTarget(song);
  target.sharer = trim(song.sharer) || undefined;
  return buildShareTextForTarget(target, ECHOMUSIC_SHARE_WEB_BASE_URL);
}

// ---------- 歌单 / 歌手分享 ----------
//
// **MCP 真实反查** standard APK `com.kugou.android` 20.9.0（versionCode 20909）：
// 歌单分享 `protocol/c.d()` 客户端本地拼 URL，签名 `md5(URLEncoder.encode(排序串)+"zKHj&*l6")`
// （盐 `zKHj&*l6`，与单曲分享的 `kgclientshare` 不同）；歌手分享 `protocol/c.j("singer", …)`
// 无签名直接拼 query。两者都不需要服务端短链请求（详见
// `酷狗音乐_20.9.0_歌单与歌手分享逆向分析.md`）。

/** 歌单分享签名盐（protocol/c.c；仅旧 zlist 回退路径使用）。 */
const KUGOU_PLAYLIST_SIGN_SALT = 'zKHj&*l6';
/**
 * 歌单分享解析入口（服务端同款格式）：`share/?share_type=songlist&gcid=<global_id>&src_cid=…&uid=…&chl=message&iszlist=1`。
 * 服务端把宿主 global_id（collection_…）解析为真实 gcid 后 302 到 www.kugou.com 歌单页
 * （20.9.0 实测：collection_3_589524259_26_0 → gcid_3zb7tta9zqz087，200）。
 */
const KUGOU_SONGLIST_SHARE_URL = 'https://m.kugou.com/share/?share_type=songlist';
/** 旧版 zlist 落地页（protocol/c.b；gcid 缺失时的回退路径）。 */
const KUGOU_PLAYLIST_SHARE_URL = 'https://m.kugou.com/share/zlist.html';
/** 歌手分享落地页（protocol/c.j("singer", …)）。 */
const KUGOU_SINGER_SHARE_URL = 'https://m.kugou.com/share/';
/** 专辑分享落地页（share_type=album；sharesong.php 的 url 模板）。 */
const KUGOU_ALBUM_SHARE_URL = 'https://m.kugou.com/share';
/** 官方渠道标识（与单曲分享一致）。 */
const KUGOU_RESOURCE_CHANNEL = 'link';
/** 签名参与参数：global_collection_id 仅当非空才进签名集（易错点 6）。 */
const KUGOU_PLAYLIST_SIGN_KEYS = ['_t', 'global_collection_id', 'listid', 'token', 'type', 'uid'];

/** 歌单分享输入：签名参数 + 展示字段。 */
export interface PlaylistShareInput {
  /** 歌单 id（creator_list_id / public_id）。 */
  listId: string;
  /** 全局集合 id（collection_*）；空时不进 URL 与签名。 */
  globalCollectionId?: string;
  /** 分享者 uid（签名必需；服务端不校验真实性）。 */
  uid: string;
  /** 分享类型（官方默认 1）。 */
  type: number;
  /** 分享 token（客户端生成；服务端不校验）。 */
  token: string;
  /** 歌单名。 */
  name: string;
  /** 创建者名；为空时降级无主模板。 */
  owner?: string;
  /** 「我喜欢」/「喜欢的音乐」歌单封面；其余歌单不传。 */
  cover?: string;
}

/** 歌手分享输入。 */
export interface SingerShareInput {
  /** 酷狗歌手 id。 */
  singerId: string;
  /** 歌手名（keyword 参数，URLEncoder 编码）。 */
  name: string;
}

/**
 * Java `URLEncoder.encode` 的**近似**实现：空格 → `+`，其余同 `encodeURIComponent`。
 * 差异只在 `!'()~` —— Java 侧编成 `%21%27%28%29%7E`，这里原样保留（Java 不编 `*`、`-`、`_`、`.`，
 * 与 encodeURIComponent 在这几个上一致）。
 * 只用于签名拼接（`buildKugouPlaylistSign`）；需要 `%20` 形态的 keyword 直接用 `encodeURIComponent`。
 */
function javaUrlEncode(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, '+');
}

/**
 * 歌单分享签名（protocol/b.b）：
 * 排序串按 key 字典序 "k1v1k2v2" 直接相连，先 URLEncoder 再拼盐，取 MD5。
 * 参与签名集：listid / global_collection_id(仅当非空) / uid / type / token / _t。
 */
export function buildKugouPlaylistSign(input: PlaylistShareInput, nowSeconds?: number): string {
  const params: Record<string, string> = {
    listid: trim(input.listId),
    uid: trim(input.uid),
    type: String(Math.max(0, Math.trunc(Number(input.type) || 0))),
    token: trim(input.token),
    _t: String(Math.floor(nowSeconds ?? Date.now() / 1000)),
  };
  const gcid = trim(input.globalCollectionId);
  if (gcid) params.global_collection_id = gcid;
  let concat = '';
  for (const key of KUGOU_PLAYLIST_SIGN_KEYS) {
    const value = params[key];
    if (value === undefined) continue;
    concat += key + value;
  }
  return md5Hex(javaUrlEncode(concat) + KUGOU_PLAYLIST_SIGN_SALT);
}

/**
 * 歌单分享 URL。20.9.0 真实分享捕获为服务端同款格式（无签名）：
 *   m.kugou.com/share/?share_type=songlist&gcid=<global_id>&src_cid=<global_id>&uid=<uid>&chl=message&iszlist=1
 * 服务端把 global_id（collection_…）解析为真实 gcid 后 302 到 www.kugou.com 歌单页。
 * 无 gcid 时回退旧版 zlist 本地签名 URL（protocol/c.d，盐 zKHj&*l6，kugou_code 尾追加）。
 */
export function buildKugouPlaylistUrl(input: PlaylistShareInput, nowSeconds?: number): string {
  const listId = trim(input.listId);
  const uid = trim(input.uid);
  if (!listId || !uid) throw new Error('Invalid playlist share input');
  const globalCollectionId = trim(input.globalCollectionId);
  if (globalCollectionId.startsWith('collection_')) {
    return (
      KUGOU_SONGLIST_SHARE_URL +
      '&gcid=' +
      encodeURIComponent(globalCollectionId) +
      '&src_cid=' +
      encodeURIComponent(globalCollectionId) +
      '&uid=' +
      encodeURIComponent(uid) +
      '&chl=message&iszlist=1'
    );
  }
  const type = Math.max(0, Math.trunc(Number(input.type) || 0));
  // 时间戳只取一次：URL 的 `_t` 与签名里的 `_t` 必须同值，跨秒各取一次会让服务端判签名无效
  const t = Math.floor(nowSeconds ?? Date.now() / 1000);
  // zlist 回退路径不带 gcid（`collection_` 形态已在上面走 songlist 链接）
  const sign = buildKugouPlaylistSign({ ...input, globalCollectionId: '' }, t);
  const params: string[] = [
    'listid=' + encodeURIComponent(listId),
    'uid=' + encodeURIComponent(uid),
    'type=' + type,
    '_t=' + t,
    'token=' + encodeURIComponent(trim(input.token)),
    'sign=' + sign,
    'chl=' + KUGOU_RESOURCE_CHANNEL,
  ];
  // cover 仅「我喜欢」/「喜欢的音乐」歌单追加（易错点 7）
  const cover = trim(input.cover || '');
  if (cover) params.push('cover=' + encodeURIComponent(cover));
  // CounterSignAdapter 补签：追加在 query 尾部（各参数之间已用 & 连接）
  params.push('kugou_code=' + encodeURIComponent(uid));
  return KUGOU_PLAYLIST_SHARE_URL + '?' + params.join('&');
}

/**
 * 歌手分享 URL（protocol/c.j("singer", id, name, chl)）：无签名。
 * keyword 直接用 encodeURIComponent（空格即 %20）：真实 Java 侧是 URLEncoder 出 `+` 再归一回 %20，
 * 两条路径在 `!'()~` 上并不严格相同（见 `javaUrlEncode` 上方注释），歌手名走的是后者形态。
 */
export function buildKugouSingerUrl(input: SingerShareInput): string {
  const singerId = trim(input.singerId);
  if (!singerId) throw new Error('Invalid singer share input');
  const keyword = encodeURIComponent(trim(input.name));
  return (
    KUGOU_SINGER_SHARE_URL +
    '?share_type=singer' +
    '&singerid=' +
    encodeURIComponent(singerId) +
    '&keyword=' +
    keyword +
    '&plat=0&privilege=1&showtype=2' +
    '&chl=' +
    KUGOU_RESOURCE_CHANNEL
  );
}

/** 歌单分享文案：官方模板「发现一个很不错的歌单哦《歌单名》你也来听听吧!（来自 @酷狗音乐）」。 */
export function buildKugouPlaylistText(input: PlaylistShareInput, url?: string): string {
  const link = trim(url) || buildKugouPlaylistUrl(input);
  const name = trim(input.name) || '未知歌单';
  return '发现一个很不错的歌单哦《' + name + '》你也来听听吧!（来自 @酷狗音乐）' + link;
}

/** 歌手分享文案（Lbq5/f.M 模板）：「来自@酷狗音乐」与歌单/单曲的「@酷狗音乐」不同。 */
export function buildKugouSingerText(input: SingerShareInput, url?: string): string {
  const link = trim(url) || buildKugouSingerUrl(input);
  const name = trim(input.name) || '未知歌手';
  return '分享一位歌手' + name + '，唱歌真的很好听，推荐给你们！（来自 @酷狗音乐）' + link;
}

// ---------- 酷狗概念版歌单 / 歌手分享 ----------
//
// **MCP 真实反查** concept APK `com.kugou.android.lite` 5.3.21（versionCode 11621）：
// 歌单分享走 `protocol.n` 的活动页模板 `https://activity.kugou.com/share/v-a00a45b0/index.html`
//（ShareUtils.sharePlayList → activity 页），歌手分享 `protocol.n.g()` 拼
// `https://activity.kugou.com/share/v-cb1e85cd/index.html?…&share_type=singer&singerId=…&keyword=…`
//（ShareUtils.shareSinger → `R.string.share_weixin_link` 模板 {name, singerId, uid, chl}）。
// 两者都经 `WeiXinLinkFetcher.b()` → sharesong.php（bussiness 传空串）换 `t1.kugou.com` 短链。
//
// 官方参考短链落地页逐字核实（2026-12）：
//   歌单 t1.kugou.com/3KD9Ra7G8V2 →
//     activity.kugou.com/share/v-a00a45b0/index.html?u=589524259&h1=<id>&h2=-&specialid=-2147483648&global_specialid=collection_3_589524259_2_0&cType=0
//   歌手 t1.kugou.com/3KDvb42G8V2 →
//     activity.kugou.com/share/v-cb1e85cd/index.html?u=589524259&h1=<id>&h2=-&share_type=singer&singerId=3520&keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6&plat=0&privilege=1&showtype=2&chl=sina
// `h1` 官方值是一串长数字（疑为 hash 派生 id），实测传 `-` 同样可签发且落地正常。
// 概念版分享文案与标准版同模板，仅品牌标识换成「（来自 @酷狗概念版）」。

/** 概念版歌单分享活动页（官方 v-a00a45b0 模板）。 */
const KUGOU_CONCEPT_PLAYLIST_SHARE_URL = 'https://activity.kugou.com/share/v-a00a45b0/index.html';
/** 概念版歌手分享活动页（官方 v-cb1e85cd 模板）。 */
const KUGOU_CONCEPT_SINGER_SHARE_URL = 'https://activity.kugou.com/share/v-cb1e85cd/index.html';
/** 官方活动页 specialid 缺省值（落地页逐字核实）。 */
const KUGOU_CONCEPT_SPECIALID = '-2147483648';

/**
 * 概念版歌单分享长链（activity 活动页）。
 * global_specialid 优先用宿主 global_id（collection_…）；否则按官方形态
 * `collection_3_<uid>_<listid>_0` 拼出。`h1` 官方为长数字 id，`-` 实测等效。
 */
export function buildKugouConceptPlaylistUrl(input: PlaylistShareInput): string {
  const listId = trim(input.listId);
  const uid = trim(input.uid);
  if (!listId || !uid) throw new Error('Invalid playlist share input');
  const globalCollectionId = trim(input.globalCollectionId);
  const specialId = globalCollectionId || 'collection_3_' + uid + '_' + listId + '_0';
  const params: string[] = [
    'u=' + encodeURIComponent(uid),
    'h1=-',
    'h2=-',
    'specialid=' + KUGOU_CONCEPT_SPECIALID,
    'global_specialid=' + encodeURIComponent(specialId),
    'cType=0',
  ];
  return KUGOU_CONCEPT_PLAYLIST_SHARE_URL + '?' + params.join('&');
}

/**
 * 概念版歌手分享长链（activity 活动页）。
 * `u` 为分享者 uid（签名 anti-abuse 用；服务端不校验真实性）。
 * keyword 与标准版同规则：直接 encodeURIComponent。
 */
export function buildKugouConceptSingerUrl(input: SingerShareInput & { uid?: string }): string {
  const singerId = trim(input.singerId);
  if (!singerId) throw new Error('Invalid singer share input');
  const uid = trim(input.uid) || '0';
  const keyword = encodeURIComponent(trim(input.name));
  const params: string[] = [
    'u=' + encodeURIComponent(uid),
    'h1=-',
    'h2=-',
    'share_type=singer',
    'singerId=' + encodeURIComponent(singerId),
    'keyword=' + keyword,
    'plat=0',
    'privilege=1',
    'showtype=2',
    'chl=' + KUGOU_RESOURCE_CHANNEL,
  ];
  return KUGOU_CONCEPT_SINGER_SHARE_URL + '?' + params.join('&');
}

/** 概念版歌单分享文案：官方模板同标准版，品牌换成概念版。 */
export function buildKugouConceptPlaylistText(input: PlaylistShareInput, url?: string): string {
  const link = trim(url) || buildKugouConceptPlaylistUrl(input);
  const name = trim(input.name) || '未知歌单';
  return '发现一个很不错的歌单哦《' + name + '》你也来听听吧!（来自 @酷狗概念版）' + link;
}

/** 概念版歌手分享文案：官方模板同标准版，品牌换成概念版。 */
export function buildKugouConceptSingerText(
  input: SingerShareInput & { uid?: string },
  url?: string,
): string {
  const link = trim(url) || buildKugouConceptSingerUrl(input);
  const name = trim(input.name) || '未知歌手';
  return '分享一位歌手' + name + '，唱歌真的很好听，推荐给你们！（来自 @酷狗概念版）' + link;
}

// ---------- 酷狗专辑分享 ----------
//
// **实测验证**（2026-12，generate/common 真实签发 + 落地页逐字核实）：
// 标准版：App 20.9.0 走 `POST gateway.kugou.com/shortlink/v1/generate/common`
// （APK 反查 `e.l()` 检测到 url 含 `&share_type=album` 时改走 GenerateCommonProtocol），
// 以 `m.kugou.com/share/?share_type=album&albumid=<id>&id=<id>` 为 url 模板，
// 返回 `t1.kugou.com/album.html?id=c_<短码>`（302 → `www.kugou.com/share/c_<短码>.html`，
// **带 id 时落地页含专辑数据**；不带 id 是 27KB 空壳 → 0 首歌）。
// sharesong.php 签的专辑短链落地页是歌曲形态（0 首歌），不能用。
// 概念版：以 `activity.kugou.com/share/v-a00a45b0/index.html?…&specialid=<albumid>&cType=2`
// 为 sharesong.php 的 url 模板签发，返回 `t1.kugou.com/<短码>`（302 → 同一活动页，
// cType=2 区分歌单 cType=0）。
// 用户捕获的标准版分享文案：「分享陶喆的专辑《黑色柳丁》<链接>（@酷狗音乐）」。

/** 专辑分享输入。 */
export interface AlbumShareInput {
  /** 酷狗专辑 id（数字）。 */
  albumId: string;
  /** 专辑名。 */
  name: string;
  /** 分享者 uid（概念版 anti-abuse 用；服务端不校验真实性）。 */
  uid?: string;
}

/**
 * 标准版专辑分享 URL（generate/common 的 url 模板）。
 * 模板与真实 App 20.9.0 捕获一致（`com.kugou.framework.share.protocol.c.h()` 模板族的
 * action=single 形态）：服务端按 `action=single` + `share_type=album` + `id=<albumId>`
 * 决定落地页内容——实测移动 UA 落地页与真实 App 签发的链接**字节级一致**
 * （21.5KB multi_list 专辑页，phpParam 含完整专辑元数据），而 share?share_type=album
 * 形态只存 2KB 空壳（0 首歌）。`suid` 非必需（0 或缺失均正常），插件无真实 uid。
 * 签发成功后分享文案用返回的短链替换；未签发时直接使用本长链（服务端同样能解析并 302）。
 */
export function buildKugouAlbumUrl(input: AlbumShareInput): string {
  const albumId = trim(input.albumId);
  if (!albumId) throw new Error('Invalid album share input');
  return (
    KUGOU_ALBUM_SHARE_URL +
    '?action=single' +
    '&id=' +
    encodeURIComponent(albumId) +
    '&chl=' +
    KUGOU_RESOURCE_CHANNEL +
    '&microblog=1' +
    '&share_type=album' +
    '&isnew=0' +
    '&suid=' +
    encodeURIComponent(trim(input.uid) || '0') +
    '&slid=0'
  );
}

/** 概念版专辑分享活动页（与歌单同模板 v-a00a45b0，cType=2 区分专辑）。 */
export function buildKugouConceptAlbumUrl(input: AlbumShareInput): string {
  const albumId = trim(input.albumId);
  if (!albumId) throw new Error('Invalid album share input');
  const uid = trim(input.uid) || '0';
  return (
    KUGOU_CONCEPT_PLAYLIST_SHARE_URL +
    '?u=' +
    encodeURIComponent(uid) +
    '&h1=-' +
    '&h2=-' +
    '&specialid=' +
    encodeURIComponent(albumId) +
    '&cType=2'
  );
}

/** 标准版专辑分享文案（官方模板「分享X的专辑《Y》…（@酷狗音乐）」）。 */
export function buildKugouAlbumText(input: AlbumShareInput, url?: string): string {
  const link = trim(url) || buildKugouAlbumUrl(input);
  const name = trim(input.name) || '未知专辑';
  return '分享专辑《' + name + '》，快来听听吧!（来自 @酷狗音乐）' + link;
}

/** 概念版专辑分享文案：品牌换成「（来自 @酷狗概念版）」。 */
export function buildKugouConceptAlbumText(input: AlbumShareInput, url?: string): string {
  const link = trim(url) || buildKugouConceptAlbumUrl(input);
  const name = trim(input.name) || '未知专辑';
  return '分享专辑《' + name + '》，快来听听吧!（来自 @酷狗概念版）' + link;
}

// 标准版专辑分享实际走 `shortlink/v1/generate/common`（POST JSON），不是 sharesong.php：
// APK 反查（20.9.0）`com.kugou.framework.share.protocol.e.l()` 检测到 url 含 `&share_type=album`
// 时改走 `GenerateCommonProtocol.a(url, null, "album", text)` →
// `POST gateway.kugou.com/shortlink/v1/generate/common`，body `{"url":…,"type":"album"}`。
// sharesong.php 签发的专辑短链落地页是歌曲形态（www.kugou.com/share/<chain>.html → 0 首歌），
// generate/common 才给 `c_` 前缀的专辑 chain。
//
// url 模板决定服务端存储的落地页内容（2026-12 实测，移动 UA）：
//   `share/?action=single&id=<albumId>&chl=link&microblog=1&share_type=album&isnew=0&suid=&slid=0`
//   → 21.5KB multi_list 专辑页，与真实 App 签发的链落地页字节级一致（phpParam 含专辑元数据）；
//   `share?share_type=album&albumid=<id>&id=<id>` → 仅 2KB 空壳（phpParam={}，0 首歌）。
//   suid 非必需（0/缺失均正常）；`suid`/`sruserid` 等 u 开头参数在 App 侧会被
//   GenerateCommonProtocol$b 清洗掉，但服务端落地页仍显示 sruserid（服务端自行填充）。
//
// 实测（2026-12）：签名 = md5(salt + 排序k=v直拼 + body + salt)，salt 与 sharesong.php 同一个
// `LnT6xpN3khm36zse0QzvmgTZ3waWdRSA`（CommonConfigKeys.d11 配置值）；query 参数集
// `{appid, clientver, clienttime, dfid, mid, uuid, uid, token}`（ParamGenerator.o → U/T → p(body)）。
// 成功响应 `{"errcode":0,"data":"https://t1.kugou.com/album.html?id=c_<短码>","status":1}`。

/** generate/common 接口（APK 反查：GenerateCommonProtocol$a.a）。 */
const KUGOU_GENERATE_COMMON_API = 'https://gateway.kugou.com/shortlink/v1/generate/common';

/**
 * 构造标准版专辑短链签发请求（POST JSON）。
 * `albumUrl` 是 `buildKugouAlbumUrl` 产出的 share_type=album 长链（服务端按 url 模板
 * 决定返回专辑短链；hash 参数不需要——资源分享与歌曲无关，服务端只要求签名合法）。
 */
export function buildKugouAlbumShortLinkRequest(
  albumUrl: string,
  identity: KugouDeviceIdentity,
  nowSeconds?: number,
): KugouChainRequest {
  const mid = trim(identity.mid);
  const dfid = trim(identity.dfid);
  if (!mid || !dfid) throw new Error('Invalid kugou device identity');
  const clienttime = String(Math.floor(nowSeconds ?? Date.now() / 1000));
  const body = JSON.stringify({ url: albumUrl, type: 'album' });
  const params: Record<string, string> = {
    appid: KUGOU_STANDARD_APPID,
    clientver: KUGOU_STANDARD_CLIENTVER,
    clienttime,
    dfid,
    mid,
    uuid: trim(identity.uuid) || '-',
    uid: '0',
    token: '',
  };
  // 签名串：排序后 k=v 直拼（无分隔符），body 参与签名
  // md5(salt + 排序串 + body + salt)——与 sharesong.php 的区别仅在 body 插入位置
  const signature = md5Hex(
    KUGOU_SIGNATURE_SALT + buildKugouSignString(params) + body + KUGOU_SIGNATURE_SALT,
  );
  const search = Object.keys(params)
    .sort()
    .map((key) => key + '=' + params[key])
    .join('&');
  return {
    url: KUGOU_GENERATE_COMMON_API + '?' + search + '&signature=' + signature,
    headers: {
      'Content-Type': 'application/json;charset=utf-8',
      clienttime,
      mid,
      dfid,
      'User-Agent': 'Android9-AndroidPhone-20900-130-0-link-0-System_Utils',
    },
    body,
    method: 'POST',
  };
}

/** 解析 generate/common 响应：成功返回短链，失败返回空串。 */
export function parseKugouGenerateCommonResponse(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const envelope = data as {
    errcode?: unknown;
    errmsg?: unknown;
    data?: unknown;
    status?: unknown;
  };
  if (envelope.errcode !== 0 || envelope.status !== 1) return '';
  const short = envelope.data;
  return typeof short === 'string' && /^https:\/\/t\d+\.kugou\.com\//i.test(short) ? short : '';
}

function resourceWebTarget(kind: 'playlist' | 'artist' | 'album', id: string): ShareTarget {
  return { type: kind, id };
}

/**
 * 歌单/歌手 → 指定格式的分享链接。
 * 酷狗标准版用本地签名 / 无签名长链（kugouUrl）；概念版用 sharesong.php 换来的
 * t1 短链（kugouUrl，同步阶段为活动页长链兜底）。
 */
export function shareResourceUrlForStyle(
  kind: 'playlist' | 'artist' | 'album',
  id: string,
  styleId: unknown,
  kugouUrl?: string,
): string {
  const style = findShareLinkStyle(styleId)?.id ?? DEFAULT_SHARE_LINK_STYLE;
  if (style === KUGOU_STANDARD_STYLE || style === KUGOU_CONCEPT_STYLE) return trim(kugouUrl) || '';
  const target = resourceWebTarget(kind, id);
  if (style === 'echomusicnext-web') return buildShareWebUrl(target, SHARE_PAGE_URL);
  return buildShareWebUrl(target, ECHOMUSIC_SHARE_WEB_BASE_URL);
}

/**
 * 歌单/歌手 → 指定格式的分享文案。
 * 酷狗两版用官方文案模板（入口侧构建好 kugouText 后传入）；概念版品牌为
 * 「（来自 @酷狗概念版）」。短链签发成功后入口用短链重建文案再发布。
 */
export function shareResourceTextForStyle(
  kind: 'playlist' | 'artist' | 'album',
  id: string,
  name: string,
  styleId: unknown,
  kugouUrl?: string,
  kugouText?: string,
  sharer?: unknown,
): string {
  const style = findShareLinkStyle(styleId)?.id ?? DEFAULT_SHARE_LINK_STYLE;
  if (style === KUGOU_STANDARD_STYLE || style === KUGOU_CONCEPT_STYLE) return trim(kugouText) || '';
  const target = resourceWebTarget(kind, id);
  target.title = name;
  // 分享者跟随设置页开关（与歌曲分享同一套文案）；空时回退默认 EchoMusic
  const sharerName = trim(sharer);
  if (sharerName) target.sharer = sharerName;
  return buildShareTextForTarget(
    target,
    style === 'echomusicnext-web' ? SHARE_PAGE_URL : ECHOMUSIC_SHARE_WEB_BASE_URL,
  );
}

// ---------- 歌曲数据 ----------

/** 三层补齐后的歌曲渲染数据；空串 / 0 表示该项缺失。 */
export interface CardSong {
  title: string;
  artist: string;
  album: string;
  coverUrl: string;
  /** 时长（秒） */
  duration: number;
  albumAudioId: string;
  /** 专辑 id（酷狗分享长链的 album_id 参数；缺失时标准版长链省略） */
  albumId: string;
  /** kugou-concept `source_id`. */
  sourceId: string;
  /** kugou-concept `ai_song_id`. */
  aiSongId: string;
}

function pickText(record: unknown, keys: readonly string[]): string {
  if (!record || typeof record !== 'object') return '';
  const source = record as Record<string, unknown>;
  for (const key of keys) {
    const text = trim(source[key]);
    if (text) return text;
  }
  return '';
}

function pickNumber(record: unknown, keys: readonly string[]): number {
  if (!record || typeof record !== 'object') return 0;
  const source = record as Record<string, unknown>;
  for (const key of keys) {
    const value = source[key];
    if (value == null || value === '') continue;
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

/** 封面 URL 归一化（与主程序 normalizeCoverUrl / formatPic 同规则）。 */
export function normalizeCover(raw: unknown): string {
  const text = trim(raw);
  if (!text) return '';
  let pic = text.split('{size}').join('400');
  if (pic.indexOf('//') === 0) pic = 'https:' + pic;
  return pic.replace('http://', 'https://').replace('c1.kgimg.com', 'imge.kugou.com');
}

/**
 * 从歌曲数据中提取酷狗 album_audio_id（混合曲目 ID）：
 * 宿主曲目对象用 camelCase（albumAudioId / mixSongId），酷狗接口原始记录用 snake_case。
 */
export function pickAlbumAudioId(source: unknown): string {
  if (!source || typeof source !== 'object') return '';
  const record = source as Record<string, unknown>;
  const data = record.data;
  const candidates: unknown[] = [
    record.albumAudioId,
    record.mixSongId,
    record.album_audio_id,
    record.mixsongid,
    record.audio_id,
  ];
  // 宿主曲目对象把未公开的目录字段收在 data 里
  if (data && typeof data === 'object')
    candidates.push(
      (data as Record<string, unknown>).albumAudioId,
      (data as Record<string, unknown>).album_audio_id,
      (data as Record<string, unknown>).mixsongid,
      (data as Record<string, unknown>).audio_id,
    );
  for (const value of candidates) {
    const id = positiveIntegerString(value);
    if (id) return id;
  }
  // 曲库行的 id 就是 MixSongID（云盘行也一样），而插件/本地行的 id 带 scheme 前缀，
  // 只接受纯数字，避免把 UUID 或 plugin_source 当成目录 id。
  return positiveIntegerString(trim(record.id));
}

function pickPositiveNumberText(source: unknown, keys: readonly string[]): string {
  if (!source || typeof source !== 'object') return '';
  const record = source as Record<string, unknown>;
  const data = record.data;
  const candidates: unknown[] = [];
  for (const key of keys) candidates.push(record[key]);
  if (data && typeof data === 'object')
    for (const key of keys) candidates.push((data as Record<string, unknown>)[key]);
  for (const value of candidates) {
    const id = positiveIntegerString(value);
    if (id) return id;
  }
  return '';
}

/** kugou-concept `source_id`. */
export function pickSourceId(source: unknown): string {
  return pickPositiveNumberText(source, ['sourceId', 'source_id', 'sourceID', 'sourceid']);
}

/** kugou-concept `ai_song_id`. */
export function pickAiSongId(source: unknown): string {
  return pickPositiveNumberText(source, ['aiSongId', 'ai_song_id', 'aiSongID', 'mixsongid_ai']);
}

/**
 * 从歌曲数据中提取专辑 id（酷狗分享长链的 album_id 参数）：
 * 宿主曲目对象用 camelCase（albumId），酷狗接口原始记录用 snake_case（album_id）。
 */
function pickAlbumId(source: unknown): string {
  if (!source || typeof source !== 'object') return '';
  const record = source as Record<string, unknown>;
  const data = record.data;
  const candidates: unknown[] = [record.albumId, record.album_id];
  if (data && typeof data === 'object')
    candidates.push(
      (data as Record<string, unknown>).albumId,
      (data as Record<string, unknown>).album_id,
    );
  for (const value of candidates) {
    const id = positiveIntegerString(value);
    // 专辑 id 是正整数；酷狗原始记录里偶见 "0" 表示无专辑
    if (id) return id;
  }
  return '';
}

/**
 * 把一首歌的任意来源（宿主当前播放 / 队列曲目、酷狗元信息、酷狗原始记录）
 * 归一成 CardSong。歌名在这里按 `stripTitlePrefix` 剥一次「歌手 - 」前缀
 * （整串只有前缀时回退原文，卡片标题不会因此变空）；`buildCardData` 还会再剥一次。
 */
export function toCardSong(source: unknown): CardSong {
  const empty: CardSong = {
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
  if (!source || typeof source !== 'object') return empty;
  const record = source as Record<string, unknown>;

  // 酷狗 songMetadata：artists 是 [{ name }]
  const artists = Array.isArray(record.artists) ? record.artists : [];
  const artistNames: string[] = [];
  for (const entry of artists) {
    const name = trim((entry as Record<string, unknown> | null)?.name);
    if (name) artistNames.push(name);
  }

  const title = pickText(record, [
    'title',
    'songname',
    'audio_name',
    'name',
    'filename',
    'ori_audio_name',
  ]);
  const artist =
    artistNames.join(' / ') ||
    pickText(record, ['artist', 'author_name', 'singername', 'singer', 'AuthorName']) ||
    (title.indexOf(' - ') >= 0 ? title.split(' - ')[0].trim() : '');
  const coverRaw =
    pickText(record, [
      'cover',
      'coverUrl',
      'cover_url',
      'album_sizable_cover',
      'sizable_cover',
      'pic',
      'imgurl',
      'img',
      'image',
    ]) || '';
  const durationMs = pickNumber(record, ['durationMs', 'timelength', 'duration_128']);
  const duration = pickNumber(record, ['duration', 'time_length']) || Math.floor(durationMs / 1000);
  return {
    // 歌名带「歌手 - 」前缀时只保留后缀；余下为空则回退原文（与 normalizeMetaRecord 同规则）
    title: stripTitlePrefix(title),
    artist,
    album: pickText(record, [
      'album',
      'albumName',
      'album_name',
      'albumname',
      'album_title',
      'AlbumName',
    ]),
    coverUrl: normalizeCover(coverRaw),
    duration,
    albumAudioId: pickAlbumAudioId(record),
    albumId: pickAlbumId(record),
    sourceId: pickSourceId(record),
    aiSongId: pickAiSongId(record),
  };
}

/** 合并两份歌曲渲染数据：overlay 的非空字段优先（行内显示的封面、歌名比接口补齐的更可靠）。 */
export function mergeSong(base: CardSong | null, overlay: Partial<CardSong> | null): CardSong {
  const merged: CardSong = base
    ? { ...base }
    : {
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
  if (!overlay) return merged;
  // duration 为 0 表示缺失；其余字段空串表示缺失
  if (trim(overlay.title)) merged.title = trim(overlay.title);
  if (trim(overlay.artist)) merged.artist = trim(overlay.artist);
  if (trim(overlay.album)) merged.album = trim(overlay.album);
  if (trim(overlay.coverUrl)) merged.coverUrl = normalizeCover(overlay.coverUrl);
  if ((overlay.duration || 0) > 0) merged.duration = overlay.duration as number;
  if (trim(overlay.albumAudioId)) merged.albumAudioId = trim(overlay.albumAudioId);
  if (trim(overlay.albumId)) merged.albumId = trim(overlay.albumId);
  if (trim(overlay.sourceId)) merged.sourceId = trim(overlay.sourceId);
  if (trim(overlay.aiSongId)) merged.aiSongId = trim(overlay.aiSongId);
  return merged;
}

// ---------- 卡片数据 ----------

/** 装饰性播放进度（静态分享图固定取值）。 */
export const CARD_PROGRESS = 0.42;

export interface CardData {
  name: string;
  artist: string;
  album: string;
  coverUrl: string;
  /** 时长（秒） */
  duration: number;
  progress: number;
  playedText: string;
  remainText: string;
  /** 卡片二维码内容；为空时不画二维码 */
  qrUrl: string;
  dateText: string;
}

export function buildCardData(
  song: Partial<CardSong> | null,
  fallbackTitle: unknown,
  qrUrl: string,
  now: Date = new Date(),
): CardData {
  const source = song || {};
  const rawTitle = trim(source.title) || trim(fallbackTitle);
  const name = stripTitlePrefix(rawTitle) || '未知歌曲';
  let artist = trim(source.artist);
  // 歌手缺失且原始歌名带「歌手 - 」前缀时，将被剥掉的前缀补作歌手
  if (!artist && name !== rawTitle) artist = rawTitle.split(' - ')[0].trim();
  artist = artist || '未知歌手';
  const numericDuration = Number(source.duration);
  const duration = Number.isFinite(numericDuration) ? Math.max(0, numericDuration) : 0;
  return {
    name,
    artist,
    album: trim(source.album),
    coverUrl: normalizeCover(source.coverUrl),
    duration,
    progress: CARD_PROGRESS,
    playedText: formatDuration(duration * CARD_PROGRESS),
    remainText: '-' + formatDuration(duration * (1 - CARD_PROGRESS)),
    qrUrl,
    dateText: formatDateText(now),
  };
}

// ---------- 图片字节 ----------

const BASE64_VALUE = new Int16Array(128).fill(-1);
'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  .split('')
  .forEach((ch, index) => {
    BASE64_VALUE[ch.charCodeAt(0)] = index;
  });

/** Canvas.toDataURL() 的返回值 → 纯 base64（逗号后的部分）。 */
export function dataUrlToBase64(dataUrl: string): string {
  const text = String(dataUrl || '');
  const comma = text.indexOf(',');
  return comma >= 0 ? text.slice(comma + 1) : text;
}

/**
 * base64 → 字节（插件 JS 环境没有 atob）。忽略空白与尾部填充；
 * 含非法字符或长度不对齐时返回 null。
 */
export function decodeBase64(text: string): ArrayBuffer | null {
  const clean = String(text || '').replace(/[\t\n\r ]/g, '');
  if (!clean.length || clean.length % 4 !== 0) return null;
  let padding = 0;
  if (clean.charAt(clean.length - 1) === '=') padding += 1;
  if (clean.charAt(clean.length - 2) === '=') padding += 1;
  const groups = clean.length / 4;
  const bytes = new Uint8Array(groups * 3 - padding);
  let cursor = 0;
  for (let g = 0; g < groups; g += 1) {
    let packed = 0;
    for (let i = 0; i < 4; i += 1) {
      const code = clean.charCodeAt(g * 4 + i);
      const value = code < 128 ? BASE64_VALUE[code] : -1;
      if (value < 0) {
        // 只允许出现在末尾的填充位
        if (code === 61 && padding > 0 && g === groups - 1 && i >= 4 - padding) continue;
        return null;
      }
      packed = packed * 64 + value;
    }
    const count = Math.min(3, bytes.length - cursor);
    packed >>>= (3 - count) * 2;
    for (let i = count - 1; i >= 0; i -= 1) {
      bytes[cursor + i] = packed & 0xff;
      packed = Math.floor(packed / 256);
    }
    cursor += count;
  }
  return bytes.buffer;
}

// ---------- 导出尺寸 ----------

/** 导出目标像素高度：卡片按逻辑尺寸等比放大到该高度。 */
export const EXPORT_TARGET_HEIGHT = 2048;
export const EXPORT_MAX_RATIO = 3;
/** 宿主 ImageCapture 支持的设备像素比范围。 */
const CAPTURE_MAX_DPR = 8;

/** 导出放大倍率：卡片按逻辑尺寸等比放大到 EXPORT_TARGET_HEIGHT（只由高度决定），限制在 1..EXPORT_MAX_RATIO。 */
export function exportRatio(height: number): number {
  return Math.min(EXPORT_MAX_RATIO, Math.max(1, EXPORT_TARGET_HEIGHT / Math.max(1, height)));
}

export interface CapturePlan {
  /** 导出舞台的逻辑尺寸（整数像素） */
  logicalWidth: number;
  logicalHeight: number;
  /** 导出图像素尺寸 */
  pixelWidth: number;
  pixelHeight: number;
  /** 卡片填满舞台的缩放（两个方向可以差不到一个像素对应的比例） */
  scaleX: number;
  scaleY: number;
}

/**
 * 宿主抓图的规则是「先把像素尺寸除以设备像素比并取整，再乘回去」：
 * FBO = round(round(P / dpr) × dpr)。直接把像素尺寸交给宿主，取整会让实际图像
 * 差出 1 像素，随后被宿主缩放一次而变软；画布回传那一步也有同样的取整。
 * 所以反过来先定整数的舞台逻辑尺寸 L，导出像素取 round(L × dpr)——三处尺寸完全一致。
 */
export function captureLayout(width: number, height: number, dpr: number): CapturePlan {
  return captureLayoutAt(width, height, exportRatio(height), dpr);
}

/** 同上，但倍率由调用方指定：导出图超过剪贴板上限时按更小的倍率降分辨率重试。 */
export function captureLayoutAt(
  width: number,
  height: number,
  ratio: number,
  dpr: number,
): CapturePlan {
  const zoom = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  const scale = Number.isFinite(dpr) && dpr >= 1 && dpr <= CAPTURE_MAX_DPR ? dpr : 1;
  const logicalWidth = Math.max(1, Math.round((width * zoom) / scale));
  const logicalHeight = Math.max(1, Math.round((height * zoom) / scale));
  return {
    logicalWidth,
    logicalHeight,
    pixelWidth: roundScaled(logicalWidth, scale),
    pixelHeight: roundScaled(logicalHeight, scale),
    scaleX: logicalWidth / Math.max(1, width),
    scaleY: logicalHeight / Math.max(1, height),
  };
}

/** 与 Qt 的 qRound（.5 远离零）一致，正数上等同于 Math.round；单列出来便于测试对照。 */
function roundScaled(logical: number, dpr: number): number {
  return Math.round(logical * dpr);
}

/**
 * 画布回传：把一张 pixels 像素宽（高）的图逐像素搬进 Canvas，需要的整数逻辑尺寸 L。
 * 画布底层图像 = round(L × dpr)，等于 pixels 时才能 1:1 贴图且不缺边；无解返回 0。
 */
export function canvasLogicalSize(pixels: number, dpr: number): number {
  if (!(pixels >= 1) || !(dpr >= 1) || dpr > CAPTURE_MAX_DPR) return 0;
  const nearest = Math.round(pixels / dpr);
  for (let delta = 0; delta <= 2; delta += 1) {
    for (const logical of delta === 0 ? [nearest] : [nearest - delta, nearest + delta]) {
      if (logical >= 1 && roundScaled(logical, dpr) === pixels) return logical;
    }
  }
  return 0;
}
