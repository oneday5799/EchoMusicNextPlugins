// 歌曲卡片分享 —— EchoMusicNext 插件入口
//
// 与旧 EchoMusic 插件的差异：
//   - 旧插件劫持宿主的「分享」按钮（覆盖 share.copy / clipboard.writeText），点击分享时改为弹卡片；
//     Next 不提供这种接管点，改为新增歌曲右键菜单项与播放栏按钮，另保留「分享当前歌曲卡片」命令。
//   - 分享链接与分享文案沿用宿主 ShareTarget 的分享页与格式，卡片二维码仍用酷狗官方分享活动页。
//   - 导出图由 QML 侧抓取（宿主 ImageCapture）后经画布转成 base64 交给这里的 export-image 命令写剪贴板。
//
// 歌曲渲染数据没有主程序扩展点，按 hash 从三层补齐：当前播放 → 播放队列 → 酷狗元信息接口。

import { awaitOperation, type EchoPluginContext, type EchoPluginDialog } from 'echo:plugin-sdk';
import {
  buildCardData,
  buildShareText,
  buildShortLinkRequest,
  buildSongQrUrl,
  buildSongShareUrl,
  CARD_TEMPLATES,
  dataUrlToBase64,
  decodeBase64,
  DEFAULT_TEMPLATE_ID,
  findTemplate,
  mergeSong,
  normalizeHash,
  parseShortLink,
  pickAlbumAudioId,
  toCardSong,
  type CardSong,
} from './cardData.ts';

// 分享弹窗（QML）直接导入本模块：异步命令的 Promise 适配与导出尺寸换算都在这里
export { awaitOperation } from 'echo:plugin-sdk';
export { captureLayout, captureLayoutAt, exportRatio } from './cardData.ts';

// 与 manifest.version 同步（宿主上下文不暴露 manifest）
const PLUGIN_VERSION = '1.0.0';
/** 宿主剪贴板图片上限 */
const MAX_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024;
/** 播放队列可能很长，按页查找 */
const QUEUE_PAGE_SIZE = 500;

interface ShareSession {
  hash: string;
  albumAudioId: string;
  /** 卡片二维码内容（长链） */
  qrUrl: string;
  card: ReturnType<typeof buildCardData>;
  share: { url: string; text: string; title: string; hash: string; albumAudioId: string };
}

function songNeedsMore(song: CardSong | null): boolean {
  return !song || !song.coverUrl || !song.duration;
}

function errorText(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message || error);
}

