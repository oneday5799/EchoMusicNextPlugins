/**
 * 把 EchoPluginContext 适配成 RemoteHost：这里是唯一直接调用宿主 SDK 的地方，
 * 所有宿主操作都收敛成「成功 resolve / 失败 reject」的 Promise。
 */
import {
  awaitOperation,
  type EchoPluginContext,
  type EchoPluginOperation,
  type JsonValue,
  type NetworkResponse,
  type QueueTrack,
} from 'echo:plugin-sdk';
import { encodePng } from './bytes.ts';
import { trackKeyOf } from './protocol.ts';
import type {
  NotifyLevel,
  RemoteClock,
  RemoteCover,
  RemoteHost,
  RemoteLyricInfo,
  RemoteLyricLine,
  RemoteQueue,
  RemoteQueueRow,
  RemoteSearchPage,
  RemoteStatus,
  RemoteTrack,
} from './service.ts';

const PLUGIN_NAME = '局域网遥控 (WIN)';
/** 封面上限：宿主 webServer 单个正文上限 8 MiB，留出余量。 */
const COVER_MAX_BYTES = 6 * 1024 * 1024;
const COVER_TIMEOUT_MS = 10000;
/** 宿主 sampleImage 的边长上限。 */
const SAMPLE_SIZE = 256;

function settle(operation: EchoPluginOperation<unknown> | void): Promise<void> {
  if (!operation) return Promise.resolve();
  return awaitOperation(operation).then(() => undefined);
}

function toNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 倍速这类小数值只要是非负有限数就原样使用，不能被兜底逻辑吃掉。 */
function rateOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function currentTrack(ctx: EchoPluginContext): RemoteTrack | null {
  if (!ctx.player.hasTrack) return null;
  const track = ctx.player.snapshot.track;
  return {
    songId: track.songId || '',
    id: track.id || '',
    hash: track.hash || '',
    title: ctx.player.title || track.title || '',
    artist: ctx.player.artist || track.artist || '',
    album: ctx.player.album || track.album || '',
    coverUrl: ctx.player.coverUrl.toString(),
  };
}

/** 响应头的大小写不保证，按小写名查找。 */
function headerValue(headers: Record<string, string | string[]>, name: string): string {
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i].toLowerCase() !== name) continue;
    const value = headers[keys[i]];
    return Array.isArray(value) ? String(value[0] || '') : String(value || '');
  }
  return '';
}

/** 只接受图片类型；CDN 出错时可能返回 200 + HTML，这种不能当封面下发。 */
function coverTypeOf(response: NetworkResponse): string {
  const type = headerValue(response.headers, 'content-type').split(';')[0].trim().toLowerCase();
  return /^image\/[a-z0-9.+-]+$/.test(type) ? type : '';
}

/** 统一 toast：固定插件名前缀，插件停用后静默。 */
function toast(ctx: EchoPluginContext, level: NotifyLevel, message: string): void {
  if (ctx.active) void ctx.toast[level](`[${PLUGIN_NAME}] ${message}`);
}

