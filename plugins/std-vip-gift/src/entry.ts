// 自动领取 VIP —— 概念版（复用宿主登录态）+ 标准版豪华 VIP（插件自带扫码）。
//
// 两套会话族互不通用（酷狗标准版 appid=1005 / 概念版 appid=3116，签名 profile 不同）：
//   - 概念版：宿主登录的就是概念版会话，经 kugouAuth 能力读 authSnapshot 直接复用，
//     用户不需要为本插件再做任何登录。领取 1 次听歌 + 最多 8 次广告 = 9 步。
//   - 标准版：宿主不暴露标准版凭证，插件面板内自带扫码登录，token 只存插件私有存储，
//     用于 #2238 五档里程碑 → 天卡兑换。
//
// 自动领取策略：本地按自然日记录领取状态（src/daily.ts）。同一天内成功领取后不再
// 自动发起任何领取请求，跨天（本地 0 点）自动恢复；手动点「刷新领取」不受此限制。
// 失败后 30 分钟内也不再自动重试，避免反复打接口。打开面板只同步登录态与展示上次
// 结果，绝不触发领取。
//
// 界面：标题栏 🎁 入口 → 主窗口共享弹层（qml/PanelDialog.qml）；弹层不可用时回退页面
// （qml/VipPanel.qml）。正文共用 qml/VipPanelBody.qml，状态经 ctx.ui.setState 发布。
// 无设置面板（不调用 registerSettings）：面板即全部交互。

import { awaitOperation, type EchoPluginContext, type EchoPluginDialog } from 'echo:plugin-sdk';
import {
  hasCredentials,
  type HttpRequest,
  type HttpResponse,
  type StdAccount,
  type StdDevice,
} from './kugou.ts';
import { createLoginSession, LOGIN_PHASE_LABEL, type LoginSession } from './login.ts';
import { createRunner, PHASE_LABEL, type RunResult, type Runner } from './runner.ts';
import {
  createConceptRunner,
  CONCEPT_PHASE_LABEL,
  type ConceptRunResult,
  type ConceptRunner,
} from './concept-runner.ts';
import {
  CONCEPT_TOTAL_STEPS,
  hasConceptAuth,
  parseConceptAuthHeader,
  type ConceptAuth,
} from './concept.ts';
import {
  emptyDailyClaim,
  markAttempt,
  markClaimed,
  msUntilNextLocalMidnight,
  parseDailyClaim,
  shouldAutoClaim,
  type DailyClaimState,
} from './daily.ts';

const PLUGIN_VERSION = '1.0.2';
const NET_TIMEOUT_MS = 25_000;
/** 启动后延迟一点再跑：等宿主窗口与网络就绪，也不与启动动画抢资源 */
const STARTUP_DELAY_MS = 4000;
/** 标准版起跑相对概念版的额外错峰（ms）：两套请求族不在同一时刻发起 */
const STD_STAGGER_MS = 6000;
/** 兜底复查：正常情况下由跨天定时器触发，这里只防宿主休眠导致定时器漂移 */
const RECHECK_INTERVAL_MS = 60 * 60 * 1000;

const STORAGE_ACCOUNT = 'stdAccount';
const STORAGE_DEVICE = 'stdDevice';
const STORAGE_LAST_RUN = 'lastRun';
const STORAGE_CONCEPT_RUN = 'conceptLastRun';
const STORAGE_DAILY = 'dailyClaim';

/** 服务端下发的 qrcode_img 是裸 base64 PNG，QML Image 需要完整 data URL */
function qrImageSource(image: string): string {
  if (!image) return '';
  return image.indexOf('data:') === 0 ? image : 'data:image/png;base64,' + image;
}

function isAccount(value: unknown): value is StdAccount {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.token === 'string' && typeof record.userid === 'string';
}

function isDevice(value: unknown): value is StdDevice {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.guid === 'string' &&
    typeof record.mid === 'string' &&
    typeof record.dfid === 'string'
  );
}

