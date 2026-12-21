import {
  awaitOperation,
  type AudioSourceContext,
  type AudioSourceValue,
  type EchoPluginAction,
  type EchoPluginContext,
  type EchoPluginDialog,
  type EchoPluginOperation,
  type EchoPluginRegistration,
  type EchoUiContribution,
  type JsonValue,
  type PlaybackSnapshot,
} from 'echo:plugin-sdk';
import {
  DEFAULT_SETTINGS,
  PREVIEW_LEAD_MS,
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
  SPEEDRUN_SEEK_ATTEMPTS,
  SPEEDRUN_SEEK_RETRY_MS,
  climaxSegmentsFromModel,
  pickSpeedInterval,
  shouldJumpToStart,
  shouldSkipClimax,
} from './speedrun';
import { collectMvHashes, pickMvVideo, usableMvUrls, type MvVideo } from './mv';
import {
  mergeQuickRow,
  normalizeQuickRows,
  quickErrorMessage,
  quickRowViews,
  type QuickRow,
} from './quickswitch';

const STORAGE_KEY = 'settings';
const VIP_STORAGE_KEY = 'vip-cache';
/** 同一首歌里两次 activated 的最小间隔；双击的第二次点击落在窗口内被吞掉。 */
const CLICK_GUARD_MS = 350;
/** 每次 timeupdate 都要扫一遍队列，节流到 250ms。 */
const PREVIEW_TICK_MS = 250;
/** 播放模式：0 列表循环、1 单曲循环、2 随机、3 顺序（PlaybackService.h:147-152 的 PlayMode）。 */
const MODE_LIST_LOOP = 0;
const MODE_SINGLE_LOOP = 1;

let desired: Settings = normalizeSettings(DEFAULT_SETTINGS);
let writes: Promise<unknown> = Promise.resolve();
let disposed = false;
/** 每次 activate 递增；异步回调用它判断自己是否属于当前这一轮启用。 */
let generation = 0;
/** 每轮激活 / 停用递增；拦截 disable → re-enable 之间排队的旧命令和 promise。 */
let sessionEpoch = 0;
let vipCache: VipCache = normalizeVipCache(null);
let vipRequest: Promise<void> | null = null;
let effectiveSpeed: SpeedResolution = UNKNOWN_SPEED;

interface ActiveTrack {
  identity: string;
  durationMs: number;
  previewShown: boolean;
  /** 上一次可观测位置（ms）；-1 表示本轮还没读到过位置。仅用于单曲循环的回绕判定。 */
  lastPositionMs: number;
}

let activeTrack: ActiveTrack | null = null;
let lastActivated = { key: '', at: 0 };
let previewTickAt = 0;

/** 速刷模式的会话内开关：只在播放页按钮上切换，不持久化，重启后默认关闭。 */
let speedrunActive = false;

