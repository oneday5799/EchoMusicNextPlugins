import {
  awaitOperation,
  type AudioSourceContext,
  type AudioSourceValue,
  type EchoPluginContext,
  type EchoPluginOperation,
  type EchoPluginRegistration,
  type JsonValue,
  type PlaybackSnapshot,
} from 'echo:plugin-sdk';
import {
  DEFAULT_SETTINGS,
  UNKNOWN_SPEED,
  VIP_CACHE_TTL_MS,
  estimateExperience,
  experienceMessage,
  normalizeListeningSpeed,
  normalizeSettings,
  normalizeVipCache,
  pickFmNext,
  pickNextTrack,
  previewMessage,
  resolveSpeed,
  shouldPreview,
  toArray,
  type NextTrackHint,
  type QueueRow,
  type Settings,
  type SpeedResolution,
  type VipCache,
} from './settings';
import {
  SPEEDRUN_CACHE_LIMIT,
  SPEEDRUN_SEEK_ATTEMPTS,
  SPEEDRUN_SEEK_RETRY_MS,
  parseClimaxSegments,
  pickSpeedInterval,
  shouldJumpToStart,
  shouldSkipClimax,
  type SpeedInterval,
} from './speedrun';
import { collectMvHashes, pickMvVideo, usableMvUrls, type MvVideo } from './mv';

const STORAGE_KEY = 'settings';
const VIP_STORAGE_KEY = 'vip-cache';
/** 同一首歌里两次 activated 的最小间隔；双击的第二次点击落在窗口内被吞掉。 */
const CLICK_GUARD_MS = 350;
/** 每次 timeupdate 都要扫一遍队列，节流到 250ms。 */
const PREVIEW_TICK_MS = 250;
/** 播放模式：0 列表循环、1 单曲循环、2 随机、3 顺序。 */
const MODE_LIST_LOOP = 0;

let desired: Settings = normalizeSettings(DEFAULT_SETTINGS);
let writes: Promise<unknown> = Promise.resolve();
let disposed = false;
/** 每次 activate 递增；异步回调用它判断自己是否属于当前这一轮启用。 */
let generation = 0;
let vipCache: VipCache = normalizeVipCache(null);
let vipRequest: Promise<void> | null = null;
let effectiveSpeed: SpeedResolution = UNKNOWN_SPEED;

interface ActiveTrack {
  identity: string;
  durationMs: number;
  previewShown: boolean;
}

let activeTrack: ActiveTrack | null = null;
let lastActivated = { key: '', at: 0 };
let previewTickAt = 0;

/** 速刷模式的会话内开关：只在播放页按钮上切换，不持久化，重启后默认关闭。 */
let speedrunActive = false;
/** 速刷数据缓存：hash → 高潮区间列表（空数组表示该曲目没有高潮数据）；可跨启用轮次复用。 */
const climaxCache = new Map<string, SpeedInterval[]>();
/** 在途的 songClimax 拉取，按 hash 去重；不同曲目并发互不阻塞，避免快速切歌时新歌等满重试节流。 */
const climaxPending = new Set<string>();

interface SpeedTrack {
  /** 绑定曲目的身份（track.id，空时用 hash 兜底）；跨歌换绑靠它与实时快照比对。 */
  identity: string;
  hash: string;
  segments: SpeedInterval[];
  /** 起播跳转已尝试的次数；加载期不发起 seek 也不消耗预算，起播后按节流重试。 */
  seekAttempts: number;
  lastSeekAt: number;
  skipped: boolean;
  /** 本曲目高潮数据的最近一次拉取时间，失败重试按它节流。 */
  lastFetchAt: number;
}

let speedTrack: SpeedTrack | null = null;

/**
 * 「MV音频」会话内绑定：用户在音质面板点选后，仅对当前曲目 + 当前音质档生效；
 * 换歌、改选其它音质或解析失败都会解除。不持久化。
 */
interface MvBinding {
  /** 曲目 hash（小写）；与解析器上下文 track.hash 对齐。 */
  hash: string;
  /** 绑定时选择的音质档（宿主 m_quality 偏好），用户改选音质即解除。 */
  quality: string;
}

let mvBinding: MvBinding | null = null;

