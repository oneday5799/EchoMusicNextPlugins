/**
 * 遥控服务核心：HTTP 接口 + WebSocket 推送 + 点歌缓存，只依赖 RemoteHost 抽象，
 * 不直接碰宿主 SDK（entry.ts 负责把 SDK 适配成 RemoteHost，Node 测试用假实现驱动）。
 * 对外协议与上游 echo-remote 保持一致：时间单位秒、播放模式用字符串，
 * 页面在 WS 不可用时自动退回 HTTP 轮询，所以两套入口都要完整实现。
 */
import { decodeDataUrl, toArrayBuffer, utf8Decode } from './bytes.ts';
import { PAGE_HTML } from './page.ts';
import {
  clampNumber,
  lanUrl,
  mapSearchSong,
  normalizeAccent,
  placeholderSvg,
  PLAY_MODES,
  playModeIndex,
  PLUGIN_VERSION,
  queryValue,
  QUEUE_PAGE_SIZE,
  RATE_MAX,
  RATE_MIN,
  SEARCH_LIST_LIMIT,
  SEARCH_PAGE_SIZE,
  SONG_CACHE_LIMIT,
  trackKeyOf,
  toRecord,
  VOLUME_MAX,
  type Query,
  type QueueTrackInput,
  type RemoteSong,
} from './protocol.ts';

export type Json = null | boolean | number | string | Json[] | { [name: string]: Json };
export type NotifyLevel = 'info' | 'success' | 'warning' | 'danger';

export interface RemoteTrack {
  songId: string;
  id: string;
  hash: string;
  title: string;
  artist: string;
  album: string;
  /** 宿主给的封面地址：http(s)、file:// 或 data:；没有封面为空串。 */
  coverUrl: string;
}

export interface RemoteClock {
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  /** 缓冲、跳转中 isPlaying 可能为真但进度不前进。 */
  isAdvancing: boolean;
  speed: number;
}

export interface RemoteQueue {
  key: string;
  title: string;
  count: number;
  currentIndex: number;
  active: boolean;
}

export interface RemoteQueueRow {
  id: string;
  title: string;
  artist: string;
  album: string;
  /** 只放手机浏览器能直接加载的 http(s) 地址，其余为空串。 */
  coverUrl: string;
  durationMs: number;
}

// 类型别名（而非 interface）才有隐式索引签名，才能直接作为 Json 下发。
export type RemoteLyricLine = {
  /** 秒，不含显示偏移。 */
  time: number;
  text: string;
  translated: string;
};

export interface RemoteLyricInfo {
  /** 换曲或歌词文档变化时改变。 */
  key: string;
  offsetMs: number;
  loading: boolean;
  error: string;
  /** 含空行的原始行数。 */
  total: number;
}

export interface RemoteSearchPage {
  total: number | null;
  items: unknown[];
}

export interface RemoteCover {
  bytes: Uint8Array;
  contentType: string;
}

export type RemoteStatus = {
  /** 桥接程序已启动，服务可用。 */
  running: boolean;
  /** 正在启动或停止。 */
  busy: boolean;
  port: number;
  autoStart: boolean;
  /** 手机访问地址；未获取到局域网地址时为空。 */
  urls: string[];
  /** 给用户看的失败/提示信息，空表示正常。 */
  message: string;
  version: string;
};