export function activate(ctx: EchoPluginContext) {
  let disposed = false;
  let dialogHandle: EchoPluginDialog | null = null;
  let dialogActive = false;
  let dialogOpening = false;
  let session: ShareSession | null = null;
  let selectedTemplateId = DEFAULT_TEMPLATE_ID;
  // 同一首歌的短链缓存（仅缓存成功结果），避免重复导出时反复请求
  const shortLinkCache = new Map<string, string>();

  // ---------- 状态发布 ----------

  function publish(): void {
    if (disposed || !session) return;
    ctx.ui.setState({
      templates: CARD_TEMPLATES.map((template) => ({ ...template })),
      templateId: selectedTemplateId,
      card: { ...session.card },
      share: { ...session.share },
      version: PLUGIN_VERSION,
    });
  }

  // ---------- 歌曲数据 ----------

  function findInQueue(hash: string): CardSong | null {
    const snapshots = ctx.playlist.snapshot;
    if (!Array.isArray(snapshots)) return null;
    // 活跃队列排最前
    const ordered = snapshots.slice().sort((a, b) => Number(b.active) - Number(a.active));
    for (const snapshot of ordered) {
      for (let offset = 0; offset < snapshot.count; offset += QUEUE_PAGE_SIZE) {
        const page = ctx.playlist.tracks(snapshot.key, offset, QUEUE_PAGE_SIZE);
        if (!Array.isArray(page) || !page.length) break;
        const hit = page.find((track) => normalizeHash(track?.hash) === hash);
        if (hit) return toCardSong(hit);
      }
    }
    return null;
  }

  async function fetchMetadata(hash: string): Promise<CardSong | null> {
    try {
      const list = await awaitOperation(ctx.kugou.request('songMetadata', { ids: [hash] }));
      const items: unknown[] = Array.isArray(list) ? (list as unknown[]) : [];
      // 只查了这一首：hash（部分 DTO 记作 id）对得上，或接口只回了一条，都认作它
      const matches = (item: unknown) => {
        const record = (item ?? {}) as Record<string, unknown>;
        return normalizeHash(record.hash) === hash || normalizeHash(record.id) === hash;
      };
      const hit = items.find(matches) ?? (items.length === 1 ? items[0] : null);
      const song = toCardSong(hit);
      return song.coverUrl || song.artist || song.title ? song : null;
    } catch (error) {
      console.warn('[music-card-share] 酷狗元信息查询失败', error);
      return null;
    }
  }

  /** 按 hash 三层补齐；preferred 是调用方自带的歌曲对象（右键菜单所指的那首），字段最可靠。 */
  async function resolveSong(hash: string, preferred: unknown): Promise<CardSong> {
    let base: CardSong | null = null;
    const current = ctx.player.snapshot?.track;
    if (current && normalizeHash(current.hash) === hash) base = toCardSong(current);
    if (songNeedsMore(base)) {
      const queued = findInQueue(hash);
      if (queued) base = mergeSong(queued, base);
    }
    if (songNeedsMore(base)) {
      const meta = await fetchMetadata(hash);
      if (meta) base = mergeSong(meta, base);
    }
    return mergeSong(base, toCardSong(preferred));
  }

  async function openSession(hash: string, preferred: unknown): Promise<void> {
    const song = await resolveSong(hash, preferred);
    if (disposed) return;
    const albumAudioId = pickAlbumAudioId(song);
    const url = buildSongShareUrl(hash);
    const qrUrl = buildSongQrUrl(hash, albumAudioId);
    session = {
      hash,
      albumAudioId,
      qrUrl,
      card: buildCardData(song, '', qrUrl),
      share: {
        url,
        text: buildShareText(song.title, url),
        title: song.title,
        hash,
        albumAudioId,
      },
    };
    publish();
  }

  // ---------- 分享弹窗 ----------

  async function openShare(track?: unknown): Promise<void> {
    if (disposed) return;
    // 当前播放曲目没有 hash（本地音乐等）时无法生成分享页，按原版提示
    const source = track ?? ctx.player.snapshot?.track;
    const hash = normalizeHash((source as { hash?: unknown } | null)?.hash);
    if (!hash) {
      void ctx.toast.warning('当前没有正在播放的歌曲');
      return;
    }
    // 弹窗已开：切到这首歌（正文绑定 ui.state，重新发布即刷新）
    if (dialogActive) {
      await openSession(hash, source);
      return;
    }
    // 重入守卫：解析数据、打开弹窗都是异步的，连点不能叠加打开
    if (dialogOpening) return;
    dialogOpening = true;
    try {
      await openSession(hash, source);
      if (disposed) return;
      const handle = await awaitOperation(
        ctx.ui.showDialog({
          component: 'qml/ShareDialog.qml',
          width: 900,
          title: '分享歌曲卡片',
          modal: true,
          closeOnMask: true,
        }),
      );
      if (disposed) {
        handle.close();
        return;
      }
      dialogHandle = handle;
      dialogActive = true;
      handle.closed.connect(() => {
        dialogHandle = null;
        dialogActive = false;
      });
    } catch (error) {
      // 正文异步加载期间用户按 Esc / 遮罩，宿主会取消未完成的打开操作（Canceled）：主动关闭，不提示
      const code = (error as { code?: string } | null)?.code;
      if (!disposed && code !== 'Canceled') {
        console.warn('[music-card-share] 分享弹窗打开失败：' + errorText(error));
        void ctx.toast.warning('分享卡片打开失败');
      }
    } finally {
      dialogOpening = false;
    }
  }

  function disposeDialog(): void {
    dialogOpening = false;
    const handle = dialogHandle;
    dialogHandle = null;
    dialogActive = false;
    if (handle) handle.close();
  }

  // ---------- 命令 ----------

  ctx.registerCommand('share-current-card', () => {
    void openShare();
    return null;
  });

  // 弹窗切换模板时记一下，下次打开沿用
  ctx.registerCommand('select-template', (args) => {
    const template = findTemplate(args?.id);
    if (template) selectedTemplateId = template.id;
    return selectedTemplateId;
  });

  ctx.registerCommand('copy-link', async () => {
    if (!session) return { ok: false };
    try {
      await awaitOperation(ctx.clipboard.write(session.share.text));
      void ctx.toast.success('分享链接已复制');
      return { ok: true };
    } catch (error) {
      console.warn('[music-card-share] 复制分享链接失败', error);
      void ctx.toast.warning('复制分享链接失败');
      return { ok: false };
    }
  });

  // 导出图二维码用的短链；拿不到时返回空串，弹窗回退长链二维码
  ctx.registerCommand('short-link', async (args) => {
    const hash = normalizeHash(args?.hash);
    if (!hash) return { url: '' };
    const albumAudioId = typeof args?.albumAudioId === 'string' ? args.albumAudioId : '';
    const cacheKey = hash + '|' + albumAudioId;
    const cached = shortLinkCache.get(cacheKey);
    if (cached) return { url: cached };
    const request = buildShortLinkRequest(hash, albumAudioId);
    try {
      const response = await awaitOperation(
        ctx.net.request({
          url: request.url,
          method: request.method,
          headers: request.headers,
          body: JSON.stringify(request.body),
          responseType: 'json',
          timeoutMs: request.timeoutMs,
        }),
      );
      const url = parseShortLink(response.data);
      if (url) shortLinkCache.set(cacheKey, url);
      else console.warn('[music-card-share] 短链服务返回失败，二维码回退长链');
      return { url };
    } catch (error) {
      console.warn('[music-card-share] 短链服务请求失败，二维码回退长链：' + errorText(error));
      return { url: '' };
    }
  });

  // 弹窗回传的是画布 toDataURL 的结果（data:image/png;base64,…）
  ctx.registerCommand('export-image', async (args) => {
    const dataUrl = typeof args?.dataUrl === 'string' ? args.dataUrl : '';
    const width = Math.round(Number(args?.width) || 0);
    const height = Math.round(Number(args?.height) || 0);
    const bytes = decodeBase64(dataUrlToBase64(dataUrl));
    if (!bytes) {
      void ctx.toast.warning('复制分享图片失败');
      return { ok: false, width, height };
    }
    if (bytes.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
      void ctx.toast.warning('复制分享图片失败：图片超过 8 MiB');
      return { ok: false, width, height };
    }
    try {
      await awaitOperation(ctx.clipboard.writeImage(bytes));
      const size = width > 0 && height > 0 ? '（' + width + '×' + height + '）' : '';
      void ctx.toast.success('分享图片已复制' + size + '，去粘贴吧');
      return { ok: true, width, height };
    } catch (error) {
      console.warn('[music-card-share] 复制分享图片失败：' + errorText(error));
      void ctx.toast.warning('复制分享图片失败');
      return { ok: false, width, height };
    }
  });

  // 导出流程里抓图、转码等环节失败时由弹窗上报，提示统一从这里发出
  ctx.registerCommand('export-failed', (args) => {
    const message = typeof args?.message === 'string' ? args.message : '';
    void ctx.toast.warning(message || '复制分享图片失败');
    return null;
  });

  // ---------- 入口 ----------

  ctx.ui.registerSongMenuItem('share-card', {
    label: '生成分享卡片',
    // 没有酷狗 hash 的曲目（本地音乐等）没有分享页与二维码
    visible: (context) => Boolean(normalizeHash(context.track?.hash)),
    onSelect: (context) => {
      void openShare(context.track);
    },
  });

  ctx.ui.registerPlayerbarActionDefinition('share-card', {
    title: '生成分享卡片',
    icon: 'music-share',
    tooltip: '生成歌曲卡片分享',
    defaultPlacement: 'right',
    order: 100,
    onClick: () => {
      void openShare();
    },
  });

  ctx.onDispose(() => {
    disposed = true;
    disposeDialog();
    session = null;
    shortLinkCache.clear();
  });
}

export function deactivate() {
  // onDispose 已回收弹窗与缓存；保留导出以满足可选约定
}
