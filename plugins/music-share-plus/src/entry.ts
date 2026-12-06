import {
  awaitOperation,
  type EchoPluginContext,
  type EchoPluginDialog,
  type EchoPluginRegistration,
  type EchoUiBatch,
  type EchoUiPartRef,
  type HostNavigationState,
  type UiPartEvent,
} from 'echo:plugin-sdk';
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

interface ShareEntry {
  part: EchoUiPartRef;
  detail: boolean;
  batch: EchoUiBatch | null;
}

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

  /** 酷狗 krm_audio 只认数字 album_audio_id；没有 id 时不发起注定失败的请求。 */
  async function fetchMetadata(albumAudioId: string): Promise<CardSong | null> {
    if (!albumAudioId) return null;
    try {
      const list = await awaitOperation(ctx.kugou.request('songMetadata', { ids: [albumAudioId] }));
      const items: unknown[] = Array.isArray(list) ? (list as unknown[]) : [];
      const matches = (item: unknown) => {
        const record = (item ?? {}) as Record<string, unknown>;
        return (
          String(record.album_audio_id ?? '') === albumAudioId ||
          String(record.id ?? '') === albumAudioId
        );
      };
      const hit = items.find(matches) ?? (items.length === 1 ? items[0] : null);
      const song = toCardSong(hit);
      return song.coverUrl || song.artist || song.title ? song : null;
    } catch (error) {
      console.warn('[music-share-plus] 酷狗元信息查询失败', error);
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
      const meta = await fetchMetadata(pickAlbumAudioId(base));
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
        console.warn('[music-share-plus] 分享弹窗打开失败：' + errorText(error));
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
      console.warn('[music-share-plus] 复制分享链接失败', error);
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
      else console.warn('[music-share-plus] 短链服务返回失败，二维码回退长链');
      return { url };
    } catch (error) {
      console.warn('[music-share-plus] 短链服务请求失败，二维码回退长链：' + errorText(error));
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
      void ctx.toast.success('分享图片已复制，去粘贴吧');
      return { ok: true, width, height };
    } catch (error) {
      console.warn('[music-share-plus] 复制分享图片失败：' + errorText(error));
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

  const entries = new Map<string, ShareEntry>();
  const entryLeases: Array<{ dispose(): void } | null> = [];
  let route: HostNavigationState | null = null;
  let routeRevision = 0;
  let batchSerial = 0;
  let navigationLease: EchoPluginRegistration | null = null;

  function detailSong() {
    if (!navigationLease?.active || route?.name !== 'song-detail' || route.query.type !== 'music')
      return null;
    const query = route.query;
    if (!normalizeHash(query.hash)) return null;
    return { ...query, hash: query.hash, albumAudioId: query.mixSongId };
  }

  function refreshEntry(entry: ShareEntry) {
    const song = entry.detail ? detailSong() : ctx.player.snapshot?.track;
    if (!entry.part.valid || !normalizeHash(song?.hash)) {
      entry.batch?.dispose();
      entry.batch = null;
      return;
    }
    if (entry.batch) return;
    const selector = { id: entry.part.id };
    entry.batch = ctx.ui.parts.applyBatch('share-entry-' + ++batchSerial, [
      {
        id: 'replacement',
        selector,
        definition: {
          operation: 'insert',
          position: 'before',
          component: 'qml/ShareAction.qml',
          gap: 0,
        },
      },
      { id: 'original', selector, definition: { operation: 'hide' } },
    ]);
  }

  function refreshEntries() {
    if (!disposed) for (const entry of entries.values()) refreshEntry(entry);
  }

  function observeEntry(event: UiPartEvent, detail = false) {
    if (disposed || event.type === 'event') return;
    const part = event.part;
    if (event.type === 'removed' || !part.valid) {
      entries.get(part.id)?.batch?.dispose();
      entries.delete(part.id);
      return;
    }
    if (detail && part.visuals.glyph !== 'share') return;
    let entry = entries.get(part.id);
    if (!entry) {
      entry = { part, detail, batch: null };
      entries.set(part.id, entry);
    }
    refreshEntry(entry);
  }

  ctx.registerCommand('share-entry', (args) => {
    const entry = entries.get(String(args?.partId ?? ''));
    if (
      disposed ||
      !entry?.part.valid ||
      !entry.part.state.enabled ||
      entry.batch?.state !== 'active'
    )
      return null;
    const song = entry.detail ? detailSong() : ctx.player.snapshot?.track;
    if (normalizeHash(song?.hash)) void openShare(song);
    return null;
  });

  // 菜单模型投影会让宿主重建全部菜单行，因此沿用原生「分享」，另加一项。
  entryLeases.push(
    ctx.ui.registerSongMenuItem('share-card', {
      label: '分享+',
      visible: (context) => !disposed && !!normalizeHash(context?.track?.hash),
      onSelect: (context) => {
        // 宿主只在 visible 为真时调用；无效 hash 静默跳过，不误报“没有正在播放”
        if (!disposed && normalizeHash(context?.track?.hash)) void openShare(context.track);
      },
    }),
  );
  entryLeases.push(
    ctx.ui.parts.observe(
      'player-share',
      { owner: '@host', key: 'playerbar-action-share' },
      observeEntry,
      true,
    ),
  );
  entryLeases.push(
    ctx.ui.parts.observe(
      'detail-share',
      {
        owner: '@host',
        role: 'control.button',
        ancestor: { key: 'songPageHeader' },
      },
      (event) => observeEntry(event, true),
      true,
    ),
  );
  entryLeases.push(ctx.onPlayerChanged('share-song', refreshEntries));

  async function watchRoute() {
    try {
      const lease = await awaitOperation(
        ctx.ui.navigation.observe('share-route', (state) => {
          ++routeRevision;
          route = state;
          refreshEntries();
        }),
      );
      if (disposed) {
        lease.dispose();
        return;
      }
      navigationLease = lease;
      lease.activeChanged.connect(() => {
        if (!lease.active) {
          ++routeRevision;
          route = null;
          refreshEntries();
        }
      });
      if (!lease.active) return;
      const revision = routeRevision;
      const state = await awaitOperation(ctx.ui.navigation.read());
      if (!disposed && revision === routeRevision) {
        route = state;
        refreshEntries();
      }
    } catch (error) {
      if (!disposed) console.warn('[music-share-plus] 详情分享保留宿主入口：' + errorText(error));
    }
  }
  void watchRoute();

  ctx.onDispose(() => {
    disposed = true;
    for (const lease of entryLeases) lease?.dispose();
    navigationLease?.dispose();
    for (const entry of entries.values()) entry.batch?.dispose();
    entries.clear();
    disposeDialog();
    session = null;
    shortLinkCache.clear();
  });
}

export function deactivate() {
  // onDispose 已回收弹窗与缓存；保留导出以满足可选约定
}