const clone = (value: Settings): Record<string, JsonValue> => ({ ...value });

const currentQueueRows = (ctx: EchoPluginContext): QueueRow[] => {
  const queue = ctx.player.queue;
  const snapshot = toArray<{
    key?: unknown;
    count?: unknown;
    currentIndex?: unknown;
    active?: unknown;
  }>(ctx.playlist.snapshot);
  let active: { count?: unknown; currentIndex?: unknown } | null = null;
  for (const entry of snapshot) if (entry && entry.active === true) active = entry;
  if (!active) return [];
  const count = Math.max(0, Math.floor(Number(active.count)));
  const rows: QueueRow[] = [];
  for (let index = 0; index < count; index += 1) {
    const row = queue.row(index);
    if (row) rows.push(row as QueueRow);
  }
  return rows;
};

const activeQueueIndex = (ctx: EchoPluginContext): number => {
  for (const entry of toArray<{ currentIndex?: unknown; active?: unknown }>(
    ctx.playlist.snapshot,
  )) {
    if (entry && entry.active === true) {
      const index = Number(entry.currentIndex);
      return Number.isInteger(index) ? index : -1;
    }
  }
  return -1;
};

/**
 * 曲目身份：track.id 优先、hash 兜底。宿主 clock.trackSeq 恒为 "0"
 * （PlaybackService 从不自增 m_sequence），不能用于区分曲目，
 * 绑定与去重一律比对曲目自身字段。
 */
const trackIdentity = (snapshot: PlaybackSnapshot | null | undefined): string => {
  if (!snapshot || !snapshot.hasTrack) return '';
  const id = String(snapshot.track?.id ?? '');
  return id || String(snapshot.track?.hash ?? '');
};

const snapshotTrack = (ctx: EchoPluginContext): { identity: string; durationMs: number } | null => {
  const snapshot = ctx.player.snapshot;
  if (!snapshot || !snapshot.hasTrack) return null;
  const durationMs = Number(snapshot.durationMs);
  return {
    identity: trackIdentity(snapshot),
    durationMs: Number.isFinite(durationMs) ? durationMs : 0,
  };
};

const rememberTrack = (ctx: EchoPluginContext): void => {
  const track = snapshotTrack(ctx);
  if (!track) {
    activeTrack = null;
    return;
  }
  if (activeTrack && activeTrack.identity === track.identity) {
    if (track.durationMs > 0) activeTrack.durationMs = track.durationMs;
    return;
  }
  activeTrack = { identity: track.identity, durationMs: track.durationMs, previewShown: false };
  previewTickAt = 0;
};

const nextTrackHint = (ctx: EchoPluginContext): NextTrackHint | null => {
  const snapshot = ctx.player.snapshot;
  if (!snapshot) return null;
  const rows = currentQueueRows(ctx);
  if (snapshot.personalFm) {
    return pickFmNext(rows, activeQueueIndex(ctx), snapshot.fm?.sideTracks);
  }
  const mode = Number(snapshot.playMode);
  return pickNextTrack(rows, activeQueueIndex(ctx), Number.isFinite(mode) ? mode : MODE_LIST_LOOP);
};

const refreshSpeed = (ctx: EchoPluginContext): void => {
  // 缓存可能属于上一个账号：只有当前登录账号的缓存才参与自动识别。
  const account = ctx.kugou.account;
  const usable =
    account && account.loggedIn && vipCache.userId === account.userId ? vipCache : null;
  effectiveSpeed = resolveSpeed(
    usable?.detail ?? null,
    usable?.listeningSpeed ?? null,
    Date.now(),
    desired.vipTier,
  );
};

const settled = <T>(operation: EchoPluginOperation<T>) =>
  awaitOperation(operation).then(
    (value) => ({ ok: true as const, value }),
    () => ({ ok: false as const, value: null }),
  );

