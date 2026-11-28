// 领取流程状态机：#2238 五档里程碑 → 天卡兑换。
//
// 设计要点：
//   - 全部依赖注入（send / sleep / now），Node 测试可直接跑真实协议解析逻辑
//   - 内部捕获全部异常，永不向调用链抛出（否则调用点会静默失效）
//   - 节奏对齐 KugouHelper 风控结论：档间 4~10.5s 基础 + 抖动，另有概率性长停顿；
//     任意两次网关请求之间至少 0.9~2.2s（消灭亚秒级请求簇）
//   - 不做 double_code 翻倍链（需真实广告凭证，且里程碑固定 +1000 已足够凑齐天卡价）
//   - 串行化：并发触发（启动 + 面板打开 + 手动刷新）合并为一次，不叠加请求

import {
  buildGiftDetailRequest,
  buildGiftExchangeRequest,
  buildTaskInfoRequest,
  buildVipSubmitRequest,
  describeGiftBlock,
  hasCredentials,
  parseCoinEnvelope,
  parseExchangeResponse,
  parseSubmitAward,
  parseVipGiftDetail,
  parseVipTaskInfo,
  type CoinEnvelope,
  type HttpRequest,
  type HttpResponse,
  type StdAccount,
  type StdDevice,
  type VipTaskState,
} from './kugou.ts';

export interface Pacing {
  /** 首次请求前的预热区间（ms）：避免「刚启动/刚登录就立刻打领取接口」的机器特征 */
  warmupMinMs: number;
  warmupMaxMs: number;
  /** 档间基础延迟下界（ms） */
  stepMinMs: number;
  /** 档间基础延迟上界（ms） */
  stepMaxMs: number;
  /** 基础延迟之上的抖动上界（ms） */
  jitterMaxMs: number;
  /** 长停顿概率与区间（ms） */
  pauseProb: number;
  pauseMinMs: number;
  pauseMaxMs: number;
  /** 犹豫概率与区间（ms） */
  hesitateProb: number;
  hesitateMinMs: number;
  hesitateMaxMs: number;
  /** 微停顿概率与区间（ms）：介于档间与最小间隔之间的短停顿 */
  microPauseProb: number;
  microPauseMinMs: number;
  microPauseMaxMs: number;
  /** 任意两次网关请求的最小间隔（ms） */
  minGapMinMs: number;
  minGapMaxMs: number;
  /** 兑换天卡前的额外「核对」停顿（ms）：真人会先看一眼金币余额 */
  exchangeMinMs: number;
  exchangeMaxMs: number;
}

/**
 * 与 KugouHelper module/_kg_pacing.js 同口径，并额外叠加两处随机性：
 *   - 档间基础延迟按 0.6 次幂偏斜，多数集中在区间下段、少数接近上界（比均匀分布更像人）
 *   - 每档之间独立重抽，不做「第 N 档固定 X 秒」的线性节奏
 */
export const DEFAULT_PACING: Pacing = {
  warmupMinMs: 3000,
  warmupMaxMs: 9000,
  stepMinMs: 4000,
  stepMaxMs: 8000,
  jitterMaxMs: 2500,
  pauseProb: 0.12,
  pauseMinMs: 15_000,
  pauseMaxMs: 45_000,
  hesitateProb: 0.2,
  hesitateMinMs: 1500,
  hesitateMaxMs: 5000,
  microPauseProb: 0.18,
  microPauseMinMs: 800,
  microPauseMaxMs: 2600,
  minGapMinMs: 900,
  minGapMaxMs: 2200,
  exchangeMinMs: 2500,
  exchangeMaxMs: 7000,
};

