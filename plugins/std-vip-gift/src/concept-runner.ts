// 概念版 VIP 领取状态机：1 次听歌领取 + 最多 8 次广告领取 = 9 步。
//
// 设计要点（与 runner.ts 的豪华 VIP 状态机同构，便于面板统一渲染）：
//   - 全部依赖注入（send / sleep / now / random），Node 测试可直接跑真实协议解析
//   - 内部捕获全部异常，永不向调用链抛出
//   - 直接使用宿主登录态（ConceptAuth），不需要插件自行扫码
//   - 节奏对齐 KugouHelper enhanced 结论：广告领取成功间隔 25~35s 随机 + 概率长停顿，
//     首步前 3~7s 预热，任意两次请求间保留最小间隔
//   - 串行化：并发触发合并为一次，不叠加请求

import {
  adClaimDelayMs,
  buildAdClaimRequest,
  buildDayVipClaimRequest,
  buildListenClaimRequest,
  buildVipDetailRequest,
  buildVipUpgradeRequest,
  CONCEPT_AD_MAX,
  CONCEPT_TOTAL_STEPS,
  hasConceptAuth,
  parseAdClaimResponse,
  parseDayVipResponse,
  parseListenClaimResponse,
  parseUpgradeResponse,
  parseVipDetailResponse,
  parseVipExpiryMs,
  type ConceptAuth,
  type ConceptRequest,
  type VipSnapshot,
} from './concept.ts';
import type { HttpResponse } from './kugou.ts';

export interface ConceptPacing {
  /** 首次领取前的预热区间（ms） */
  warmupMinMs: number;
  warmupMaxMs: number;
  /** 广告领取间隔基础区间（ms） */
  adMinMs: number;
  adMaxMs: number;
  /** 广告间隔之上的长停顿概率与区间（ms） */
  pauseProb: number;
  pauseMinMs: number;
  pauseMaxMs: number;
  /** 任意两次请求的最小间隔（ms） */
  minGapMinMs: number;
  minGapMaxMs: number;
}

/** 生产节奏：对齐 KugouHelper checkin 的 25~35s 广告间隔 */
export const DEFAULT_CONCEPT_PACING: ConceptPacing = {
  warmupMinMs: 3000,
  warmupMaxMs: 7000,
  adMinMs: 25_000,
  adMaxMs: 35_000,
  pauseProb: 0.12,
  pauseMinMs: 8000,
  pauseMaxMs: 20_000,
  minGapMinMs: 1200,
  minGapMaxMs: 2800,
};

/** 测试用零节奏 */
export const INSTANT_CONCEPT_PACING: ConceptPacing = {
  warmupMinMs: 0,
  warmupMaxMs: 0,
  adMinMs: 0,
  adMaxMs: 0,
  pauseProb: 0,
  pauseMinMs: 0,
  pauseMaxMs: 0,
  minGapMinMs: 0,
  minGapMaxMs: 0,
};

export type ConceptPhase =
  'idle' | 'checking' | 'listening' | 'advertising' | 'done' | 'skipped' | 'failed';

export interface ConceptRunResult {
  phase: ConceptPhase;
  /** 是否至少领到一次（听歌或广告） */
  claimed: boolean;
  /** 今日全部领取项都已完成（听歌已领 + 广告次数用尽） */
  alreadyClaimed: boolean;
  /** 已完成步数：1 听歌 + N 次广告 */
  steps: number;
  totalSteps: number;
  /** 本次新增的概念 VIP 天数（按领取前后到期时间差计算，可为 0） */
  gainDays: number;
  /** 概念 VIP 当前到期时间（空串 = 未开通） */
  expiry: string;
  message: string;
  finishedAt: number;
}

export const CONCEPT_PHASE_LABEL: { [key in ConceptPhase]: string } = {
  idle: '待运行',
  checking: '检查状态',
  listening: '听歌领取',
  advertising: '广告领取',
  done: '已领取',
  skipped: '已跳过',
  failed: '失败',
};

