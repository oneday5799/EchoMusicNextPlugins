import {
  awaitOperation,
  type EchoPluginContext,
  type EchoPluginDialog,
  type EchoPluginOperation,
  type EchoPluginRegistration,
  type EchoUiBatch,
  type EchoUiContribution,
  type EchoUiPartRef,
  type HostNavigationState,
  type UiPartEvent,
} from 'echo:plugin-sdk';
import {
  buildCardData,
  buildKugouChainRequest,
  buildKugouConceptText,
  buildKugouStandardText,
  buildSongQrUrl,
  CARD_TEMPLATES,
  dataUrlToBase64,
  decodeBase64,
  DEFAULT_SHARE_LINK_STYLE,
  DEFAULT_TEMPLATE_ID,
  findShareLinkStyle,
  findTemplate,
  makeKugouIdentity,
  mergeSong,
  normalizeHash,
  parseKugouChainResponse,
  pickAlbumAudioId,
  positiveIntegerString,
  safeDurationSecondsToMs,
  KUGOU_CONCEPT_STYLE,
  KUGOU_STANDARD_STYLE,
  SHARE_LINK_STYLES,
  shareTextForStyle,
  shareUrlForStyle,
  toCardSong,
  type CardSong,
  type KugouDeviceIdentity,
  type KugouEdition,
  type ShareLinkStyle,
} from './cardData.ts';
import { resolveKugouShare } from './kugouShareResolver.ts';

// 分享弹窗（QML）直接导入本模块：异步命令的 Promise 适配与导出尺寸换算都在这里
export { awaitOperation } from 'echo:plugin-sdk';
export { captureLayout, captureLayoutAt, exportRatio } from './cardData.ts';

// 与 manifest.version 同步（宿主上下文不暴露 manifest）
const PLUGIN_VERSION = '1.0.2';
/** 宿主剪贴板图片上限 */
const MAX_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024;
/** 播放队列可能很长，按页查找 */
const QUEUE_PAGE_SIZE = 500;
/** sharesong.php 单次签发请求超时（毫秒）；失败后 `shareUrlForStyle` / `buildKugou*Text` 回退长链 */
const KUGOU_CHAIN_TIMEOUT_MS = 5000;
/** 分享文案用户名开关关闭时使用的分享者。 */
const SHARE_USERNAME_DISABLED = 'EchoMusicNext用户';

interface DetailShareEntry {
  part: EchoUiPartRef;
  batch: EchoUiBatch | null;
}

interface ShareSession {
  hash: string;
  albumAudioId: string;
  title: string;
  /** 歌手名（酷狗标准版文案用） */
  artist: string;
  /** 专辑 id（酷狗标准版长链的 album_id） */
  albumId: string;
  /** kugou-concept `source_id`. */
  sourceId: string;
  /** kugou-concept `ai_song_id`. */
  aiSongId: string;
  /** 时长（秒）；kugou-standard `ifs`.`timelen`. */
  duration: number;
  /** 分享者昵称. */
  sharer: string;
  /** 卡片二维码内容（长链） */
  qrUrl: string;
  card: ReturnType<typeof buildCardData>;
  share: { url: string; text: string; title: string; hash: string; albumAudioId: string };
}

/** 分享链接输入：歌名/歌手 + hash + album_audio_id + 专辑/时长。 */
function shareInputOf(session: ShareSession) {
  return {
    title: session.title,
    artist: session.artist,
    hash: session.hash,
    albumAudioId: session.albumAudioId,
    albumId: session.albumId,
    duration: session.duration,
    sourceId: session.sourceId,
    aiSongId: session.aiSongId,
    sharer: session.sharer,
  };
}

/** 按当前链接格式计算发布的分享信息。 */
function shareFor(session: ShareSession, style: ShareLinkStyle, kugouCache?: Map<string, string>) {
  const input = shareInputOf(session);
  // 酷狗各版：同步先用已签发的短链，未签发时回退长链，文案与标准版同模板
  if (style === KUGOU_CONCEPT_STYLE || style === KUGOU_STANDARD_STYLE) {
    const edition = style === KUGOU_CONCEPT_STYLE ? 'concept' : 'standard';
    const short = kugouCache && readKugouCache(kugouCache, kugouCacheKey(session, edition));
    return {
      url: shareUrlForStyle(input, style, short),
      text: shareTextForStyle(input, style, short),
      title: session.title,
      hash: session.hash,
      albumAudioId: session.albumAudioId,
    };
  }
  return {
    url: shareUrlForStyle(input, style),
    text: shareTextForStyle(input, style),
    title: session.title,
    hash: session.hash,
    albumAudioId: session.albumAudioId,
  };
}