const loadVipDetail = (ctx: EchoPluginContext): void => {
  if (disposed || vipRequest || !ctx.active) return;
  const account = ctx.kugou.account;
  if (!account || !account.loggedIn) return;
  const userId = account.userId;
  const round = generation;
  const now = Date.now();
  const current = vipCache.userId === userId ? vipCache : null;
  if (
    current &&
    current.detail &&
    current.listeningSpeed !== null &&
    now - current.fetchedAt < VIP_CACHE_TTL_MS
  ) {
    refreshSpeed(ctx);
    return;
  }
  const request = Promise.all([
    settled(ctx.kugou.request('userVipDetail', {})),
    settled(ctx.kugou.request('userGradeInfo', {})),
  ])
    .then(([detailResult, gradeResult]) => {
      // 请求在途时可能停用/重新启用或切换账号；旧一轮的结果不能写进当前缓存。
      if (round !== generation || disposed || ctx.kugou.account.userId !== userId) return;
      if (!detailResult.ok && !gradeResult.ok) return;
      const detail =
        detailResult.ok &&
        detailResult.value &&
        typeof detailResult.value === 'object' &&
        !Array.isArray(detailResult.value)
          ? (detailResult.value as unknown as Record<string, unknown>)
          : (current?.detail ?? null);
      // userGradeInfo.listening_speed 是服务端直接下发的 p_speed，优先于结构推断。
      const listeningSpeed = gradeResult.ok
        ? normalizeListeningSpeed(gradeResult.value?.listening_speed)
        : (current?.listeningSpeed ?? null);
      vipCache = normalizeVipCache({
        userId,
        fetchedAt: Date.now(),
        detail,
        listeningSpeed,
      });
      refreshSpeed(ctx);
      if (ctx.active) ctx.ui.setState(statePayload(ctx));
      return awaitOperation(ctx.io.writeValue(VIP_STORAGE_KEY, vipCache as unknown as JsonValue));
    })
    .then(
      () => undefined,
      () => undefined,
    );
  vipRequest = request;
  void request.then(() => {
    if (vipRequest !== request) return;
    vipRequest = null;
    // 请求期间切换了账号：旧结果已作废，为新账号补发一次。
    if (
      !disposed &&
      ctx.active &&
      ctx.kugou.account.loggedIn &&
      ctx.kugou.account.userId !== userId
    )
      loadVipDetail(ctx);
  });
};

const showPreview = (ctx: EchoPluginContext): void => {
  if (!desired.nextPreview || !activeTrack || activeTrack.previewShown) return;
  const now = Date.now();
  if (now - previewTickAt < PREVIEW_TICK_MS) return;
  previewTickAt = now;
  const snapshot = ctx.player.snapshot;
  const durationMs = Number(snapshot?.durationMs);
  if (Number.isFinite(durationMs) && durationMs > 0) activeTrack.durationMs = durationMs;
  const position = Number(snapshot?.positionMs ?? ctx.player.positionMs);
  if (!shouldPreview(position, activeTrack.durationMs, false)) return;
  const hint = nextTrackHint(ctx);
  // 队列/FM 数据尚未就绪时留到下一次 timeupdate 再试，而不是提前放弃。
  if (!hint) return;
  activeTrack.previewShown = true;
  void ctx.toast.info(previewMessage(hint), { durationMs: 3000 });
};

const showCompletionExperience = (ctx: EchoPluginContext): void => {
  if (!desired.completionExp) return;
  const snapshot = ctx.player.snapshot;
  const reported = Number(snapshot?.durationMs);
  const durationMs =
    Number.isFinite(reported) && reported > 0 ? reported : (activeTrack?.durationMs ?? 0);
  if (!(durationMs > 0)) return;
  const points = estimateExperience(durationMs, effectiveSpeed.multiplier);
  if (points <= 0) return;
  void ctx.toast.success(experienceMessage(points), { durationMs: 3000 });
};

// ── 速刷模式：每首歌从高潮段起播，高潮结束后自动切下一首 ──

const statePayload = (ctx: EchoPluginContext): Record<string, JsonValue> => ({
  ...clone(desired),
  speedrunActive,
  mvActive: mvBindingActive(ctx),
  vipSpeed: effectiveSpeed.multiplier,
  vipSpeedKnown: effectiveSpeed.known,
  vipTierResolved: effectiveSpeed.tier,
  vipSpeedSource: effectiveSpeed.source,
});

const currentTrackIdentity = (ctx: EchoPluginContext): string => trackIdentity(ctx.player.snapshot);