interface SpeedTrack {
  /** 绑定曲目的身份（track.id，空时用 hash 兜底）；跨歌换绑靠它与实时快照比对。 */
  identity: string;
  /** 起播跳转已尝试的次数；加载期不发起 seek 也不消耗预算，起播后按节流重试。 */
  seekAttempts: number;
  lastSeekAt: number;
  skipped: boolean;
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

/**
 * 「快捷开关」弹窗的会话内状态：目录只随订阅存在，关窗即丢；
 * `quickOpening` 覆盖「弹窗正文正在异步构造」这段窗口，避免连点叠加弹窗。
 */
let quickRows: QuickRow[] = [];
let quickWatch: EchoPluginRegistration | null = null;
let quickDialog: EchoPluginDialog | null = null;
let quickOpening = false;
/** 正在写入的安装实例；宿主保存期间禁止再次提交。 */
let quickPending = '';

interface RegistrationSlot<T extends { dispose(): void }> {
  current: T | null;
  epoch: number;
}

const registrationSlot = <T extends { dispose(): void }>(): RegistrationSlot<T> => ({
  current: null,
  epoch: 0,
});

const singleClickSlot = registrationSlot<EchoPluginRegistration>();
const quickToBottomSlot = registrationSlot<EchoUiContribution>();
const speedrunSlot = registrationSlot<EchoUiContribution>();
const mvPageSlot = registrationSlot<EchoUiContribution>();
const mvWindowSlot = registrationSlot<EchoUiContribution>();
const mvAudioSourceSlot = registrationSlot<EchoPluginRegistration>();
const previewSlot = registrationSlot<EchoPluginRegistration>();
const trackSlot = registrationSlot<EchoPluginRegistration>();
const climaxSlot = registrationSlot<EchoPluginRegistration>();
const endedSlot = registrationSlot<EchoPluginRegistration>();
const quickSwitchSlot = registrationSlot<EchoPluginAction>();

let accountChangedHandler: (() => void) | null = null;
let sessionInvalidatedHandler: (() => void) | null = null;
let vipListenersEpoch = 0;
let vipContext: EchoPluginContext | null = null;

function disposeSlot<T extends { dispose(): void }>(slot: RegistrationSlot<T>): void {
  if (!slot.current) return;
  slot.epoch += 1;
  slot.current.dispose();
  slot.current = null;
}

function syncSlot<T extends { dispose(): void }>(
  slot: RegistrationSlot<T>,
  wanted: boolean,
  create: (token: number) => T | null,
): void {
  if (!wanted) {
    disposeSlot(slot);
    return;
  }
  if (slot.current) return;
  const token = ++slot.epoch;
  slot.current = create(token);
}

const clone = (value: Settings): Record<string, JsonValue> => ({ ...value });

/**
 * 当前播放列表：宿主的 `active` 就是 `key == activeKey()`（EchoPluginPlaylist.cpp:34），
 * 正常只有一个；出现多个也只认最后一个，让行集与序号共用同一判定，
 * 否则 rows[currentIndex] 会跨列表取行，预告直接指错歌。
 */
const activePlaylist = (
  ctx: EchoPluginContext,
): { count?: unknown; currentIndex?: unknown } | null => {
  let active: { count?: unknown; currentIndex?: unknown } | null = null;
  for (const entry of toArray<{ count?: unknown; currentIndex?: unknown; active?: unknown }>(
    ctx.playlist.snapshot,
  ))
    if (entry && entry.active === true) active = entry;
  return active;
};

const currentQueueRows = (ctx: EchoPluginContext): QueueRow[] => {
  const queue = ctx.player.queue;
  const active = activePlaylist(ctx);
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
  const active = activePlaylist(ctx);
  if (!active) return -1;
  const index = Number(active.currentIndex);
  return Number.isInteger(index) ? index : -1;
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
  activeTrack = {
    identity: track.identity,
    durationMs: track.durationMs,
    previewShown: false,
    lastPositionMs: -1,
  };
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
  const session = sessionEpoch;
  const now = Date.now();
  const current = vipCache.userId === userId ? vipCache : null;
  // 新鲜度只看「同一个 userId + 时间窗」：旧判定还要求 detail 与 listening_speed 同时到位，
  // 而免费/降级账号的 userGradeInfo 根本没有 listening_speed（settings.ts 的 resolveSpeed
  // 本来就有「只有 detail」这条降级路径），于是这类账号每一首歌、每一次激活都重发两个请求。
  if (current && now - current.fetchedAt < VIP_CACHE_TTL_MS) {
    refreshSpeed(ctx);
    return;
  }
  const request = Promise.all([
    settled(ctx.kugou.request('userVipDetail', {})),
    settled(ctx.kugou.request('userGradeInfo', {})),
  ])
    .then(([detailResult, gradeResult]) => {
      // 请求在途时可能停用/重新启用或切换账号；旧一轮的结果不能写进当前缓存。
      if (
        round !== generation ||
        session !== sessionEpoch ||
        disposed ||
        ctx.kugou.account.userId !== userId
      )
        return;
      if (!detailResult.ok && !gradeResult.ok) {
        // 彻底失败也要留下时间戳，否则零退避：每次 trackchange / 激活都重发一对请求。
        // 只写内存、不写盘——网络抖动不该被固化成持久缓存；字段沿用旧值，
        // 空壳经 resolveSpeed 解析出的结果与「无缓存」逐字段相同（UNKNOWN_SPEED 兜底），
        // 所以退避不会改变识别结论，只减少请求次数。
        vipCache = normalizeVipCache({
          userId,
          fetchedAt: Date.now(),
          detail: current?.detail ?? null,
          listeningSpeed: current?.listeningSpeed ?? null,
        });
        refreshSpeed(ctx);
        return;
      }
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
      session === sessionEpoch &&
      ctx.active &&
      ctx.kugou.account.loggedIn &&
      ctx.kugou.account.userId !== userId
    )
      loadVipDetail(ctx);
  });
};

/**
 * 单曲循环的回绕判定。宿主在 LoopFile 下由 `restart_loop_if_enabled` 就地重启解码并跳过
 * `mark_playback_idle_after_end`（crates/echo-audio/src/lib.rs:1108-1112、:793-816），
 * 于是这一轮既不发 `ended`（EchoPluginPlayer.cpp:120 只在 playbackEnded 时派发），
 * 也不发 `trackchange`（revision = sourceRevision，同文件 :246，循环不换源），
 * `previewShown` 没有任何地方复位——第二轮之后不再弹预告。
 *
 * 窗口宽度沿用 PREVIEW_LEAD_MS（settings.ts:2 的 5s），依据三条宿主事实：
 * - `time_update` 每 250ms 最多一条（lib.rs:1002 的 tick，:1130 用它做节拍），插件自己也按
 *   PREVIEW_TICK_MS=250ms 节流，相邻两拍最多差 ~500ms，5s 的末尾窗口不会漏掉回绕前的位置；
 * - `previewShown` 为真就意味着上一拍读到过 [duration-5s, duration)（shouldPreview），
 *   所以「上一次位置 >= duration-5s」本身就是跑到过末尾的充分证据，不必另立阈值；
 * - 回绕后宿主把 time_pos 归零（lib.rs:1570）再异步重开解码器（:1588-1596），
 *   第一条位置回报必然贴着 0。
 * 两个窗口各取 5s，并要求时长 > 2×5s 才判定，否则「从末尾拖到开头」的手动 seek
 * 与真回绕在位置上不可区分。加上 playMode 门（见 armLoopRound），非循环模式的行为不变。
 */
const loopWrapped = (previous: number, position: number, durationMs: number): boolean => {
  if (!Number.isFinite(previous) || !Number.isFinite(position)) return false;
  if (!(durationMs > PREVIEW_LEAD_MS * 2)) return false;
  if (previous < durationMs - PREVIEW_LEAD_MS) return false;
  return position >= 0 && position <= PREVIEW_LEAD_MS;
};

/**
 * 回绕后复位「本轮已预告」。只写 previewShown，绝不碰 previewTickAt；模式门在调用点，
 * 未命中回绕时 showPreview 的状态写入序列与改动前完全一致。
 * 完播经验（ended 路径）不在此补发——宿主在循环里根本不结束这一轨，服务端这一轮也还没
 * 结算（PlaybackOutputController.cpp:338-349 的 m_listening.flush(true) 同被跳过），
 * 补发会与实际到账不符，留作已知局限。
 */