export function activate(ctx: EchoPluginContext) {
  let disposed = false;
  let pageOpen = false;
  let dialogHandle: EchoPluginDialog | null = null;
  let dialogActive = false;
  let dialogOpening = false;
  let account: StdAccount | null = null;
  let device: StdDevice | null = null;
  /** 概念版登录态（宿主 authSnapshot 解析结果，仅驻内存，账号切换即刷新） */
  let conceptAuth: ConceptAuth | null = null;
  let conceptRevision = '';
  let conceptAuthWarned = false;
  /** 概念版昵称：经宿主 userDetail 取一次，账号切换时清空重取 */
  let conceptNickname = '';
  /** 标准版二维码是否已被用户主动请求显示（未点「立即登录」不显示也不轮询） */
  let stdLoginVisible = false;
  /** 本地每日领取状态：跨天自动失效 */
  let daily: DailyClaimState = emptyDailyClaim();
  const pendingSleeps = new Set<() => void>();
  /**
   * 身份代际：概念版换号、标准版退出/重新登录时自增。
   * runner.reset() 只保证旧流程不再发请求，但它的 Promise 仍会 resolve（返回共享的
   * result 对象）；同一账号重新登录时 userid 比对无法区分新旧流程，这里用代际兜底，
   * 避免把新流程的部分结果当成旧流程的完成结果落盘或弹提示。
   */
  let conceptEpoch = 0;
  let stdEpoch = 0;
  /** 概念版登录态是否已同步过：区分「启动首次同步」与「运行期换号」 */
  let conceptSynced = false;

  // ---------- 传输层 ----------

  async function send(request: HttpRequest): Promise<HttpResponse> {
    const options: Parameters<typeof ctx.net.request>[0] = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      responseType: request.responseType,
      timeoutMs: NET_TIMEOUT_MS,
    };
    if (request.body !== undefined) options.body = request.body;
    try {
      const response = await awaitOperation(ctx.net.request(options));
      return { ok: true, status: response.status, data: response.data };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: String((error as Error)?.message || error),
      };
    }
  }

  // ---------- 状态发布 ----------

  function publishPanel(): void {
    if (disposed) return;
    const result: RunResult = runner.result;
    const concept: ConceptRunResult = conceptRunner.result;
    const loginState = login.state;
    ctx.ui.setState({
      version: PLUGIN_VERSION,
      // 身份板块：概念版看宿主登录态，标准版看插件自有会话
      conceptLoggedIn: hasConceptAuth(conceptAuth),
      conceptNickname,
      conceptUserId: conceptAuth ? conceptAuth.userid : '',
      stdLoggedIn: hasCredentials(account),
      stdLoginVisible,
      stdLoginPhase: loginState.phase,
      stdLoginPhaseLabel: LOGIN_PHASE_LABEL[loginState.phase],
      stdLoginImage: qrImageSource(loginState.image),
      stdLoginUrl: loginState.url,
      stdLoginMessage: loginState.message,
      stdNickname: account ? account.nickname || '' : '',
      stdUserId: account ? account.userid : '',
      stdAvatar: account ? account.avatar : '',
      // 概念版领取进度（9 步）
      conceptPhase: concept.phase,
      conceptPhaseLabel: CONCEPT_PHASE_LABEL[concept.phase],
      conceptRunning: conceptRunner.running,
      conceptClaimed: concept.claimed,
      conceptAlreadyClaimed: concept.alreadyClaimed,
      conceptSteps: concept.steps,
      conceptTotalSteps: CONCEPT_TOTAL_STEPS,
      conceptGainDays: concept.gainDays,
      conceptExpiry: concept.expiry,
      conceptMessage: concept.message,
      conceptFinishedAt: concept.finishedAt,
      // 豪华 VIP 领取进度（6 步）
      stdPhase: result.phase,
      stdPhaseLabel: PHASE_LABEL[result.phase],
      stdRunning: runner.running,
      stdClaimed: result.claimed,
      stdDone: result.done,
      stdMax: result.max,
      stdSteps: result.steps,
      stdTotalSteps: result.totalSteps,
      stdCoins: result.coins,
      stdOrderNo: result.orderNo,
      stdMessage: result.message,
      stdFinishedAt: result.finishedAt,
      panelOpen: pageOpen || dialogActive,
    });
  }

  const login: LoginSession = createLoginSession({
    send: (request) => send(request),
    setTimer: (id, ms, callback) => {
      ctx.setTimer(id, Math.max(1, ms), false, callback);
    },
    now: () => Date.now(),
    active: () => !disposed && ctx.active,
    log: (message) => console.info('[std-vip-gift] ' + message),
    publish: () => publishPanel(),
    onAuthorized: (authorizedAccount, authorizedDevice) => {
      // 扫码可能换了账号：身份代际自增，在途的旧会话结果不得再落盘
      if (!account || account.userid !== authorizedAccount.userid) stdEpoch += 1;
      account = authorizedAccount;
      device = authorizedDevice;
      stdLoginVisible = false;
      void persistSession();
      void ctx.toast.success('酷狗标准版账号已登录');
      publishPanel();
      // 登录成功即开跑：这正是「启动自动领取」在首次使用时的形态
      scheduleStdRun('login', 1200, true);
    },
  });

  /**
   * 统一的 sleep 实现：每次注册唯一的 timer id。
   *
   * 宿主 EchoPluginContext::registration() 对重复 id 会 dispose 掉旧注册（即停掉旧
   * 定时器，其回调再也不会触发）。概念版与豪华版两个 runner 会并行运行，若共用
   * 'sleep' 这一个 id，后注册的一方会静默取消另一方的等待，被取消的 Promise 永不
   * resolve，running 卡在 true，刷新按钮就一直转。
   */
  let sleepSeq = 0;
  function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const finish = () => {
        pendingSleeps.delete(finish);
        resolve();
      };
      pendingSleeps.add(finish);
      sleepSeq += 1;
      const registration = ctx.setTimer('sleep-' + sleepSeq, Math.max(1, ms), false, finish);
      // 注册失败（超过 1 天上限或上下文已停止接收）时不挂起：直接放行，
      // 由 active() 检查在下一步收口，避免流程卡死。
      if (!registration) finish();
    });
  }

  const runner: Runner = createRunner({
    send: (request) => send(request),
    sleep,
    now: () => Date.now(),
    random: () => Math.random(),
    active: () => !disposed && ctx.active,
    log: (message) => console.info('[std-vip-gift] ' + message),
    publish: () => publishPanel(),
  });

  const conceptRunner: ConceptRunner = createConceptRunner({
    send: (request) => send(request),
    sleep,
    now: () => Date.now(),
    random: () => Math.random(),
    active: () => !disposed && ctx.active,
    log: (message) => console.info('[std-vip-gift] ' + message),
    publish: () => publishPanel(),
  });

  // ---------- 存储 ----------

  async function persistSession(): Promise<void> {
    try {
      if (account) await awaitOperation(ctx.io.writeValue(STORAGE_ACCOUNT, account as never));
      if (device) await awaitOperation(ctx.io.writeValue(STORAGE_DEVICE, device as never));
    } catch (error) {
      console.warn(
        '[std-vip-gift] persist session failed: ' + String((error as Error)?.message || error),
      );
    }
  }

  async function persistDaily(): Promise<void> {
    try {
      await awaitOperation(ctx.io.writeValue(STORAGE_DAILY, daily as never));
    } catch {
      // 持久化失败只影响跨启动的去重，本次会话仍按内存状态工作
    }
  }

  async function persistConceptRun(result: ConceptRunResult): Promise<void> {
    try {
      await awaitOperation(ctx.io.writeValue(STORAGE_CONCEPT_RUN, result as never));
    } catch {
      // 持久化失败不影响本次会话
    }
  }

  async function persistStdRun(result: RunResult): Promise<void> {
    try {
      await awaitOperation(ctx.io.writeValue(STORAGE_LAST_RUN, result as never));
    } catch {
      // 持久化失败不影响本次会话
    }
  }

  async function loadStored(): Promise<void> {
    try {
      const storedAccount = await awaitOperation(ctx.io.readValue(STORAGE_ACCOUNT));
      if (isAccount(storedAccount)) account = storedAccount;
      const storedDevice = await awaitOperation(ctx.io.readValue(STORAGE_DEVICE));
      if (isDevice(storedDevice)) device = storedDevice;
      // 上次结果直接回填：面板重开时不必重跑就能看到进度
      runner.restore(await awaitOperation(ctx.io.readValue(STORAGE_LAST_RUN)));
      conceptRunner.restore(await awaitOperation(ctx.io.readValue(STORAGE_CONCEPT_RUN)));
      daily = parseDailyClaim(await awaitOperation(ctx.io.readValue(STORAGE_DAILY)));
    } catch {
      // 首次运行没有存储值
    }
    if (account && device) login.restore(account, device);
    publishPanel();
  }

  // ---------- 概念版登录态：直接复用宿主会话 ----------

  /**
   * 读取宿主逻辑 Authorization 头并解析成概念版鉴权。
   * 与 auto-team-vip 同口径：kugouAuth 授权后 authSnapshot 与拦截链同名头一致；
   * 未授权/未登录时抛错或返回空头，此时概念版功能降级为不可用，不影响标准版。
   */
  async function syncConceptAuth(): Promise<void> {
    try {
      const snapshot = await awaitOperation(ctx.kugou.authSnapshot());
      const header = String(snapshot?.Authorization || '');
      const revision = String(snapshot?.revision || '');
      // 昵称为空时也允许重取：首次加载失败后不能在本次会话内永久放弃
      if (revision === conceptRevision && conceptAuth && conceptNickname) return;
      conceptRevision = revision;
      const previousUserId = conceptAuth ? conceptAuth.userid : '';
      conceptAuth = parseConceptAuthHeader(header);
      // 换号即清昵称与上次领取结果，避免把 A 号的进度/昵称挂在 B 号上
      const switched = !conceptAuth || conceptAuth.userid !== previousUserId;
      if (switched) {
        conceptNickname = '';
        // 身份代际自增：让在途的旧流程结果被 entry 丢弃（同一账号重新登录也成立）
        conceptEpoch += 1;
        // reset() 会自增运行代际：旧账号的在途流程立即收口，不再用旧 token 发请求
        conceptRunner.reset();
      }
      publishPanel();
      if (conceptAuth && !conceptNickname) void loadConceptNickname();
      // 运行期换到新账号：按该账号的本地状态补一次自动领取，不必等最长 1 小时的兜底复查。
      // 首次同步（启动）不在这里调度——启动流程已单独排了 startup 那一轮，
      // 重复注册同一个 timer id 会把 4s 的启动延迟覆盖成 2s。
      const isFirstSync = !conceptSynced;
      conceptSynced = true;
      if (switched && conceptAuth && !isFirstSync) scheduleConceptRun('account', 2000, true);
    } catch (error) {
      // kugouAuth 未授权是常见状态（用户可在插件管理里撤销），只提示一次
      if (!conceptAuthWarned) {
        conceptAuthWarned = true;
        console.warn(
          '[std-vip-gift] concept auth unavailable: ' + String((error as Error)?.message || error),
        );
      }
    }
  }

  /** 概念版昵称：走宿主 kugouApi 的 userDetail，不额外消耗插件自己的请求签名 */
  async function loadConceptNickname(): Promise<void> {
    try {
      const profile = await awaitOperation(ctx.kugou.request('userDetail', {}));
      const nickname = profile && profile.nickname ? String(profile.nickname) : '';
      if (nickname && nickname !== conceptNickname) {
        conceptNickname = nickname;
        publishPanel();
      }
    } catch (error) {
      // 昵称只是展示信息：取不到就退回显示 userid，不影响领取
      console.warn(
        '[std-vip-gift] concept nickname unavailable: ' +
          String((error as Error)?.message || error),
      );
    }
  }

  // ---------- 运行调度 ----------

  /** 标准版：auto=true 时先查本地每日状态，今天领过就直接跳过 */
  function scheduleStdRun(reason: string, delayMs: number, auto: boolean): void {
    const registration = ctx.setTimer('std-run', Math.max(1, delayMs), false, () => {
      void runStdOnce(reason, auto);
    });
    if (!registration) void runStdOnce(reason, auto);
  }

  function scheduleConceptRun(reason: string, delayMs: number, auto: boolean): void {
    const registration = ctx.setTimer('concept-run', Math.max(1, delayMs), false, () => {
      void runConceptOnce(reason, auto);
    });
    if (!registration) void runConceptOnce(reason, auto);
  }

  async function runConceptOnce(reason: string, auto: boolean): Promise<void> {
    if (disposed || !ctx.active) return;
    // 未登录：不产生任何网关请求，也不进入 running 态
    if (!hasConceptAuth(conceptAuth)) return;
    if (conceptRunner.running) return;
    const now = Date.now();
    const userId = conceptAuth ? conceptAuth.userid : '';
    // 今天已领过（或刚失败过）：自动流程直接跳过，不再打任何领取接口。
    // 带上 userid：换号后旧账号的「已领取」不应挡住新账号。
    if (auto && !shouldAutoClaim(daily, 'concept', now, userId)) return;
    if (auto) {
      daily = markAttempt(daily, 'concept', now, userId);
      void persistDaily();
    }
    const runEpoch = conceptEpoch;
    const result = await conceptRunner.runWith(conceptAuth, reason);
    if (disposed) return;
    // 期间宿主换了账号（或重新登录）：这次结果属于旧账号，既不落盘也不提示
    if (runEpoch !== conceptEpoch) return;
    if (!conceptAuth || conceptAuth.userid !== userId) return;
    void persistConceptRun(result);
    // 今日全部领完（alreadyClaimed）同样要落本地状态：否则 30 分钟退避一过又会重打接口
    if (result.claimed || result.alreadyClaimed) {
      daily = markClaimed(daily, 'concept', Date.now(), userId);
      void persistDaily();
    }
    publishPanel();
    if (result.phase === 'done' && result.claimed) {
      void ctx.toast.success(result.message || '概念 VIP +2 天，任务完成');
    } else if (result.phase === 'done' && result.alreadyClaimed && reason === 'manual') {
      void ctx.toast.info(result.message || '今天已经领取过了，不要重复领取');
    } else if (result.phase === 'failed') {
      void ctx.toast.warning(result.message || '概念 VIP 领取失败，详见面板');
    } else if (result.phase === 'skipped' && reason === 'manual') {
      void ctx.toast.info(result.message || '本次未领取');
    }
  }

  async function runStdOnce(reason: string, auto: boolean): Promise<void> {
    if (disposed || !ctx.active) return;
    // 未登录：不产生任何网关请求，也不进入 running 态
    if (!hasCredentials(account) || !device) return;
    if (runner.running) return;
    const now = Date.now();
    const userId = account ? account.userid : '';
    if (auto && !shouldAutoClaim(daily, 'std', now, userId)) return;
    if (auto) {
      daily = markAttempt(daily, 'std', now, userId);
      void persistDaily();
    }
    const runEpoch = stdEpoch;
    const result = await runner.runWith(account, device, reason);
    if (disposed) return;
    // 期间用户退出了标准版登录（或换了账号）：结果属于旧会话，不落盘也不提示
    if (runEpoch !== stdEpoch) return;
    if (!account || account.userid !== userId) return;
    void persistStdRun(result);
    // 今日已领过（服务端 exchange_status=2）同样落本地状态，避免退避后重复请求
    if (result.claimed || result.alreadyClaimed) {
      daily = markClaimed(daily, 'std', Date.now(), userId);
      void persistDaily();
    }
    publishPanel();
    if (result.phase === 'done' && result.claimed) {
      if (result.alreadyClaimed) {
        void ctx.toast.info('今天已经领取过了，不要重复领取');
      } else {
        void ctx.toast.success(result.message || '豪华 VIP +1 天，任务完成');
      }
    } else if (result.phase === 'failed') {
      void ctx.toast.warning(result.message || '领取失败，详见面板');
    } else if (result.phase === 'skipped' && reason === 'manual') {
      void ctx.toast.info(result.message || '本次未领取');
    }
  }

  /** 宿主 setTimer 的硬上限：超过就直接拒绝注册（EchoPluginContext::setTimer） */
  const MAX_TIMER_MS = 86_400_000;

  /** 跨天调度：本地 0 点后自动恢复领取（每天一次） */
  function scheduleMidnight(): void {
    if (disposed) return;
    // 夹到宿主上限内：0 点整时 msUntilNextLocalMidnight 正好是 24h，
    // 再加缓冲就会超过上限被 setTimer 拒绝，跨天定时器将永久失效。
    const wait = Math.min(MAX_TIMER_MS, msUntilNextLocalMidnight(Date.now()) + 2000);
    ctx.setTimer('midnight', wait, false, () => {
      if (disposed || !ctx.active) return;
      // 0 点后立刻重排下一轮，并把两边的自动领取都放行
      scheduleMidnight();
      scheduleConceptRun('midnight', 1000, true);
      scheduleStdRun('midnight', 1000 + STD_STAGGER_MS, true);
    });
    // 注册失败只可能是上下文已停止接收（interval 已夹在上限内），此时重试同样会失败，
    // 真正的恢复由启动流程与 1 小时兜底复查负责，这里不再挂无效的 retry 链。
  }

  // ---------- 面板弹窗 ----------

  async function openPanelDialog(): Promise<void> {
    // 重入守卫：弹窗打开是异步的（正文 QML 加载期间未完成），双击/连点不能叠加打开
    if (dialogActive || dialogOpening) return;
    dialogOpening = true;
    try {
      const handle = await awaitOperation(
        ctx.ui.showDialog({
          component: 'qml/PanelDialog.qml',
          width: 400,
          title: '自动领取VIP',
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
        // 关闭弹窗：仅当页面也不可见时才停掉二维码轮询（两个界面共享登录会话）
        hideLoginIfNoSurface();
        publishPanel();
      });
      publishPanel();
      onPanelOpened();
    } catch (error) {
      // 正文异步加载期间用户按遮罩/Esc，宿主会取消未完成的打开操作（Canceled）。
      // 这是主动关闭而非故障：静默收尾，不提示也不跳页。
      const code = (error as Error & { code?: string })?.code;
      if (!disposed && code !== 'Canceled') {
        console.warn(
          '[std-vip-gift] dialog unavailable, falling back to page: ' +
            String((error as Error)?.message || error),
        );
        void ctx.toast.warning('弹窗打开失败，已改用页面面板');
        try {
          await awaitOperation(ctx.ui.navigate('panel'));
        } catch {
          // 页面回退也失败时保持静默：状态仍由定时复查维护
        }
      }
    } finally {
      dialogOpening = false;
    }
  }

  function disposeDialog(): void {
    dialogOpening = false;
    if (dialogHandle) {
      const handle = dialogHandle;
      dialogHandle = null;
      dialogActive = false;
      handle.close();
    } else {
      dialogActive = false;
    }
  }

  /**
   * 页面与弹窗共用同一份二维码登录会话：只有两个界面都关掉时才停止轮询并隐藏，
   * 否则关弹窗会把页面上正在显示的二维码一起清掉（反之亦然）。
   */
  function hideLoginIfNoSurface(): void {
    if (pageOpen || dialogActive) return;
    stdLoginVisible = false;
    login.stop();
  }

  /**
   * 打开面板：只同步登录态与展示上次结果，不自动领取。
   * 领取由启动流程与跨天定时器负责；用户想立刻重跑就点「刷新领取」。
   */
  function onPanelOpened(): void {
    void syncConceptAuth();
    if (!hasCredentials(account) && stdLoginVisible) {
      // 标准版未登录：只在用户已点「立即登录」时出码，打开面板本身不触发
      const phase = login.state.phase;
      if (phase === 'idle' || phase === 'expired' || phase === 'failed') login.start();
    }
    publishPanel();
  }

  // ---------- 命令 ----------

  ctx.registerCommand('panel.opened', (args) => {
    pageOpen = args?.active !== false;
    if (pageOpen) onPanelOpened();
    // 页面被隐藏时，若弹窗还开着就保留二维码会话（两个界面共用同一份登录态）
    else hideLoginIfNoSurface();
    return null;
  });

  /** 用户点击「立即登录」：此时才在豪华 VIP 板块内出码 */
  ctx.registerCommand('login-show', () => {
    stdLoginVisible = true;
    const phase = login.state.phase;
    if (phase === 'idle' || phase === 'expired' || phase === 'failed') login.start();
    publishPanel();
    return { ok: true };
  });

  ctx.registerCommand('qr-start', () => {
    stdLoginVisible = true;
    login.start();
    publishPanel();
    return { ok: true };
  });

  ctx.registerCommand('qr-stop', () => {
    login.stop();
    return { ok: true };
  });

  ctx.registerCommand('qr-url', () => login.state.url || '');

  ctx.registerCommand('sign-out', () => {
    account = null;
    device = null;
    stdLoginVisible = false;
    // 身份代际自增：在途流程的旧结果不得在退出后落盘
    stdEpoch += 1;
    login.signOut();
    runner.reset();
    void (async () => {
      try {
        await awaitOperation(ctx.io.removeValue(STORAGE_ACCOUNT));
        await awaitOperation(ctx.io.removeValue(STORAGE_DEVICE));
        await awaitOperation(ctx.io.removeValue(STORAGE_LAST_RUN));
      } catch {
        // 清空失败不阻塞退出
      }
    })();
    void ctx.toast.info('已退出标准版账号');
    // 退出后若面板仍开着，回到「点击立即登录」状态，不自动出码
    publishPanel();
    return { ok: true };
  });

  /** 豪华 VIP 手动刷新：不受本地每日状态限制 */
  ctx.registerCommand('claim-now', () => {
    if (!hasCredentials(account) || !device) {
      void ctx.toast.warning('标准版尚未登录，请先点击「立即登录」');
      return { ok: false };
    }
    if (runner.running) {
      void ctx.toast.info('正在领取中，请稍候');
      return { ok: false };
    }
    void runStdOnce('manual', false);
    return { ok: true };
  });

  /** 概念 VIP 手动刷新：不受本地每日状态限制 */
  ctx.registerCommand('concept-claim', () => {
    if (!hasConceptAuth(conceptAuth)) {
      void ctx.toast.warning('概念版尚未登录，请先在宿主中登录酷狗账号');
      return { ok: false };
    }
    if (conceptRunner.running) {
      void ctx.toast.info('正在领取中，请稍候');
      return { ok: false };
    }
    void runConceptOnce('manual', false);
    return { ok: true };
  });

  // 调试用：从宿主控制台查看关键状态（QML 不调用）
  ctx.registerCommand('status', () => ({
    version: PLUGIN_VERSION,
    conceptLoggedIn: hasConceptAuth(conceptAuth),
    conceptNickname,
    conceptPhase: conceptRunner.result.phase,
    conceptRunning: conceptRunner.running,
    stdLoggedIn: hasCredentials(account),
    stdLoginVisible,
    stdPhase: runner.result.phase,
    stdRunning: runner.running,
    conceptDay: daily.conceptDay,
    stdDay: daily.stdDay,
  }));

  // ---------- 注册界面 ----------

  ctx.ui.registerPage('panel', 'qml/VipPanel.qml');
  ctx.ui.registerTitlebarActionDefinition('open-panel', {
    title: '自动领取VIP',
    icon: 'gift',
    tooltip: '自动领取VIP',
    defaultPlacement: 'toolbar',
    order: 101,
    onClick: () => {
      void openPanelDialog();
    },
  });

  // ---------- 启动 ----------

  const ready = (async () => {
    await loadStored();
    await syncConceptAuth();
    // 启动时按本地每日状态决定是否真的领取：今天领过就什么都不发
    scheduleConceptRun('startup', STARTUP_DELAY_MS, true);
    scheduleStdRun('startup', STARTUP_DELAY_MS + STD_STAGGER_MS, true);
    scheduleMidnight();
  })();

  // 宿主账号切换/续期：重取快照，概念版请求立即跟上新 token
  ctx.kugou.accountChanged.connect(() => {
    conceptNickname = '';
    void syncConceptAuth();
  });

  // 兜底复查：正常由跨天定时器触发，这里只防宿主休眠导致定时器漂移
  ctx.setTimer('recheck', RECHECK_INTERVAL_MS, true, () => {
    if (disposed || !ctx.active) return;
    if (!conceptRunner.running) void runConceptOnce('recheck', true);
    if (!runner.running) void runStdOnce('recheck', true);
  });

  ctx.onDispose(() => {
    disposed = true;
    login.stop();
    disposeDialog();
    for (const finish of Array.from(pendingSleeps)) finish();
    pendingSleeps.clear();
    pageOpen = false;
    conceptAuth = null;
    conceptNickname = '';
    stdLoginVisible = false;
  });

  void ready;
}

export function deactivate() {
  // onDispose 已按逆序回收全部资源；保留导出以满足可选约定
}