/** 测试用零节奏：不发真实延时，也不抖动 */
export const INSTANT_PACING: Pacing = {
  warmupMinMs: 0,
  warmupMaxMs: 0,
  stepMinMs: 0,
  stepMaxMs: 0,
  jitterMaxMs: 0,
  pauseProb: 0,
  pauseMinMs: 0,
  pauseMaxMs: 0,
  hesitateProb: 0,
  hesitateMinMs: 0,
  hesitateMaxMs: 0,
  microPauseProb: 0,
  microPauseMinMs: 0,
  microPauseMaxMs: 0,
  minGapMinMs: 0,
  minGapMaxMs: 0,
  exchangeMinMs: 0,
  exchangeMaxMs: 0,
};

export interface RunnerDeps {
  send(request: HttpRequest): Promise<HttpResponse>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** 随机源：注入以便测试确定性（默认 Math.random） */
  random?(): number;
  active(): boolean;
  log(message: string): void;
  publish(): void;
  pacing?: Pacing;
}

export type Phase =
  'idle' | 'checking' | 'milestones' | 'exchanging' | 'done' | 'skipped' | 'failed';

export interface RunResult {
  phase: Phase;
  /** 是否成功领取（或本周已领过） */
  claimed: boolean;
  /** 本次是「服务端已领过」而非新领取：用于区分 toast 文案 */
  alreadyClaimed: boolean;
  done: number;
  max: number;
  /** 进度条已完成步数：5 档里程碑 + 兑换天卡共 6 步（兑换成功算最后一步） */
  steps: number;
  totalSteps: number;
  /** 本次运行累计到账金币 */
  coins: number;
  orderNo: string;
  message: string;
  finishedAt: number;
}

export const PHASE_LABEL: { [key in Phase]: string } = {
  idle: '待运行',
  checking: '检查状态',
  milestones: '正在执行',
  exchanging: '正在领取',
  done: '已领取',
  skipped: '已跳过',
  failed: '失败',
};

export interface Runner {
  readonly result: RunResult;
  readonly running: boolean;
  /** 用当前凭据运行；凭据缺失时立即返回且不产生请求 */
  runWith(account: StdAccount | null, device: StdDevice | null, reason: string): Promise<RunResult>;
  /** 从存储恢复上次结果：面板重开时不必重跑就能展示进度 */
  restore(value: unknown): void;
  reset(): void;
}

/** 从存储值安全还原上次结果（缺失或损坏时返回 null） */
export function parseRunResult(value: unknown): RunResult | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const phase = String(record.phase || 'idle');
  const known = ['idle', 'checking', 'milestones', 'exchanging', 'done', 'skipped', 'failed'];
  return {
    phase: (known.indexOf(phase) >= 0 ? phase : 'idle') as Phase,
    claimed: record.claimed === true,
    alreadyClaimed: record.alreadyClaimed === true,
    done: Math.max(0, Number(record.done) || 0),
    max: Math.max(1, Number(record.max) || 5),
    steps: Math.max(0, Number(record.steps) || 0),
    totalSteps: Math.max(1, Number(record.totalSteps) || 6),
    coins: Math.max(0, Number(record.coins) || 0),
    orderNo: String(record.orderNo || ''),
    message: String(record.message || ''),
    finishedAt: Number(record.finishedAt) || 0,
  };
}

function emptyResult(): RunResult {
  return {
    phase: 'idle',
    claimed: false,
    alreadyClaimed: false,
    done: 0,
    max: 5,
    steps: 0,
    totalSteps: 6,
    coins: 0,
    orderNo: '',
    message: '',
    finishedAt: 0,
  };
}