/** 用「当前」曲目时长从缓存的区间列表里挑出本曲目实际使用的高潮段。 */
const pickedSegment = (ctx: EchoPluginContext, track: SpeedTrack): SpeedInterval | null => {
  const durationMs = Number(ctx.player.snapshot?.durationMs);
  return pickSpeedInterval(track.segments, Number.isFinite(durationMs) ? durationMs : 0);
};

const jumpToClimaxStart = (ctx: EchoPluginContext): void => {
  const track = speedTrack;
  if (!track || !speedrunActive || disposed) return;
  const snapshot = ctx.player.snapshot;
  if (!snapshot || !snapshot.hasTrack) return;
  if (currentTrackIdentity(ctx) !== track.identity) return;
  // 加载期宿主会静默丢弃 seek（PlaybackService::seek 在 m_loading 时直接返回），
  // 此时既不发起也不消耗重试预算，等起播后的 timeupdate 再试。
  if (snapshot.loading || snapshot.displayState === 'loading') return;
  const segment = pickedSegment(ctx, track);
  if (!segment) return;
  const position = Number(snapshot.positionMs);
  if (!shouldJumpToStart(Number.isFinite(position) ? position : -1, segment)) return;
  track.seekAttempts += 1;
  track.lastSeekAt = Date.now();
  void awaitOperation(ctx.player.seek(segment.startMs)).then(
    () => undefined,
    () => undefined,
  );
};

const fetchClimax = (ctx: EchoPluginContext, hash: string): void => {
  if (disposed || climaxPending.has(hash) || !ctx.active) return;
  const round = generation;
  climaxPending.add(hash);
  const request = awaitOperation(ctx.kugou.request('songClimax', { hash }))
    .then((response) => {
      if (round !== generation || disposed) return;
      const segments = parseClimaxSegments(response);
      // Map 保持插入序，超限时淘汰最旧的 hash。
      climaxCache.delete(hash);
      climaxCache.set(hash, segments);
      while (climaxCache.size > SPEEDRUN_CACHE_LIMIT) {
        const oldest = climaxCache.keys().next().value;
        if (oldest === undefined) break;
        climaxCache.delete(oldest);
      }
      if (speedTrack && speedTrack.hash === hash) {
        speedTrack.segments = segments;
        jumpToClimaxStart(ctx);
      }
      return undefined;
    })
    .then(
      () => undefined,
      () => undefined,
    );
  void request.then(() => {
    climaxPending.delete(hash);
  });
};

const beginSpeedTrack = (ctx: EchoPluginContext): void => {
  speedTrack = null;
  if (!speedrunActive || disposed || !ctx.active) return;
  const snapshot = ctx.player.snapshot;
  const hash = String(snapshot?.track?.hash ?? '');
  if (!snapshot || !snapshot.hasTrack || !/^[0-9a-fA-F]{32}$/.test(hash)) return;
  speedTrack = {
    identity: trackIdentity(snapshot),
    hash,
    segments: climaxCache.get(hash) ?? [],
    seekAttempts: 0,
    lastSeekAt: 0,
    skipped: false,
    lastFetchAt: Date.now(),
  };
  if (speedTrack.segments.length > 0) jumpToClimaxStart(ctx);
  else fetchClimax(ctx, hash);
};

