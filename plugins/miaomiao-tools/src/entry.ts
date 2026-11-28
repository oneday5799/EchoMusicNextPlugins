import {
  awaitOperation,
  type EchoPluginContext,
  type EchoPluginRegistration,
  type JsonValue,
} from 'echo:plugin-sdk';
import {
  DEFAULT_SETTINGS,
  VIP_CACHE_TTL_MS,
  estimateExperience,
  experienceMessage,
  normalizeSettings,
  normalizeVipCache,
  pickFmNext,
  pickNextTrack,
  previewMessage,
  resolveTier,
  shouldPreview,
  toArray,
  type EffectiveTier,
  type NextTrackHint,
  type QueueRow,
  type Settings,
  type VipCache,
} from './settings';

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
let effectiveTier: EffectiveTier = 'none';

interface ActiveTrack {
  seq: string;
  durationMs: number;
  previewShown: boolean;
}

let activeTrack: ActiveTrack | null = null;
let lastActivated = { key: '', at: 0 };
let previewTickAt = 0;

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

const snapshotTrack = (ctx: EchoPluginContext): { seq: string; durationMs: number } | null => {
  const snapshot = ctx.player.snapshot;
  if (!snapshot || !snapshot.hasTrack) return null;
  const seq = String(snapshot.clock?.trackSeq ?? '');
  const durationMs = Number(snapshot.durationMs);
  return { seq, durationMs: Number.isFinite(durationMs) ? durationMs : 0 };
};

const rememberTrack = (ctx: EchoPluginContext): void => {
  const track = snapshotTrack(ctx);
  if (!track) {
    activeTrack = null;
    return;
  }
  if (activeTrack && activeTrack.seq === track.seq) {
    if (track.durationMs > 0) activeTrack.durationMs = track.durationMs;
    return;
  }
  activeTrack = { seq: track.seq, durationMs: track.durationMs, previewShown: false };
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

const refreshTier = (ctx: EchoPluginContext): void => {
  // 缓存可能属于上一个账号：只有当前登录账号的缓存才参与自动识别。
  const account = ctx.kugou.account;
  const detail =
    account && account.loggedIn && vipCache.userId === account.userId ? vipCache.detail : null;
  effectiveTier = resolveTier(detail, Date.now(), desired.vipTier);
};

const loadVipDetail = (ctx: EchoPluginContext): void => {
  if (disposed || vipRequest || !ctx.active) return;
  const account = ctx.kugou.account;
  if (!account || !account.loggedIn) return;
  const userId = account.userId;
  const round = generation;
  const now = Date.now();
  if (
    vipCache.userId === userId &&
    vipCache.detail &&
    now - vipCache.fetchedAt < VIP_CACHE_TTL_MS
  ) {
    refreshTier(ctx);
    return;
  }
  const request = awaitOperation(ctx.kugou.request('userVipDetail', {}))
    .then((detail) => {
      // 请求在途时可能停用/重新启用或切换账号；旧一轮的结果不能写进当前缓存。
      if (round !== generation || disposed || ctx.kugou.account.userId !== userId) return;
      vipCache = normalizeVipCache({
        userId,
        fetchedAt: Date.now(),
        detail: detail && typeof detail === 'object' ? detail : null,
      });
      refreshTier(ctx);
      return awaitOperation(ctx.io.writeValue(VIP_STORAGE_KEY, vipCache as unknown as JsonValue));
    })
    .then(
      () => undefined,
      () => undefined,
    );
  vipRequest = request;
  void request.then(() => {
    if (vipRequest === request) vipRequest = null;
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
  const points = estimateExperience(durationMs, effectiveTier);
  if (points <= 0) return;
  void ctx.toast.success(experienceMessage(points), { durationMs: 3000 });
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
  return Promise.all([
    awaitOperation(ctx.io.readValue(STORAGE_KEY)),
    awaitOperation(ctx.io.readValue(VIP_STORAGE_KEY)),
  ]).then(([stored, storedVip]) => {
    desired = normalizeSettings(stored);
    vipCache = normalizeVipCache(storedVip);
    if (!ctx.active) return;
    refreshTier(ctx);
    ctx.ui.setState(clone(desired));

    const save = (value: Record<string, JsonValue>) => {
      desired = normalizeSettings(value);
      refreshTier(ctx);
      const snapshot = clone(desired);
      const next = writes
        .then(() => awaitOperation(ctx.io.writeValue(STORAGE_KEY, snapshot)))
        .then(() => {
          if (ctx.active) ctx.ui.setState(snapshot);
          return snapshot;
        });
      writes = next.catch(() => undefined);
      return next;
    };

    ctx.registerCommand('miaomiao.get', () => clone(desired));
    ctx.registerCommand('miaomiao.patch', (args) => save({ ...desired, ...args }));
    ctx.registerCommand('miaomiao.reset', () => save(clone(normalizeSettings(DEFAULT_SETTINGS))));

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

    // 观察不到歌曲行（旧宿主）时该开关静默不生效，其余功能继续可用。
    registerSingleClick(ctx);

    ctx.player.on(
      'miaomiao-preview',
      'timeupdate',
      () => {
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
      refreshTier(ctx);
      loadVipDetail(ctx);
    };
    ctx.kugou.accountChanged.connect(onAccountChanged);
    const onSessionInvalidated = (): void => {
      vipCache = normalizeVipCache(null);
      refreshTier(ctx);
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
  activeTrack = null;
  previewTickAt = 0;
}
