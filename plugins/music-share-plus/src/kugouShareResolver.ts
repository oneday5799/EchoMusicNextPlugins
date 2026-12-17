import {
  awaitOperation,
  type EchoPluginContext,
  type EchoPluginRegistration,
  type ShareTarget,
} from 'echo:plugin-sdk';
import { normalizeHash, positiveIntegerString } from './cardData.ts';

interface KugouUrlQuery {
  getAll(key: string): string[];
}

interface KugouUrl {
  protocol: string;
  hostname: string;
  port: string;
  username: string;
  password: string;
  hash: string;
  pathname: string;
  search: string;
  searchParams: KugouUrlQuery;
  toString(): string;
}

declare const URL: { new (value: string): KugouUrl };

const KUGOU_MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const KUGOU_REQUEST_TIMEOUT_MS = 8000;
const KUGOU_MAX_RESPONSE_BYTES = 512 * 1024;
const KUGOU_CONCEPT_H5_PATH = '/v2/v-5a15aeb1/index.html';
/** 概念版歌单活动页（官方 v-a00a45b0 模板） */
const KUGOU_CONCEPT_PLAYLIST_PATH = '/share/v-a00a45b0/index.html';
/** 概念版歌手活动页（官方 v-cb1e85cd 模板） */
const KUGOU_CONCEPT_SINGER_PATH = '/share/v-cb1e85cd/index.html';
const KUGOU_CHAIN_RE = /^[0-9A-Za-z]{4,32}$/;
const URL_CANDIDATE_RE = /https?:\/\/[^\s<>"'`]+/gi;
const KUGOU_T1_URL_RE = /https:\/\/t1\.kugou\.com\/[0-9A-Za-z]{4,32}/gi;
const TRAILING_URL_PUNCTUATION = [')', ']', '}', '>', '，', '。', '！', '？', '；', ';', ','];

type KugouShareIo = Pick<EchoPluginContext, 'net' | 'kugou' | 'setTimer'>;

type KugouQuery = Record<string, string>;

interface KugouFetchResult {
  body: string;
  url: string;
}

function trim(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cleanQuery(query: KugouQuery): KugouQuery {
  const out: KugouQuery = {};
  const albumAudioId = positiveIntegerString(query.albumAudioId);
  const albumId = positiveIntegerString(query.albumId);
  if (albumAudioId) out.albumAudioId = albumAudioId;
  if (albumId) out.albumId = albumId;
  return out;
}

function songTarget(hashValue: unknown, query: KugouQuery = {}): ShareTarget | null {
  const id = normalizeHash(trim(hashValue));
  if (!id) return null;
  const cleaned = cleanQuery(query);
  return Object.keys(cleaned).length ? { type: 'song', id, query: cleaned } : { type: 'song', id };
}

/** 数字型资源 id（歌手 / 专辑 / 歌单编号）：纯数字且不超过 24 位，否则视为未识别。 */
function normalizeNumericId(value: string): string {
  return /^\d{1,24}$/.test(value) ? value : '';
}

/** 集合型 id（gcid / collection_…）：限定字符集与长度，畸形值不进下游导航与分享 URL。 */
function normalizeCollectionId(value: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : '';
}

function hasFragment(url: KugouUrl): boolean {
  // Qt returns `#`, rather than `''`, when a URL has no fragment.
  return !!url.hash && url.hash !== '#';
}

function safeUrl(value: string): KugouUrl | null {
  let url: KugouUrl;
  try {
    url = new URL(trim(value));
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password || url.port || hasFragment(url)) return null;
  return url;
}

function safeKugouUrl(value: string, hosts: readonly string[]): KugouUrl | null {
  const url = safeUrl(value);
  if (!url || !hosts.includes(url.hostname.toLowerCase())) return null;
  return url;
}

function hasDuplicate(url: KugouUrl, key: string): boolean {
  return url.searchParams.getAll(key).length > 1;
}

function uniqueQueryValue(url: KugouUrl, key: string): string {
  const values = url.searchParams.getAll(key);
  return values.length === 1 ? values[0].trim() : '';
}

function queryForUrl(url: KugouUrl): KugouQuery {
  return cleanQuery({
    albumAudioId: uniqueQueryValue(url, 'album_audio_id'),
    albumId: uniqueQueryValue(url, 'album_id'),
  });
}

function stripUrlPunctuation(value: string): string {
  let out = value.trim();
  const shareSuffixes = ['（@酷狗音乐）', '（@酷狗概念版）'];
  for (const suffix of shareSuffixes) if (out.endsWith(suffix)) out = out.slice(0, -suffix.length);
  while (out && TRAILING_URL_PUNCTUATION.includes(out[out.length - 1])) out = out.slice(0, -1);
  return out.trim();
}

function extractUrls(text: string): string[] {
  if (!text || text.length > 65536) return [];
  const matches = text.match(URL_CANDIDATE_RE) ?? [];
  return matches.map(stripUrlPunctuation).filter(Boolean);
}

const KUGOU_MAX_URL_CANDIDATES = 4;
const KUGOU_TOTAL_TIMEOUT_MS = 12000;

function kugouCandidateRank(url: KugouUrl): number {
  if (parseKugouConceptH5(url)) return 0;
  if (parseMKugouSonglistOrSinger(url)) return 1;
  if (parseKugouConceptActivity(url)) return 2;
  if (parseKugouConceptT1Url(url)) return 3;
  if (parseMKugouChain(url)) return 4;
  if (parseMKugouZlist(url)) return 5;
  if (parseMKugouSonglistLandingUrl(url)) return 6;
  if (parseMKugouAlbumLandingUrl(url)) return 6.5;
  if (parseKugouAlbumShortUrl(url)) return 6.6;
  if (parseMKugouActionSingle(url)) return 7;
  if (parseWwwKugouShare(url)) return 8;
  return 99;
}

function kugouUrlsIn(text: string): KugouUrl[] {
  const ranked: Array<{ url: KugouUrl; rank: number; order: number }> = [];
  const seen = new Set<string>();
  const kugouConceptShortLinks = text.match(KUGOU_T1_URL_RE) ?? [];
  let order = 0;
  for (const candidate of [...kugouConceptShortLinks, ...extractUrls(text)]) {
    const url = safeUrl(candidate);
    if (!url) continue;
    const rank = kugouCandidateRank(url);
    if (rank === 99) continue;
    const key = url.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    ranked.push({ url, rank, order: order++ });
  }
  return ranked
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, KUGOU_MAX_URL_CANDIDATES)
    .map((item) => item.url);
}

function extractBalancedJson(html: string, markerRe: RegExp, open: '{' | '['): unknown | null {
  const match = markerRe.exec(html);
  if (!match) return null;
  const start = html.indexOf(open, match.index + match[0].length);
  if (start < 0) return null;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return null;
      if (stack.length === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function phpParamSongInfo(html: string): Record<string, unknown> | null {
  const phpParam = extractBalancedJson(html, /\bvar\s+phpParam\s*=/i, '{');
  if (!isRecord(phpParam)) return null;
  const songInfo = phpParam.song_info;
  if (!isRecord(songInfo)) return null;
  const data = songInfo.data;
  return isRecord(data) ? data : null;
}

function targetFromMKugouSharePage(html: string, urlQuery: KugouQuery = {}): ShareTarget | null {
  const data = phpParamSongInfo(html);
  if (!data) return null;
  return songTarget(
    data.hash,
    cleanQuery({
      albumAudioId:
        positiveIntegerString(data.album_audio_id) || positiveIntegerString(urlQuery.albumAudioId),
      albumId:
        positiveIntegerString(data.albumid) ||
        positiveIntegerString(data.req_albumid) ||
        positiveIntegerString(urlQuery.albumId),
    }),
  );
}

function targetFromWwwKugouSharePage(html: string, urlQuery: KugouQuery = {}): ShareTarget | null {
  const rows = extractBalancedJson(html, /\bvar\s+dataFromSmarty\s*=/i, '[');
  if (!Array.isArray(rows)) return null;
  for (const value of rows) {
    if (!isRecord(value)) continue;
    const target = songTarget(
      value.hash,
      cleanQuery({
        albumAudioId: positiveIntegerString(urlQuery.albumAudioId),
        albumId: positiveIntegerString(value.album_id) || positiveIntegerString(urlQuery.albumId),
      }),
    );
    if (target) return target;
  }
  return null;
}

export function parseKugouConceptFinalUrl(value: string): ShareTarget | null {
  const url = safeKugouUrl(value, ['h5.kugou.com']);
  if (!url || url.pathname !== KUGOU_CONCEPT_H5_PATH) return null;
  if (
    hasDuplicate(url, 'hash') ||
    hasDuplicate(url, 'album_id') ||
    hasDuplicate(url, 'album_audio_id')
  )
    return null;
  if (url.searchParams.getAll('hash').length !== 1) return null;
  return songTarget(uniqueQueryValue(url, 'hash'), queryForUrl(url));
}

function parseKugouConceptH5(url: KugouUrl): ShareTarget | null {
  return parseKugouConceptFinalUrl(url.toString());
}

function parseKugouConceptT1(url: KugouUrl): url is KugouUrl {
  return (
    url.hostname.toLowerCase() === 't1.kugou.com' &&
    /^\/[0-9A-Za-z]{4,32}$/.test(url.pathname) &&
    !url.search &&
    !hasFragment(url)
  );
}

function parseKugouConceptT1Url(url: KugouUrl): KugouUrl | null {
  return parseKugouConceptT1(url) ? url : null;
}

function parseMKugouChain(url: KugouUrl): KugouUrl | null {
  if (url.hostname.toLowerCase() !== 'm.kugou.com' || url.pathname !== '/share/song.html')
    return null;
  if (hasDuplicate(url, 'chain')) return null;
  const chain = uniqueQueryValue(url, 'chain');
  return KUGOU_CHAIN_RE.test(chain) ? url : null;
}

function parseMKugouActionSingle(url: KugouUrl): KugouUrl | null {
  if (url.hostname.toLowerCase() !== 'm.kugou.com') return null;
  if (url.pathname !== '/share' && url.pathname !== '/share/') return null;
  // 歌单 / 歌手分享链接由 parseMKugouSonglistOrSinger 优先处理
  const shareType = uniqueQueryValue(url, 'share_type');
  if (shareType === 'songlist' || shareType === 'singer') return null;
  if (
    hasDuplicate(url, 'hash') ||
    hasDuplicate(url, 'album_id') ||
    hasDuplicate(url, 'album_audio_id')
  )
    return null;
  return url;
}

/**
 * 标准版歌单 / 歌手分享长链（m.kugou.com/share/?share_type=…）：
 *   songlist → gcid（collection_… 或服务端解析后的 gcid_…）
 *   singer   → singerid
 */
function parseMKugouSonglistOrSinger(url: KugouUrl): ShareTarget | null {
  if (url.hostname.toLowerCase() !== 'm.kugou.com') return null;
  if (url.pathname !== '/share' && url.pathname !== '/share/') return null;
  if (hasDuplicate(url, 'share_type')) return null;
  const shareType = uniqueQueryValue(url, 'share_type');
  if (shareType === 'album') {
    if (hasDuplicate(url, 'albumid') || hasDuplicate(url, 'id')) return null;
    // 专辑 id 双参数：albumid（share_type=album&albumid=… 模板）与 id
    // （action=single&id=… 模板，App c.h() 模板族，generate/common 实际签发模板）
    const albumId =
      normalizeNumericId(uniqueQueryValue(url, 'albumid')) ||
      normalizeNumericId(uniqueQueryValue(url, 'id'));
    return albumId ? { type: 'album', id: albumId } : null;
  }
  if (shareType === 'songlist') {
    if (hasDuplicate(url, 'gcid')) return null;
    const gcid = normalizeCollectionId(uniqueQueryValue(url, 'gcid'));
    return gcid ? { type: 'playlist', id: gcid } : null;
  }
  if (shareType === 'singer') {
    if (hasDuplicate(url, 'singerid') || hasDuplicate(url, 'singerId')) return null;
    const singerId =
      normalizeNumericId(uniqueQueryValue(url, 'singerid')) ||
      normalizeNumericId(uniqueQueryValue(url, 'singerId'));
    return singerId ? { type: 'artist', id: singerId } : null;
  }
  return null;
}

/** 旧版 zlist 落地页（m.kugou.com/share/zlist.html?listid=…）→ 歌单。 */
function parseMKugouZlist(url: KugouUrl): ShareTarget | null {
  if (url.hostname.toLowerCase() !== 'm.kugou.com') return null;
  if (url.pathname.toLowerCase() !== '/share/zlist.html') return null;
  if (hasDuplicate(url, 'listid')) return null;
  const listId = normalizeNumericId(uniqueQueryValue(url, 'listid'));
  return listId ? { type: 'playlist', id: listId } : null;
}

/** 歌单落地页路径是编码 ID，需先取公开编号和创建者，再查询正式集合 ID。 */
function parseMKugouSonglistLandingUrl(url: KugouUrl): KugouUrl | null {
  if (url.hostname.toLowerCase() !== 'm.kugou.com') return null;
  const match = /^\/songlist\/([^/]+)\/?$/i.exec(url.pathname);
  if (!match) return null;
  return /^gcid_[0-9A-Za-z]+$/.test(match[1]) ? url : null;
}

/** 落地页 $output 里的歌单身份：specialid（公开编号）+ list_create_userid（创建者）。 */
interface LandingPlaylistIdentity {
  specialId: string;
  userId: string;
}

/** 从落地页 HTML 的 $output JSON 提取 specialid 与创建者 userid。 */
function extractLandingPlaylistIdentity(body: string): LandingPlaylistIdentity | null {
  const output = extractBalancedJson(body, /\$output\s*=/i, '{') as {
    info?: { listinfo?: { specialid?: unknown; list_create_userid?: unknown } };
  } | null;
  const specialId = positiveIntegerString(output?.info?.listinfo?.specialid);
  if (!specialId) return null;
  return {
    specialId,
    userId: positiveIntegerString(output?.info?.listinfo?.list_create_userid),
  };
}

/** 落地页歌单身份 → ShareTarget：宿主按 query.userid + query.specialid 走 v1 查询（58ff80e）；
 * 缺创建者时退回纯 specialid。 */
function landingTarget(identity: LandingPlaylistIdentity): ShareTarget {
  return identity.userId
    ? {
        type: 'playlist',
        id: identity.specialId,
        query: { userid: identity.userId, specialid: identity.specialId },
      }
    : { type: 'playlist', id: identity.specialId };
}

async function resolveLandingPlaylist(
  identity: LandingPlaylistIdentity,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget> {
  const fallback = landingTarget(identity);
  if (!io || !identity.userId || kugouTimeoutFor(deadline) <= 0) return fallback;
  let timer: EchoPluginRegistration | null = null;
  try {
    const operation = io.kugou.request('playlistDetails', {
      creatorId: identity.userId,
      specialId: identity.specialId,
    });
    if (operation.state < 2) {
      timer = io.setTimer('kugou-playlist-identity', kugouTimeoutFor(deadline), false, () =>
        operation.cancel(),
      );
      if (!timer) {
        operation.cancel();
        return fallback;
      }
    }
    const details = await awaitOperation(operation);
    const detail = details.find(
      (item) =>
        positiveIntegerString(item.public_id) === identity.specialId &&
        (!item.creator_id || positiveIntegerString(item.creator_id) === identity.userId),
    );
    if (!detail) return fallback;
    const globalId = [trim(detail.global_id), trim(detail.creator_global_id)].find((id) =>
      id.startsWith('collection_'),
    );
    if (globalId) return { type: 'playlist', id: globalId };
    const creatorId = positiveIntegerString(detail.creator_id);
    const creatorListId = positiveIntegerString(detail.creator_list_id);
    // specialid is public; collection_ uses the creator's list id instead.
    return creatorId && creatorListId
      ? { type: 'playlist', id: `collection_3_${creatorId}_${creatorListId}_0` }
      : fallback;
  } catch {
    return fallback;
  } finally {
    timer?.dispose();
  }
}

async function resolveMKugouSonglistLanding(
  url: KugouUrl,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget | null> {
  const response = await fetchKugouText(io, url, kugouTimeoutFor(deadline));
  if (!response) return null;
  const identity = extractLandingPlaylistIdentity(response.body);
  return identity ? resolveLandingPlaylist(identity, io, deadline) : null;
}

/** 标准版专辑分享 chain 落地页（m.kugou.com/share/album.html?chain=<chain>）。 */
function parseMKugouAlbumLandingUrl(url: KugouUrl): KugouUrl | null {
  if (url.hostname.toLowerCase() !== 'm.kugou.com') return null;
  if (url.pathname.toLowerCase() !== '/share/album.html') return null;
  if (hasDuplicate(url, 'chain')) return null;
  const chain = uniqueQueryValue(url, 'chain');
  // 专辑 chain 形如 c_zo6WGu8BcVCT（c_ 前缀 + 字母数字），允许下划线
  return /^[0-9A-Za-z_]{4,40}$/.test(chain) ? url : null;
}

/** 专辑专属短链（t<1|3|4>.kugou.com/album.html?id=<chain>；302 到 m.kugou.com 落地页）。 */
function parseKugouAlbumShortUrl(url: KugouUrl): KugouUrl | null {
  if (!/^t\d+\.kugou\.com$/i.test(url.hostname.toLowerCase())) return null;
  if (url.pathname.toLowerCase() !== '/album.html') return null;
  if (hasDuplicate(url, 'id')) return null;
  const id = uniqueQueryValue(url, 'id');
  // 专辑短链 chain 形如 c_zo6WGu8BcVCT（c_ 前缀），允许下划线
  return /^[0-9A-Za-z_]{4,40}$/.test(id) ? url : null;
}

/** 从专辑落地页 HTML 提取数字 albumid。
 * 两种落地页字段名不同（实测）：
 *   m.kugou.com/share/album.html?chain=… → `"albumid":983267`
 *   www.kugou.com/share/c_*.html（t* 短链 302 目标）→ `"album_id":"983267"` */
function extractLandingAlbumId(body: string): string | null {
  const match = /"album_?id"\s*:\s*"?(\d+)"?/.exec(body);
  const albumId = match?.[1];
  return albumId && /^\d+$/.test(albumId) ? albumId : null;
}

async function resolveMKugouAlbumLanding(
  url: KugouUrl,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget | null> {
  const response = await fetchKugouText(io, url, kugouTimeoutFor(deadline));
  if (!response) return null;
  const albumId = extractLandingAlbumId(response.body);
  return albumId ? { type: 'album', id: albumId } : null;
}

/**
 * 概念版歌单 / 歌手 / 专辑活动页长链（activity.kugou.com/share/v-<id>/index.html）：
 *   v-a00a45b0 + cType=0 → 歌单（global_specialid 即 collection id）
 *   v-a00a45b0 + cType=2 → 专辑（specialid 即 album id）
 *   v-cb1e85cd        → 歌手（singerId）
 */
function parseKugouConceptActivity(url: KugouUrl): ShareTarget | null {
  if (url.hostname.toLowerCase() !== 'activity.kugou.com') return null;
  if (url.pathname === KUGOU_CONCEPT_PLAYLIST_PATH) {
    if (hasDuplicate(url, 'global_specialid') || hasDuplicate(url, 'specialid')) return null;
    if (uniqueQueryValue(url, 'cType') === '2') {
      const albumId = normalizeNumericId(uniqueQueryValue(url, 'specialid'));
      return albumId ? { type: 'album', id: albumId } : null;
    }
    const specialId = normalizeCollectionId(uniqueQueryValue(url, 'global_specialid'));
    return specialId ? { type: 'playlist', id: specialId } : null;
  }
  if (url.pathname === KUGOU_CONCEPT_SINGER_PATH) {
    if (hasDuplicate(url, 'singerId') || hasDuplicate(url, 'singerid')) return null;
    const singerId =
      normalizeNumericId(uniqueQueryValue(url, 'singerId')) ||
      normalizeNumericId(uniqueQueryValue(url, 'singerid'));
    return singerId ? { type: 'artist', id: singerId } : null;
  }
  return null;
}

function parseWwwKugouShare(url: KugouUrl): KugouUrl | null {
  if (url.hostname.toLowerCase() !== 'www.kugou.com') return null;
  if (!/^\/share\/[0-9A-Za-z]{4,32}(?:\.html)?$/.test(url.pathname)) return null;
  return url;
}

async function fetchKugouText(
  io: KugouShareIo | null,
  url: KugouUrl,
  timeoutMs: number = KUGOU_REQUEST_TIMEOUT_MS,
): Promise<KugouFetchResult | null> {
  if (!io || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  try {
    const response = await awaitOperation(
      io.net.request({
        url: url.toString(),
        method: 'GET',
        responseType: 'text',
        timeoutMs,
        maxResponseBytes: KUGOU_MAX_RESPONSE_BYTES,
        headers: { 'User-Agent': KUGOU_MOBILE_UA },
      }),
    );
    if (response.status !== 200) return null;
    return {
      body: typeof response.data === 'string' ? response.data : '',
      url: trim(response.url) || url.toString(),
    };
  } catch {
    return null;
  }
}

function kugouTimeoutFor(deadline: number): number {
  const remaining = deadline - Date.now();
  return remaining <= 0 ? 0 : Math.min(KUGOU_REQUEST_TIMEOUT_MS, remaining);
}

async function resolveMKugouChain(
  url: KugouUrl,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget | null> {
  const response = await fetchKugouText(io, url, kugouTimeoutFor(deadline));
  return response ? targetFromMKugouSharePage(response.body, queryForUrl(url)) : null;
}

async function resolveMKugouActionSingle(
  url: KugouUrl,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget | null> {
  const query = queryForUrl(url);
  const hash = uniqueQueryValue(url, 'hash');
  if (hash) {
    const direct = songTarget(hash, query);
    if (direct) return direct;
  }
  const response = await fetchKugouText(io, url, kugouTimeoutFor(deadline));
  return response ? targetFromMKugouSharePage(response.body, query) : null;
}

async function resolveWwwKugouShare(
  url: KugouUrl,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget | null> {
  const response = await fetchKugouText(io, url, kugouTimeoutFor(deadline));
  return response ? targetFromWwwKugouSharePage(response.body, queryForUrl(url)) : null;
}

async function resolveKugouConceptT1(
  url: KugouUrl,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget | null> {
  const response = await fetchKugouText(io, url, kugouTimeoutFor(deadline));
  if (!response) return null;
  // t1 落地可能是歌曲 h5 页、概念版歌单/歌手活动页，或服务端解析后的 songlist 落地页。
  // response.url 已是 302 后的最终 URL，response.body 即该落地页 HTML，无需再请求一次。
  const finalUrl = safeUrl(response.url) ?? url;
  const direct = parseKugouConceptFinalUrl(response.url) ?? parseKugouConceptActivity(finalUrl);
  if (direct) return direct;
  if (parseMKugouSonglistLandingUrl(finalUrl)) {
    const identity = extractLandingPlaylistIdentity(response.body);
    return identity ? resolveLandingPlaylist(identity, io, deadline) : null;
  }
  return null;
}

async function resolveKugouUrl(
  url: KugouUrl,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget | null> {
  const conceptH5 = parseKugouConceptH5(url);
  if (conceptH5) return conceptH5;

  // 歌单 / 歌手长链：参数即目标，无需请求
  const resource =
    parseMKugouSonglistOrSinger(url) ?? parseMKugouZlist(url) ?? parseKugouConceptActivity(url);
  if (resource) return resource;

  // songlist 落地页：先取 specialid，再查询正式集合 ID。
  const landing = parseMKugouSonglistLandingUrl(url);
  if (landing) return resolveMKugouSonglistLanding(landing, io, deadline);

  // 专辑 chain 落地页 / 专辑专属短链：落地页 HTML 含数字 albumid
  const albumLanding = parseMKugouAlbumLandingUrl(url) ?? parseKugouAlbumShortUrl(url);
  if (albumLanding) return resolveMKugouAlbumLanding(albumLanding, io, deadline);

  const conceptT1 = parseKugouConceptT1Url(url);
  if (conceptT1) return resolveKugouConceptT1(conceptT1, io, deadline);

  const mChain = parseMKugouChain(url);
  if (mChain) return resolveMKugouChain(mChain, io, deadline);

  const mAction = parseMKugouActionSingle(url);
  if (mAction) return resolveMKugouActionSingle(mAction, io, deadline);

  const www = parseWwwKugouShare(url);
  if (www) return resolveWwwKugouShare(www, io, deadline);

  return null;
}

/** 无需请求即可直接判定的链接（歌曲 h5 / 歌单 / 歌手长链）。 */
function isDirectKugouTarget(url: KugouUrl): boolean {
  return (
    parseKugouConceptH5(url) !== null ||
    parseMKugouSonglistOrSinger(url) !== null ||
    parseMKugouZlist(url) !== null ||
    parseKugouConceptActivity(url) !== null
  );
}

/** Recognize verified Kugou share links in pasted share text; no navigation/copy side effects. */
export async function resolveKugouShare(
  text: string,
  io: KugouShareIo | null,
): Promise<ShareTarget | null> {
  if (!text || text.length > 65536) return null;
  const urls = kugouUrlsIn(text);
  if (!urls.length) return null;

  const deadline = Date.now() + KUGOU_TOTAL_TIMEOUT_MS;
  // 直链（含歌单/歌手长链）不受超时中断；需请求的链接受总时限约束。
  for (const url of urls) {
    if (Date.now() >= deadline && !isDirectKugouTarget(url)) break;
    const target = await resolveKugouUrl(url, io, deadline);
    if (target) return target;
  }
  return null;
}
