/**
 * 遥控协议的纯函数部分：对外 JSON 结构与上游 echo-remote 保持一致（时间单位秒、
 * 播放模式用字符串），这里只负责宿主数据到协议数据的映射，不碰宿主服务。
 */
import { utf8Encode } from './bytes.ts';

export const PLUGIN_VERSION = '1.0.0';
export const BRIDGE_VERSION = '1.0.0';

/** 宿主 PlayMode 枚举顺序：ListLoop=0、SingleLoop=1、Shuffle=2、Sequential=3；对外沿用上游的字符串名。 */
export const PLAY_MODES = ['list', 'single', 'random', 'sequential'];
export const SEARCH_PAGE_SIZE = 30;
export const QUEUE_PAGE_SIZE = 100;
/** 点歌缓存上限：超过后淘汰最早的条目（与上游一致）。 */
export const SONG_CACHE_LIMIT = 300;
/** 同时保留的搜索结果列表数：点歌时按「所在列表」整列表入队，多台手机互不串台。 */
export const SEARCH_LIST_LIMIT = 4;
/** 宿主音量是百分比，含放大最高 150。 */
export const VOLUME_MAX = 150;
export const RATE_MIN = 0.1;
export const RATE_MAX = 5;
export const DEFAULT_ACCENT = '#31cfa1';

export type Query = Record<string, string | string[]>;

/** 传给宿主 playlist 接口的曲目：除 durationMs 外各字段必须是字符串。 */
export type QueueTrackInput = {
  id: string;
  hash?: string;
  title?: string;
  artist?: string;
  album?: string;
  cover?: string;
  albumId?: string;
  songId?: string;
  durationMs?: number;
};

export type RemoteSong = {
  id: string;
  hash: string;
  title: string;
  artist: string;
  album: string;
  coverUrl: string;
  /** 毫秒；未知为 0。 */
  durationMs: number;
  vip: boolean;
  playable: boolean;
  /** 点歌时交给宿主的曲目。 */
  track: QueueTrackInput;
};

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

/** 取查询参数：重复参数取第一个；缺失或非字符串返回 undefined。 */
export function queryValue(query: Query | undefined, name: string): string | undefined {
  const value = query?.[name];
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : undefined;
  return typeof value === 'string' ? value : undefined;
}

export function toRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function readString(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

/** 播放模式字符串 → 宿主枚举值；不认识返回 -1。 */
export function playModeIndex(mode: unknown): number {
  return typeof mode === 'string' ? PLAY_MODES.indexOf(mode) : -1;
}

/** QColor::toString() 可能带 Alpha（#aarrggbb），页面只要 #rrggbb。 */
export function normalizeAccent(color: unknown): string {
  const text = readString(color).trim().replace(/^#/, '');
  return /^[0-9a-f]{6}$/i.test(text)
    ? '#' + text.toLowerCase()
    : /^[0-9a-f]{8}$/i.test(text)
      ? '#' + text.slice(2).toLowerCase()
      : DEFAULT_ACCENT;
}

/** 封面地址里的 {size} 占位换成 400，协议相对地址补 https。 */
export function formatCoverUrl(value: unknown): string {
  const raw = readString(value).trim();
  if (!raw) return '';
  const sized = raw.replace(/\{size\}/g, '400');
  return sized.startsWith('//') ? 'https:' + sized : sized;
}

function isUnsignedId(value: string): boolean {
  return /^\d{1,20}$/.test(value);
}

type SearchSongDto = {
  id?: unknown;
  hash?: unknown;
  title?: unknown;
  artists?: unknown;
  album_id?: unknown;
  album_title?: unknown;
  duration_ms?: unknown;
  cover_url?: unknown;
  privilege?: unknown;
  metadata?: unknown;
};

/**
 * 宿主搜索结果 → 点歌条目。可播判定沿用上游：privilege 40 是无版权，
 * privilege 5 且 old_copyright_code ≠ 1 是受限曲目；VIP 判定看 privilege 10 且 payment_type 3。
 */
export function mapSearchSong(raw: unknown): RemoteSong | null {
  const song = toRecord(raw) as SearchSongDto;
  const id = readString(song.id);
  if (!/^[a-zA-Z0-9_.:-]{1,512}$/.test(id)) return null;
  const hash = /^[a-fA-F0-9]{32}$/.test(readString(song.hash)) ? (song.hash as string) : '';
  const artists = Array.isArray(song.artists)
    ? song.artists.map((item) => readString(toRecord(item).name)).filter((name) => name !== '')
    : [];
  const title = readString(song.title).slice(0, 1024) || '未知歌曲';
  const artist = artists.join(', ').slice(0, 1024);
  const album = readString(song.album_title).slice(0, 1024);
  const coverUrl = formatCoverUrl(song.cover_url);
  const duration = Number(song.duration_ms);
  const durationMs = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0;
  const metadata = toRecord(song.metadata);
  const privilege = typeof song.privilege === 'number' ? song.privilege : 0;
  const oldCopyright =
    typeof metadata.old_copyright_code === 'number' ? metadata.old_copyright_code : 0;
  const paymentType = typeof metadata.payment_type === 'number' ? metadata.payment_type : 0;

  const track: QueueTrackInput = {
    id,
    title,
    artist,
    album,
  };
  if (hash) track.hash = hash;
  // cover 上限 16384 字符，超长的宁可不带也不让整次点歌被宿主拒绝
  if (coverUrl && coverUrl.length <= 16384) track.cover = coverUrl;
  if (isUnsignedId(readString(song.album_id))) track.albumId = readString(song.album_id);
  // 宿主把曲库曲目的 songId 取为 id；只有 id 本身是十进制数字串时才成立
  if (isUnsignedId(id)) track.songId = id;
  if (durationMs > 0) track.durationMs = durationMs;

  return {
    id,
    hash,
    title,
    artist,
    album,
    coverUrl,
    durationMs,
    vip: privilege === 10 && paymentType === 3,
    playable: hash !== '' && privilege !== 40 && !(privilege === 5 && oldCopyright !== 1),
    track,
  };
}

/** 简单的非加密散列（FNV-1a 32 位），给没有 id 的曲目生成稳定的缓存键。 */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return ('0000000' + hash.toString(16)).slice(-8);
}

/**
 * 曲目的稳定键：页面用它做封面缓存地址（/api/cover?v=）和歌词换曲判断。
 * 依次取 songId → id → hash；都没有时用标题等信息散列，保证换歌后键一定变。
 */
export function trackKeyOf(track: {
  songId?: string;
  id?: string;
  hash?: string;
  title: string;
  artist: string;
  coverUrl: string;
}): string {
  return (
    readString(track.songId) ||
    readString(track.id) ||
    readString(track.hash) ||
    hashText(`${track.title}|${track.artist}|${track.coverUrl}`)
  );
}

/** 没有封面时的占位图：随主题色变化的纯色 SVG。 */
export function placeholderSvg(accent: string): Uint8Array {
  const color = normalizeAccent(accent);
  return utf8Encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" fill="#161a20"/><circle cx="128" cy="128" r="48" fill="${color}" opacity="0.9"/></svg>`,
  );
}

/** 局域网地址 → 手机访问地址；IPv6 字面量要加方括号。 */
export function lanUrl(ip: string, port: number): string {
  return ip.includes(':') ? `http://[${ip}]:${port}` : `http://${ip}:${port}`;
}