export interface ConceptRunnerDeps {
  send(request: ConceptRequest): Promise<HttpResponse>;
  sleep(ms: number): Promise<void>;
  now(): number;
  random(): number;
  active(): boolean;
  log(message: string): void;
  publish(): void;
  pacing?: ConceptPacing;
}

export interface ConceptRunner {
  readonly result: ConceptRunResult;
  readonly running: boolean;
  runWith(auth: ConceptAuth | null, reason: string): Promise<ConceptRunResult>;
  /** 从存储恢复上次结果：面板重开时不必重跑就能展示进度 */
  restore(value: unknown): void;
  reset(): void;
}

/** 从存储值安全还原上次结果（缺失或损坏时回到空结果） */
export function parseConceptRunResult(value: unknown): ConceptRunResult | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const phase = String(record.phase || 'idle');
  const known = ['idle', 'checking', 'listening', 'advertising', 'done', 'skipped', 'failed'];
  return {
    phase: (known.indexOf(phase) >= 0 ? phase : 'idle') as ConceptPhase,
    claimed: record.claimed === true,
    alreadyClaimed: record.alreadyClaimed === true,
    steps: Math.min(CONCEPT_TOTAL_STEPS, Math.max(0, Number(record.steps) || 0)),
    totalSteps: CONCEPT_TOTAL_STEPS,
    gainDays: Number(record.gainDays) || 0,
    expiry: String(record.expiry || ''),
    message: String(record.message || ''),
    finishedAt: Number(record.finishedAt) || 0,
  };
}

function emptyResult(): ConceptRunResult {
  return {
    phase: 'idle',
    claimed: false,
    alreadyClaimed: false,
    steps: 0,
    totalSteps: CONCEPT_TOTAL_STEPS,
    gainDays: 0,
    expiry: '',
    message: '',
    finishedAt: 0,
  };
}

/** 把到期时间解析成毫秒：兼容秒级/毫秒级时间戳与 'YYYY-MM-DD HH:mm:ss' */
function expiryMs(value: string): number | null {
  return parseVipExpiryMs(value);
}

/**
 * 计算本次新增天数：新到期 - 基准到期。
 * 基准无效或已经过期时以当前时间为起点（与参考 vipSummary 的 isActive 口径一致），
 * 避免用一条陈旧的过期记录当基准把增量算得虚高。
 */
function gainDaysOf(before: string, after: string, nowMs: number): number {
  const afterMs = expiryMs(after);
  if (afterMs === null) return 0;
  const beforeMs = expiryMs(before);
  const base = beforeMs === null || beforeMs <= nowMs ? nowMs : beforeMs;
  return Math.max(0, Math.round(((afterMs - base) / 86_400_000) * 10) / 10);
}