function songNeedsMore(song: CardSong | null): boolean {
  return !song || !song.coverUrl || !song.duration;
}

/**
 * `songNeedsMore` 为所有卡片补齐 cover / duration；
 * kugou-standard / kugou-concept 另补 `album_id`,`album_audio_id`,`artist`。
 * preferred 参与判断，但不抢占 queue / metadata 的补全来源。
 */
function kugouShareNeedsMore(song: CardSong | null, style: ShareLinkStyle): boolean {
  if (songNeedsMore(song)) return true;
  if (style !== KUGOU_STANDARD_STYLE && style !== KUGOU_CONCEPT_STYLE) return false;
  if (!song) return true;
  return !song.albumId || !song.albumAudioId || !song.artist;
}

function errorText(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message || error);
}

/** Kugou 短链缓存 key 与 sharesong 实际请求输入保持一致，并按 edition 分离。 */
const KUGOU_CACHE_MAX_ENTRIES = 128;

function readKugouCache(cache: Map<string, string>, key: string): string {
  const value = cache.get(key);
  if (!value) return '';
  // LRU：命中后刷新 recency；写入时淘汰最久未用 key。
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function writeKugouCache(cache: Map<string, string>, key: string, value: string): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > KUGOU_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function kugouCacheKey(session: ShareSession, edition: KugouEdition): string {
  const hash = session.hash;
  if (edition === 'concept') {
    return [
      hash,
      positiveIntegerString(session.albumAudioId),
      positiveIntegerString(session.albumId),
      positiveIntegerString(session.sourceId),
      positiveIntegerString(session.aiSongId),
    ].join('|');
  }
  return [
    hash,
    session.title.trim(),
    String(safeDurationSecondsToMs(session.duration)),
    positiveIntegerString(session.albumId),
  ].join('|');
}

export function activate(ctx: EchoPluginContext) {
  let disposed = false;

  // 插件设置页：分享文案是否使用真实用户名；默认开启，状态由 host private storage 持久化。
  ctx.ui.registerSettings('qml/Settings.qml');
  let dialogHandle: EchoPluginDialog | null = null;
  let dialogActive = false;
  let dialogOpening = false;
  let session: ShareSession | null = null;
  /** 最新 session 请求 wins；迟到的 async 不得覆盖新歌 / dispose。 */
  let sessionRevision = 0;
  let selectedTemplateId = DEFAULT_TEMPLATE_ID;
  /** 分享文案使用真实用户名；首次安装默认开启。 */
  let shareUsername = true;
  /** `shareUsername` async revision：最新设置 wins，迟到的 sharerName 不得覆盖。 */
  let shareUsernameRevision = 0;
  // 恢复存储是异步的；用户已手动改过就不再被回填覆盖
  let shareUsernameTouched = false;
  // 分享链接输出格式：首次安装默认 EchoMusicNext；之后从宿主私有存储恢复上次设置
  let selectedShareLinkStyle: ShareLinkStyle = DEFAULT_SHARE_LINK_STYLE;
  // 恢复存储是异步的；用户已手动改过就不再被回填覆盖
  let shareLinkStyleTouched = false;
  // 酷狗标准版 / 概念版：kugouCacheKey → 已签发的短链（仅缓存成功结果；两版落地页不同，故分开存）
  const kugouChainCache = new Map<string, string>();
  const kugouConceptCache = new Map<string, string>();
  // 同 key + edition 的并发签发共用一个 sharesong 请求；结果（含失败）不污染成功缓存
  const kugouInFlight = new Map<string, Promise<string>>();
  /** Kugou chain 请求的可取消 operation；dispose 时主动 cancel，迟到结果不得写 cache。 */
  const kugouPendingOperations = new Set<{ cancel(): void }>();

  async function awaitCancellableOperation<Result>(
    operation: EchoPluginOperation<Result>,
  ): Promise<Result> {
    kugouPendingOperations.add(operation);
    try {
      return await awaitOperation(operation);
    } finally {
      kugouPendingOperations.delete(operation);
    }
  }
  // 酷狗短链的设备标识：持久化复用，避免每次启动都换一套
  let kugouIdentity: KugouDeviceIdentity | null = null;
  let kugouIdentityLoading: Promise<KugouDeviceIdentity> | null = null;

  /** 宿主私有存储键：分享文案用户名开关；默认开启。 */
  const SHARE_USERNAME_KEY = 'share-username';
  /** 宿主私有存储键：记住用户选择的分享链接格式。 */
  const SHARE_LINK_STYLE_KEY = 'share-link-style';
  /** 宿主私有存储键：酷狗短链的设备标识（mid/dfid/uuid）。 */
  const KUGOU_IDENTITY_KEY = 'kugou-share-identity';

  /** 链接格式 → 酷狗版本；非酷狗格式返回 null。 */
  function editionForStyle(style: ShareLinkStyle): KugouEdition | null {
    if (style === KUGOU_STANDARD_STYLE) return 'standard';
    if (style === KUGOU_CONCEPT_STYLE) return 'concept';
    return null;
  }

  /** 链接格式 → 对应的短链缓存；非酷狗格式回退标准版缓存（不会被读取）。 */
  function kugouCacheFor(style: ShareLinkStyle): Map<string, string> {
    return style === KUGOU_CONCEPT_STYLE ? kugouConceptCache : kugouChainCache;
  }

  // ---------- 设置持久化 ----------

  /** 启动时恢复分享用户名开关；仅已保存 `false` 时关闭，缺省 / 非法值保持默认开启。 */
  async function restoreShareUsername(): Promise<void> {
    try {
      const saved = await awaitOperation(ctx.io.readValue(SHARE_USERNAME_KEY));
      if (disposed || shareUsernameTouched) return;
      shareUsername = saved !== false;
      if (session) {
        const current = session;
        const sharer = await sharerName();
        if (disposed || shareUsernameTouched || session !== current) return;
        current.sharer = sharer;
        publish();
      } else if (!shareUsername) publishSettings();
    } catch (error) {
      if (!disposed) console.warn('[music-share-plus] 读取分享用户名设置失败：' + errorText(error));
    }
  }

  /** 启动时从宿主私有存储恢复上次选择；无记录 / 非法 / 已移除的格式保持首次安装默认。 */
  async function restoreShareLinkStyle(): Promise<void> {
    try {
      const saved = await awaitOperation(ctx.io.readValue(SHARE_LINK_STYLE_KEY));
      if (disposed) return;
      const style = findShareLinkStyle(saved);
      if (style && !shareLinkStyleTouched && style.id !== selectedShareLinkStyle) {
        selectedShareLinkStyle = style.id;
        publish();
      }
    } catch (error) {
      console.warn('[music-share-plus] 读取分享链接格式失败：' + errorText(error));
    }
  }

  async function persistShareLinkStyle(id: ShareLinkStyle): Promise<void> {
    if (disposed) return;
    try {
      await awaitOperation(ctx.io.writeValue(SHARE_LINK_STYLE_KEY, id));
    } catch (error) {
      if (!disposed) console.warn('[music-share-plus] 保存分享链接格式失败：' + errorText(error));
    }
  }

  // ---------- 状态发布 ----------

  /** `setState` 为整体替换；设置页可在无分享 session 时也能读写开关。 */
  function publishSettings(): void {
    if (disposed) return;
    ctx.ui.setState({ ...(ctx.ui.state || {}), shareUsername });
  }

  function publish(style: ShareLinkStyle = selectedShareLinkStyle): void {
    if (disposed || !session) return;
    session.share = shareFor(session, style, kugouCacheFor(style));
    ctx.ui.setState({
      templates: CARD_TEMPLATES.map((template) => ({ ...template })),
      templateId: selectedTemplateId,
      linkStyles: SHARE_LINK_STYLES.map((template) => ({ ...template })),
      linkStyle: selectedShareLinkStyle,
      card: { ...session.card },
      share: { ...session.share },
      shareUsername,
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
      if (!disposed) console.warn('[music-share-plus] 酷狗元信息查询失败', error);
      return null;
    }
  }

  /** 按 hash 三层补齐；preferred 是调用方自带的歌曲对象（右键菜单所指的那首），字段最可靠。 */
  async function resolveSong(hash: string, preferred: unknown): Promise<CardSong> {
    const preferredSong = toCardSong(preferred);
    let base: CardSong | null = null;
    const current = ctx.player.snapshot?.track;
    if (current && normalizeHash(current.hash) === hash) base = toCardSong(current);
    const needsMore = () =>
      kugouShareNeedsMore(mergeSong(base, preferredSong), selectedShareLinkStyle);
    if (needsMore()) {
      const queued = findInQueue(hash);
      if (queued) base = mergeSong(queued, base);
    }
    if (needsMore()) {
      const meta = await fetchMetadata(pickAlbumAudioId(base) || pickAlbumAudioId(preferredSong));
      if (meta) base = mergeSong(meta, base);
    }
    return mergeSong(base, preferredSong);
  }

  /** 分享用户名开关开启时取 Kugou 昵称；关闭时使用固定分享者。 */
  async function sharerName(): Promise<string> {
    if (!shareUsername) return SHARE_USERNAME_DISABLED;
    try {
      const profile = (await awaitOperation(ctx.kugou.request('userDetail', {}))) as {
        nickname?: unknown;
      } | null;
      const name = profile?.nickname;
      return typeof name === 'string' ? name.trim() : '';
    } catch (error) {
      if (!disposed) console.warn('[music-share-plus] 读取分享者昵称失败：' + errorText(error));
      return '';
    }
  }

  async function openSession(hash: string, preferred: unknown): Promise<void> {
    const revision = ++sessionRevision;
    const shellSong = toCardSong(preferred);
    const shellAlbumAudioId = pickAlbumAudioId(shellSong);
    const shellQrUrl = buildSongQrUrl(hash, shellAlbumAudioId);
    const created: ShareSession = {
      hash,
      albumAudioId: shellAlbumAudioId,
      title: shellSong.title,
      artist: shellSong.artist,
      albumId: shellSong.albumId,
      duration: shellSong.duration,
      sourceId: shellSong.sourceId,
      aiSongId: shellSong.aiSongId,
      sharer: '',
      qrUrl: shellQrUrl,
      card: buildCardData(shellSong, '', shellQrUrl),
      share: { url: '', text: '', title: shellSong.title, hash, albumAudioId: shellAlbumAudioId },
    };
    created.share = shareFor(
      created,
      selectedShareLinkStyle,
      kugouCacheFor(selectedShareLinkStyle),
    );
    session = created;
    publish();

    // shell 已发布；metadata + sharer 并行，之后才填充 / 更新当前 session。
    const songPromise = resolveSong(hash, preferred);
    const sharerPromise = sharerName();
    const [song, sharer] = await Promise.all([songPromise, sharerPromise]);
    if (disposed || revision !== sessionRevision || session !== created) return;

    const albumAudioId = pickAlbumAudioId(song);
    const qrUrl = buildSongQrUrl(hash, albumAudioId);
    created.albumAudioId = albumAudioId;
    created.title = song.title;
    created.artist = song.artist;
    created.albumId = song.albumId;
    created.duration = song.duration;
    created.sourceId = song.sourceId;
    created.aiSongId = song.aiSongId;
    created.sharer = sharer;
    created.qrUrl = qrUrl;
    created.card = buildCardData(song, '', qrUrl);
    created.share = { url: '', text: '', title: song.title, hash, albumAudioId };
    created.share = shareFor(
      created,
      selectedShareLinkStyle,
      kugouCacheFor(selectedShareLinkStyle),
    );
    publish();
    // 选中酷狗标准版/概念版时后台预签发短链，拿到后重新发布；失败静默回退长链
    const edition = editionForStyle(selectedShareLinkStyle);
    if (edition && !kugouCacheFor(selectedShareLinkStyle).has(kugouCacheKey(created, edition))) {
      void resolveKugouChain(created, edition).then((short) => {
        if (short && !disposed && session === created) publish();
      });
    }
  }

  // ---------- 分享弹窗 ----------

  function reportOpenShareError(error: unknown): void {
    // 正文异步加载期间用户按 Esc / 遮罩，宿主会取消未完成的打开操作（Canceled）：主动关闭，不提示
    const code = (error as { code?: string } | null)?.code;
    if (!disposed && code !== 'Canceled') {
      console.warn('[music-share-plus] 分享弹窗打开失败：' + errorText(error));
      void ctx.toast.warning('分享卡片打开失败');
    }
  }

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
      try {
        await openSession(hash, source);
      } catch (error) {
        reportOpenShareError(error);
      }
      return;
    }
    // 重入守卫：解析数据、打开弹窗都是异步的，连点不能叠加打开
    if (dialogOpening) return;
    dialogOpening = true;
    try {
      // shell 已同步发布；不等 async session enrichment，先让弹窗和骨架出现。
      const sessionPromise = openSession(hash, source);
      const sessionDone = sessionPromise.catch((error) => {
        reportOpenShareError(error);
      });
      void sessionDone;
      const handle = await awaitOperation(
        ctx.ui.showDialog({
          component: 'qml/ShareDialog.qml',
          width: 900,
          title: '分享歌曲卡片',
          modal: true,
          closeOnMask: true,
          loading: true,
          loadingText: '正在加载分享卡片…',
          loadingComponent: 'qml/ShareLoading.qml',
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
      reportOpenShareError(error);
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

  // 插件设置页：分享文案用户名开关
  ctx.registerCommand('set-share-username', async (args) => {
    if (disposed) return shareUsername;
    shareUsernameTouched = true;
    shareUsername = args?.enabled === true;
    const revision = ++shareUsernameRevision;

    if (session) {
      const current = session;
      const sharer = await sharerName();
      if (disposed) return shareUsername;
      if (revision !== shareUsernameRevision) return shareUsername;
      if (session === current) {
        current.sharer = sharer;
        publish();
      }
    } else publishSettings();

    if (disposed || revision !== shareUsernameRevision) return shareUsername;
    try {
      await awaitOperation(ctx.io.writeValue(SHARE_USERNAME_KEY, shareUsername));
    } catch (error) {
      if (!disposed) console.warn('[music-share-plus] 保存分享用户名设置失败：' + errorText(error));
    }
    return shareUsername;
  });

  // 弹窗切换分享链接格式时记一下、写入宿主私有存储；下次启动沿用；重新发布分享信息
  ctx.registerCommand('select-share-link-style', (args) => {
    if (disposed) return selectedShareLinkStyle;
    const style = findShareLinkStyle(args?.id);
    if (style) {
      shareLinkStyleTouched = true;
      selectedShareLinkStyle = style.id;
      publish();
      void persistShareLinkStyle(style.id);
      // 切到酷狗标准版/概念版且这首歌还没签发过短链时后台补发，拿到后刷新
      const edition = editionForStyle(style.id);
      if (edition && session) {
        const current = session;
        const cache = kugouCacheFor(
          edition === 'concept' ? KUGOU_CONCEPT_STYLE : KUGOU_STANDARD_STYLE,
        );
        if (!cache.has(kugouCacheKey(current, edition))) {
          void resolveKugouChain(current, edition).then((short) => {
            if (short && !disposed && session === current) publish();
          });
        }
      }
    }
    return selectedShareLinkStyle;
  });

  ctx.registerCommand('copy-link', async (args) => {
    if (disposed || !session) return { ok: false };
    const current = session;
    // `await` 后 session 可能切歌 / dispose；所有文案都固定使用发起复制时的 session 快照引用。
    const input = shareInputOf(current);
    // 可选一次性覆盖链接格式；默认用当前选中的
    const style = findShareLinkStyle(args?.style)?.id ?? selectedShareLinkStyle;
    // 酷狗概念版：签发 t1.kugou.com 短链（失败回退 h5 落地页长链）
    // 酷狗标准版：先签发 chain 短链，失败回退官方模板长链
    // 两版都套与标准版同模板的官方文案，只是品牌标识不同
    let text: string;
    if (style === KUGOU_CONCEPT_STYLE) {
      const short = await resolveKugouChain(current, 'concept');
      if (disposed) return { ok: false };
      text = buildKugouConceptText(input, short);
    } else if (style === KUGOU_STANDARD_STYLE) {
      const chain = await resolveKugouChain(current, 'standard');
      if (disposed) return { ok: false };
      text = buildKugouStandardText(input, chain);
    } else text = shareTextForStyle(input, style);
    try {
      await awaitOperation(ctx.clipboard.write(text));
    } catch (error) {
      if (disposed) return { ok: false };
      console.warn('[music-share-plus] 复制分享链接失败', error);
      void ctx.toast.warning('复制分享链接失败');
      return { ok: false };
    }
    if (disposed) return { ok: true };
    void ctx.toast.success('分享链接已复制');
    // 短链缓存可能在请求中更新；只有仍在同一 session 时重新发布，不覆盖新歌曲。
    if (session === current) {
      try {
        // 一次性 `style` 覆盖只影响本次复制与本次发布，不改 `selectedShareLinkStyle`
        publish(style);
      } catch (error) {
        console.warn('[music-share-plus] 发布分享信息失败', error);
      }
    }
    return { ok: true };
  });

  // ---------- 酷狗短链签发（标准版 chain / 概念版 t1） ----------

  /** 从宿主私有存储恢复设备标识；无记录或格式不对时生成新的并写回。 */
  async function loadKugouIdentity(): Promise<KugouDeviceIdentity> {
    if (kugouIdentity) return kugouIdentity;
    if (kugouIdentityLoading) return kugouIdentityLoading;
    if (disposed) return makeKugouIdentity();
    kugouIdentityLoading = (async () => {
      let saved: unknown;
      try {
        saved = await awaitCancellableOperation(ctx.io.readValue(KUGOU_IDENTITY_KEY));
      } catch (error) {
        if (!disposed) console.warn('[music-share-plus] 读取酷狗设备标识失败：' + errorText(error));
      }
      if (disposed) return makeKugouIdentity();
      if (saved && typeof saved === 'object') {
        const record = saved as Record<string, unknown>;
        const mid = typeof record.mid === 'string' ? record.mid : '';
        const dfid = typeof record.dfid === 'string' ? record.dfid : '';
        const uuid = typeof record.uuid === 'string' ? record.uuid : '-';
        if (mid && dfid) {
          const restored = { mid, dfid, uuid };
          kugouIdentity = restored;
          return restored;
        }
      }
      const fresh = makeKugouIdentity();
      kugouIdentity = fresh;
      if (disposed) return fresh;
      try {
        await awaitCancellableOperation(
          ctx.io.writeValue(KUGOU_IDENTITY_KEY, {
            mid: fresh.mid,
            dfid: fresh.dfid,
            uuid: fresh.uuid,
          }),
        );
      } catch (error) {
        if (!disposed) console.warn('[music-share-plus] 保存酷狗设备标识失败：' + errorText(error));
      }
      return fresh;
    })();
    try {
      return await kugouIdentityLoading;
    } finally {
      kugouIdentityLoading = null;
    }
  }

  /**
   * 向 sharesong.php 换短链。
   * `edition` 决定 `url` 模板：standard → chain 落地页，concept → t1.kugou.com。
   * 概念版若因 album_audio_id 与 hash 不匹配而失败（服务端 31001），
   * 会自动退回「落地页只带 hash」再签一次（实测纯 hash 不校验）。
   * 成功缓存并返回短链；任一环节失败返回空串（调用方回退长链）。
   */
  async function resolveKugouChain(session: ShareSession, edition: KugouEdition): Promise<string> {
    const cache = kugouCacheFor(edition === 'concept' ? KUGOU_CONCEPT_STYLE : KUGOU_STANDARD_STYLE);
    const cacheKey = kugouCacheKey(session, edition);
    const cached = readKugouCache(cache, cacheKey);
    if (cached) return cached;

    const inFlightKey = edition + '|' + cacheKey;
    const pending = kugouInFlight.get(inFlightKey);
    if (pending) return pending;

    const promise = issueKugouChain(session, edition, cache, cacheKey);
    kugouInFlight.set(inFlightKey, promise);
    try {
      return await promise;
    } finally {
      kugouInFlight.delete(inFlightKey);
    }
  }

  /** 实际向 sharesong.php 签发；成功写缓存，失败返回空串（调用方回退长链）。 */
  async function issueKugouChain(
    session: ShareSession,
    edition: KugouEdition,
    cache: Map<string, string>,
    cacheKey: string,
  ): Promise<string> {
    interface ChainAttempt {
      short: string;
      errCode: number;
    }

    const attempt = async (hashOnly: boolean): Promise<ChainAttempt> => {
      if (disposed) return { short: '', errCode: 0 };
      const identity = await loadKugouIdentity();
      if (disposed) return { short: '', errCode: 0 };
      const request = buildKugouChainRequest(
        shareInputOf(session),
        identity,
        undefined,
        edition,
        hashOnly,
      );
      const response = await awaitCancellableOperation(
        ctx.net.request({
          url: request.url,
          method: 'GET',
          headers: request.headers,
          responseType: 'json',
          timeoutMs: KUGOU_CHAIN_TIMEOUT_MS,
        }),
      );
      if (disposed) return { short: '', errCode: 0 };
      const payload = response.data;
      const record =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {};
      const numericErrCode = Number(record.err_code ?? -1);
      return {
        short: parseKugouChainResponse(payload),
        errCode: Number.isFinite(numericErrCode) ? numericErrCode : -1,
      };
    };

    try {
      let result = await attempt(false);
      let short = result.short;
      if (disposed) return '';
      // 概念版：album_audio_id 与 hash 不匹配时服务端报 31001，去掉它重签
      if (
        !short &&
        edition === 'concept' &&
        result.errCode === 31001 &&
        String(session.albumAudioId || '').trim()
      ) {
        if (disposed) return '';
        result = await attempt(true);
        short = result.short;
      }
      if (disposed) return '';
      if (!short) {
        console.warn('[music-share-plus] 酷狗短链签发失败，回退长链');
        return '';
      }
      if (disposed) return '';
      writeKugouCache(cache, cacheKey, short);
      return short;
    } catch (error) {
      if (disposed) return '';
      console.warn('[music-share-plus] 酷狗短链签发请求失败，回退长链：' + errorText(error));
      return '';
    }
  }

  // 导出图二维码用的短链；拿不到时返回空串，弹窗回退长链二维码
  // 与酷狗概念版 `kugou-concept` 共用 concept t1 短链；`albumAudioId` 优先用调用方传入值
  // 目前 `hash`. `title` / `artist` / `duration` / `albumId`. `source_id`.
  ctx.registerCommand('short-link', async (args) => {
    const hash = normalizeHash(args?.hash);
    if (!hash) return { url: '' };
    if (!session || session.hash !== hash) return { url: '' };
    const passed = typeof args?.albumAudioId === 'string' ? args.albumAudioId.trim() : '';
    const scope = { ...session, albumAudioId: passed || session.albumAudioId };
    return { url: await resolveKugouChain(scope, 'concept') };
  });

  // Compatibility command for existing callers; ShareDialog uses clipboard.writeImageCapture.
  // Accept a PNG data URL (data:image/png;base64,…) and write it to the host clipboard.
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

  const detailEntries = new Map<string, DetailShareEntry>();
  const entryLeases: Array<{ dispose(): void } | null> = [];
  let route: HostNavigationState | null = null;
  let routeRevision = 0;
  let batchSerial = 0;
  let navigationLease: EchoPluginRegistration | null = null;
  let lastDetailContextKey = '';

  function detailSong() {
    if (!navigationLease?.active || route?.name !== 'song-detail' || route.query.type !== 'music')
      return null;
    const query = route.query;
    if (!normalizeHash(query.hash)) return null;
    return { ...query, hash: query.hash, albumAudioId: query.mixSongId };
  }

  /** Kugou concept + standard incoming share links; native EchoMusic links run first. */
  async function registerKugouShareResolver(): Promise<void> {
    try {
      if (!ctx.sharing || !ctx.permissions || disposed) return;
      const granted =
        ctx.permissions.granted('sharing') ||
        (await awaitOperation(
          ctx.permissions.request('sharing', '识别 Kugou 标准版与概念版分享链接并打开对应歌曲'),
        ));
      if (!granted || disposed || !ctx.sharing) return;

      const registration = ctx.sharing.registerResolver('kugou-share', {
        priority: 50,
        async resolve({ text, request }) {
          return resolveKugouShare(text, request.context);
        },
      });
      if (!registration) return;
      if (disposed) registration.dispose();
      else entryLeases.push(registration);
    } catch (error) {
      console.warn(
        '[music-share-plus] Kugou share resolver registration failed：' + errorText(error),
      );
    }
  }

  function releaseDetailEntry(entry: DetailShareEntry): void {
    entry.batch?.dispose();
    entry.batch = null;
  }

  function refreshDetailEntry(entry: DetailShareEntry): void {
    const song = detailSong();
    if (!entry.part.valid || entry.part.visuals.glyph !== 'share' || !normalizeHash(song?.hash)) {
      releaseDetailEntry(entry);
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

  function refreshDetailEntries(): void {
    if (disposed) return;
    for (const entry of detailEntries.values()) refreshDetailEntry(entry);
  }

  /** Only rescan detail entries when shareability or relevant route context changes. */
  function relevantDetailKey(): string {
    if (!navigationLease?.active) return 'navigation-off';
    if (route?.name !== 'song-detail') return 'route:' + (route?.name ?? '');
    if (route.query.type !== 'music') return 'route:song-detail:' + String(route.query.type ?? '');
    const hash = normalizeHash(route.query.hash);
    return hash ? 'song-detail:music:' + hash : 'song-detail:music:no-hash';
  }

  function refreshDetailEntriesIfChanged(): void {
    if (disposed) return;
    const nextKey = relevantDetailKey();
    if (nextKey === lastDetailContextKey) return;
    lastDetailContextKey = nextKey;
    refreshDetailEntries();
  }

  function observeDetailShare(event: UiPartEvent): void {
    if (disposed || event.type === 'event') return;
    const part = event.part;
    const partId = part.id;
    if (event.type === 'removed' || !part.valid || part.visuals.glyph !== 'share') {
      const existing = detailEntries.get(partId);
      if (existing) {
        releaseDetailEntry(existing);
        detailEntries.delete(partId);
      }
      return;
    }
    let entry = detailEntries.get(partId);
    if (!entry) {
      entry = { part, batch: null };
      detailEntries.set(partId, entry);
    } else {
      entry.part = part;
    }
    refreshDetailEntry(entry);
  }

  // 播放栏：由宿主匹配、重建、挂载和撤销替代按钮；新按钮仍调用插件 share-entry。
  let playerbarReplacement: EchoUiContribution | null = null;
  let lastPlayerbarShareable: boolean | null = null;

  function syncPlayerbarReplacement(): void {
    if (disposed) return;
    const shareable = !!normalizeHash(ctx.player.snapshot?.track?.hash);
    if (shareable === lastPlayerbarShareable) return;
    lastPlayerbarShareable = shareable;
    if (shareable) {
      if (playerbarReplacement) return;
      playerbarReplacement = ctx.ui.parts.contribute(
        'player-share',
        { owner: '@host', key: 'playerbar-action-share' },
        { operation: 'replace', component: 'qml/ShareAction.qml' },
      );
      if (playerbarReplacement) entryLeases.push(playerbarReplacement);
      else
        console.warn(
          '[music-share-plus] 播放栏分享替换未注册，保留宿主入口：' + ctx.ui.parts.errorMessage,
        );
    } else if (playerbarReplacement) {
      playerbarReplacement.dispose();
      playerbarReplacement = null;
    }
  }

  ctx.registerCommand('share-entry', (args) => {
    const partId = String(args?.partId ?? '');
    const part = partId ? ctx.ui.parts.query({ id: partId }) : null;
    if (disposed || !part?.valid || !part.state.enabled) return null;

    const playerbar = part.key === 'playerbar-action-share' && part.owner === '@host';
    const detail = !playerbar;
    if (detail) {
      const entry = detailEntries.get(partId);
      if (!entry?.part.valid || entry.part.visuals.glyph !== 'share') return null;
      if (entry.batch?.state !== 'active') return null;
    } else if (
      !playerbarReplacement?.active ||
      !playerbarReplacement.matches.some((match) => match.id === partId && match.state === 'active')
    )
      return null;

    const song = detail ? detailSong() : ctx.player.snapshot?.track;
    if (!normalizeHash(song?.hash)) return null;
    void openShare(song);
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

  // 详情页暂无稳定 share key；仅在 ancestor + glyph 筛选到分享按钮时接管。
  entryLeases.push(
    ctx.ui.parts.observe(
      'detail-share',
      {
        owner: '@host',
        role: 'control.button',
        ancestor: { key: 'songPageHeader' },
      },
      observeDetailShare,
      true,
    ),
  );
  entryLeases.push(ctx.onPlayerChanged('share-song', syncPlayerbarReplacement));
  syncPlayerbarReplacement();

  async function watchRoute() {
    try {
      const lease = await awaitOperation(
        ctx.ui.navigation.observe('share-route', (state) => {
          ++routeRevision;
          route = state;
          refreshDetailEntriesIfChanged();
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
          refreshDetailEntriesIfChanged();
        }
      });
      if (!lease.active) return;
      const revision = routeRevision;
      const state = await awaitOperation(ctx.ui.navigation.read());
      if (!disposed && revision === routeRevision) {
        route = state;
        refreshDetailEntriesIfChanged();
      }
    } catch (error) {
      if (!disposed) console.warn('[music-share-plus] 详情分享保留宿主入口：' + errorText(error));
    }
  }
  void registerKugouShareResolver();
  void watchRoute();
  void restoreShareUsername();
  void restoreShareLinkStyle();

  ctx.onDispose(() => {
    disposed = true;
    ++sessionRevision;
    for (const lease of entryLeases) lease?.dispose();
    navigationLease?.dispose();
    for (const entry of detailEntries.values()) releaseDetailEntry(entry);
    detailEntries.clear();
    disposeDialog();
    session = null;
    kugouChainCache.clear();
    kugouConceptCache.clear();
    kugouInFlight.clear();
    for (const operation of kugouPendingOperations) {
      try {
        if (typeof operation.cancel === 'function') operation.cancel();
      } catch {
        // dispose 不能被单个 operation 的 cancel 失败阻断。
      }
    }
    kugouPendingOperations.clear();
    kugouIdentity = null;
    kugouIdentityLoading = null;
  });
}

export function deactivate() {
  // onDispose 已回收弹窗与缓存；保留导出以满足可选约定
}