/** 宿主能力抽象：entry.ts 用真实 SDK 实现，测试注入假实现。 */
export interface RemoteHost {
  now(): number;
  track(): RemoteTrack | null;
  clock(): RemoteClock;
  volume(): number;
  /** 宿主 PlayMode 枚举值 0..3。 */
  playMode(): number;
  isFavorite(): boolean;
  accentColor(): string;
  toggle(): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  next(): Promise<void>;
  previous(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setVolume(percent: number): Promise<void>;
  setSpeed(rate: number): Promise<void>;
  setPlayMode(mode: number): Promise<void>;
  queues(): RemoteQueue[];
  queueTracks(key: string, offset: number, limit: number): RemoteQueueRow[];
  queuePlay(key: string, index: number): Promise<void>;
  queueAppend(
    key: string,
    tracks: QueueTrackInput[],
    placement: 'last' | 'next' | 'after',
  ): Promise<void>;
  queueReplace(
    id: string,
    title: string,
    tracks: QueueTrackInput[],
    startIndex: number,
  ): Promise<void>;
  lyricInfo(): RemoteLyricInfo;
  lyricLines(): RemoteLyricLine[];
  search(keyword: string, page: number, pageSize: number): Promise<RemoteSearchPage>;
  /** 原样抓取远程封面；失败、超时、非图片或过大返回 null。 */
  fetchCover(url: string): Promise<RemoteCover | null>;
  /** 让宿主解码并采样封面（≤256px）；失败返回 null。 */
  sampleCover(url: string): Promise<RemoteCover | null>;
  publish(status: RemoteStatus): void;
  notify(level: NotifyLevel, message: string): void;
}

export interface RemoteRequest {
  method: string;
  path: string;
  query?: Query;
  body?: ArrayBuffer | null;
}

export interface RemoteResponse {
  status: number;
  headers: Record<string, string>;
  /** 字符串按 UTF-8 下发；ArrayBuffer 是二进制；其余按 JSON 下发。 */
  body: Json | ArrayBuffer | string;
}

export interface RemoteSocket {
  /** 返回 false 表示这一帧没被接受（背压或未就绪），下一拍需要重发。 */
  send(text: string): boolean;
  close(): void;
}

export interface RemoteSocketHooks {
  onMessage(handler: (text: string) => void): void;
  onClosed(handler: () => void): void;
}

export interface RemoteController {
  handleRequest(request: RemoteRequest): Promise<RemoteResponse>;
  /** 接入一条 WebSocket；返回值用于在宿主侧信号断开时回收。 */
  attachSocket(socket: RemoteSocket, hooks: RemoteSocketHooks): () => void;
  /** 推送节拍：state 每 500ms，queue/lyric 元数据每 2s，心跳每 20s。 */
  tick(): void;
  setLoopback(port: number): void;
  setPort(port: number): void;
  setAutoStart(value: boolean): void;
  /** 进入/退出「服务可用」状态；退出时断开在线连接并清空推送缓存。 */
  setServing(serving: boolean): void;
  setStatus(patch: Partial<RemoteStatus>): void;
  /** 处理桥接程序上报的局域网地址；载荷不合法返回 false。 */
  reportBridge(body: unknown): boolean;
  status(): RemoteStatus;
}

type CommandResult = { ok: true; toggled?: boolean } | { ok: false; error: string };
type CommandRunner = () => CommandResult | Promise<CommandResult>;

interface Client {
  socket: RemoteSocket;
  open: boolean;
  queue: boolean;
  lyric: boolean;
  /** 上一帧没发出去，下一拍要把最后的内容重发。 */
  stale: boolean;
}

/** 单帧上限：手机命令和订阅都是很小的 JSON，超过的不处理。 */
const FRAME_LIMIT = 64 * 1024;
const META_INTERVAL = 4;
const PING_INTERVAL = 40;
const NO_STORE = { 'cache-control': 'no-store' };
const OK: CommandResult = { ok: true };

function json(data: Json, status = 200): RemoteResponse {
  return { status, headers: NO_STORE, body: data };
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  return String(error);
}

/** 宿主操作 → 命令结果：成功 ok，失败带上原因。 */
function settle(result: Promise<void> | void): CommandResult | Promise<CommandResult> {
  if (!result) return OK;
  return result.then(
    () => OK,
    (error: unknown) => ({ ok: false, error: messageOf(error) }),
  );
}

/** 上报的地址里能当手机访问地址用的：局域网 IPv4（桥接只在 IPv4 上监听）。 */
function isLanIp(ip: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && !/^127\.|^169\.254\./.test(ip);
}

/** 命令里的数值参数：缺字段、null、空串都不能折算成 0，只有真数值才参与夹取。 */
function commandNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}

