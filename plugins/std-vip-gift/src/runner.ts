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
  /** 任意两次网关请求的最小间隔（ms） */
  minGapMinMs: number;
  minGapMaxMs: number;
}

/** 与 KugouHelper module/_kg_pacing.js 同口径 */
export const DEFAULT_PACING: Pacing = {
  stepMinMs: 4000,
  stepMaxMs: 8000,
  jitterMaxMs: 2500,
  pauseProb: 0.12,
  pauseMinMs: 15_000,
  pauseMaxMs: 45_000,
  hesitateProb: 0.2,
  hesitateMinMs: 1500,
  hesitateMaxMs: 5000,
  minGapMinMs: 900,
  minGapMaxMs: 2200,
};

/** 测试用零节奏：不发真实延时，也不抖动 */
export const INSTANT_PACING: Pacing = {
  stepMinMs: 0,
  stepMaxMs: 0,
  jitterMaxMs: 0,
  pauseProb: 0,
  pauseMinMs: 0,
  pauseMaxMs: 0,
  hesitateProb: 0,
  hesitateMinMs: 0,
  hesitateMaxMs: 0,
  minGapMinMs: 0,
  minGapMaxMs: 0,
};

export interface RunnerDeps {
  send(request: HttpRequest): Promise<HttpResponse>;
  sleep(ms: number): Promise<void>;
  now(): number;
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
  reset(): void;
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
  let result = emptyResult();
  let running = false;
  let lastGapAt = 0;
  /** 在途/排队中的运行：并发触发（启动 + 面板打开 + 手动）合并到同一次，不叠加请求 */
  let activeRun: Promise<RunResult> | null = null;

  function randomBetween(min: number, max: number): number {
    return min + Math.random() * Math.max(0, max - min);
  }

  /** 任意两次网关请求之间的最小间隔 */
  async function minGap(): Promise<void> {
    const wait = lastGapAt + randomBetween(pacing.minGapMinMs, pacing.minGapMaxMs) - deps.now();
    if (wait > 0) await deps.sleep(wait);
    lastGapAt = deps.now();
  }

  /** 档间节奏：基础 4~8s + 0~2.5s 抖动，12% 长停顿，20% 犹豫 */
  async function stepPacing(): Promise<void> {
    let delay = randomBetween(pacing.stepMinMs, pacing.stepMaxMs);
    delay += Math.random() * pacing.jitterMaxMs;
    await deps.sleep(delay);
    if (Math.random() < pacing.pauseProb) {
      await deps.sleep(randomBetween(pacing.pauseMinMs, pacing.pauseMaxMs));
    } else if (Math.random() < pacing.hesitateProb) {
      await deps.sleep(randomBetween(pacing.hesitateMinMs, pacing.hesitateMaxMs));
    }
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
    // ---- 1. 任务状态与资格 ----
    publish('checking', {
      claimed: false,
      alreadyClaimed: false,
      message: '正在检查状态...',
      done: 0,
      coins: 0,
      orderNo: '',
    });
    let task = await fetchTaskState(account, device);
    if (!task.eligible) {
      // 11005 = 账号未投放本活动：重试无意义，直接终态
      publish('skipped', {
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
    publish('checking', {
      done: task.done,
      max: task.max,
      message: '今日进度 ' + task.done + '/' + task.max + ' 档',
    });
    if (task.exchangeStatus === 2) {
      publish('done', {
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
    if (
      detail.ok &&
      (detail.weekExceeded || detail.dayLimitHit || detail.userLimitHit || detail.intervalExceeded)
    ) {
      publish('skipped', {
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
      publish('milestones', { done, max, message: '开始执行（' + done + '/' + max + '）' });
      for (let tier = done; tier < max; tier += 1) {
        if (!deps.active()) {
          publish('failed', {
            done,
            max,
            coins,
            message: '插件已停用，领取中断',
            finishedAt: deps.now(),
          });
          return result;
        }
        await stepPacing();
        const sec = Math.floor(deps.now() / 1000);
        const submitEnvelope = await request(account, device, (a, d) =>
          buildVipSubmitRequest(a, d, task.unitCoins, sec),
        );
        const award = parseSubmitAward(submitEnvelope);
        if (!submitEnvelope.ok || award <= 0) {
          const why =
            (submitEnvelope.errcode ? '（' + submitEnvelope.errcode + '）' : '') ||
            submitEnvelope.error ||
            '空响应';
          publish('failed', {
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
        publish('milestones', {
          done,
          max,
          coins,
          message: '进度 ' + done + ' 已完成',
        });
      }
      // 复查确认进度真正到 5（服务端去重，done_count 不会超上限）
      task = await fetchTaskState(account, device);
      if (task.eligible) done = Math.max(done, task.done);
    }

    // ---- 4. 天卡兑换 ----
    publish('exchanging', {
      done,
      max,
      coins,
      message: '执行完成，正在领取豪华VIP…',
    });
    // 兑换前重查天卡状态：取服务端真实标价，并再确认一次可兑换
    const refreshEnvelope = await request(account, device, (a, d) =>
      buildGiftDetailRequest(a, d, task.giftId),
    );
    const gift = parseVipGiftDetail(refreshEnvelope);
    if (!gift.ok) {
      publish('failed', { done, max, coins, message: gift.message, finishedAt: deps.now() });
      return result;
    }
    if (!gift.canExchange) {
      publish('skipped', {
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
    const exchange = parseExchangeResponse(exchangeEnvelope);
    if (!exchange.ok) {
      publish(exchange.alreadyClaimed ? 'done' : 'failed', {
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
    const orderNo = exchange.orderNo || verify.orderNo;
    publish('done', {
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
    reset(): void {
      result = emptyResult();
      deps.publish();
    },
    runWith(account, device, reason) {
      // 已在跑（或刚排队）时直接复用同一次运行：返回同一个 Promise，
      // 调用方拿到的是本次运行的真实结果，也不会重复发出任何请求。
      if (activeRun) return activeRun;
      const next = (async () => {
        if (!deps.active()) return result;
        if (!hasCredentials(account) || !device) {
          // 未登录：重置上次结果，避免面板残留上一次的进度/金币
          publish('skipped', {
            ...emptyResult(),
            phase: 'skipped',
            message: '尚未登录，请使用标准版/概念版APP扫码登录',
            finishedAt: deps.now(),
          });
          return result;
        }
        running = true;
        try {
          deps.log('run start: ' + reason);
          return await runFlow(account as StdAccount, device);
        } catch (error) {
          const message = String((error as Error)?.message || error);
          deps.log('run failed: ' + message);
          publish('failed', { message: '领取流程异常：' + message, finishedAt: deps.now() });
          return result;
        } finally {
          running = false;
          activeRun = null;
        }
      })();
      activeRun = next;
      return next;
    },
  };
}