export function createRunner(deps: RunnerDeps): Runner {
  const pacing = deps.pacing ?? DEFAULT_PACING;
  const random = deps.random ?? Math.random;
  let result = emptyResult();
  let running = false;
  let lastGapAt = 0;
  /** 本轮是否已过预热（预热只在每次运行开头做一次） */
  let warmed = false;
  /** 在途/排队中的运行：并发触发（启动 + 面板打开 + 手动）合并到同一次，不叠加请求 */
  let activeRun: Promise<RunResult> | null = null;
  /**
   * 运行代际：reset()（退出登录 / 重新登录）时自增。
   * 在途流程发现代际变化后立即收口，不再用旧账号 token 继续请求，
   * 也不再把旧账号的进度写回面板。
   */
  let generation = 0;

  function randomBetween(min: number, max: number): number {
    return min + random() * Math.max(0, max - min);
  }

  /**
   * 偏斜随机：把均匀分布压向区间下段（幂 0.6 使 0.5 分位落在约 0.66 处）。
   * 真人操作不是均匀分布——多数很快，偶尔拖很久；均匀分布本身就是一种机器特征。
   */
  function skewedBetween(min: number, max: number): number {
    const t = Math.pow(random(), 0.6);
    return min + t * Math.max(0, max - min);
  }

  /** 任意两次网关请求之间的最小间隔 */
  async function minGap(): Promise<void> {
    const wait = lastGapAt + randomBetween(pacing.minGapMinMs, pacing.minGapMaxMs) - deps.now();
    if (wait > 0) await deps.sleep(wait);
    lastGapAt = deps.now();
  }

  /** 档间节奏：偏斜基础延迟 + 抖动，另有微停顿/长停顿/犹豫三档叠加 */
  async function stepPacing(): Promise<void> {
    await deps.sleep(
      skewedBetween(pacing.stepMinMs, pacing.stepMaxMs) + random() * pacing.jitterMaxMs,
    );
    // 三档互斥，避免一次停顿叠出几分钟
    if (random() < pacing.pauseProb) {
      await deps.sleep(skewedBetween(pacing.pauseMinMs, pacing.pauseMaxMs));
    } else if (random() < pacing.hesitateProb) {
      await deps.sleep(randomBetween(pacing.hesitateMinMs, pacing.hesitateMaxMs));
    } else if (random() < pacing.microPauseProb) {
      await deps.sleep(randomBetween(pacing.microPauseMinMs, pacing.microPauseMaxMs));
    }
  }

  /** 首轮预热：让第一批请求不紧跟插件启动/登录成功 */
  async function warmup(): Promise<void> {
    if (warmed) return;
    warmed = true;
    const ms = skewedBetween(pacing.warmupMinMs, pacing.warmupMaxMs);
    if (ms > 0) await deps.sleep(ms);
  }

  function publish(phase: Phase, patch?: Partial<RunResult>): void {
    result = { ...result, phase, ...(patch || {}) };
    // 进度条固定 6 步：前 5 步是里程碑档位，第 6 步是兑换天卡。
    // 兑换成功（含服务端已领过）直接满格，避免「已领取但进度条不满」的错觉。
    const max = result.max > 0 ? result.max : 5;
    result.totalSteps = max + 1;
    result.steps = result.claimed ? result.totalSteps : Math.min(max, Math.max(0, result.done));
    deps.publish();
  }

  async function request(
    account: StdAccount,
    device: StdDevice,
    build: (account: StdAccount, device: StdDevice) => HttpRequest,
  ): Promise<CoinEnvelope> {
    await minGap();
    const response = await deps.send(build(account, device));
    return parseCoinEnvelope(response);
  }

  async function fetchTaskState(account: StdAccount, device: StdDevice): Promise<VipTaskState> {
    const envelope = await request(account, device, (a, d) => buildTaskInfoRequest(a, d));
    return parseVipTaskInfo(envelope);
  }

  async function runFlow(account: StdAccount, device: StdDevice): Promise<RunResult> {
    const flowGeneration = generation;
    /** 本轮是否仍然有效：插件存活且期间没有退出登录/重置 */
    const alive = () => deps.active() && flowGeneration === generation;
    /** 本轮专用发布：换号/退出后旧流程的结果一律丢弃 */
    const emit = (phase: Phase, patch?: Partial<RunResult>): void => {
      if (flowGeneration !== generation) return;
      publish(phase, patch);
    };
    // ---- 1. 预热 + 任务状态与资格 ----
    emit('checking', {
      claimed: false,
      alreadyClaimed: false,
      message: '正在检查状态...',
      done: 0,
      coins: 0,
      orderNo: '',
    });
    await warmup();
    let task = await fetchTaskState(account, device);
    if (flowGeneration !== generation) return result;
    if (!task.eligible) {
      // 11005 = 账号未投放本活动：重试无意义，直接终态
      emit('skipped', {
        claimed: false,
        alreadyClaimed: false,
        done: 0,
        coins: 0,
        orderNo: '',
        message: task.message,
        finishedAt: deps.now(),
      });
      return result;
    }
    emit('checking', {
      done: task.done,
      max: task.max,
      message: '今日进度 ' + task.done + '/' + task.max + ' 档',
    });
    if (task.exchangeStatus === 2) {
      emit('done', {
        claimed: true,
        alreadyClaimed: true,
        done: task.done,
        max: task.max,
        orderNo: task.orderNo,
        message: '今天的豪华VIP已经领取过了，不要重复领取',
        finishedAt: deps.now(),
      });
      return result;
    }

    // ---- 2. 天卡可用性预检（命中显式周/日上限就不白跑里程碑）----
    const detailEnvelope = await request(account, device, (a, d) =>
      buildGiftDetailRequest(a, d, task.giftId),
    );
    const detail = parseVipGiftDetail(detailEnvelope);
    if (flowGeneration !== generation) return result;
    if (
      detail.ok &&
      (detail.weekExceeded || detail.dayLimitHit || detail.userLimitHit || detail.intervalExceeded)
    ) {
      emit('skipped', {
        claimed: false,
        alreadyClaimed: false,
        done: task.done,
        max: task.max,
        coins: 0,
        message: '当前不可领取（' + describeGiftBlock(detail) + '）',
        finishedAt: deps.now(),
      });
      return result;
    }

    // ---- 3. 五档里程碑 ----
    let coins = 0;
    let done = task.done;
    const max = task.max;
    if (done < max) {
      emit('milestones', { done, max, message: '开始执行（' + done + '/' + max + '）' });
      for (let tier = done; tier < max; tier += 1) {
        if (!alive()) {
          emit('failed', {
            done,
            max,
            coins,
            message: '插件已停用，领取中断',
            finishedAt: deps.now(),
          });
          return result;
        }
        await stepPacing();
        if (flowGeneration !== generation) return result;
        const sec = Math.floor(deps.now() / 1000);
        const submitEnvelope = await request(account, device, (a, d) =>
          buildVipSubmitRequest(a, d, task.unitCoins, sec),
        );
        if (flowGeneration !== generation) return result;
        const award = parseSubmitAward(submitEnvelope);
        if (!submitEnvelope.ok || award <= 0) {
          const why =
            (submitEnvelope.errcode ? '（' + submitEnvelope.errcode + '）' : '') ||
            submitEnvelope.error ||
            '空响应';
          emit('failed', {
            done,
            max,
            coins,
            message: '进度 ' + (tier + 1) + ' 执行失败' + why,
            finishedAt: deps.now(),
          });
          return result;
        }
        coins += award;
        done = tier + 1;
        emit('milestones', {
          done,
          max,
          coins,
          message: '进度 ' + done + ' 已完成',
        });
      }
      // 复查确认进度真正到 5（服务端去重，done_count 不会超上限）
      task = await fetchTaskState(account, device);
      if (flowGeneration !== generation) return result;
      if (task.eligible) done = Math.max(done, task.done);
    }

    // ---- 4. 天卡兑换 ----
    emit('exchanging', {
      done,
      max,
      coins,
      message: '执行完成，正在领取豪华VIP…',
    });
    // 兑换前先停一下再重查天卡状态：真人会先核对金币余额再点兑换，
    // 也避免「最后一档提交成功 → 立刻兑换」这种紧贴的双请求特征
    const settle = skewedBetween(pacing.exchangeMinMs, pacing.exchangeMaxMs);
    if (settle > 0) await deps.sleep(settle);
    if (flowGeneration !== generation) return result;
    // 兑换前重查天卡状态：取服务端真实标价，并再确认一次可兑换
    const refreshEnvelope = await request(account, device, (a, d) =>
      buildGiftDetailRequest(a, d, task.giftId),
    );
    if (flowGeneration !== generation) return result;
    const gift = parseVipGiftDetail(refreshEnvelope);
    if (!gift.ok) {
      emit('failed', { done, max, coins, message: gift.message, finishedAt: deps.now() });
      return result;
    }
    if (!gift.canExchange) {
      emit('skipped', {
        claimed: false,
        done,
        max,
        coins,
        message: '当前不可领取（' + describeGiftBlock(gift) + '）',
        finishedAt: deps.now(),
      });
      return result;
    }
    const exchangeEnvelope = await request(account, device, (a, d) =>
      buildGiftExchangeRequest(a, d, gift.coins, task.giftId),
    );
    if (flowGeneration !== generation) return result;
    const exchange = parseExchangeResponse(exchangeEnvelope);
    if (!exchange.ok) {
      emit(exchange.alreadyClaimed ? 'done' : 'failed', {
        claimed: exchange.alreadyClaimed,
        // 61016 = 服务端判定已兑换过：同样走「今天已经领取过了」的提示
        alreadyClaimed: exchange.alreadyClaimed,
        done,
        max,
        coins,
        message: exchange.message,
        finishedAt: deps.now(),
      });
      return result;
    }

    // ---- 5. 验证到账 ----
    const verify = await fetchTaskState(account, device);
    if (flowGeneration !== generation) return result;
    const orderNo = exchange.orderNo || verify.orderNo;
    emit('done', {
      claimed: true,
      alreadyClaimed: false,
      done: verify.eligible ? verify.done : done,
      max,
      coins,
      orderNo,
      message: '已领取 1 天豪华 VIP，任务完成',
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
    restore(value: unknown): void {
      const restored = parseRunResult(value);
      if (!restored) return;
      result = restored;
      deps.publish();
    },
    reset(): void {
      // 代际自增：在途流程看到代际变化后立即收口，不再用旧账号 token 发请求，
      // 也不再把旧账号的进度写回面板（退出登录/重新登录场景）。
      // 运行标记就地释放：旧流程的 finally 因代际不符不会再动它们。
      generation += 1;
      running = false;
      activeRun = null;
      result = emptyResult();
      deps.publish();
    },
    runWith(account, device, reason) {
      // 已在跑（或刚排队）时直接复用同一次运行：返回同一个 Promise，
      // 调用方拿到的是本次运行的真实结果，也不会重复发出任何请求。
      if (activeRun) return activeRun;
      // 未登录：立刻返回，且不占用 activeRun —— 否则面板每次轮询都会命中在途
      // Promise，刷新按钮就一直处于 loading 状态。
      if (!hasCredentials(account) || !device) {
        publish('skipped', {
          ...emptyResult(),
          phase: 'skipped',
          message: '标准版尚未登录，请点击「立即登录」扫码',
          finishedAt: deps.now(),
        });
        return Promise.resolve(result);
      }
      const runGeneration = generation;
      const next = (async () => {
        if (!deps.active()) return result;
        running = true;
        warmed = false;
        try {
          deps.log('run start: ' + reason);
          return await runFlow(account as StdAccount, device);
        } catch (error) {
          const message = String((error as Error)?.message || error);
          deps.log('run failed: ' + message);
          // 退出/换号后崩掉的旧流程不得覆盖新账号的结果
          if (runGeneration === generation) {
            publish('failed', { message: '领取流程异常：' + message, finishedAt: deps.now() });
          }
          return result;
        } finally {
          if (runGeneration === generation) {
            running = false;
            activeRun = null;
          }
        }
      })();
      activeRun = next;
      return next;
    },
  };
}