const runSpeedTick = (ctx: EchoPluginContext): void => {
  if (!speedrunActive || disposed) return;
  // MV 音频与录音室音轨时长/时间轴不同：MV 绑定期间暂停速刷的跳转与切歌判定。
  if (mvBindingActive(ctx)) return;
  const identity = currentTrackIdentity(ctx);
  if (!identity) {
    speedTrack = null;
    return;
  }
  // 绑定与实时快照按曲目身份逐拍核对：trackchange 时序再怎么飘，
  // 最迟到下一次 timeupdate 也会换绑到当前曲目。
  if (!speedTrack || speedTrack.identity !== identity) {
    beginSpeedTrack(ctx);
    return;
  }
  const track = speedTrack;
  if (track.segments.length === 0) {
    // 数据拉取失败时按 10s 节流重试；确认过没有高潮数据的曲目不再重试。
    if (
      !climaxCache.has(track.hash) &&
      !climaxPending.has(track.hash) &&
      Date.now() - track.lastFetchAt >= 10000
    ) {
      track.lastFetchAt = Date.now();
      fetchClimax(ctx, track.hash);
    }
    return;
  }
  const snapshot = ctx.player.snapshot;
  const position = Number(snapshot?.positionMs);
  const finitePosition = Number.isFinite(position) ? position : -1;
  const segment = pickedSegment(ctx, track);
  if (!segment) return;
  if (shouldJumpToStart(finitePosition, segment)) {
    // 回到高潮起点之前（单曲循环重播 / 手动回退）：重新允许跳转与切歌。
    track.skipped = false;
  } else if (!shouldSkipClimax(finitePosition, segment)) {
    // 跳转已落地（位于所选高潮段内）：重置重试预算，重播时还能再跳。
    track.seekAttempts = 0;
  }
  // 加载期 seek 会被宿主忽略（曲目仍停在 0 附近），起播后按节流重试几次。
  if (
    track.seekAttempts < SPEEDRUN_SEEK_ATTEMPTS &&
    shouldJumpToStart(finitePosition, segment) &&
    Date.now() - track.lastSeekAt >= SPEEDRUN_SEEK_RETRY_MS
  ) {
    jumpToClimaxStart(ctx);
    return;
  }
  if (!track.skipped && shouldSkipClimax(finitePosition, segment)) {
    track.skipped = true;
    void awaitOperation(ctx.player.next()).then(
      () => undefined,
      () => undefined,
    );
  }
};

const setSpeedrunActive = (ctx: EchoPluginContext, active: boolean): void => {
  if (speedrunActive === active) return;
  speedrunActive = active;
  speedTrack = null;
  if (ctx.active) ctx.ui.setState(statePayload(ctx));
  if (active) {
    beginSpeedTrack(ctx);
    void ctx.toast.info('速刷模式已开启：每首歌从高潮段播放', { durationMs: 3000 });
  } else {
    void ctx.toast.info('已退出速刷模式', { durationMs: 3000 });
  }
};

// ── MV音频：音质面板注入的「MV音频」通过音频源解析器接管当前曲目 ──

/** 注入排查日志（仅 MV音频开启时由注入器按状态变化上报），落在插件存储里。 */
const MV_DIAG_KEY = 'mv-diag';
const mvDiag: JsonValue[] = [];
const pushMvDiag = (ctx: EchoPluginContext, payload: Record<string, unknown>): void => {
  if (mvDiag.length >= 60) mvDiag.splice(0, mvDiag.length - 40);
  mvDiag.push({ at: Date.now(), ...payload } as unknown as JsonValue);
  if (!ctx.active) return;
  void awaitOperation(ctx.io.writeValue(MV_DIAG_KEY, mvDiag as unknown as JsonValue)).then(
    () => undefined,
    () => undefined,
  );
};

/** 当前快照的曲目 hash（小写）；解析器上下文 track.hash 也用同一形式比对。 */
const mvTrackHash = (snapshot: PlaybackSnapshot | null | undefined): string =>
  snapshot && snapshot.hasTrack ? String(snapshot.track?.hash ?? '').toLowerCase() : '';

const mvBindingActive = (ctx: EchoPluginContext): boolean => {
  if (!mvBinding) return false;
  const snapshot = ctx.player.snapshot;
  if (!snapshot || !snapshot.hasTrack) return false;
  return (
    mvTrackHash(snapshot) === mvBinding.hash && String(snapshot.quality ?? '') === mvBinding.quality
  );
};

const clearMvBinding = (ctx: EchoPluginContext): void => {
  if (!mvBinding) return;
  mvBinding = null;
  if (ctx.active) ctx.ui.setState(statePayload(ctx));
};

/** 重新解析当前曲目音源：有队列行时重播该行（宿主 retry 同款路径），否则停后重播。 */
const reloadCurrentSource = (ctx: EchoPluginContext): void => {
  const index = activeQueueIndex(ctx);
  if (index >= 0) {
    void awaitOperation(ctx.player.playIndex(index)).then(
      () => undefined,
      () => undefined,
    );
    return;
  }
  void awaitOperation(ctx.player.control('stop'))
    .then(() => awaitOperation(ctx.player.play()))
    .then(
      () => undefined,
      () => undefined,
    );
};