const armLoopRound = (previous: number, position: number, durationMs: number): void => {
  const track = activeTrack;
  if (!track?.previewShown) return;
  if (!loopWrapped(previous, position, durationMs)) return;
  track.previewShown = false;
};

const showPreview = (ctx: EchoPluginContext, eventSnapshot?: PlaybackSnapshot): void => {
  if (!desired.nextPreview || !activeTrack) return;
  // 位置记账从「只在未预告时读」变成每拍都读，所以复用 timeupdate 自带的快照，
  // 不再额外走一次 player.snapshot（宿主每次取值都重编整包状态表）。
  const snapshot = eventSnapshot ?? ctx.player.snapshot;
  const reported = Number(snapshot?.durationMs);
  const durationMs = Number.isFinite(reported) && reported > 0 ? reported : activeTrack.durationMs;
  const position = Number(snapshot?.positionMs ?? ctx.player.positionMs);
  // 位置要在任何早退之前记账：否则 previewShown 为真的那几拍会把 lastPositionMs 冻在
  // 结尾窗口里，「中段拖回开头」与真回绕就无法区分（loopWrapped 的上一拍判据失效）。
  const previous = activeTrack.lastPositionMs;
  activeTrack.durationMs = durationMs;
  if (Number.isFinite(position) && position >= 0) activeTrack.lastPositionMs = position;
  // 只有单曲循环需要插件自己判轮回；其余模式交给宿主的 ended / trackchange。
  if (Number(snapshot?.playMode) === MODE_SINGLE_LOOP) armLoopRound(previous, position, durationMs);
  if (activeTrack.previewShown) return;
  const now = Date.now();
  if (now - previewTickAt < PREVIEW_TICK_MS) return;
  previewTickAt = now;
  if (!shouldPreview(position, activeTrack.durationMs)) return;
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

function statePayload(ctx: EchoPluginContext): Record<string, JsonValue> {
  return {
    ...clone(desired),
    speedrunActive,
    mvActive: mvBindingActive(ctx),
    vipSpeed: effectiveSpeed.multiplier,
    vipSpeedKnown: effectiveSpeed.known,
    vipTierResolved: effectiveSpeed.tier,
    quickSwitchRows: quickRowViews(quickRows, quickPending) as unknown as JsonValue[],
    quickSwitchPending: quickPending,
  };
}

const currentTrackIdentity = (ctx: EchoPluginContext, snapshot?: PlaybackSnapshot | null): string =>
  trackIdentity(snapshot ?? ctx.player.snapshot);

/** 从宿主 read-only 高潮模型读取当前曲目标记，并按事件/实时时长换算。 */
const pickedSegment = (ctx: EchoPluginContext, eventSnapshot?: PlaybackSnapshot | null) => {
  const snapshot = eventSnapshot ?? ctx.player.snapshot;
  const reportedDurationMs = Number(snapshot?.durationMs);
  const durationMs = Number.isFinite(reportedDurationMs) ? reportedDurationMs : 0;
  return pickSpeedInterval(climaxSegmentsFromModel(ctx.player.climax, durationMs), durationMs);
};

const jumpToClimaxStart = (ctx: EchoPluginContext, eventSnapshot?: PlaybackSnapshot): void => {
  const track = speedTrack;
  if (!track || !speedrunActive || !desired.speedrun || disposed) return;
  const snapshot = eventSnapshot ?? ctx.player.snapshot;
  if (!snapshot || !snapshot.hasTrack) return;
  if (currentTrackIdentity(ctx, snapshot) !== track.identity) return;
  // 加载期宿主会静默丢弃 seek（PlaybackService::seek 在 m_loading 时直接返回），
  // 此时既不发起也不消耗重试预算，等起播后的 timeupdate 再试。
  if (snapshot.loading || snapshot.displayState === 'loading') return;
  const segment = pickedSegment(ctx, snapshot);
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

const beginSpeedTrack = (ctx: EchoPluginContext, eventSnapshot?: PlaybackSnapshot): void => {
  const snapshot = eventSnapshot ?? ctx.player.snapshot;
  const identity = trackIdentity(snapshot);
  // 宿主按 revision 变化派发 trackchange（EchoPluginPlayer.cpp:543），同曲目换源/重发也会来；
  // 无条件重建会把 skipped 与 seekAttempts 一起清零 → 同一段高潮可能二次 next()。
  // 身份没变就保留现有绑定：宿主 clock.trackSeq 恒为 "0"，只有 track.id/hash 能区分曲目
  // （见 trackIdentity 注释），所以比对口径与 runSpeedTick 的换绑判定一致。
  if (speedTrack && identity && speedTrack.identity === identity) return;
  speedTrack = null;
  if (!speedrunActive || !desired.speedrun || disposed || !ctx.active) return;
  if (!snapshot || !snapshot.hasTrack) return;
  speedTrack = {
    identity,
    seekAttempts: 0,
    lastSeekAt: 0,
    skipped: false,
  };
  jumpToClimaxStart(ctx, snapshot);
};

const runSpeedTick = (ctx: EchoPluginContext, eventSnapshot?: PlaybackSnapshot): void => {
  if (!speedrunActive || !desired.speedrun || disposed) return;
  // MV 音频与录音室音轨时长/时间轴不同：MV 绑定期间暂停速刷的跳转与切歌判定。
  if (mvBindingActive(ctx)) return;
  const snapshot = eventSnapshot ?? ctx.player.snapshot;
  const identity = currentTrackIdentity(ctx, snapshot);
  if (!identity) {
    speedTrack = null;
    return;
  }
  // 绑定与实时快照按曲目身份逐拍核对：trackchange 时序再怎么飘，
  // 最迟到下一次 timeupdate 也会换绑到当前曲目。
  if (!speedTrack || speedTrack.identity !== identity) {
    beginSpeedTrack(ctx, snapshot);
    return;
  }
  const track = speedTrack;
  const position = Number(snapshot?.positionMs);
  const finitePosition = Number.isFinite(position) ? position : -1;
  const segment = pickedSegment(ctx, snapshot);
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
    jumpToClimaxStart(ctx, snapshot);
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
  if (disposed || !ctx.active) return;
  if (active && !desired.speedrun) return;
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
  if (!ctx.active || disposed || !desired.mvAudio) return;
  if (mvDiag.length >= 60) mvDiag.splice(0, mvDiag.length - 40);
  mvDiag.push({ at: Date.now(), ...payload } as unknown as JsonValue);
  void awaitOperation(ctx.io.writeValue(MV_DIAG_KEY, mvDiag as unknown as JsonValue)).then(
    () => undefined,
    () => undefined,
  );
};

/** 当前快照的曲目 hash（小写）；解析器上下文 track.hash 也用同一形式比对。 */
const mvTrackHash = (snapshot: PlaybackSnapshot | null | undefined): string =>
  snapshot && snapshot.hasTrack ? String(snapshot.track?.hash ?? '').toLowerCase() : '';

function mvBindingActive(ctx: EchoPluginContext): boolean {
  if (!mvBinding) return false;
  const snapshot = ctx.player.snapshot;
  if (!snapshot || !snapshot.hasTrack) return false;
  return (
    mvTrackHash(snapshot) === mvBinding.hash && String(snapshot.quality ?? '') === mvBinding.quality
  );
}

const clearMvBinding = (ctx: EchoPluginContext): void => {
  if (!mvBinding) return;
  mvBinding = null;
  if (ctx.active) ctx.ui.setState(statePayload(ctx));
};

/** 重新解析当前曲目音源：有队列行时重播该行（宿主 retry 同款路径），否则停后重播。 */
const reloadCurrentSource = (ctx: EchoPluginContext): void => {
  // 我们自己发起的整曲重播会让速刷从头再走一遍，但同曲目重播不派发 trackchange
  // （宿主只在 revision 变化时派，EchoPluginPlayer.cpp:543），beginSpeedTrack 的身份门
  // 因此不会重建 —— 上一轮耗尽的 seekAttempts 会跟着留下，这一轮永远不跳。
  // 只补预算、不清绑定：绑定还在，起播后的首个 timeupdate 就会重新跳转；
  // 而绑定期间（MV 播放中）不该跳，runSpeedTick 的 mvBindingActive 门保持权威。
  if (speedTrack) speedTrack.seekAttempts = 0;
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
  if (disposed || !ctx.active || !desired.mvAudio) return;
  if (mvBindingActive(ctx)) return;
  const snapshot = ctx.player.snapshot;
  if (!snapshot || !snapshot.hasTrack) return;
  // 伴唱多轨进行中（宿主 `m_sourceKind = multiSource() ? "lanes" : "catalog"`，
  // services/playback/PlaybackService.cpp:1144；快照键出自 EchoPluginPlayer.cpp:460）：
  // 下面的 reloadCurrentSource 会把三条伴唱音轨整个顶成 MV，且不留任何提示。
  // 这个值在一轮多轨里不会被换掉：唯一能改写它的 adoptResolvedSource（:1220-1226）只在
  // m_pendingSourceIdentity 非空时动手，而挂 pending 的 resolve() 要么在多轨分支的 else 里
  // （:1184-1190），要么被 live() 门挡下（:1361），要么在 refreshCurrentSource 的
  // multiSource 早退之后（:1709）——换音质/切模式都不会把 "lanes" 洗成 "catalog"。
  // 与上一行的 mvBindingActive 同形状早退，区别是这里必须把原因说出来——用户确实点了。
  if (String(snapshot.sourceKind ?? '') === 'lanes') {
    void ctx.toast.info('伴唱多轨播放中，暂不支持切换 MV 音频', { durationMs: 3000 });
    return;
  }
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
const mvAudioRequestStillActive = (ctx: EchoPluginContext, token: number): boolean =>
  token === mvAudioSourceSlot.epoch &&
  !disposed &&
  ctx.active &&
  desired.mvAudio &&
  mvBinding !== null;

const resolveMvAudio = async (
  ctx: EchoPluginContext,
  context: AudioSourceContext,
  registrationToken: number,
): Promise<AudioSourceValue | null> => {
  const ask = async <T>(operation: EchoPluginOperation<T>): Promise<T | null> => {
    if (!context.request.track(operation)) return null;
    try {
      return await awaitOperation(operation);
    } catch {
      return null;
    }
  };
  if (!mvAudioRequestStillActive(ctx, registrationToken)) return null;
  const songId = Number(context.track?.songId ?? 0);
  if (!Number.isFinite(songId) || songId <= 0) {
    clearMvBinding(ctx);
    void ctx.toast.info('当前歌曲没有可用的 MV 音频', { durationMs: 3000 });
    return null;
  }
  const videos = await ask(ctx.kugou.request('songMv', { mixSongId: String(songId) }));
  if (!mvAudioRequestStillActive(ctx, registrationToken)) return null;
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
  if (!mvAudioRequestStillActive(ctx, registrationToken)) return null;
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

function syncSingleClick(ctx: EchoPluginContext): void {
  syncSlot(singleClickSlot, desired.singleClick, (token) =>
    ctx.ui.parts.observeChanges(
      'single-click',
      { role: 'song.row' },
      // 只需要交互事件：行数据、几何、可见性都留给宿主按组投递，避免无关变化触发回调。
      ['event'],
      (event) => {
        if (disposed || token !== singleClickSlot.epoch || !desired.singleClick) return;
        if (event.type !== 'event' || event.event !== 'activated') return;
        const part = event.part;
        if (!part || !part.valid || !part.visible) return;
        const key = `${part.id}:${part.key}`;
        const now = Date.now();
        if (key === lastActivated.key && now - lastActivated.at < CLICK_GUARD_MS) return;
        lastActivated = { key, at: now };
        void part.invoke('play');
      },
      false,
    ),
  );
  if (!desired.singleClick) lastActivated = { key: '', at: 0 };
}

const previewNeeded = (): boolean => desired.nextPreview || desired.speedrun || desired.mvAudio;

const trackNeeded = (): boolean =>
  desired.nextPreview || desired.completionExp || desired.speedrun || desired.mvAudio;

const endedNeeded = (): boolean => desired.nextPreview || desired.completionExp;

function syncVipListeners(ctx: EchoPluginContext): void {
  const wanted = desired.completionExp;
  if (wanted && !accountChangedHandler) {
    const token = ++vipListenersEpoch;
    vipContext = ctx;
    accountChangedHandler = (): void => {
      if (disposed || token !== vipListenersEpoch || !desired.completionExp) return;
      vipCache = normalizeVipCache(null);
      refreshSpeed(ctx);
      if (ctx.active) ctx.ui.setState(statePayload(ctx));
      loadVipDetail(ctx);
    };
    sessionInvalidatedHandler = (): void => {
      if (disposed || token !== vipListenersEpoch || !desired.completionExp) return;
      vipCache = normalizeVipCache(null);
      refreshSpeed(ctx);
      if (ctx.active) ctx.ui.setState(statePayload(ctx));
    };
    ctx.kugou.accountChanged.connect(accountChangedHandler);
    ctx.sessionInvalidated.connect(sessionInvalidatedHandler);
  } else if (!wanted && accountChangedHandler) {
    ++vipListenersEpoch;
    const owner = vipContext ?? ctx;
    owner.kugou.accountChanged.disconnect(accountChangedHandler);
    accountChangedHandler = null;
    if (sessionInvalidatedHandler) owner.sessionInvalidated.disconnect(sessionInvalidatedHandler);
    sessionInvalidatedHandler = null;
    vipContext = null;
  }
}

// ── 快捷开关：标题栏入口 + 弹窗内启停已安装插件 ──

/**
 * 释放弹窗带来的副作用。只有句柄仍是当前弹窗时才处理：`close()` 会同步回调
 * `closed`，主动关闭路径已经先清理过一次，重入必须直接返回。
 */
function releaseQuickSwitch(ctx: EchoPluginContext | undefined, handle: EchoPluginDialog | null) {
  if (handle && quickDialog !== handle) return;
  const had = Boolean(quickDialog || quickWatch || quickRows.length || quickPending);
  quickDialog = null;
  if (quickWatch) {
    const watch = quickWatch;
    quickWatch = null;
    watch.dispose();
  }
  quickRows = [];
  quickPending = '';
  if (had && ctx && !disposed && ctx.active) ctx.ui.setState(statePayload(ctx));
}

/** 主动收场（关开关、重置、停用）：先清理引用再让宿主收窗。 */
function closeQuickSwitch(ctx?: EchoPluginContext): void {
  const handle = quickDialog;
  releaseQuickSwitch(ctx, handle);
  if (handle) handle.close();
}

async function openQuickSwitchDialog(ctx: EchoPluginContext): Promise<void> {
  if (disposed || !ctx.active || !desired.quickSwitch) return;
  if (quickOpening || quickDialog) return;
  const session = sessionEpoch;
  quickOpening = true;
  try {
    const handle = await awaitOperation(
      ctx.ui.showDialog({
        component: 'qml/QuickSwitchDialog.qml',
        width: 420,
        title: '快捷开关',
        modal: true,
        closeOnMask: true,
        loading: true,
      }),
    );
    // 加载期间插件可能被停用/换会话，或用户关掉了开关：不把弹窗留给旧会话。
    if (disposed || session !== sessionEpoch || !ctx.active || !desired.quickSwitch) {
      handle.close();
      return;
    }
    quickDialog = handle;
    handle.closed.connect(() => releaseQuickSwitch(ctx, handle));
    const watch = await awaitOperation(
      ctx.pluginManagement.observe('quick-switch', (rows) => {
        // 宿主会合并同一轮事件并跳过相同内容；这里只认当前弹窗的推送。
        if (disposed || session !== sessionEpoch || quickDialog !== handle) return;
        quickRows = normalizeQuickRows(rows);
        ctx.ui.setState(statePayload(ctx));
      }),
    );
    if (disposed || session !== sessionEpoch || quickDialog !== handle) {
      watch.dispose();
      handle.close();
      return;
    }
    quickWatch = watch;
    // 换账号或撤销读取授权会由宿主销毁订阅句柄；此时列表已不可信，收窗而不是留着陈旧行。
    watch.activeChanged.connect(() => {
      if (disposed || session !== sessionEpoch || quickDialog !== handle || watch.active) return;
      closeQuickSwitch(ctx);
      void ctx.toast.warning('插件目录授权已失效，请重新打开快捷开关', { durationMs: 3000 });
    });
    handle.loading = false;
    ctx.ui.setState(statePayload(ctx));
  } catch (error) {
    const code = (error as Error & { code?: string })?.code;
    // 正文加载期间用户按遮罩/Esc 关掉弹窗（Canceled）不算故障。
    closeQuickSwitch(ctx);
    if (!disposed && code !== 'Canceled') {
      void ctx.toast.warning('快捷开关打开失败：' + quickErrorMessage(code), { durationMs: 3000 });
    }
  } finally {
    quickOpening = false;
  }
}

/**
 * 切换一个安装实例：写入的是宿主保存的启用偏好，运行结果由目录订阅另行推送，
 * 所以回执只做即时合并，不做乐观更新。一次只允许一个在途写入。
 */
async function toggleQuickPlugin(ctx: EchoPluginContext, installationId: string): Promise<void> {
  if (disposed || !ctx.active || !desired.quickSwitch || quickPending) return;
  const row = quickRows.find((item) => item.installationId === installationId);
  // 宿主判定不可切换（自身、依赖链、安全模式……）或目录里没有这一行：不发起写入。
  if (!row || !row.canToggle) return;
  const session = sessionEpoch;
  const handle = quickDialog;
  quickPending = installationId;
  ctx.ui.setState(statePayload(ctx));
  try {
    const receipt = await awaitOperation(
      ctx.pluginManagement.setEnabled(installationId, !row.enabled),
    );
    if (disposed || session !== sessionEpoch || quickDialog !== handle) return;
    quickRows = mergeQuickRow(quickRows, receipt);
  } catch (error) {
    if (disposed || session !== sessionEpoch || quickDialog !== handle) return;
    const code = (error as Error & { code?: string })?.code;
    void ctx.toast.warning(quickErrorMessage(code), { durationMs: 3000 });
  } finally {
    if (handle && quickDialog === handle && quickPending === installationId) {
      quickPending = '';
      if (!disposed && ctx.active) ctx.ui.setState(statePayload(ctx));
    }
  }
}

function releaseRegistrationSlots(ctx?: EchoPluginContext): void {
  disposeSlot(singleClickSlot);
  disposeSlot(quickToBottomSlot);
  disposeSlot(speedrunSlot);
  disposeSlot(mvPageSlot);
  disposeSlot(mvWindowSlot);
  disposeSlot(mvAudioSourceSlot);
  disposeSlot(previewSlot);
  disposeSlot(trackSlot);
  disposeSlot(climaxSlot);
  disposeSlot(endedSlot);
  disposeSlot(quickSwitchSlot);
  closeQuickSwitch(ctx);

  ++vipListenersEpoch;
  const vipOwner = ctx ?? vipContext;
  if (vipOwner && accountChangedHandler)
    vipOwner.kugou.accountChanged.disconnect(accountChangedHandler);
  accountChangedHandler = null;
  if (vipOwner && sessionInvalidatedHandler)
    vipOwner.sessionInvalidated.disconnect(sessionInvalidatedHandler);
  sessionInvalidatedHandler = null;
  vipContext = null;
}

function syncRegistrations(ctx: EchoPluginContext): void {
  if (disposed || !ctx.active) return;
  syncSingleClick(ctx);

  syncSlot(quickToBottomSlot, desired.quickToBottom, () =>
    ctx.ui.parts.contribute(
      'quick-to-bottom',
      { role: 'scroll.container' },
      {
        operation: 'insert',
        position: 'foreground',
        component: 'qml/QuickToBottom.qml',
      },
    ),
  );

  // 锚点选 lyricOffsetAction-0（宿主 PlaybackLyricTools.qml:50-53 的 Repeater model
  // [-1, 1, 0] 生成，即「重置单曲偏移」那颗）：它默认 opacity 为 0 但按文件头注释
  // 「retains its slot」一直占位，落点是第一组末尾，与上游 apple-music-style 同锚点。
  // opacity 为 0 不会压住贡献——operation:'insert' + position:'after' 的工厂走 sibling
  // 分支（EchoUiContribution.cpp:771-772 传 sibling=true，:168-181 的 suspended() 只看
  // 锚点父项 measurable(parent)），排布是 stackAfter(anchor)（:853-854），与锚点自身的
  // visible/opacity 无关。不用 lyricTextAction-copy：它整组 visible 依赖 lyrics.count（:78）。
  syncSlot(speedrunSlot, desired.speedrun, () =>
    ctx.ui.parts.contribute(
      'speed-run',
      { key: 'lyricOffsetAction-0', surface: 'playback' },
      {
        operation: 'insert',
        position: 'after',
        component: 'qml/SpeedRun.qml',
        layout: { preferredWidth: 36, preferredHeight: 36 },
      },
    ),
  );

  // 音质弹层没有插件 UI 扩展点：挂不可见的注入器，在弹层出现时把「MV音频」行
  // 插到宿主音质列表末尾（见 MvQualityInjector.qml）。音质弹层可从主窗口底栏
  // 与播放页底栏两处打开，而 part 不可见时宿主会销毁贡献项，因此两个入口各挂一份。
  syncSlot(mvPageSlot, desired.mvAudio, () =>
    ctx.ui.parts.contribute(
      'mv-quality-page',
      { role: 'playback.page' },
      {
        operation: 'insert',
        position: 'foreground',
        component: 'qml/MvQualityInjector.qml',
      },
    ),
  );
  syncSlot(mvWindowSlot, desired.mvAudio, () =>
    ctx.ui.parts.contribute(
      'mv-quality-window',
      { role: 'background.window' },
      {
        operation: 'insert',
        position: 'foreground',
        component: 'qml/MvQualityInjector.qml',
      },
    ),
  );

  // 「MV音频」经 before-catalog 解析器接管当前曲目；未绑定/改选音质时让位给宿主目录音源。
  syncSlot(mvAudioSourceSlot, desired.mvAudio, (token) =>
    ctx.player.audioSource.registerResolver('miaomiao-mv', {
      order: 100,
      position: 'before-catalog',
      match: (context) => {
        if (!desired.mvAudio || !mvBinding) return false;
        if (String(context.track?.hash ?? '').toLowerCase() !== mvBinding.hash) return false;
        // forceReload=true 的生产者只有两个：refreshCurrentSource（PlaybackService.cpp:1702，
        // 由音质切换 :1786、云源切换 :1776、歌曲音效 :1765、默认音质变更 :427、投播刷新 :225、
        // KTV 混音 KtvMixer.cpp:89/110 触发）与「当前形态不是 mv」的失败恢复
        // （PlaybackRecoveryController.cpp:168-172）。MV 落地后 m_sourceKind 已是 mv，恢复走宿主
        // 自家 tryMv（同文件 159-166），不会打到这里；playIndex 重播走 startTrack→resolve，
        // 也不带该标记。所以带 forceReload 就等于「宿主重新要一次音源」，当场解除 MV 绑定。
        if (context.forceReload === true) {
          clearMvBinding(ctx);
          return false;
        }
        if (String(context.quality ?? '') !== mvBinding.quality) return false;
        return String(context.effect ?? 'none') === 'none';
      },
      resolve: (context) => resolveMvAudio(ctx, context, token),
    }),
  );

  // 标题栏入口只在开关打开期间存在；弹窗本体由 onClick 按需创建（见 openQuickSwitchDialog）。
  syncSlot(quickSwitchSlot, desired.quickSwitch, () =>
    ctx.ui.registerTitlebarActionDefinition('quick-switch', {
      title: '快捷开关',
      icon: 'adjustments-horizontal',
      tooltip: '快捷开关插件',
      defaultPlacement: 'toolbar',
      order: 110,
      onClick: () => openQuickSwitchDialog(ctx),
    }),
  );

  syncSlot(previewSlot, previewNeeded(), (token) =>
    ctx.player.on(
      'miaomiao-preview',
      'timeupdate',
      (snapshot) => {
        if (disposed || token !== previewSlot.epoch || !previewNeeded()) return;
        syncMvBinding(ctx);
        runSpeedTick(ctx, snapshot);
        if (!desired.nextPreview || !activeTrack) return;
        showPreview(ctx, snapshot);
      },
      false,
    ),
  );

  syncSlot(trackSlot, trackNeeded(), (token) =>
    ctx.player.on(
      'miaomiao-track',
      'trackchange',
      (snapshot) => {
        if (disposed || token !== trackSlot.epoch || !trackNeeded()) return;
        if (desired.nextPreview || desired.completionExp) rememberTrack(ctx);
        syncMvBinding(ctx);
        beginSpeedTrack(ctx, snapshot);
        // 每首歌检查一次会员缓存是否过期；10 分钟 TTL 内直接复用。
        if (desired.completionExp) loadVipDetail(ctx);
      },
      true,
    ),
  );

  // 高潮标记异步到达、时长重新归一化、换歌/会话/MV 变化都以此通知为准；
  // 即使 count 不变，宿主也会在内容变化时发出 climaxchange。
  syncSlot(climaxSlot, desired.speedrun, (token) =>
    ctx.player.on(
      'miaomiao-climax',
      'climaxchange',
      (snapshot) => {
        if (disposed || token !== climaxSlot.epoch || !desired.speedrun) return;
        runSpeedTick(ctx, snapshot);
      },
      false,
    ),
  );

  syncSlot(endedSlot, endedNeeded(), (token) =>
    ctx.player.on(
      'miaomiao-ended',
      'ended',
      () => {
        if (disposed || token !== endedSlot.epoch || !endedNeeded()) return;
        if (desired.completionExp) showCompletionExperience(ctx);
        activeTrack = null;
      },
      false,
    ),
  );

  if (!previewNeeded()) previewTickAt = 0;
  if (desired.nextPreview || desired.completionExp) rememberTrack(ctx);
  else activeTrack = null;
  syncVipListeners(ctx);
}

/**
 * 丢弃会话内状态。onDispose 的回滚与 deactivate 共用这一份，避免两套收尾各自漂移；
 * 注意不含 writes 链——停用前在途的写入必须先于下次启用的写入落盘。
 */
const dropSessionState = (): void => {
  lastActivated = { key: '', at: 0 };
  activeTrack = null;
  previewTickAt = 0;
  vipRequest = null;
  effectiveSpeed = UNKNOWN_SPEED;
  // 速刷与 MV 绑定都是会话内状态；高潮模型与解析器句柄由宿主维护，插件不留副本。
  speedrunActive = false;
  speedTrack = null;
  mvBinding = null;
  // MV 排障日志是内存累积 + 整包覆盖写盘，且没有任何读取方（只有注入器往里写）：
  // 不跟着会话清空，停用再启用后上一轮的条目会混进本轮，排查时分不清是哪一次会话产生的。
  mvDiag.length = 0;
};

/**
 * 结束当前会话：作废令牌、释放所有注册槽位并丢弃会话内状态。
 * onDispose 与「注册中途失败」的回滚共用这一份清理，避免出现两套行为不一致的收尾。
 */
const endSession = (ctx: EchoPluginContext): void => {
  disposed = true;
  sessionEpoch += 1;
  releaseRegistrationSlots(ctx);
  dropSessionState();
};

export function activate(ctx: EchoPluginContext) {
  const session = ++sessionEpoch;
  disposed = false;
  generation += 1;
  // 插件可能在同一次会话里被停用再启用；上一轮的曲目/节流/绑定状态必须丢弃，
  // 否则新会话的第一首歌会被旧 seq 或旧时间戳误判。清理清单只在 dropSessionState 一份。
  dropSessionState();

  const sessionActive = (): boolean => session === sessionEpoch && !disposed && ctx.active;

  return Promise.all([
    awaitOperation(ctx.io.readValue(STORAGE_KEY)),
    awaitOperation(ctx.io.readValue(VIP_STORAGE_KEY)),
  ]).then(([stored, storedVip]) => {
    if (!sessionActive()) return;
    desired = normalizeSettings(stored);
    vipCache = normalizeVipCache(storedVip);
    refreshSpeed(ctx);
    ctx.ui.setState(statePayload(ctx));

    const save = (value: Record<string, JsonValue>) => {
      if (!sessionActive()) return clone(desired);
      desired = normalizeSettings(value);
      refreshSpeed(ctx);
      // 开关被关掉时连会话内的速刷激活态一起退出，避免按钮隐藏了模式还在跑。
      if (!desired.speedrun) {
        speedrunActive = false;
        speedTrack = null;
      }
      // MV音频开关关闭时解除绑定并退出 MV 播放（注入行与音源解析器随特性开关撤下）。
      let restoreMusicSource = false;
      if (!desired.mvAudio && mvBinding) {
        const wasPlaying = mvBindingActive(ctx);
        mvBinding = null;
        restoreMusicSource = wasPlaying;
      }
      // 快捷开关关闭时标题栏入口连同弹窗一起撤下：弹窗里展示的是别的插件状态。
      if (!desired.quickSwitch) closeQuickSwitch(ctx);
      syncRegistrations(ctx);
      if (restoreMusicSource) reloadCurrentSource(ctx);
      // 切回自动识别时补一次刷新；缓存新鲜时 loadVipDetail 会直接复用。
      if (desired.completionExp && desired.vipTier === 'auto') loadVipDetail(ctx);
      const persisted = clone(desired);
      const next = writes
        .then(() => {
          if (!sessionActive()) return;
          return awaitOperation(ctx.io.writeValue(STORAGE_KEY, persisted as unknown as JsonValue));
        })
        .then(() => {
          if (sessionActive()) ctx.ui.setState(statePayload(ctx));
          return persisted;
        });
      writes = next.catch(() => undefined);
      return next;
    };

    ctx.registerCommand('miaomiao.get', () => (sessionActive() ? clone(desired) : null));
    ctx.registerCommand('miaomiao.patch', (args) =>
      sessionActive() ? save({ ...desired, ...args }) : undefined,
    );
    ctx.registerCommand('miaomiao.reset', () =>
      sessionActive() ? save(clone(normalizeSettings(DEFAULT_SETTINGS))) : undefined,
    );
    ctx.registerCommand('miaomiao.speedrun', (args) => {
      if (!sessionActive()) return undefined;
      setSpeedrunActive(ctx, !!(args as Record<string, unknown> | undefined)?.active);
      return undefined;
    });
    ctx.registerCommand('miaomiao.mvAudio', () => {
      if (!sessionActive()) return undefined;
      // 与宿主一致：已选中项再点击无效果，因此只处理「进入 MV」。
      setMvAudioActive(ctx);
      return undefined;
    });
    ctx.registerCommand('miaomiao.quickToggle', (args) => {
      if (!sessionActive()) return undefined;
      const id = String((args as Record<string, unknown> | undefined)?.installationId ?? '');
      return toggleQuickPlugin(ctx, id);
    });
    // MV 注入排查用：注入器在状态变化时上报一条，落在插件存储里便于诊断。
    ctx.registerCommand('miaomiao.diag', (args) => {
      if (!sessionActive()) return undefined;
      pushMvDiag(ctx, (args && typeof args === 'object' ? args : {}) as Record<string, unknown>);
      return undefined;
    });

    try {
      if (!ctx.ui.registerSettings('qml/Settings.qml')) throw new Error('无法注册设置面板');
    } catch (error) {
      // 面板都注册不上等于这一轮会话没起来：当场回滚已注册的命令槽位并作废令牌，
      // 否则后续 patch 会继续往宿主里补注册，留下一个没有设置页的半初始化会话。
      endSession(ctx);
      throw error;
    }

    syncRegistrations(ctx);

    // session 是本轮令牌：宿主把上一轮的 dispose 迟到投递到新会话之后时，
    // 令牌已经不符，绝不能拿旧会话的清理去冻结新会话。
    ctx.onDispose(() => {
      if (session !== sessionEpoch) return;
      endSession(ctx);
    });
  });
}

export function deactivate() {
  disposed = true;
  sessionEpoch += 1;
  releaseRegistrationSlots();
  // 保留 writes 链：停用前在途的写入必须先于下次启用的写入落盘，否则旧值会覆盖新值。
  // 允许下次启用重新发起会员查询；旧请求的回调会因 disposed/userId 校验自行作废。
  dropSessionState();
}
