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
  type JsonValue,
  type UiPartEvent,
} from 'echo:plugin-sdk';
import {
  buildCardData,
  buildKugouAlbumShortLinkRequest,
  buildKugouAlbumText,
  buildKugouAlbumUrl,
  buildKugouChainRequest,
  buildKugouConceptAlbumText,
  buildKugouConceptAlbumUrl,
  buildKugouConceptPlaylistText,
  buildKugouConceptPlaylistUrl,
  buildKugouConceptSingerText,
  buildKugouConceptSingerUrl,
  buildKugouConceptText,
  buildKugouPlaylistText,
  buildKugouPlaylistUrl,
  buildKugouShortLinkRequest,
  buildKugouSingerText,
  buildKugouSingerUrl,
  buildKugouStandardText,
  buildSongQrUrl,
  CARD_TEMPLATES,
  dataUrlToBase64,
  decodeBase64,
  DEFAULT_SHARE_LINK_STYLE,
  DEFAULT_TEMPLATE_ID,
  ECHOMUSICNEXT_WEB_STYLE,
  ECHOMUSIC_WEB_STYLE,
  findShareLinkStyle,
  findTemplate,
  makeKugouIdentity,
  mergeSong,
  normalizeHash,
  parseKugouChainResponse,
  parseKugouGenerateCommonResponse,
  pickAlbumAudioId,
  positiveIntegerString,
  safeDurationSecondsToMs,
  KUGOU_CONCEPT_STYLE,
  KUGOU_STANDARD_STYLE,
  SHARE_LINK_STYLES,
  shareResourceTextForStyle,
  shareResourceUrlForStyle,
  shareTextForStyle,
  shareUrlForStyle,
  toCardSong,
  type AlbumShareInput,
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
const PLUGIN_VERSION = '1.0.7';
/** 宿主剪贴板图片上限 */
const MAX_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024;
/** 播放队列可能很长，按页查找 */
const QUEUE_PAGE_SIZE = 500;
/** sharesong.php 单次签发请求超时（毫秒）；失败后 `shareUrlForStyle` / `buildKugou*Text` 回退长链 */
const KUGOU_CHAIN_TIMEOUT_MS = 5000;
/** 分享文案用户名开关关闭时使用的分享者。 */
const SHARE_USERNAME_DISABLED = 'EchoMusicNext用户';
/**
 * 私有存储里的设备标识按 `makeKugouIdentity` 的生成形态校验：这些值会原样拼进
 * 签发请求的 query 与请求头，而存储可被 webdav-backup 一类插件回灌，属外部输入边界。
 */
const KUGOU_MID_RE = /^[0-9a-f]{32}$/;
const KUGOU_DFID_RE = /^[0-9a-f]{20}$/;
const KUGOU_UUID_RE = /^[A-Za-z0-9-]{1,64}$/;

// 宿主私有接口（player.currentTrack / currentTrackChanged / parts.observeChanges）已同步进
// 共享 SDK 声明（packages/sdk/index.d.ts:1344、:1355、:2743，上游 ca477e6 起），
// 插件侧不再另立窄化别名。

interface ShareEntry {
  part: EchoUiPartRef;
  source: 'detail' | 'playback';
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

function trimText(value: unknown): string {
  return value == null ? '' : String(value).trim();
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
  const player = ctx.player;
  const parts = ctx.ui.parts;
  let disposed = false;
  const entryLeases: Array<{ dispose(): void } | null> = [];

  // 插件设置页：分享文案是否使用真实用户名；默认开启，状态由 host private storage 持久化。
  const settingsLease = ctx.ui.registerSettings('qml/Settings.qml');
  if (!settingsLease) console.warn('[music-share-plus] 设置页注册失败，分享功能不受影响');
  else entryLeases.push(settingsLease);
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
  // 资源分享（歌单/歌手/专辑）概念版 t1 短链缓存：kind:targetId → 短链
  const kugouResourceConceptCache = new Map<string, string>();
  // 专辑分享标准版 t3 短链缓存：album-standard:<albumId> → 短链
  const kugouResourceStandardCache = new Map<string, string>();
  // 同 key + edition 的并发签发共用一个 sharesong 请求；结果（含失败）不污染成功缓存
  const kugouInFlight = new Map<string, Promise<string>>();
  /** Kugou chain 请求的可取消 operation；dispose 时主动 cancel，迟到结果不得写 cache。 */
  const kugouPendingOperations = new Set<{ cancel(): void }>();
  // 会话级 memo：同歌重开分享面板时跳过 songMetadata / userDetail IPC（数据在会话内不变），
  // 二次打开与首次一样快。失败不缓存，下次重试。
  const metadataCache = new Map<string, CardSong | null>();
  let kugouNickname = '';
  let kugouNicknameLoaded = false;
  let kugouNicknameLoading: Promise<string> | null = null;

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
      if (!disposed) console.warn('[music-share-plus] 读取分享链接格式失败：' + errorText(error));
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

  // 宿主在 scope 非 active、序列化后超 1 MiB、Variant 往返不等价三种情况下静默返回 false，
  // 发布被拒本来完全不可见；这里只在首次被拒时报一条警告，避免每帧刷屏。
  let stateRejectionReported = false;
  function applyState(next: Record<string, JsonValue>): void {
    if (ctx.ui.setState(next)) return;
    if (stateRejectionReported) return;
    stateRejectionReported = true;
    console.warn('[music-share-plus] 状态发布被宿主拒绝，分享面板可能不会刷新');
  }

  /** `setState` 为整体替换；设置页可在无分享 session 时也能读写开关。 */
  function publishSettings(): void {
    if (disposed) return;
    applyState({ ...(ctx.ui.state || {}), shareUsername });
  }

  function publish(style: ShareLinkStyle = selectedShareLinkStyle): void {
    if (disposed || !session) return;
    session.share = shareFor(session, style, kugouCacheFor(style));
    // setState 是整体替换：合并现有 state，避免清掉资源会话等顶层键
    applyState({
      ...(ctx.ui.state || {}),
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
    const cached = metadataCache.get(albumAudioId);
    if (cached !== undefined) {
      // LRU：命中后刷新 recency，淘汰的是最久未用的 id
      metadataCache.delete(albumAudioId);
      metadataCache.set(albumAudioId, cached);
      return cached;
    }
    let result: CardSong | null = null;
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
      result = song.coverUrl || song.artist || song.title ? song : null;
    } catch (error) {
      // 查询失败不等于「查不到」：不写缓存，下次打开仍会重试
      if (!disposed) console.warn('[music-share-plus] 酷狗元信息查询失败', error);
      return null;
    }
    metadataCache.set(albumAudioId, result);
    while (metadataCache.size > KUGOU_CACHE_MAX_ENTRIES) {
      const oldest = metadataCache.keys().next().value;
      if (oldest === undefined) break;
      metadataCache.delete(oldest);
    }
    return result;
  }

  /** 按 hash 三层补齐；preferred 是调用方自带的歌曲对象（右键菜单所指的那首），字段最可靠。 */
  async function resolveSong(hash: string, preferred: unknown): Promise<CardSong> {
    const preferredSong = toCardSong(preferred);
    let base: CardSong | null = null;
    const current = player.currentTrack;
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
    // 会话内 memo：昵称在会话内不变，重开面板直接返回，避免重复 userDetail IPC
    if (kugouNicknameLoaded) return kugouNickname;
    if (kugouNicknameLoading) return kugouNicknameLoading;
    const promise = (async (): Promise<string> => {
      try {
        const profile = (await awaitOperation(ctx.kugou.request('userDetail', {}))) as {
          nickname?: unknown;
        } | null;
        kugouNickname = typeof profile?.nickname === 'string' ? profile.nickname.trim() : '';
        kugouNicknameLoaded = true;
      } catch (error) {
        if (!disposed) console.warn('[music-share-plus] 读取分享者昵称失败：' + errorText(error));
      }
      return kugouNickname;
    })();
    kugouNicknameLoading = promise;
    try {
      return await promise;
    } finally {
      kugouNicknameLoading = null;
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
    if (
      edition &&
      !readKugouCache(kugouCacheFor(selectedShareLinkStyle), kugouCacheKey(created, edition))
    ) {
      void resolveKugouChain(created, edition).then((short) => {
        if (short && !disposed && session === created) publish();
      });
    }
  }

  // ---------- 分享弹窗 ----------

  function reportOpenShareError(error: unknown, toastText = '分享卡片打开失败'): void {
    // 正文异步加载期间用户按 Esc / 遮罩，宿主会取消未完成的打开操作（Canceled）：主动关闭，不提示
    const code = (error as { code?: string } | null)?.code;
    if (!disposed && code !== 'Canceled') {
      console.warn('[music-share-plus] 分享弹窗打开失败：' + errorText(error));
      void ctx.toast.warning(toastText);
    }
  }

  async function openShare(track?: unknown): Promise<void> {
    if (disposed) return;
    // 当前播放曲目没有 hash（本地音乐等）时无法生成分享页，按原版提示
    const source = track ?? player.currentTrack;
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
        // 弹窗已关：丢弃歌曲会话，迟到的元数据 / 短链结果不再重新发布无人查看的状态
        session = null;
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

  // ---------- 歌单 / 歌手分享 ----------

  /** 资源分享会话（宿主「分享歌单」「分享歌手」「分享专辑」按钮接管后建立）。 */
  interface ResourceShareSession {
    kind: 'playlist' | 'artist' | 'album';
    /** 宿主识别用的目标 id（歌单=collection id，歌手=歌手 id） */
    targetId: string;
    title: string;
    owner: string;
    /** 分享者（跟随「分享用户名」设置；拿到昵称前为空，文案回退默认） */
    sharer: string;
    /** 酷狗标准版链接（歌单含本地签名；歌手无签名） */
    kugouUrl: string;
    /** 酷狗标准版官方文案 */
    kugouText: string;
    /** 酷狗概念版活动页长链（签发失败时的回退值） */
    conceptUrl: string;
    /** 酷狗概念版官方文案（长链版；短链签发成功后用短链重建） */
    conceptText: string;
    /** sharesong.php 签名的歌曲 hash（取当前播放曲目；服务端要求真实 hash） */
    hash: string;
    /** 重建概念版文案所需的原始输入（短链签发成功后重建文案用） */
    playlistInput?: {
      listId: string;
      uid: string;
      type: number;
      token: string;
      name: string;
      globalCollectionId?: string;
    };
    singerInput?: { singerId: string; name: string; uid?: string };
    /** 专辑分享输入（重建概念版/标准版文案用）。 */
    albumInput?: AlbumShareInput;
    /** 标准版专辑分享已签发的 t3 短链（签发前为空，文案回退长链）。 */
    albumSignedUrl?: string;
  }

  let resourceDialogHandle: EchoPluginDialog | null = null;
  let resourceDialogOpening = false;
  let resourceSession: ResourceShareSession | null = null;
  /** 资源会话分享者补齐的 revision：最新请求 wins，迟到的昵称不得覆盖。 */
  let resourceSharerRevision = 0;
  /** 资源分享链接格式：首次默认 EchoMusicNext；之后恢复上次选择（与歌曲分享各自独立记忆）。 */
  let selectedResourceStyle: ShareLinkStyle = DEFAULT_SHARE_LINK_STYLE;
  let resourceStyleTouched = false;
  /** 宿主私有存储键：资源分享链接格式。 */
  const RESOURCE_STYLE_KEY = 'share-resource-link-style';

  /** 资源弹窗允许选的链接格式；id 一律取自 cardData 的 ShareLinkStyle 常量，避免字面量漂移。 */
  const RESOURCE_SHARE_IDS = new Set<ShareLinkStyle>([
    ECHOMUSICNEXT_WEB_STYLE,
    ECHOMUSIC_WEB_STYLE,
    KUGOU_STANDARD_STYLE,
    KUGOU_CONCEPT_STYLE,
  ]);

  async function restoreResourceStyle(): Promise<void> {
    try {
      const saved = await awaitOperation(ctx.io.readValue(RESOURCE_STYLE_KEY));
      if (disposed) return;
      const style = findShareLinkStyle(saved);
      if (style && RESOURCE_SHARE_IDS.has(style.id) && !resourceStyleTouched) {
        selectedResourceStyle = style.id;
      }
    } catch (error) {
      if (!disposed) console.warn('[music-share-plus] 读取资源分享格式失败：' + errorText(error));
    }
  }

  async function persistResourceStyle(id: ShareLinkStyle): Promise<void> {
    if (disposed) return;
    try {
      await awaitOperation(ctx.io.writeValue(RESOURCE_STYLE_KEY, id));
    } catch (error) {
      if (!disposed) console.warn('[music-share-plus] 保存资源分享格式失败：' + errorText(error));
    }
  }

  function publishResource(): void {
    if (disposed || !resourceSession) return;
    const current = resourceSession;
    // 概念版：优先用已签发的 t1 短链，未签发时用活动页长链兜底
    const conceptShort =
      selectedResourceStyle === KUGOU_CONCEPT_STYLE
        ? readKugouCache(kugouResourceConceptCache, resourceConceptCacheKey(current))
        : '';
    const kugouShare =
      selectedResourceStyle === KUGOU_CONCEPT_STYLE
        ? conceptShareOutput(current, conceptShort)
        : standardAlbumShareOutput(current);
    // setState 是整体替换：合并现有 state，避免清掉歌曲会话等顶层键
    applyState({
      ...(ctx.ui.state || {}),
      resource: {
        kind: current.kind,
        title: current.title,
        owner: current.owner,
        styles: SHARE_LINK_STYLES.map((style) => ({ ...style })),
        style: selectedResourceStyle,
        url: shareResourceUrlForStyle(
          current.kind,
          resourceTargetId(current),
          selectedResourceStyle,
          kugouShare.url,
        ),
        text: shareResourceTextForStyle(
          current.kind,
          resourceTargetId(current),
          current.title,
          selectedResourceStyle,
          kugouShare.url,
          kugouShare.text,
          current.sharer,
        ),
      },
    });
  }

  /**
   * 签发请求里实际使用的酷狗 uid；空值按 `'0'` 记，与 `buildKugouAlbumUrl` /
   * `buildKugouConceptSingerUrl` 的 `|| '0'` 缺省保持一致。
   */
  function resourceShareUid(): string {
    const uid = typeof ctx.kugou?.account?.userId === 'string' ? ctx.kugou.account.userId : '';
    return uid || '0';
  }

  /** 概念版短链的缓存键片段（kind + targetId + uid）。 */
  function resourceCacheStem(kind: 'playlist' | 'artist' | 'album', targetId: string): string {
    return (
      (kind === 'playlist' ? 'playlist:' : kind === 'artist' ? 'artist:' : 'album:') +
      targetId +
      '|' +
      resourceShareUid()
    );
  }

  /**
   * 资源分享概念版短链缓存 key（与歌曲短链分开，避免 key 空间冲突）。
   * uid 必须进 key：同一次 activate 内切酷狗账号时，`signResource` 开头的 shareUid
   * （读 `ctx.kugou?.account?.userId`，与签发入参同源）会变，而它直接拼进落地页 URL；
   * 若 key 不含 uid 就会把上一个账号签的短链直接端给新账号。
   */
  function resourceConceptCacheKey(session: ResourceShareSession): string {
    return resourceCacheStem(session.kind, session.targetId);
  }

  /** 标准版专辑 t3 短链缓存 key（与概念版 t1 分开，同样按 uid 分档）。 */
  function resourceStandardKeyFor(targetId: string): string {
    return 'album-standard:' + targetId + '|' + resourceShareUid();
  }

  function resourceStandardCacheKey(session: ResourceShareSession): string {
    return resourceStandardKeyFor(session.targetId);
  }

  /**
   * 概念版分享输出：短链已签发时用 t1 短链并按官方模板重建文案；
   * 未签发（空串）时回退活动页长链 + 长链版文案。
   */
  function conceptShareOutput(
    session: ResourceShareSession,
    short: string,
  ): { url: string; text: string } {
    if (!short) return { url: session.conceptUrl, text: session.conceptText };
    if (session.kind === 'album') {
      return { url: short, text: buildKugouConceptAlbumText(session.albumInput!, short) };
    }
    return {
      url: short,
      text:
        session.kind === 'playlist'
          ? buildKugouConceptPlaylistText(session.playlistInput!, short)
          : buildKugouConceptSingerText(session.singerInput!, short),
    };
  }

  /** 标准版专辑分享输出：已签发 t3 短链时用短链重建文案，否则回退长链。 */
  function standardAlbumShareOutput(session: ResourceShareSession): { url: string; text: string } {
    if (session.kind !== 'album') return { url: session.kugouUrl, text: session.kugouText };
    const signed = trimText(session.albumSignedUrl);
    if (!signed) return { url: session.kugouUrl, text: session.kugouText };
    return { url: signed, text: buildKugouAlbumText(session.albumInput!, signed) };
  }

  /** 资源分享的目标 id（会话建立时固定）。 */
  function resourceTargetId(session: ResourceShareSession): string {
    return session.targetId;
  }

  /**
   * 从宿主歌单详情 metadata 构造歌单分享输入。
   * listid 取 creator_list_id（数字），回退 public_id；uid 取 creator_id；
   * global_collection_id（collection_<gcid>）决定 songlist 路径链接（服务端同款格式）；
   * 无 gcid 时回退旧版 zlist 本地签名 URL（盐 zKHj&*l6）。
   */
  function playlistInputFromMetadata(
    metadata: unknown,
    title: string,
  ): {
    input: {
      listId: string;
      uid: string;
      type: number;
      token: string;
      name: string;
      owner: string;
      globalCollectionId?: string;
    };
    targetId: string;
  } | null {
    if (!metadata || typeof metadata !== 'object') return null;
    const record = metadata as Record<string, unknown>;
    const listId =
      positiveIntegerString(record.creator_list_id) || positiveIntegerString(record.public_id);
    const uid = positiveIntegerString(record.creator_id);
    if (!listId || !uid) return null;
    const globalCollectionId = typeof record.global_id === 'string' ? record.global_id.trim() : '';
    const name = trimText(record.title) || title;
    const owner = trimText(record.creator_name);
    return {
      input: {
        listId,
        uid,
        type: 1,
        token: 'echomusic-' + listId + '-' + uid,
        name,
        owner,
        globalCollectionId: globalCollectionId.startsWith('collection_')
          ? globalCollectionId
          : undefined,
      },
      targetId: globalCollectionId || String(listId),
    };
  }

  /**
   * 建立资源分享会话并发布初始状态（对话框正文读取 ui.state）。
   * 概念版分享需要一个真实歌曲 hash 作为 sharesong.php 的签名参数（服务端只校验
   * hash 对应曲目存在，落地页由 url 决定），取当前播放曲目；拿不到时概念版
   * 回退活动页长链。
   */
  function openResourceSession(
    kind: 'playlist' | 'artist' | 'album',
    targetId: string,
    title: string,
    playlistMeta: unknown,
  ): boolean {
    if (disposed || !targetId) return false;
    let kugouUrl = '';
    let kugouText = '';
    let owner = '';
    let conceptUrl = '';
    let conceptText = '';
    let playlistInput: ResourceShareSession['playlistInput'] | undefined;
    let singerInput: ResourceShareSession['singerInput'] | undefined;
    let albumInput: ResourceShareSession['albumInput'] | undefined;
    const shareUid = typeof ctx.kugou?.account?.userId === 'string' ? ctx.kugou.account.userId : '';
    if (kind === 'playlist') {
      const built = playlistInputFromMetadata(playlistMeta, title);
      if (!built) return false;
      kugouUrl = buildKugouPlaylistUrl(built.input);
      kugouText = buildKugouPlaylistText(built.input, kugouUrl);
      conceptUrl = buildKugouConceptPlaylistUrl(built.input);
      conceptText = buildKugouConceptPlaylistText(built.input, conceptUrl);
      playlistInput = built.input;
      owner = built.input.owner || '';
      targetId = built.targetId;
    } else if (kind === 'album') {
      // 宿主专辑 metadata：album_id / albumid / id 任一；标题回退 target.title
      const meta =
        playlistMeta && typeof playlistMeta === 'object' && !Array.isArray(playlistMeta)
          ? (playlistMeta as Record<string, unknown>)
          : {};
      const albumId =
        positiveIntegerString(meta.album_id) ||
        positiveIntegerString(meta.albumid) ||
        positiveIntegerString(meta.id) ||
        positiveIntegerString(targetId);
      if (!albumId) return false;
      const input: AlbumShareInput = {
        albumId,
        name: trimText(title) || trimText(meta.album_title) || trimText(meta.name) || '未知专辑',
        uid: shareUid || undefined,
      };
      kugouUrl = buildKugouAlbumUrl(input);
      kugouText = buildKugouAlbumText(input, kugouUrl);
      conceptUrl = buildKugouConceptAlbumUrl(input);
      conceptText = buildKugouConceptAlbumText(input, conceptUrl);
      albumInput = input;
    } else {
      const input = { singerId: targetId, name: title };
      kugouUrl = buildKugouSingerUrl(input);
      kugouText = buildKugouSingerText(input, kugouUrl);
      singerInput = { ...input, uid: shareUid || undefined };
      conceptUrl = buildKugouConceptSingerUrl(singerInput);
      conceptText = buildKugouConceptSingerText(singerInput, conceptUrl);
    }
    const hash = normalizeHash((player.currentTrack as { hash?: unknown } | null)?.hash);
    resourceSession = {
      kind,
      targetId,
      title:
        trimText(title) ||
        (kind === 'playlist' ? '未知歌单' : kind === 'album' ? '未知专辑' : '未知歌手'),
      owner,
      sharer: '',
      kugouUrl,
      kugouText,
      conceptUrl,
      conceptText,
      hash,
      playlistInput,
      singerInput,
      albumInput,
    };
    publishResource();
    // 分享者跟随「分享用户名」设置（与歌曲分享同一套逻辑），异步补齐后刷新
    void enrichResourceSharer();
    // 概念版预签发 t1 短链；标准版专辑预签发 t3 短链；拿到后刷新（失败静默回退长链）
    if (hash) {
      void resolveKugouResourceChain(kind, targetId, hash, 'concept');
      if (kind === 'album') void resolveKugouResourceChain(kind, targetId, hash, 'standard');
    }
    return true;
  }

  /** 资源会话的分享者：跟随分享用户名开关；拿到后更新会话并重新发布。 */
  async function enrichResourceSharer(): Promise<void> {
    if (disposed || !resourceSession) return;
    const current = resourceSession;
    const revision = ++resourceSharerRevision;
    const sharer = await sharerName();
    if (disposed || revision !== resourceSharerRevision || resourceSession !== current) return;
    current.sharer = sharer;
    publishResource();
  }

  async function openResourceDialog(): Promise<void> {
    if (disposed) return;
    if (resourceDialogOpening) return;
    // 宿主 EchoPluginDialog 没有 title 属性（EchoPluginDialog.h 只有 active/loading/
    // loadingText/errorMessage/contentReady），窗口标题只能在建窗那一刻定；再次分享（含同
    // 类型）必须关旧窗重建，否则标题按上一次的 kind 定格，且模态窗会在宿主里一路叠到上限 8。
    // 先摘引用再 close：句柄还挂在 resourceDialogHandle 上时直接 close，下面的身份门会放行，
    // 把刚建好的新会话当现役会话清掉。
    const stale = resourceDialogHandle;
    if (stale) {
      resourceDialogHandle = null;
      stale.close();
    }
    resourceDialogOpening = true;
    try {
      const handle = await awaitOperation(
        ctx.ui.showDialog({
          component: 'qml/ResourceShareDialog.qml',
          width: 640,
          title:
            resourceSession?.kind === 'playlist'
              ? '分享歌单'
              : resourceSession?.kind === 'album'
                ? '分享专辑'
                : '分享歌手',
          modal: true,
          closeOnMask: true,
          loading: true,
          loadingText: '正在加载分享面板…',
          loadingComponent: 'qml/ShareLoading.qml',
        }),
      );
      if (disposed) {
        handle.close();
        return;
      }
      resourceDialogHandle = handle;
      handle.closed.connect(() => {
        // 只认现役句柄：被替换掉的旧弹窗补发 closed 时，不得清掉新句柄与其会话
        if (resourceDialogHandle !== handle) return;
        resourceDialogHandle = null;
        // 弹窗已关：丢弃资源会话，迟到的短链签发结果不再重新发布无人查看的状态
        resourceSession = null;
      });
    } catch (error) {
      // handler 已经 return true 拦下宿主的默认复制，这里不提示就是「点了没反应」
      reportOpenShareError(error, '分享面板打开失败');
    } finally {
      resourceDialogOpening = false;
    }
  }

  function disposeResourceDialog(): void {
    resourceDialogOpening = false;
    const handle = resourceDialogHandle;
    resourceDialogHandle = null;
    if (handle) handle.close();
  }

  /** 宿主「分享歌单 / 分享歌手」接管：注册 handler，返回 true 表示已处理（宿主不再默认复制）。 */
  function registerResourceShareHandler(): void {
    if (!ctx.sharing || !ctx.permissions || disposed) return;
    void (async () => {
      try {
        const granted =
          ctx.permissions.granted('sharing') ||
          (await awaitOperation(
            ctx.permissions.request('sharing', '接管歌单与歌手分享并生成酷狗链接'),
          ));
        if (!granted || disposed || !ctx.sharing) return;
        const registration = ctx.sharing.registerHandler('kugou-resource-share', {
          types: ['playlist', 'artist', 'album'],
          async handle({ target, title, metadata }) {
            if (disposed) return false;
            const kind =
              target.type === 'playlist'
                ? 'playlist'
                : target.type === 'album'
                  ? 'album'
                  : 'artist';
            // 歌曲分享不接管（保持宿主默认行为），handler 只认 playlist / artist / album
            if (target.type !== 'playlist' && target.type !== 'artist' && target.type !== 'album')
              return false;
            const opened = openResourceSession(
              kind,
              String(target.id || ''),
              String(title || ''),
              target.type === 'playlist' || target.type === 'album' ? metadata : null,
            );
            if (!opened) return false;
            void openResourceDialog();
            return true;
          },
        });
        if (!registration) return;
        if (disposed) registration.dispose();
        else entryLeases.push(registration);
      } catch (error) {
        if (!disposed)
          console.warn('[music-share-plus] 资源分享 handler 注册失败：' + errorText(error));
      }
    })();
  }

  // 弹窗切换资源分享链接格式；写宿主私有存储并重新发布
  ctx.registerCommand('select-resource-style', (args) => {
    if (disposed) return selectedResourceStyle;
    const style = findShareLinkStyle(args?.id)?.id;
    if (style && RESOURCE_SHARE_IDS.has(style)) {
      resourceStyleTouched = true;
      selectedResourceStyle = style;
      publishResource();
      void persistResourceStyle(style);
      // 切到酷狗版本且还没签发过短链时后台补发，拿到后刷新
      if (resourceSession?.hash) {
        const current = resourceSession;
        if (style === KUGOU_CONCEPT_STYLE) {
          const cacheKey = resourceConceptCacheKey(current);
          if (!readKugouCache(kugouResourceConceptCache, cacheKey)) {
            void resolveKugouResourceChain(
              current.kind,
              resourceTargetId(current),
              current.hash,
            ).then((short) => {
              if (short && !disposed && resourceSession === current) publishResource();
            });
          }
        } else if (style === KUGOU_STANDARD_STYLE && current.kind === 'album') {
          const cacheKey = resourceStandardCacheKey(current);
          if (!readKugouCache(kugouResourceStandardCache, cacheKey)) {
            void resolveKugouResourceChain(
              current.kind,
              resourceTargetId(current),
              current.hash,
              'standard',
            ).then((short) => {
              if (short && !disposed && resourceSession === current) publishResource();
            });
          }
        }
      }
    }
    return selectedResourceStyle;
  });

  // 复制资源分享链接（概念版：等待 t1 短链签发后复制，失败回退活动页长链）
  ctx.registerCommand('copy-resource-link', async () => {
    if (disposed || !resourceSession) return { ok: false };
    const current = resourceSession;
    let kugouShareUrl = current.kugouUrl;
    let kugouShareText = current.kugouText;
    if (selectedResourceStyle === KUGOU_CONCEPT_STYLE) {
      // 还没签发过短链时等签发（已签发走缓存；失败回退活动页长链）
      const short = current.hash
        ? await resolveKugouResourceChain(current.kind, resourceTargetId(current), current.hash)
        : '';
      if (disposed) return { ok: false };
      const output = conceptShareOutput(current, short);
      kugouShareUrl = output.url;
      kugouShareText = output.text;
    } else if (current.kind === 'album') {
      // 标准版专辑：等 t3 短链签发（已签发走缓存；失败回退长链）
      const short = current.hash
        ? await resolveKugouResourceChain(
            current.kind,
            resourceTargetId(current),
            current.hash,
            'standard',
          )
        : '';
      if (disposed) return { ok: false };
      const output = standardAlbumShareOutput({
        ...current,
        albumSignedUrl: short || current.albumSignedUrl,
      });
      kugouShareUrl = output.url;
      kugouShareText = output.text;
    }
    const text = shareResourceTextForStyle(
      current.kind,
      resourceTargetId(current),
      current.title,
      selectedResourceStyle,
      kugouShareUrl,
      kugouShareText,
      current.sharer,
    );
    const url = shareResourceUrlForStyle(
      current.kind,
      resourceTargetId(current),
      selectedResourceStyle,
      kugouShareUrl,
    );
    if (!text || !url) {
      void ctx.toast.warning('生成分享链接失败');
      return { ok: false };
    }
    try {
      await awaitOperation(ctx.clipboard.write(text));
    } catch (error) {
      console.warn('[music-share-plus] 复制资源分享链接失败', error);
      void ctx.toast.warning('复制分享链接失败');
      return { ok: false };
    }
    if (disposed) return { ok: true };
    void ctx.toast.success('分享链接已复制');
    return { ok: true };
  });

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

    // 资源分享会话的分享者跟随同一开关
    if (resourceSession) {
      const resourceCurrent = resourceSession;
      const resourceSharer = await sharerName();
      if (disposed || revision !== shareUsernameRevision || resourceSession !== resourceCurrent)
        return shareUsername;
      resourceCurrent.sharer = resourceSharer;
      publishResource();
    }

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
        if (!readKugouCache(cache, kugouCacheKey(current, edition))) {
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
        const mid = typeof record.mid === 'string' ? record.mid.trim() : '';
        const dfid = typeof record.dfid === 'string' ? record.dfid.trim() : '';
        const uuid = typeof record.uuid === 'string' ? record.uuid.trim() : '';
        if (KUGOU_MID_RE.test(mid) && KUGOU_DFID_RE.test(dfid) && KUGOU_UUID_RE.test(uuid)) {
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

  /**
   * 资源分享（歌单/歌手/专辑）短链签发。
   * concept（默认）：`targetUrl` 是概念版活动页长链（buildKugouConcept*Url），换 t1 短链；
   * standard（仅专辑）：`targetUrl` 是标准版 share_type=album 长链，换 t3 短链。
   * `hash` 是当前播放曲目的真实 hash（服务端要求；落地页由 url 决定，与分享资源无关）。
   * 成功写缓存并刷新会话；失败返回空串（回退长链）。
   */
  async function resolveKugouResourceChain(
    kind: 'playlist' | 'artist' | 'album',
    targetId: string,
    hash: string,
    edition: 'concept' | 'standard' = 'concept',
  ): Promise<string> {
    const cache = edition === 'standard' ? kugouResourceStandardCache : kugouResourceConceptCache;
    // key 一律走与读侧同一套构造，杜绝「写进无 uid 的键、读带 uid 的键」这类串档
    const cacheKey =
      edition === 'standard' ? resourceStandardKeyFor(targetId) : resourceCacheStem(kind, targetId);
    const cached = readKugouCache(cache, cacheKey);
    if (cached) return cached;
    const inFlightKey = 'resource|' + edition + '|' + cacheKey;
    const pending = kugouInFlight.get(inFlightKey);
    if (pending) return pending;

    const promise = (async (): Promise<string> => {
      const session = resourceSession;
      if (!session || session.targetId !== targetId || !hash) return '';
      const targetUrl = edition === 'standard' ? session.kugouUrl : session.conceptUrl;
      if (!targetUrl) return '';
      const short = await issueKugouShortLink(targetUrl, hash, edition, kind);
      if (!short || disposed) return '';
      writeKugouCache(cache, cacheKey, short);
      if (edition === 'standard' && resourceSession === session) {
        session.albumSignedUrl = short;
      }
      if (resourceSession && resourceSession.targetId === targetId) publishResource();
      return short;
    })();
    kugouInFlight.set(inFlightKey, promise);
    try {
      return await promise;
    } finally {
      kugouInFlight.delete(inFlightKey);
    }
  }

  /** 任意落地页 + 真实 hash 的短链签发（资源分享用；edition 决定 clientver 与签名集）。
   * standard 专辑走 generate/common（POST JSON，签名含 body，返回 `c_` 前缀专辑短链）；
   * 其余（歌曲/歌单/歌手/概念版专辑）走 sharesong.php（GET）。 */
  async function issueKugouShortLink(
    targetUrl: string,
    hash: string,
    edition: KugouEdition = 'concept',
    kind?: 'playlist' | 'artist' | 'album',
  ): Promise<string> {
    try {
      const identity = await loadKugouIdentity();
      if (disposed) return '';
      if (edition === 'standard' && kind === 'album') {
        const request = buildKugouAlbumShortLinkRequest(targetUrl, identity);
        const response = await awaitCancellableOperation(
          ctx.net.request({
            url: request.url,
            method: 'POST',
            headers: request.headers,
            body: request.body,
            responseType: 'json',
            timeoutMs: KUGOU_CHAIN_TIMEOUT_MS,
          }),
        );
        if (disposed) return '';
        const short = parseKugouGenerateCommonResponse(response.data);
        if (!short) {
          console.warn('[music-share-plus] 酷狗专辑短链签发失败，回退长链');
          return '';
        }
        return short;
      }
      const request = buildKugouShortLinkRequest(targetUrl, hash, identity, undefined, edition);
      const response = await awaitCancellableOperation(
        ctx.net.request({
          url: request.url,
          method: 'GET',
          headers: request.headers,
          responseType: 'json',
          timeoutMs: KUGOU_CHAIN_TIMEOUT_MS,
        }),
      );
      if (disposed) return '';
      const short = parseKugouChainResponse(response.data);
      if (!short) {
        console.warn('[music-share-plus] 酷狗资源分享短链签发失败，回退活动页长链');
        return '';
      }
      return short;
    } catch (error) {
      if (disposed) return '';
      console.warn(
        '[music-share-plus] 酷狗资源分享短链签发请求失败，回退长链：' + errorText(error),
      );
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

  const shareEntries = new Map<string, ShareEntry>();
  let route: HostNavigationState | null = null;
  let routeRevision = 0;
  let batchSerial = 0;
  let navigationLease: EchoPluginRegistration | null = null;
  let lastDetailContextKey = '';

  function detailSong() {
    if (
      !navigationLease?.active ||
      !route ||
      (route.name !== 'song-detail' && route.name !== 'song-comments') ||
      (route.query.type && route.query.type !== 'music')
    )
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
          ctx.permissions.request(
            'sharing',
            '识别 Kugou 标准版与概念版歌曲、歌单、歌手分享链接并打开对应内容',
          ),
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
      if (!disposed)
        console.warn(
          '[music-share-plus] Kugou share resolver registration failed：' + errorText(error),
        );
    }
  }

  function releaseShareEntry(entry: ShareEntry): void {
    entry.batch?.dispose();
    entry.batch = null;
  }

  function refreshShareEntry(entry: ShareEntry): void {
    const song = entry.source === 'detail' ? detailSong() : player.currentTrack;
    if (!entry.part.valid || entry.part.visuals.glyph !== 'share' || !normalizeHash(song?.hash)) {
      releaseShareEntry(entry);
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
    for (const entry of shareEntries.values())
      if (entry.source === 'detail') refreshShareEntry(entry);
  }

  /** Only rescan detail entries when shareability or relevant route context changes. */
  function relevantDetailKey(): string {
    if (!navigationLease?.active) return 'navigation-off';
    if (route?.name !== 'song-detail' && route?.name !== 'song-comments')
      return 'route:' + (route?.name ?? '');
    if (route.query.type && route.query.type !== 'music')
      return 'route:' + route.name + ':' + route.query.type;
    const hash = normalizeHash(route.query.hash);
    return route.name + ':music:' + (hash || 'no-hash');
  }

  function refreshDetailEntriesIfChanged(): void {
    if (disposed) return;
    const nextKey = relevantDetailKey();
    if (nextKey === lastDetailContextKey) return;
    lastDetailContextKey = nextKey;
    refreshDetailEntries();
  }

  function observeShare(event: UiPartEvent, source: ShareEntry['source']): void {
    if (disposed || event.type === 'event') return;
    const part = event.part;
    const partId = part.id;
    if (event.type === 'removed' || !part.valid || part.visuals.glyph !== 'share') {
      const existing = shareEntries.get(partId);
      if (existing) {
        releaseShareEntry(existing);
        shareEntries.delete(partId);
      }
      return;
    }
    let entry = shareEntries.get(partId);
    if (!entry) {
      entry = { part, source, batch: null };
      shareEntries.set(partId, entry);
    } else {
      entry.part = part;
    }
    refreshShareEntry(entry);
  }

  // 播放栏：由宿主匹配、重建、挂载和撤销替代按钮；新按钮仍调用插件 share-entry。
  let playerbarReplacement: EchoUiContribution | null = null;
  let lastPlayerbarShareable: boolean | null = null;

  // 播放栏替换句柄不进 entryLeases（那张表只增不减，停用时会重复 dispose 已回收的句柄），
  // 改由 onDispose 收尾当前在场的那个；失活分支已就地 dispose 的不会重复命中。
  function releasePlayerbarReplacement(): void {
    const replacement = playerbarReplacement;
    playerbarReplacement = null;
    replacement?.dispose();
  }

  function syncPlayerbarReplacement(): void {
    if (disposed) return;
    for (const entry of shareEntries.values())
      if (entry.source === 'playback') refreshShareEntry(entry);
    const shareable = !!normalizeHash(player.currentTrack?.hash);
    if (shareable === lastPlayerbarShareable) return;
    lastPlayerbarShareable = shareable;
    if (shareable) {
      if (playerbarReplacement) return;
      playerbarReplacement = ctx.ui.parts.contribute(
        'player-share',
        { owner: '@host', key: 'playerbar-action-share' },
        { operation: 'replace', component: 'qml/ShareAction.qml' },
      );
      if (!playerbarReplacement)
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
    let song;
    if (!playerbar) {
      const entry = shareEntries.get(partId);
      if (!entry?.part.valid || entry.part.visuals.glyph !== 'share') return null;
      if (entry.batch?.state !== 'active') return null;
      song = entry.source === 'detail' ? detailSong() : player.currentTrack;
    } else {
      if (
        !playerbarReplacement?.active ||
        !playerbarReplacement.matches.some(
          (match) => match.id === partId && match.state === 'active',
        )
      )
        return null;
      song = player.currentTrack;
    }
    if (!normalizeHash(song?.hash)) return null;
    void openShare(song);
    return null;
  });

  // 菜单模型投影会让宿主重建全部菜单行，因此沿用原生「分享」，另加一项。
  const menuItem = ctx.ui.registerSongMenuItem('share-card', {
    label: '分享+',
    visible: (context) => !disposed && !!normalizeHash(context?.track?.hash),
    onSelect: (context) => {
      // 宿主只在 visible 为真时调用；无效 hash 静默跳过，不误报“没有正在播放”
      if (!disposed && normalizeHash(context?.track?.hash)) void openShare(context.track);
    },
  });
  if (menuItem) entryLeases.push(menuItem);
  else
    // 宿主只在 EchoPluginUiParts 上暴露 errorMessage，`ctx.ui.registerSongMenuItem` 返回 null
    // 时拿不到原因（EchoPluginUi.h 无 errorMessage 属性）；这里不能借 parts 的旧值冒充本次原因。
    console.warn('[music-share-plus] 歌曲右键菜单项 share-card 注册失败，右键无「分享+」');

  // 详情页暂无稳定 share key；仅在 ancestor + glyph 筛选到分享按钮时接管。
  const detailObserver = parts.observeChanges(
    'detail-share',
    {
      owner: '@host',
      role: 'control.button',
      ancestor: { key: 'songPageHeader' },
    },
    ['visuals'],
    (event) => observeShare(event, 'detail'),
    true,
  );
  if (detailObserver) entryLeases.push(detailObserver);
  else
    console.warn(
      '[music-share-plus] 详情页分享接管 detail-share 未注册，保留宿主入口：' + parts.errorMessage,
    );

  const sideObserver = parts.observeChanges(
    'playback-side-share',
    {
      owner: 'apple-music-style',
      role: 'control.button',
      surface: 'playback',
      ancestor: { key: 'playbackLyricTools' },
    },
    ['visuals'],
    (event) => observeShare(event, 'playback'),
    true,
  );
  if (sideObserver) entryLeases.push(sideObserver);
  else
    console.warn(
      '[music-share-plus] 播放页侧栏分享接管 playback-side-share 未注册，保留宿主入口：' +
        parts.errorMessage,
    );
  player.currentTrackChanged.connect(syncPlayerbarReplacement);
  ctx.onDispose(releasePlayerbarReplacement);
  ctx.onDispose(() => player.currentTrackChanged.disconnect(syncPlayerbarReplacement));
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
        if (lease.active) return;
        // 被更新的租约取代之后，旧租约的失活信号既不得清掉现役路由，也不得再触发重连
        if (navigationLease !== lease) return;
        ++routeRevision;
        route = null;
        refreshDetailEntriesIfChanged();
        // 宿主回收的租约不会复活（EchoPluginNavigation.cpp:143-146 是主动 dispose），
        // 不重新 observe 就再也没有路由回调，detailSong() 会恒为 null。
        // 同 id 的注册由宿主自动 supersede，重连安全。
        navigationLease = null;
        if (!disposed) void watchRoute();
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
  void registerResourceShareHandler();
  void watchRoute();
  void restoreShareUsername();
  void restoreShareLinkStyle();
  void restoreResourceStyle();

  ctx.onDispose(() => {
    disposed = true;
    ++sessionRevision;
    for (const lease of entryLeases) lease?.dispose();
    navigationLease?.dispose();
    for (const entry of shareEntries.values()) releaseShareEntry(entry);
    shareEntries.clear();
    disposeDialog();
    disposeResourceDialog();
    session = null;
    resourceSession = null;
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
    // 闭包级缓存一律清空：重新激活后不得复用上一轮的查询结果与签发短链
    metadataCache.clear();
    kugouResourceConceptCache.clear();
    kugouResourceStandardCache.clear();
    kugouNickname = '';
    kugouNicknameLoaded = false;
    kugouNicknameLoading = null;
    kugouIdentity = null;
    kugouIdentityLoading = null;
  });
}

export function deactivate() {
  // onDispose 已回收弹窗与缓存；保留导出以满足可选约定
}