/**
 * 音质面板「MV音频」行点击：会话内、仅当前曲目生效。
 * 与宿主音质选项一致——已选中时再点击无效果（退出 MV 请改选任一普通音质）。
 */
const setMvAudioActive = (ctx: EchoPluginContext): void => {
  if (!desired.mvAudio) return;
  if (mvBindingActive(ctx)) return;
  const snapshot = ctx.player.snapshot;
  if (!snapshot || !snapshot.hasTrack) return;
  const hash = mvTrackHash(snapshot);
  const songId = Number(snapshot.track?.songId ?? 0);
  if (!/^[0-9a-f]{32}$/.test(hash) || !Number.isFinite(songId) || songId <= 0) {
    void ctx.toast.info('当前歌曲没有可用的 MV 音频', { durationMs: 3000 });
    return;
  }
  if (String(snapshot.effect ?? 'none') !== 'none') {
    void ctx.toast.info('请先关闭歌曲音效再使用 MV 音频', { durationMs: 3000 });
    return;
  }
  mvBinding = { hash, quality: String(snapshot.quality ?? '') };
  if (ctx.active) ctx.ui.setState(statePayload(ctx));
  reloadCurrentSource(ctx);
};

/** 换歌 / 改选其它音质时解除绑定（解析器随之让位给宿主目录音源）。 */
const syncMvBinding = (ctx: EchoPluginContext): void => {
  if (!mvBinding || mvBindingActive(ctx)) return;
  clearMvBinding(ctx);
};

/**
 * 解析 MV 音频源（与宿主 MV 兜底同链路）：songMv → 候选哈希 → videoUrl。
 * 失败时解除绑定并提示，宿主会回退到普通目录音源。
 */
const resolveMvAudio = async (
  ctx: EchoPluginContext,
  context: AudioSourceContext,
): Promise<AudioSourceValue | null> => {
  const ask = async <T>(operation: EchoPluginOperation<T>): Promise<T | null> => {
    if (!context.request.track(operation)) return null;
    try {
      return await awaitOperation(operation);
    } catch {
      return null;
    }
  };
  const songId = Number(context.track?.songId ?? 0);
  if (!Number.isFinite(songId) || songId <= 0) {
    clearMvBinding(ctx);
    void ctx.toast.info('当前歌曲没有可用的 MV 音频', { durationMs: 3000 });
    return null;
  }
  const videos = await ask(ctx.kugou.request('songMv', { mixSongId: String(songId) }));
  const video = pickMvVideo(toArray<MvVideo>(videos));
  if (!video) {
    clearMvBinding(ctx);
    void ctx.toast.info('当前歌曲没有可用的 MV 音频，继续使用普通音源', { durationMs: 3000 });
    return null;
  }
  const hashes = collectMvHashes(video, 4);
  const responses = await Promise.all(
    hashes.map((hash) => ask(ctx.kugou.request('videoUrl', { hash }))),
  );
  const urls: string[] = [];
  for (const response of responses)
    for (const url of usableMvUrls(response)) if (!urls.includes(url)) urls.push(url);
  if (urls.length === 0) {
    clearMvBinding(ctx);
    void ctx.toast.info('MV 音频地址获取失败，继续使用普通音源', { durationMs: 3000 });
    return null;
  }
  const list = urls.slice(0, 6);
  return {
    urls: list,
    sources: list.map((url) => ({ url, audioTrackId: 0 })),
    sourceKind: 'mv',
  };
};

const registerSingleClick = (ctx: EchoPluginContext): EchoPluginRegistration | null => {
  return ctx.ui.parts.observe(
    'single-click',
    { role: 'song.row' },
    (event) => {
      if (!desired.singleClick || event.type !== 'event' || event.event !== 'activated') return;
      const part = event.part;
      if (!part || !part.valid || !part.visible) return;
      const key = `${part.id}:${part.key}`;
      const now = Date.now();
      if (key === lastActivated.key && now - lastActivated.at < CLICK_GUARD_MS) return;
      lastActivated = { key, at: now };
      void part.invoke('play');
    },
    false,
  );
};