export function createConceptRunner(deps: ConceptRunnerDeps): ConceptRunner {
  const pacing = deps.pacing || DEFAULT_CONCEPT_PACING;
  let result = emptyResult();
  let running = false;
  let queued: Promise<ConceptRunResult> | null = null;
  /** 最近一次请求结束时间，用于保证最小间隔 */
  let lastRequestAt = 0;
  /**
   * 运行代际：reset()（换号 / 退出 / 重新登录）时自增。
   * 在途流程发现代际变化后立即收口，不再用旧账号 token 继续请求，
   * 也不再把旧账号的进度写回面板。
   */
  let generation = 0;

  function publish(phase: ConceptPhase, patch?: Partial<ConceptRunResult>): void {
    result = { ...result, phase, ...(patch || {}) };
    result.totalSteps = CONCEPT_TOTAL_STEPS;
    if (patch && patch.steps !== undefined) {
      // 调用方显式给了步数就尊重它：bonus-only（听歌已领 + 广告配额用尽 + 单日
      // VIP 当天首次成功）只该显示已完成项，不能因为 claimed=true 就假装 9 步全满。
      result.steps = Math.min(CONCEPT_TOTAL_STEPS, Math.max(0, patch.steps));
    } else if (result.claimed && phase === 'done') {
      // 兜底：真正领满却没传步数时直接满格，避免「已领取但进度条不满」的错觉
      result.steps = CONCEPT_TOTAL_STEPS;
    } else {
      result.steps = Math.min(CONCEPT_TOTAL_STEPS, Math.max(0, result.steps));
    }
    deps.publish();
  }

  /** 带最小间隔的请求：任意两次网关请求之间不出现亚秒级请求簇 */
  async function request(auth: ConceptAuth, build: () => ConceptRequest): Promise<HttpResponse> {
    if (lastRequestAt > 0) {
      const gap =
        pacing.minGapMinMs + Math.floor(deps.random() * (pacing.minGapMaxMs - pacing.minGapMinMs));
      const elapsed = deps.now() - lastRequestAt;
      if (gap > elapsed) await deps.sleep(gap - elapsed);
    }
    const response = await deps.send(build());
    lastRequestAt = deps.now();
    return response;
  }

  async function sleepRange(min: number, max: number): Promise<void> {
    const span = Math.max(0, max - min);
    const ms = min + Math.floor(deps.random() * span);
    if (ms > 0) await deps.sleep(ms);
  }

  async function flow(auth: ConceptAuth | null, reason: string): Promise<ConceptRunResult> {
    const credentials = auth as ConceptAuth;
    const flowGeneration = generation;
    /** 本轮是否仍然有效：插件存活且期间没有换号/重置 */
    const alive = () => deps.active() && flowGeneration === generation;
    /**
     * 本轮专用发布：换号/重置（代际变化）后旧流程的结果一律丢弃，
     * 既不覆盖面板也不污染新账号的进度。
     */
    const emit = (phase: ConceptPhase, patch?: Partial<ConceptRunResult>): void => {
      if (flowGeneration !== generation) return;
      publish(phase, patch);
    };
    result = emptyResult();
    emit('checking', { message: '正在检查状态...' });
    deps.log('concept run start: ' + reason);

    // ---- 1. 基准快照（用于计算本次新增天数）----
    let base: VipSnapshot = { concept: '', tvip: '', luxury: '', superVip: '' };
    try {
      const snapshotResponse = await request(credentials, () => buildVipDetailRequest(credentials));
      base = parseVipDetailResponse(snapshotResponse, deps.now());
    } catch (error) {
      // 快照失败不拦流程：领取动作本身有幂等保护
      deps.log('concept vip detail unavailable: ' + String((error as Error)?.message || error));
    }

    // ---- 2. 预热 ----
    await sleepRange(pacing.warmupMinMs, pacing.warmupMaxMs);
    if (!alive()) {
      // 插件停用 → 提示中断；换号/重置 → 静默收口，不发布旧账号结果
      emit('skipped', { message: '插件已停用，领取中断', finishedAt: deps.now() });
      return result;
    }

    // ---- 3. 听歌领取（第 1 步）----
    emit('listening', { steps: 0, message: '正在听歌领取...' });
    let claimed = false;
    let listenAlready = false;
    try {
      const listenResponse = await request(credentials, () => buildListenClaimRequest(credentials));
      const listen = parseListenClaimResponse(listenResponse);
      if (listen.ok) {
        claimed = !listen.already;
        listenAlready = listen.already;
        emit('listening', {
          steps: 1,
          claimed,
          message: listen.already ? '听歌领取今日已完成' : '听歌领取成功',
        });
      } else {
        // 听歌失败不中断：广告次数仍可能有效
        deps.log('concept listen claim failed: ' + listen.message);
        emit('listening', { steps: 0, message: listen.message });
      }
    } catch (error) {
      deps.log('concept listen claim error: ' + String((error as Error)?.message || error));
      emit('listening', { steps: 0, message: '听歌领取异常' });
    }

    if (!alive()) {
      emit('skipped', { message: '插件已停用，领取中断', finishedAt: deps.now() });
      return result;
    }

    // ---- 4. 广告领取 ×8（第 2~9 步）----
    let step = listenAlready || result.steps > 0 ? 1 : 0;
    let adsDone = 0;
    let exhausted = false;
    let failed = false;
    for (let i = 1; i <= CONCEPT_AD_MAX; i += 1) {
      if (!alive()) break;
      emit('advertising', {
        steps: step,
        message: '正在广告领取（' + i + '/' + CONCEPT_AD_MAX + '）...',
      });
      let stop = false;
      try {
        const adResponse = await request(credentials, () => buildAdClaimRequest(credentials));
        const ad = parseAdClaimResponse(adResponse);
        if (ad.ok && !ad.exhausted) {
          claimed = true;
          adsDone += 1;
          step = Math.min(CONCEPT_TOTAL_STEPS, step + 1);
          emit('advertising', {
            steps: step,
            claimed,
            message: '广告领取已完成（' + i + '/' + CONCEPT_AD_MAX + '）',
          });
        } else if (ad.exhausted) {
          exhausted = true;
          step = Math.min(CONCEPT_TOTAL_STEPS, step + 1);
          emit('advertising', { steps: step, message: ad.message });
          stop = true;
        } else {
          failed = true;
          emit('advertising', { steps: step, message: ad.message });
          stop = true;
        }
      } catch (error) {
        failed = true;
        deps.log('concept ad claim error: ' + String((error as Error)?.message || error));
        emit('advertising', { steps: step, message: '广告领取异常' });
        stop = true;
      }
      if (stop) break;
      if (i < CONCEPT_AD_MAX) {
        // 25~35s 基础间隔 + 概率长停顿（KugouHelper enhanced 同口径）
        const delay = adClaimDelayMs(deps.random);
        deps.log('concept ad gap ' + delay + 'ms');
        await deps.sleep(delay);
      }
    }

    // ---- 5. 单日概念 VIP + 畅听升级（额外奖励，不占 9 步配额）----
    // 这两项与听歌/广告配额无关：即使 9 步全部领完，它们仍可能当天首次成功。
    // 因此单独记 bonusClaimed，避免把「配额早已领完」的当天误标成刚领取。
    let bonusClaimed = false;
    if (alive()) {
      emit('advertising', { steps: step, message: '正在领取单日概念VIP…' });
      try {
        const dayResponse = await request(credentials, () => buildDayVipClaimRequest(credentials));
        const day = parseDayVipResponse(dayResponse);
        if (day.ok && !day.already) bonusClaimed = true;
        deps.log('concept day vip: ' + day.message);
      } catch (error) {
        deps.log('concept day vip error: ' + String((error as Error)?.message || error));
      }
      if (alive()) {
        emit('advertising', { steps: step, message: '正在检查畅听VIP升级…' });
        try {
          const upgradeResponse = await request(credentials, () =>
            buildVipUpgradeRequest(credentials),
          );
          const upgrade = parseUpgradeResponse(upgradeResponse);
          if (upgrade.ok && !upgrade.noReward) bonusClaimed = true;
          deps.log('concept vip upgrade: ' + upgrade.message);
        } catch (error) {
          deps.log('concept vip upgrade error: ' + String((error as Error)?.message || error));
        }
      }
    }

    // ---- 6. 收尾：查最新到期时间并算增量 ----
    let after: VipSnapshot = base;
    if (alive()) {
      try {
        const finalResponse = await request(credentials, () => buildVipDetailRequest(credentials));
        after = parseVipDetailResponse(finalResponse, deps.now());
      } catch (error) {
        deps.log(
          'concept vip detail refresh failed: ' + String((error as Error)?.message || error),
        );
      }
    }
    if (flowGeneration !== generation) {
      // 期间已换号/重置：结果属于旧账号，既不发布也不计入每日状态
      return result;
    }
    const gainDays = gainDaysOf(base.concept, after.concept, deps.now());

    if (claimed || bonusClaimed) {
      emit('done', {
        claimed: true,
        alreadyClaimed: false,
        // 只有真正领满 9 步才满格；bonus-only（听歌/广告都没新增）保持实际步数
        steps: claimed ? CONCEPT_TOTAL_STEPS : step,
        gainDays,
        expiry: after.concept,
        message: gainDays > 0 ? '已领取概念 VIP +' + gainDays + ' 天' : '已领取概念 VIP，任务完成',
        finishedAt: deps.now(),
      });
      return result;
    }
    if (listenAlready && exhausted) {
      emit('done', {
        claimed: false,
        alreadyClaimed: true,
        steps: CONCEPT_TOTAL_STEPS,
        gainDays,
        expiry: after.concept,
        message: '今天的概念VIP已经领取过了，不要重复领取',
        finishedAt: deps.now(),
      });
      return result;
    }
    if (listenAlready || exhausted) {
      // 部分完成：听歌已领或广告次数用尽，但仍有未完成项（通常是失败）
      emit(failed ? 'failed' : 'done', {
        claimed: false,
        alreadyClaimed: false,
        steps: step,
        gainDays,
        expiry: after.concept,
        message: failed ? '部分领取失败，稍后重试' : '今日可领取项已完成',
        finishedAt: deps.now(),
      });
      return result;
    }
    emit('failed', {
      claimed: false,
      steps: step,
      gainDays,
      expiry: after.concept,
      message: '概念 VIP 领取失败，稍后重试',
      finishedAt: deps.now(),
    });
    return result;
  }

  return {
    get result() {
      return result;
    },
    get running() {
      return running;
    },
    runWith(auth: ConceptAuth | null, reason: string): Promise<ConceptRunResult> {
      // 串行化：并发触发合并到同一轮
      if (queued) return queued;
      // 未登录：立刻返回，且不占用 queued —— 否则面板每次轮询都会命中在途
      // Promise，刷新按钮就一直处于 loading 状态。
      if (!hasConceptAuth(auth)) {
        publish('skipped', {
          ...emptyResult(),
          phase: 'skipped',
          message: '概念版尚未登录，请先在宿主中登录酷狗账号',
          finishedAt: deps.now(),
        });
        return Promise.resolve(result);
      }
      running = true;
      lastRequestAt = 0;
      const runGeneration = generation;
      queued = (async () => {
        try {
          return await flow(auth, reason);
        } catch (error) {
          deps.log('concept flow crashed: ' + String((error as Error)?.message || error));
          // 换号/重置后崩掉的旧流程不得覆盖新账号的结果
          if (runGeneration === generation) {
            publish('failed', {
              message: '领取流程异常：' + String((error as Error)?.message || error),
              finishedAt: deps.now(),
            });
          }
          return result;
        } finally {
          // 只有仍属当前代际的运行才能收尾：reset() 之后旧流程不得清掉新账号的运行标记
          if (runGeneration === generation) {
            running = false;
            queued = null;
            deps.publish();
          }
        }
      })();
      return queued;
    },
    restore(value: unknown): void {
      const restored = parseConceptRunResult(value);
      if (!restored) return;
      result = restored;
      deps.publish();
    },
    reset(): void {
      // 代际自增：在途流程看到代际变化后立即收口，不再用旧账号 token 发请求，
      // 也不再把它已领到的旧进度写回面板（换号/退出场景）。
      // 运行标记在这里就地释放：旧流程的 finally 因代际不符不会再动它们，
      // 若不清空会让新账号的自动领取被永久挡在 running 之外。
      generation += 1;
      running = false;
      queued = null;
      result = emptyResult();
      lastRequestAt = 0;
      deps.publish();
    },
  };
}
