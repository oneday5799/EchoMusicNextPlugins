import { awaitOperation, type EchoPluginContext, type ShareTarget } from 'echo:plugin-sdk';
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
const KUGOU_CHAIN_RE = /^[0-9A-Za-z]{4,32}$/;
const URL_CANDIDATE_RE = /https?:\/\/[^\s<>"'`]+/gi;
const KUGOU_T1_URL_RE = /https:\/\/t1\.kugou\.com\/[0-9A-Za-z]{4,32}/gi;
const TRAILING_URL_PUNCTUATION = [')', ']', '}', '>', '，', '。', '！', '？', '；', ';', ','];

type KugouShareIo = Pick<EchoPluginContext, 'net'>;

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
  if (parseKugouConceptT1Url(url)) return 1;
  if (parseMKugouChain(url)) return 2;
  if (parseMKugouActionSingle(url)) return 3;
  if (parseWwwKugouShare(url)) return 4;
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
  if (
    hasDuplicate(url, 'hash') ||
    hasDuplicate(url, 'album_id') ||
    hasDuplicate(url, 'album_audio_id')
  )
    return null;
  return url;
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
  return response ? parseKugouConceptFinalUrl(response.url) : null;
}

async function resolveKugouUrl(
  url: KugouUrl,
  io: KugouShareIo | null,
  deadline: number,
): Promise<ShareTarget | null> {
  const conceptH5 = parseKugouConceptH5(url);
  if (conceptH5) return conceptH5;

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

/** Recognize verified Kugou share links in pasted share text; no navigation/copy side effects. */
export async function resolveKugouShare(
  text: string,
  io: KugouShareIo | null,
): Promise<ShareTarget | null> {
  if (!text || text.length > 65536) return null;
  const urls = kugouUrlsIn(text);
  if (!urls.length) return null;

  const deadline = Date.now() + KUGOU_TOTAL_TIMEOUT_MS;
  // Complete concept `h5` URLs win when share wording contains multiple links.
  for (const url of urls) {
    if (Date.now() >= deadline && !parseKugouConceptH5(url)) break;
    const target = await resolveKugouUrl(url, io, deadline);
    if (target) return target;
    if (Date.now() >= deadline) break;
  }
  return null;
}
