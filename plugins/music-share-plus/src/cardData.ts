// 音乐分享+ —— 纯数据函数：模板清单、歌曲数据归一化、链接与文案构造、导出尺寸换算。
// 不依赖 SDK，也不被 QML 直接导入（入口会转出其中几个给分享弹窗用）。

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
  { id: 'aurora', name: '氛围', file: 'cards/AuroraCard.qml', width: 750, height: 1000 },
  { id: 'banner', name: '横幅', file: 'cards/BannerCard.qml', width: 750, height: 1000 },
  { id: 'glass', name: '毛玻璃', file: 'cards/GlassCard.qml', width: 750, height: 1000 },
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
  { id: 'letter', name: '信笺', file: 'cards/LetterCard.qml', width: 750, height: 1000 },
  { id: 'tape', name: '磁带', file: 'cards/TapeCard.qml', width: 750, height: 1000 },
  { id: 'vinyl', name: '黑胶', file: 'cards/VinylCard.qml', width: 750, height: 1000 },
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

/** 秒数 → mm:ss；负数、NaN 一律按 0 处理。 */
export function formatDuration(seconds: unknown): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return twoDigits(minutes) + ':' + twoDigits(rest);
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
const SHARE_PAGE_URL = 'https://hoowhoami.github.io/EchoMusicNext/share/';
/** 卡片二维码用酷狗官方分享活动页（与官方歌曲卡片二维码同款）。 */
const KUGOU_SONG_PAGE_URL = 'https://h5.kugou.com/v2/v-5a15aeb1/index.html';

export function buildSongShareUrl(hash: unknown): string {
  return SHARE_PAGE_URL + '?type=song&id=' + encodeURIComponent(trim(hash));
}

/** album_audio_id 缺失或非法时仅带 hash。 */
export function buildSongQrUrl(hash: unknown, albumAudioId: unknown): string {
  const params = ['hash=' + encodeURIComponent(trim(hash))];
  const audioId = trim(albumAudioId);
  const num = Number(audioId);
  if (audioId && Number.isFinite(num) && num > 0) params.push('album_audio_id=' + audioId);
  return KUGOU_SONG_PAGE_URL + '?' + params.join('&');
}

/** 与宿主 ShareTarget::shareText 同一格式；歌名为空时不带「」。 */
export function buildShareText(title: unknown, url: unknown): string {
  const name = trim(title);
  return (
    'EchoMusic 给你分享了歌曲' + (name ? '「' + name + '」' : '') + '，快去看看吧\n' + trim(url)
  );
}

// ---------- 短链 ----------

// 短链服务只在点击「复制图片」渲染导出时请求；预览始终用长链接本地生成二维码。
// 任一环节失败（网络错误/超时/响应 code 非 0/data 非合法 URL）都回退长链二维码。
export const SHORT_LINK_API = 'https://echomusic-music-card-share.928233.xyz';
export const SHORT_LINK_TIMEOUT_MS = 3000;

export interface ShortLinkRequest {
  url: string;
  method: 'POST';
  headers: { 'Content-Type': string };
  /** hash 为字符串、album_audio_id 为数字；缺失时省略字段 */
  body: { hash: string; album_audio_id?: number };
  timeoutMs: number;
}

export function buildShortLinkRequest(hash: string, albumAudioId: unknown): ShortLinkRequest {
  const body: { hash: string; album_audio_id?: number } = { hash };
  const num = Number(trim(albumAudioId));
  if (trim(albumAudioId) && Number.isFinite(num) && num > 0) body.album_audio_id = num;
  return {
    url: SHORT_LINK_API,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    timeoutMs: SHORT_LINK_TIMEOUT_MS,
  };
}

/** 成功响应 {"code":0,"data":"https://t1.kugou.com/xxx"}；其它一律返回空串。 */
export function parseShortLink(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const record = payload as Record<string, unknown>;
  const url = record.data;
  if (
    record.code !== 0 ||
    typeof url !== 'string' ||
    !/^https?:\/\/[^/?#\s]+(?:[/?#][^\s]*)?$/i.test(url)
  )
    return '';
  return url;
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
  const positive = (value: unknown): string => {
    if (value == null || value === '') return '';
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? String(num) : '';
  };
  for (const value of candidates) {
    const id = positive(value);
    if (id) return id;
  }
  // 曲库行的 id 就是 MixSongID（云盘行也一样），而插件/本地行的 id 带 scheme 前缀，
  // 只接受纯数字，避免把 UUID 或 plugin_source 当成目录 id。
  const text = trim(record.id);
  return /^\d+$/.test(text) && positive(text) ? text : '';
}

/**
 * 把一首歌的任意来源（宿主当前播放 / 队列曲目、酷狗元信息、酷狗原始记录）
 * 归一成 CardSong。歌名里的「歌手 - 」前缀不在这里处理，留给 buildCardData。
 */
export function toCardSong(source: unknown): CardSong {
  const empty: CardSong = {
    title: '',
    artist: '',
    album: '',
    coverUrl: '',
    duration: 0,
    albumAudioId: '',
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
    // 歌名带「歌手 - 」前缀时只保留后缀（与 normalizeMetaRecord 同规则）
    title: title.indexOf(' - ') >= 0 ? title.split(' - ').slice(1).join(' - ').trim() : title,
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
  };
}

/** 合并两份歌曲渲染数据：overlay 的非空字段优先（行内显示的封面、歌名比接口补齐的更可靠）。 */
export function mergeSong(base: CardSong | null, overlay: Partial<CardSong> | null): CardSong {
  const merged: CardSong = base
    ? { ...base }
    : { title: '', artist: '', album: '', coverUrl: '', duration: 0, albumAudioId: '' };
  if (!overlay) return merged;
  // duration 为 0 表示缺失；其余字段空串表示缺失
  if (trim(overlay.title)) merged.title = trim(overlay.title);
  if (trim(overlay.artist)) merged.artist = trim(overlay.artist);
  if (trim(overlay.album)) merged.album = trim(overlay.album);
  if (trim(overlay.coverUrl)) merged.coverUrl = normalizeCover(overlay.coverUrl);
  if ((overlay.duration || 0) > 0) merged.duration = overlay.duration as number;
  if (trim(overlay.albumAudioId)) merged.albumAudioId = trim(overlay.albumAudioId);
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
  const duration = Math.max(0, Number(source.duration) || 0);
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

/** 导出放大倍率：卡片按逻辑尺寸等比放大到 EXPORT_TARGET_HEIGHT，限制在 1..EXPORT_MAX_RATIO。 */
export function exportRatio(width: number, height: number): number {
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
  return captureLayoutAt(width, height, exportRatio(width, height), dpr);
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