export function createQtHost(ctx: EchoPluginContext): RemoteHost {
  return {
    now: () => Date.now(),
    track: () => currentTrack(ctx),
    clock: (): RemoteClock => {
      const clock = ctx.player.clock;
      // 缓冲、跳转中进度不前进：停在锚点上，不让页面的进度条跑飞
      const positionMs = clock.isAdvancing ? ctx.player.samplePosition() : clock.positionMs;
      return {
        positionMs: toNumber(positionMs),
        durationMs: toNumber(clock.durationMs),
        isPlaying: clock.isPlaying === true,
        isAdvancing: clock.isAdvancing === true,
        speed: rateOr(ctx.player.speed, 1),
      };
    },
    volume: () => toNumber(ctx.player.volume),
    playMode: () => toNumber(ctx.player.snapshot.playMode),
    isFavorite: () => ctx.player.snapshot.favorite === true,
    accentColor: () => ctx.accent.toString(),
    toggle: () => settle(ctx.player.toggle()),
    play: () => settle(ctx.player.play()),
    pause: () => settle(ctx.player.pause()),
    next: () => settle(ctx.player.next()),
    previous: () => settle(ctx.player.previous()),
    seek: (positionMs) => settle(ctx.player.seek(positionMs)),
    setVolume: (percent) => settle(ctx.player.setVolume(percent)),
    setSpeed: (rate) => settle(ctx.player.setSpeed(rate)),
    setPlayMode: (mode) => settle(ctx.player.control('mode', { value: mode })),
    queues: (): RemoteQueue[] =>
      ctx.playlist.snapshot.map((queue) => ({
        key: String(queue.key),
        title: String(queue.title || ''),
        count: toNumber(queue.count),
        currentIndex: toNumber(queue.currentIndex, -1),
        active: queue.active === true,
      })),
    queueTracks: (key, offset, limit): RemoteQueueRow[] =>
      ctx.playlist.tracks(key, offset, limit).map((row) => {
        const cover = row.cover || '';
        return {
          id: String(row.id),
          title: row.title || '',
          artist: row.artist || '',
          album: row.album || '',
          // 手机浏览器只能直接加载网络封面；file:// / data: 不下发，页面会显示占位图
          coverUrl: isHttpUrl(cover) ? cover : '',
          durationMs: toNumber(row.durationMs),
        };
      }),
    queuePlay: (key, index) => settle(ctx.playlist.play(key, index)),
    queueAppend: (key, tracks, placement) =>
      settle(ctx.playlist.append(key, tracks as QueueTrack[], placement)),
    queueReplace: (id, title, tracks, startIndex) =>
      settle(ctx.playlist.replace(id, title, tracks as QueueTrack[], startIndex)),
    lyricInfo: (): RemoteLyricInfo => {
      const snapshot = ctx.lyrics.snapshot;
      const track = currentTrack(ctx);
      // revision 是播放源的版本号：换曲才变，歌词文档就绪与否要看 total / loading
      return {
        key: (track ? trackKeyOf(track) : '') + '|' + String(snapshot.revision || ''),
        offsetMs: toNumber(snapshot.offsetMs),
        loading: snapshot.loading === true,
        error: String(snapshot.errorMessage || ''),
        total: Array.isArray(snapshot.lines) ? snapshot.lines.length : 0,
      };
    },
    lyricLines: (): RemoteLyricLine[] => {
      const snapshot = ctx.lyrics.snapshot;
      // 行时间已含显示偏移；按上游协议交出不含偏移的时间 + timeOffset，页面自己相加
      const offsetMs = toNumber(snapshot.offsetMs);
      const lines = Array.isArray(snapshot.lines) ? snapshot.lines : [];
      const result: RemoteLyricLine[] = [];
      lines.forEach((line) => {
        const text = String(line && line.lineText != null ? line.lineText : '').trim();
        // 空行（LRC 元数据行、纯间奏占位）不占版面
        if (!text) return;
        result.push({
          time: (toNumber(line.startMs) - offsetMs) / 1000,
          text,
          translated: String(line.translation || '').trim(),
        });
      });
      return result;
    },
    search: (keyword, page, pageSize): Promise<RemoteSearchPage> =>
      awaitOperation(ctx.kugou.request('search', { kind: 'song', keyword, page, pageSize })).then(
        (result) => {
          const pageResult =
            result && result.kind === 'songs'
              ? (result.page as unknown as Record<string, unknown>)
              : null;
          const total = pageResult ? Number(pageResult.total) : NaN;
          return {
            total: Number.isFinite(total) ? total : null,
            items: pageResult && Array.isArray(pageResult.items) ? pageResult.items : [],
          };
        },
      ),
    fetchCover: (url): Promise<RemoteCover | null> =>
      awaitOperation(
        ctx.net.request({
          url,
          method: 'GET',
          responseType: 'arrayBuffer',
          timeoutMs: COVER_TIMEOUT_MS,
          maxResponseBytes: COVER_MAX_BYTES,
        }),
      ).then((response) => {
        const data = response.data;
        if (
          response.status < 200 ||
          response.status >= 300 ||
          !(data instanceof ArrayBuffer) ||
          data.byteLength === 0 ||
          data.byteLength > COVER_MAX_BYTES
        )
          return null;
        const contentType = coverTypeOf(response);
        return contentType ? { bytes: new Uint8Array(data), contentType } : null;
      }),
    sampleCover: (url): Promise<RemoteCover | null> =>
      awaitOperation(ctx.assets.sampleImage(url, SAMPLE_SIZE, SAMPLE_SIZE)).then((sample) => {
        if (!sample || sample.format !== 'rgba8' || sample.width < 1 || sample.height < 1)
          return null;
        return {
          bytes: encodePng(sample.width, sample.height, sample.pixels),
          contentType: 'image/png',
        };
      }),
    publish: (value: RemoteStatus) => {
      if (ctx.active) ctx.ui.setState(value as unknown as Record<string, JsonValue>);
    },
    notify: (level, message) => toast(ctx, level, message),
  };
}