export function activate(ctx: EchoPluginContext) {
  disposed = false;
  generation += 1;
  // 插件可能在同一次会话里被停用再启用；上一轮的曲目/节流状态必须丢弃，
  // 否则新会话的第一首歌会被旧 seq 或旧时间戳误判。
  activeTrack = null;
  lastActivated = { key: '', at: 0 };
  previewTickAt = 0;
  // 速刷是会话内开关：重新启用后回到未激活态；hash 键的高潮缓存可复用。
  speedrunActive = false;
  speedTrack = null;
  return Promise.all([
    awaitOperation(ctx.io.readValue(STORAGE_KEY)),
    awaitOperation(ctx.io.readValue(VIP_STORAGE_KEY)),
  ]).then(([stored, storedVip]) => {
    desired = normalizeSettings(stored);
    vipCache = normalizeVipCache(storedVip);
    if (!ctx.active) return;
    refreshSpeed(ctx);
    ctx.ui.setState(statePayload(ctx));

    const save = (value: Record<string, JsonValue>) => {
      desired = normalizeSettings(value);
      refreshSpeed(ctx);
      // 切回自动识别时补一次刷新；缓存新鲜时 loadVipDetail 会直接复用。
      if (desired.vipTier === 'auto') loadVipDetail(ctx);
      // 开关被关掉时连会话内的速刷激活态一起退出，避免按钮隐藏了模式还在跑。
      if (!desired.speedrun) {
        speedrunActive = false;
        speedTrack = null;
      }
      // MV音频开关关闭时解除绑定并退出 MV 播放（注入行随特性开关撤下）。
      if (!desired.mvAudio && mvBinding) {
        const wasPlaying = mvBindingActive(ctx);
        mvBinding = null;
        if (wasPlaying) reloadCurrentSource(ctx);
      }
      const persisted = clone(desired);
      const next = writes
        .then(() =>
          awaitOperation(ctx.io.writeValue(STORAGE_KEY, persisted as unknown as JsonValue)),
        )
        .then(() => {
          if (ctx.active) ctx.ui.setState(statePayload(ctx));
          return persisted;
        });
      writes = next.catch(() => undefined);
      return next;
    };

    ctx.registerCommand('miaomiao.get', () => clone(desired));
    ctx.registerCommand('miaomiao.patch', (args) => save({ ...desired, ...args }));
    ctx.registerCommand('miaomiao.reset', () => save(clone(normalizeSettings(DEFAULT_SETTINGS))));
    ctx.registerCommand('miaomiao.speedrun', (args) => {
      setSpeedrunActive(ctx, !!(args as Record<string, unknown> | undefined)?.active);
      return undefined;
    });
    ctx.registerCommand('miaomiao.mvAudio', () => {
      // 与宿主一致：已选中项再点击无效果，因此只处理「进入 MV」。
      setMvAudioActive(ctx);
      return undefined;
    });
    // MV 注入排查用：注入器在状态变化时上报一条，落在插件存储里便于诊断。
    ctx.registerCommand('miaomiao.diag', (args) => {
      pushMvDiag(ctx, (args && typeof args === 'object' ? args : {}) as Record<string, unknown>);
      return undefined;
    });

    if (!ctx.ui.registerSettings('qml/Settings.qml')) throw new Error('无法注册设置面板');

    const contribution = ctx.ui.parts.contribute(
      'quick-to-bottom',
      { role: 'scroll.container' },
      {
        operation: 'insert',
        position: 'foreground',
        component: 'qml/QuickToBottom.qml',
      },
    );
    if (!contribution) throw new Error(ctx.ui.parts.errorMessage);

    const speedrunContribution = ctx.ui.parts.contribute(
      'speed-run',
      { role: 'playback.page' },
      {
        operation: 'insert',
        position: 'foreground',
        component: 'qml/SpeedRun.qml',
      },
    );
    if (!speedrunContribution) throw new Error(ctx.ui.parts.errorMessage);

    // 音质弹层没有插件 UI 扩展点：挂不可见的注入器，在弹层出现时把「MV音频」行
    // 插到宿主音质列表末尾（见 MvQualityInjector.qml）。音质弹层可从主窗口底栏
    // 与播放页底栏两处打开，而 part 不可见时宿主会销毁贡献项，因此两个入口各挂一份。
    const mvPageContribution = ctx.ui.parts.contribute(
      'mv-quality-page',
      { role: 'playback.page' },
      {
        operation: 'insert',
        position: 'foreground',
        component: 'qml/MvQualityInjector.qml',
      },
    );
    if (!mvPageContribution) throw new Error(ctx.ui.parts.errorMessage);
    const mvWindowContribution = ctx.ui.parts.contribute(
      'mv-quality-window',
      { role: 'background.window' },
      {
        operation: 'insert',
        position: 'foreground',
        component: 'qml/MvQualityInjector.qml',
      },
    );
    if (!mvWindowContribution) throw new Error(ctx.ui.parts.errorMessage);

    // 「MV音频」经 before-catalog 解析器接管当前曲目；未绑定/改选音质时让位给宿主目录音源。
    ctx.player.audioSource.registerResolver('miaomiao-mv', {
      order: 100,
      position: 'before-catalog',
      match: (context) => {
        if (!desired.mvAudio || !mvBinding) return false;
        if (String(context.track?.hash ?? '').toLowerCase() !== mvBinding.hash) return false;
        // 宿主改选音质/音效走 refreshCurrentSource（forceReload=true），
        // playIndex 重播与失败恢复不带该标记；据此把「用户主动改回普通音源」与
        // 「本次 MV 重载」区分开，并在退出时立即解除绑定。
        if (context.forceReload === true) {
          clearMvBinding(ctx);
          return false;
        }
        if (String(context.quality ?? '') !== mvBinding.quality) return false;
        return String(context.effect ?? 'none') === 'none';
      },
      resolve: (context) => resolveMvAudio(ctx, context),
    });

    // 观察不到歌曲行（旧宿主）时该开关静默不生效，其余功能继续可用。
    registerSingleClick(ctx);

    ctx.player.on(
      'miaomiao-preview',
      'timeupdate',
      () => {
        syncMvBinding(ctx);
        runSpeedTick(ctx);
        if (!desired.nextPreview || !activeTrack) return;
        showPreview(ctx);
      },
      false,
    );

    ctx.player.on(
      'miaomiao-track',
      'trackchange',
      () => {
        rememberTrack(ctx);
        syncMvBinding(ctx);
        beginSpeedTrack(ctx);
        // 每首歌检查一次会员缓存是否过期；10 分钟 TTL 内直接复用。
        loadVipDetail(ctx);
      },
      true,
    );

    ctx.player.on(
      'miaomiao-ended',
      'ended',
      () => {
        showCompletionExperience(ctx);
        activeTrack = null;
      },
      false,
    );

    rememberTrack(ctx);
    loadVipDetail(ctx);

    const onAccountChanged = (): void => {
      vipCache = normalizeVipCache(null);
      refreshSpeed(ctx);
      if (ctx.active) ctx.ui.setState(statePayload(ctx));
      loadVipDetail(ctx);
    };
    ctx.kugou.accountChanged.connect(onAccountChanged);
    const onSessionInvalidated = (): void => {
      vipCache = normalizeVipCache(null);
      refreshSpeed(ctx);
      if (ctx.active) ctx.ui.setState(statePayload(ctx));
    };
    ctx.sessionInvalidated.connect(onSessionInvalidated);

    ctx.onDispose(() => {
      disposed = true;
      ctx.kugou.accountChanged.disconnect(onAccountChanged);
      ctx.sessionInvalidated.disconnect(onSessionInvalidated);
    });
  });
}

export function deactivate() {
  disposed = true;
  // 保留 writes 链：停用前在途的写入必须先于下次启用的写入落盘，否则旧值会覆盖新值。
  // 允许下次启用重新发起会员查询；旧请求的回调会因 disposed/userId 校验自行作废。
  vipRequest = null;
  effectiveSpeed = UNKNOWN_SPEED;
  activeTrack = null;
  previewTickAt = 0;
  // 速刷是会话内状态；在途的高潮请求回调会因 generation/disposed 校验自行作废。
  speedrunActive = false;
  speedTrack = null;
  climaxPending.clear();
  // MV音频绑定同样是会话内状态；解析器随作用域销毁一并失效。
  mvBinding = null;
}