export function createRemote(host: RemoteHost): RemoteController {
  const status: RemoteStatus = {
    running: false,
    busy: false,
    port: 0,
    autoStart: false,
    urls: [],
    message: '',
    version: PLUGIN_VERSION,
  };
  let serving = false;
  let loopbackPort = 0;
  const clients = new Set<Client>();
  /** 点歌缓存：id → 曲目与它所在的搜索列表。 */
  const songCache = new Map<string, { song: RemoteSong; list: number }>();
  /** 搜索结果列表（按请求先后）：点歌时整列表入队，播放完自动接下一首。 */
  const searchLists = new Map<number, string[]>();
  let searchListSeq = 0;
  let searchKeyword = '';
  let searchList = 0;
  let coverCache: { key: string; cover: RemoteCover } | null = null;
  const coverLoads = new Map<string, Promise<RemoteResponse>>();
  let lastStateFrame = '';
  /** 签名为 null 表示还没生成过帧；不能用空串，空串也是合法的签名值。 */
  let lastStateSignature: string | null = null;
  /** 各订阅主题的最近一帧：订阅/重连时立即补推，内容没变就不重复发。 */
  const meta: Record<
    'queue' | 'lyric',
    { frame: string; signature: string | null; build: () => { meta: Json; signature: string } }
  > = {
    queue: { frame: '', signature: null, build: buildQueueMeta },
    lyric: { frame: '', signature: null, build: buildLyricMeta },
  };
  let tickCount = 0;

  function publish(): void {
    host.publish({ ...status, urls: status.urls.slice() });
  }

  // ---------- 状态 ----------

  function buildState(): { state: Json; signature: string } {
    const track = host.track();
    const clock = host.clock();
    const playback = track
      ? {
          trackId: trackKeyOf(track),
          title: track.title || '未知歌曲',
          artist: track.artist,
          album: track.album,
          duration: clock.durationMs > 0 ? clock.durationMs / 1000 : 0,
          currentTime: Math.max(0, clock.positionMs) / 1000,
          isPlaying: clock.isPlaying,
          isAdvancing: clock.isAdvancing,
          playbackRate: clock.speed || 1,
          updatedAt: host.now(),
          isFavorite: host.isFavorite(),
        }
      : null;
    const mode = host.playMode();
    const state = {
      serverTime: host.now(),
      playback,
      volume: Math.round(host.volume()),
      volumeMax: VOLUME_MAX,
      playMode: PLAY_MODES[mode] || 'list',
      accentColor: normalizeAccent(host.accentColor()),
      isDark: true,
    };
    // serverTime / updatedAt 每次都变，不参与「是否变化」的比较：暂停时不应持续推送
    const signature = JSON.stringify([
      playback && [
        playback.trackId,
        playback.title,
        playback.artist,
        playback.album,
        playback.duration,
        playback.currentTime,
        playback.isPlaying,
        playback.isAdvancing,
        playback.playbackRate,
        playback.isFavorite,
      ],
      state.volume,
      state.playMode,
      state.accentColor,
    ]);
    return { state, signature };
  }

  function frame(type: string, data: unknown): string {
    return '{"t":"' + type + '","data":' + JSON.stringify(data) + '}';
  }

  function sendTo(client: Client, text: string): boolean {
    if (!client.open) return false;
    if (!client.socket.send(text)) {
      client.stale = true;
      return false;
    }
    return true;
  }

  function broadcast(text: string, want: (client: Client) => boolean): void {
    clients.forEach((client) => {
      if (want(client)) sendTo(client, text);
    });
  }

  /** 向在线连接推状态；only 给定时只发给这一个连接（刚接入时补推）。 */
  function pushState(only?: Client): void {
    if (!clients.size) return;
    const built = buildState();
    const changed = built.signature !== lastStateSignature;
    if (changed) {
      lastStateSignature = built.signature;
      lastStateFrame = frame('state', built.state);
    }
    // 没变化时只补给新连接或之前丢帧（stale）的连接：暂停状态下不产生无谓流量，
    // 但后连上的手机必须立刻拿到当前状态，否则会一直空屏
    clients.forEach((client) => {
      if (client.open && (changed || client.stale || client === only)) {
        // 只有完整快照送达才清补发标记；ping/cmdres 走 sendTo 不算
        if (sendTo(client, lastStateFrame)) client.stale = false;
      }
    });
  }

  function tick(): void {
    if (!serving || !clients.size) {
      tickCount = 0;
      return;
    }
    tickCount += 1;
    pushState();
    if (tickCount % META_INTERVAL === 0) {
      pushMeta('queue');
      pushMeta('lyric');
    }
    if (tickCount % PING_INTERVAL === 0) broadcast('{"t":"ping"}', () => true);
  }

  // ---------- 播放队列 ----------

  /** 与宿主一致取「当前播放队列」：活动队列，其次最近在播的队列。 */
  function activeQueue(): RemoteQueue | null {
    const queues = host.queues();
    return (
      queues.find((queue) => queue.active) ||
      queues.find((queue) => queue.currentIndex >= 0) ||
      null
    );
  }

  function rowIdAt(queue: RemoteQueue, index: number): string {
    if (index < 0) return '';
    const row = host.queueTracks(queue.key, index, 1)[0];
    return row ? row.id : '';
  }

  function buildQueueMeta(): { meta: Json; signature: string } {
    const queue = activeQueue();
    const meta = {
      ok: true,
      meta: true,
      queueId: '',
      total: 0,
      currentIndex: -1,
      currentTrackId: '',
    };
    if (queue) {
      meta.queueId = queue.key;
      meta.total = queue.count;
      meta.currentIndex = queue.currentIndex;
      meta.currentTrackId = rowIdAt(queue, queue.currentIndex);
    }
    return { meta, signature: JSON.stringify(meta) };
  }

  /** 向订阅者推送主题元数据；only 给定时只发给这一个连接（订阅/重连时补推）。 */
  function pushMeta(topic: 'queue' | 'lyric', only?: Client): void {
    const current = meta[topic];
    const wants = (client: Client): boolean =>
      client.open && client[topic] && (only === undefined || client === only);
    let any = false;
    clients.forEach((client) => {
      if (wants(client)) any = true;
    });
    if (!any) return;
    const built = current.build();
    const changed = built.signature !== current.signature;
    if (changed) {
      current.signature = built.signature;
      current.frame = frame(`${topic}Meta`, built.meta);
    }
    // 没变化时只补给之前丢帧（stale）的连接，暂停状态下不产生无谓流量
    clients.forEach((client) => {
      if (wants(client) && (changed || client.stale || client === only)) {
        if (sendTo(client, current.frame)) client.stale = false;
      }
    });
  }

  function buildLyricMeta(): { meta: Json; signature: string } {
    const info = host.lyricInfo();
    const meta = {
      ok: true,
      meta: true,
      hash: info.key,
      total: info.total,
      timeOffset: info.offsetMs,
      loading: info.loading,
    };
    return { meta, signature: JSON.stringify(meta) };
  }

  function handleQueue(query?: Query): RemoteResponse {
    const limit = Math.round(clampNumber(queryValue(query, 'limit'), 1, 500, QUEUE_PAGE_SIZE));
    if (queryValue(query, 'meta') !== undefined) return json(buildQueueMeta().meta);
    const queue = activeQueue();
    if (!queue)
      return json({
        ok: true,
        queue: null,
        songs: [],
        total: 0,
        offset: 0,
        limit,
        currentIndex: -1,
        currentTrackId: '',
        hasMore: false,
        hasPrev: false,
      });
    const currentIndex = queue.currentIndex;
    const currentTrackId = rowIdAt(queue, currentIndex);
    // around=1：以当前曲目为中心取一段窗口，页面据此一次加载并滚动定位
    const around = queryValue(query, 'around') !== undefined;
    const offset =
      around && currentIndex >= 0
        ? Math.max(0, currentIndex - Math.floor(limit / 2))
        : Math.round(clampNumber(queryValue(query, 'offset'), 0, 1000000, 0));
    const rows = host.queueTracks(queue.key, offset, limit);
    const songs = rows.map((row, index) => ({
      index: offset + index,
      id: row.id,
      title: row.title || '未知歌曲',
      artist: row.artist,
      album: row.album,
      duration: row.durationMs / 1000,
      coverUrl: row.coverUrl,
      isCurrent: currentIndex === offset + index,
    }));
    return json({
      ok: true,
      queue: {
        id: queue.key,
        title: queue.title || '播放队列',
        songCount: queue.count,
        isActive: true,
      },
      total: queue.count,
      offset,
      limit,
      currentIndex,
      currentTrackId,
      hasMore: offset + songs.length < queue.count,
      hasPrev: offset > 0,
      songs,
    });
  }

  // ---------- 歌词 ----------

  function handleLyric(query?: Query): RemoteResponse {
    const info = host.lyricInfo();
    if (queryValue(query, 'meta') !== undefined) return json(buildLyricMeta().meta);
    const tips = info.loading ? '歌词加载中…' : info.error || '暂无歌词';
    return json({
      ok: true,
      hash: info.key,
      tips,
      total: info.total,
      timeOffset: info.offsetMs,
      lines: host.lyricLines(),
    });
  }

  // ---------- 搜索与点歌 ----------

  function rememberSearch(keyword: string, page: number, songs: RemoteSong[]): void {
    // 第 1 页（或换了关键词）开一个新列表；后续页追加到当前列表
    if (page <= 1 || searchList === 0 || keyword !== searchKeyword) {
      searchKeyword = keyword;
      searchList = ++searchListSeq;
      searchLists.set(searchList, []);
      while (searchLists.size > SEARCH_LIST_LIMIT) {
        const oldest = searchLists.keys().next();
        if (oldest.done) break;
        searchLists.delete(oldest.value);
      }
    }
    const list = searchLists.get(searchList);
    if (!list) return;
    songs.forEach((song) => {
      // 先删再插：Map 按插入顺序迭代，淘汰时丢掉最久未点的
      songCache.delete(song.id);
      songCache.set(song.id, { song, list: searchList });
      if (!list.includes(song.id)) list.push(song.id);
    });
    while (songCache.size > SONG_CACHE_LIMIT) {
      const oldest = songCache.keys().next();
      if (oldest.done) break;
      songCache.delete(oldest.value);
    }
  }

  function handleSearch(request: RemoteRequest): Promise<RemoteResponse> {
    const keywords = readKeyword(request.query);
    const page = Math.round(clampNumber(queryValue(request.query, 'page'), 1, 200, 1));
    if (!keywords) return Promise.resolve(json({ ok: false, error: '缺少搜索关键词' }, 400));
    if (keywords.length > 100)
      return Promise.resolve(json({ ok: false, error: '关键词过长' }, 400));
    return host.search(keywords, page, SEARCH_PAGE_SIZE).then((result) => {
      const songs = result.items
        .map(mapSearchSong)
        .filter((song): song is RemoteSong => song !== null);
      rememberSearch(keywords, page, songs);
      const total = result.total;
      return json({
        ok: true,
        page,
        total,
        hasMore:
          total !== null ? page * SEARCH_PAGE_SIZE < total : songs.length >= SEARCH_PAGE_SIZE,
        songs: songs.map((song) => ({
          id: song.id,
          title: song.title,
          artist: song.artist,
          album: song.album,
          duration: song.durationMs / 1000,
          coverUrl: song.coverUrl,
          vip: song.vip,
          playable: song.playable,
        })),
      });
    });
  }

  function readKeyword(query?: Query): string {
    return (queryValue(query, 'keywords') || '').trim();
  }

  /** 点歌要入队的曲目：优先整张搜索列表（从点的那首开始），列表已淘汰时只放这一首。 */
  function searchPlayTracks(songId: string): { tracks: QueueTrackInput[]; start: number } | null {
    const cached = songCache.get(songId);
    if (!cached) return null;
    const tracks: QueueTrackInput[] = [];
    let start = -1;
    (searchLists.get(cached.list) || []).forEach((id) => {
      const entry = songCache.get(id);
      // 已被淘汰或不可播的条目跳过，其余保持搜索结果的先后顺序
      if (!entry || !entry.song.playable) return;
      if (id === songId) start = tracks.length;
      tracks.push(entry.song.track);
    });
    if (start < 0) {
      tracks.length = 0;
      tracks.push(cached.song.track);
      start = 0;
    }
    return { tracks, start };
  }

  /** 在队列里定位一首歌：优先用页面给的行号，对不上再分页扫描。 */
  function locateQueueRow(queue: RemoteQueue, songId: string, hint: number): number {
    if (hint >= 0) {
      const row = host.queueTracks(queue.key, hint, 1)[0];
      if (row && row.id === songId) return hint;
    }
    for (let offset = 0; offset < queue.count; offset += 500) {
      const rows = host.queueTracks(queue.key, offset, 500);
      const found = rows.findIndex((row) => row.id === songId);
      if (found >= 0) return offset + found;
    }
    return -1;
  }

  function playQueueSong(cmd: Record<string, unknown>): Promise<CommandResult> {
    const queue = activeQueue();
    if (!queue) return Promise.resolve({ ok: false, error: '当前没有播放队列' });
    const songId = String(cmd.songId == null ? '' : cmd.songId);
    const hint = Number(cmd.index);
    const index = locateQueueRow(queue, songId, Number.isInteger(hint) && hint >= 0 ? hint : -1);
    if (index < 0) return Promise.resolve({ ok: false, error: '队列中未找到该歌曲' });
    // 与宿主一致：点当前曲目 = 播放/暂停切换
    if (queue.currentIndex === index) {
      return Promise.resolve(settle(host.toggle())).then((result) =>
        result.ok ? { ok: true, toggled: true } : result,
      );
    }
    return playFailure(host.queuePlay(queue.key, index));
  }

  /** 点歌/切歌失败时给出用户能看懂的原因，原始错误写日志。 */
  function playFailure(result: Promise<void>): Promise<CommandResult> {
    return result.then(
      () => OK,
      (error: unknown) => {
        console.warn('[echo-remote-win] play failed:', messageOf(error));
        return { ok: false, error: '该歌曲暂不可播放(可能无版权或音源不可用)' };
      },
    );
  }

  function playSearchSong(action: string, cmd: Record<string, unknown>): Promise<CommandResult> {
    const songId = String(cmd.songId == null ? '' : cmd.songId);
    const cached = songCache.get(songId);
    if (!cached) return Promise.resolve({ ok: false, error: '点歌记录已过期，请重新搜索后再试' });
    const track = cached.song.track;
    if (action === 'searchPlay') {
      const planned = searchPlayTracks(songId);
      if (!planned)
        return Promise.resolve({ ok: false, error: '点歌记录已过期，请重新搜索后再试' });
      return playFailure(host.queueReplace('search', '局域网点歌', planned.tracks, planned.start));
    }
    const placement = action === 'searchPlayNext' ? 'next' : 'last';
    const queue = activeQueue();
    // 没有当前队列时「下一首播放」无从插入，直接立刻播放
    if (!queue) return playFailure(host.queueReplace('search', '局域网点歌', [track], 0));
    return playFailure(host.queueAppend(queue.key, [track], placement)).then((result) => {
      if (!result.ok || host.track()) return result;
      // 队列是活动的但还没有在播曲目：插进去也不会响，补一次定位播放
      const index = locateQueueRow(queue, track.id, -1);
      return index < 0 ? result : playFailure(host.queuePlay(queue.key, index));
    });
  }

  function executeCommand(
    action: string,
    cmd: Record<string, unknown>,
  ): CommandResult | Promise<CommandResult> {
    switch (action) {
      case 'toggle':
        return settle(host.toggle());
      case 'play':
        return settle(host.play());
      case 'pause':
        return settle(host.pause());
      case 'next':
        return settle(host.next());
      case 'prev':
        return settle(host.previous());
      case 'seek': {
        // 非法时间必须拒绝：折算成 0 会把正在播的歌跳回开头还回 ok:true
        const time = commandNumber(cmd.time);
        if (!Number.isFinite(time) || time < 0)
          return { ok: false, error: '无效的播放位置，请重新发送秒数' };
        return settle(host.seek(Math.round(clampNumber(time, 0, 86400, 0) * 1000)));
      }
      case 'volume':
        return settle(host.setVolume(clampNumber(cmd.volume, 0, VOLUME_MAX, host.volume())));
      case 'playMode': {
        const mode = playModeIndex(cmd.mode);
        return mode < 0 ? OK : settle(host.setPlayMode(mode));
      }
      case 'rate': {
        const rate = commandNumber(cmd.rate);
        if (!Number.isFinite(rate)) return { ok: false, error: '无效的播放倍速，请重新发送倍数' };
        return settle(host.setSpeed(clampNumber(rate, RATE_MIN, RATE_MAX, 1)));
      }
      case 'playQueueSong':
        return playQueueSong(cmd);
      case 'searchPlay':
      case 'searchPlayNext':
      case 'searchPlayLast':
        return playSearchSong(action, cmd);
      default:
        return { ok: false, error: '未知操作: ' + action };
    }
  }

  function runCommand(value: unknown): Promise<CommandResult> {
    const cmd = toRecord(value);
    if (!serving) return Promise.resolve({ ok: false, error: '服务未启动' });
    if (typeof cmd.action !== 'string') return Promise.resolve({ ok: false, error: '参数错误' });
    try {
      return Promise.resolve(executeCommand(cmd.action, cmd)).catch((error: unknown) => ({
        ok: false,
        error: messageOf(error),
      }));
    } catch (error) {
      return Promise.resolve({ ok: false, error: messageOf(error) });
    }
  }

  // ---------- 封面 ----------

  function imageResponse(cover: RemoteCover, cacheable: boolean): RemoteResponse {
    return {
      status: 200,
      headers: {
        'content-type': cover.contentType,
        'cache-control': cacheable ? 'public, max-age=3600' : 'no-store',
      },
      body: toArrayBuffer(cover.bytes),
    };
  }

  function placeholderResponse(): RemoteResponse {
    return imageResponse(
      { bytes: placeholderSvg(host.accentColor()), contentType: 'image/svg+xml' },
      false,
    );
  }

  function loadCover(url: string): Promise<RemoteCover | null> {
    const inline = decodeDataUrl(url);
    if (inline) return Promise.resolve(inline);
    const sampled = (): Promise<RemoteCover | null> => host.sampleCover(url).catch(() => null);
    // 远程封面先原样取全尺寸；失败（超时、过大、非图片）再退回宿主采样
    if (!/^https?:\/\//i.test(url)) return sampled();
    return host.fetchCover(url).then(
      (fetched) => fetched || sampled(),
      () => sampled(),
    );
  }

  function handleCover(request: RemoteRequest): RemoteResponse | Promise<RemoteResponse> {
    const track = host.track();
    const key = track ? trackKeyOf(track) : '';
    const wanted = queryValue(request.query, 'v');
    // 页面按曲目键缓存封面。请求的是别的曲目时不能把当前封面冒充下去：
    // 浏览器会把它缓存到错的键上，下次那首歌播放就一直显示错图。
    if (wanted !== undefined && wanted !== key) {
      return { status: 404, headers: NO_STORE, body: '' };
    }
    if (!track || !track.coverUrl) return placeholderResponse();
    const cacheKey = key + '|' + track.coverUrl;
    if (coverCache && coverCache.key === cacheKey) return imageResponse(coverCache.cover, true);
    const pending = coverLoads.get(cacheKey);
    if (pending) return pending;
    const load = loadCover(track.coverUrl).then(
      (cover) => {
        coverLoads.delete(cacheKey);
        // 加载途中换了曲：拿到的仍是请求时那首歌的封面，可以下发给页面（浏览器按 v 缓存是对的），
        // 但不占「当前曲目」的缓存位。
        const current = host.track();
        const resolved = cover || {
          bytes: placeholderSvg(host.accentColor()),
          contentType: 'image/svg+xml',
        };
        if (current && trackKeyOf(current) === key) coverCache = { key: cacheKey, cover: resolved };
        return imageResponse(resolved, cover !== null);
      },
      () => {
        coverLoads.delete(cacheKey);
        return placeholderResponse();
      },
    );
    coverLoads.set(cacheKey, load);
    return load;
  }

  // ---------- HTTP ----------

  function readJsonBody(request: RemoteRequest): unknown {
    if (!request.body) return null;
    try {
      return JSON.parse(utf8Decode(new Uint8Array(request.body)));
    } catch {
      return null;
    }
  }

  function route(request: RemoteRequest): RemoteResponse | Promise<RemoteResponse> {
    const method = (request.method || 'GET').toUpperCase();
    const path = request.path || '/';
    if (!serving) return json({ ok: false, error: '服务未启动' }, 503);
    if (method === 'GET') {
      if (path === '/')
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          body: PAGE_HTML,
        };
      if (path === '/api/state') return json(buildState().state);
      if (path === '/api/info')
        return json({
          ok: true,
          port: status.port,
          urls: status.urls.slice(),
          version: PLUGIN_VERSION,
        });
      if (path === '/api/cover') return handleCover(request);
      if (path === '/api/search') return handleSearch(request);
      if (path === '/api/queue') return handleQueue(request.query);
      if (path === '/api/lyric') return handleLyric(request.query);
    }
    if (method === 'POST' && path === '/__bridge-report') {
      return reportBridge(readJsonBody(request))
        ? json({ ok: true })
        : json({ ok: false, error: 'bad report' }, 400);
    }
    if (method === 'POST' && path === '/api/command') {
      const body = toRecord(readJsonBody(request));
      if (typeof body.action !== 'string') return json({ ok: false, error: '参数错误' }, 400);
      return runCommand(body).then((result) => json(result as unknown as Json));
    }
    return {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: 'Not Found',
    };
  }

  function handleRequest(request: RemoteRequest): Promise<RemoteResponse> {
    try {
      return Promise.resolve(route(request)).catch((error: unknown) =>
        json({ ok: false, error: messageOf(error) }, 500),
      );
    } catch (error) {
      return Promise.resolve(json({ ok: false, error: messageOf(error) }, 500));
    }
  }

  // ---------- WebSocket ----------

  function onFrame(client: Client, text: string): void {
    if (text.length > FRAME_LIMIT) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const message = toRecord(parsed);
    if (typeof message.t !== 'string') return;
    if (message.t === 'sub' || message.t === 'unsub') {
      const topic = message.topic === 'queue' || message.topic === 'lyric' ? message.topic : null;
      if (!topic) return;
      client[topic] = message.t === 'sub';
      // 订阅即补推缓存的元数据，页面不用等下一个 2s 节拍
      if (client[topic]) pushMeta(topic, client);
      return;
    }
    if (message.t !== 'cmd') return;
    void runCommand(message.body).then((result) => {
      // 带自增 id 的命令回 cmdres，页面用它等待切歌结果
      if (message.id !== undefined && message.id !== null)
        sendTo(client, JSON.stringify({ t: 'cmdres', id: message.id, data: result }));
      // 命令落地后立即补推一轮真实状态，纠正页面的乐观更新
      pushState();
    });
  }

  function attachSocket(socket: RemoteSocket, hooks: RemoteSocketHooks): () => void {
    // 停止过程中（本地服务还没关完）又来了连接：直接关掉，不向局域网下发任何状态
    if (!serving) {
      socket.close();
      return () => undefined;
    }
    const client: Client = { socket, open: true, queue: false, lyric: false, stale: false };
    clients.add(client);
    hooks.onMessage((text) => {
      if (client.open) onFrame(client, text);
    });
    const detach = (): void => {
      if (!client.open) return;
      client.open = false;
      clients.delete(client);
    };
    hooks.onClosed(detach);
    // 连接即补推当前状态，页面不用等下一个 tick
    pushState(client);
    return detach;
  }

  function setServing(next: boolean): void {
    if (serving === next) return;
    serving = next;
    if (next) return;
    clients.forEach((client) => {
      client.open = false;
      client.socket.close();
    });
    clients.clear();
    coverCache = null;
    coverLoads.clear();
    lastStateFrame = '';
    lastStateSignature = null;
    meta.queue.frame = '';
    meta.queue.signature = null;
    meta.lyric.frame = '';
    meta.lyric.signature = null;
    tickCount = 0;
    status.urls = [];
  }

  function reportBridge(body: unknown): boolean {
    const report = toRecord(body);
    // 只认本次桥接实例的上报：目标端口对不上的（例如上一轮遗留的进程）直接丢弃
    if (
      report.ok !== true ||
      !Array.isArray(report.ips) ||
      report.target !== 'http://127.0.0.1:' + loopbackPort
    )
      return false;
    const first = status.urls.length === 0;
    status.urls = (report.ips as unknown[])
      .map((ip) => (typeof ip === 'string' ? ip : ''))
      .filter(isLanIp)
      .map((ip) => lanUrl(ip, status.port));
    status.message =
      status.urls.length === 0
        ? '暂未获取到局域网地址。可在终端运行 ipconfig 查看 IPv4 后，让手机访问 http://<IP>:' +
          status.port +
          '。'
        : '';
    publish();
    if (status.urls.length === 0) return true;
    if (first && status.running) host.notify('success', '局域网遥控已启动: ' + status.urls[0]);
    return true;
  }

  function setStatus(patch: Partial<RemoteStatus>): void {
    Object.assign(status, patch);
    publish();
  }

  return {
    handleRequest,
    attachSocket,
    tick,
    setLoopback: (port) => {
      loopbackPort = port;
    },
    setPort: (port) => {
      if (status.port === port) return;
      status.port = port;
      // 端口变了，之前上报的访问地址与端口相关提示都不再成立
      status.urls = [];
      status.message = '';
      publish();
    },
    setAutoStart: (value) => {
      status.autoStart = value;
      publish();
    },
    setServing,
    setStatus,
    reportBridge,
    status: () => ({ ...status, urls: status.urls.slice() }),
  };
}
