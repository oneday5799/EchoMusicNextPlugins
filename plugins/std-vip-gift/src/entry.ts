// 自动领取一天豪华 VIP —— 启动时自动跑完 #2238 五档里程碑并兑换天卡。
//
// 与宿主账号体系的关系：酷狗标准版（appid=1005）与宿主使用的概念版（appid=3116）是
// **互不通用**的两套会话族（签名 profile 不同，token 不能互换），宿主也不向插件暴露
// 账号凭证。因此本插件在面板内自带酷狗扫码登录：未登录时展示二维码，扫码后插件持有
// 标准版 token（仅存本插件私有存储），用于后续所有金币/天卡请求。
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

const PLUGIN_VERSION = '1.0.0';
const NET_TIMEOUT_MS = 25_000;
/** 启动后延迟一点再跑：等宿主窗口与网络就绪，也不与启动动画抢资源 */
const STARTUP_DELAY_MS = 4000;
/** 已领取后的复查间隔（天卡每自然周一次，低频即可） */
const RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const STORAGE_ACCOUNT = 'stdAccount';
const STORAGE_DEVICE = 'stdDevice';
const STORAGE_LAST_RUN = 'lastRun';

interface StoredLastRun {
  /** 上次运行完成时的自然日（YYYYMMDD），用于「今天已领过就不重复跑」 */
  day: string;
  claimed: boolean;
  orderNo: string;
  message: string;
  finishedAt: number;
}

function todayCode(): string {
  const now = new Date();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  return (
    String(now.getFullYear()) +
    (month < 10 ? '0' + month : String(month)) +
    (day < 10 ? '0' + day : String(day))
  );
}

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
  let lastRun: StoredLastRun | null = null;
  const pendingSleeps = new Set<() => void>();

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
    const loginState = login.state;
    ctx.ui.setState({
      version: PLUGIN_VERSION,
      loggedIn: hasCredentials(account),
      loginPhase: loginState.phase,
      loginPhaseLabel: LOGIN_PHASE_LABEL[loginState.phase],
      loginImage: qrImageSource(loginState.image),
      loginUrl: loginState.url,
      loginMessage: loginState.message,
      nickname: account ? account.nickname || account.userid : '',
      avatar: account ? account.avatar : '',
      phase: result.phase,
      phaseLabel: PHASE_LABEL[result.phase],
      running: runner.running,
      claimed: result.claimed,
      done: result.done,
      max: result.max,
      steps: result.steps,
      totalSteps: result.totalSteps,
      coins: result.coins,
      orderNo: result.orderNo,
      message: result.message,
      finishedAt: result.finishedAt,
      lastDay: lastRun ? lastRun.day : '',
      lastClaimed: lastRun ? lastRun.claimed : false,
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
      account = authorizedAccount;
      device = authorizedDevice;
      void persistSession();
      void ctx.toast.success('酷狗标准版账号已登录');
      publishPanel();
      // 登录成功即开跑：这正是「启动自动领取」在首次使用时的形态
      scheduleRun('login', 1200);
    },
  });

  const runner: Runner = createRunner({
    send: (request) => send(request),
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        const finish = () => {
          pendingSleeps.delete(finish);
          resolve();
        };
        pendingSleeps.add(finish);
        const registration = ctx.setTimer('sleep', Math.max(1, ms), false, finish);
        if (!registration) finish();
      }),
    now: () => Date.now(),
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

  async function persistLastRun(result: RunResult): Promise<void> {
    lastRun = {
      day: todayCode(),
      claimed: result.claimed,
      orderNo: result.orderNo,
      message: result.message,
      finishedAt: result.finishedAt,
    };
    try {
      await awaitOperation(ctx.io.writeValue(STORAGE_LAST_RUN, lastRun as never));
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
      const storedLast = await awaitOperation(ctx.io.readValue(STORAGE_LAST_RUN));
      if (storedLast && typeof storedLast === 'object') {
        const record = storedLast as Record<string, unknown>;
        lastRun = {
          day: String(record.day ?? ''),
          claimed: record.claimed === true,
          orderNo: String(record.orderNo ?? ''),
          message: String(record.message ?? ''),
          finishedAt: Number(record.finishedAt) || 0,
        };
      }
    } catch {
      // 首次运行没有存储值
    }
    if (account && device) login.restore(account, device);
    publishPanel();
  }

  // ---------- 运行调度 ----------

  function scheduleRun(reason: string, delayMs: number): void {
    const registration = ctx.setTimer('startup-run', Math.max(1, delayMs), false, () => {
      void runOnce(reason);
    });
    if (!registration) void runOnce(reason);
  }

  async function runOnce(reason: string): Promise<void> {
    if (disposed || !ctx.active) return;
    if (!hasCredentials(account) || !device) {
      // 未登录：面板显示二维码，不产生任何网关请求
      publishPanel();
      return;
    }
    const result = await runner.runWith(account, device, reason);
    if (disposed) return;
    await persistLastRun(result);
    publishPanel();
    if (result.phase === 'done' && result.claimed) {
      if (result.alreadyClaimed) {
        void ctx.toast.info('今天已经领取过了，不要重复领取');
      } else {
        void ctx.toast.success(result.message || '已领取 1 天豪华 VIP');
      }
    } else if (result.phase === 'failed') {
      void ctx.toast.warning(result.message || '领取失败，详见面板');
    } else if (result.phase === 'skipped' && reason === 'manual') {
      void ctx.toast.info(result.message || '本次未领取');
    }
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
          title: '自动领豪华VIP',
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
        // 关闭面板即停止二维码轮询，避免后台空转
        login.stop();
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

  function onPanelOpened(): void {
    if (!hasCredentials(account)) {
      const phase = login.state.phase;
      // 未登录/过期/失败时立即出码；等待中或已扫码则沿用现有二维码
      if (phase === 'idle' || phase === 'expired' || phase === 'failed') login.start();
    } else if (!runner.running) {
      // 有凭据时刷新一次：面板数据不该是几小时前的
      void runOnce('panel_open');
    }
    publishPanel();
  }

  // ---------- 命令 ----------

  ctx.registerCommand('panel.opened', (args) => {
    pageOpen = args?.active !== false;
    if (pageOpen) onPanelOpened();
    else login.stop();
    return null;
  });

  ctx.registerCommand('qr-start', () => {
    login.start();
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
    lastRun = null;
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
    // 退出后若面板仍开着，立刻重新出码
    if (pageOpen || dialogActive) login.start();
    return { ok: true };
  });

  ctx.registerCommand('claim-now', () => {
    if (!hasCredentials(account) || !device) {
      void ctx.toast.warning('尚未登录，请使用标准版/概念版APP扫码登录');
      return { ok: false };
    }
    if (runner.running) {
      void ctx.toast.info('正在领取中，请稍候');
      return { ok: false };
    }
    void runOnce('manual');
    return { ok: true };
  });

  // 调试用：从宿主控制台查看关键状态（QML 不调用）
  ctx.registerCommand('status', () => ({
    version: PLUGIN_VERSION,
    loggedIn: hasCredentials(account),
    loginPhase: login.state.phase,
    phase: runner.result.phase,
    running: runner.running,
    lastDay: lastRun ? lastRun.day : '',
  }));

  // ---------- 注册界面 ----------

  ctx.ui.registerPage('panel', 'qml/VipPanel.qml');
  ctx.ui.registerTitlebarActionDefinition('open-panel', {
    title: '自动领豪华VIP',
    icon: 'gift',
    tooltip: '自动领豪华VIP',
    defaultPlacement: 'toolbar',
    order: 101,
    onClick: () => {
      void openPanelDialog();
    },
  });

  // ---------- 启动 ----------

  const ready = (async () => {
    await loadStored();
    // 已登录就照常跑：流程自带幂等（本周已领 → done，未投放 → skipped），
    // 不必依赖本地日期标记提前短路
    scheduleRun('startup', STARTUP_DELAY_MS);
  })();

  // 低频复查：天卡每自然周限 1 次，6 小时粒度足够，也不制造请求噪声
  ctx.setTimer('recheck', RECHECK_INTERVAL_MS, true, () => {
    if (disposed || !ctx.active) return;
    if (!hasCredentials(account) || !device) return;
    if (runner.running) return;
    void runOnce('recheck');
  });

  ctx.onDispose(() => {
    disposed = true;
    login.stop();
    disposeDialog();
    for (const finish of Array.from(pendingSleeps)) finish();
    pendingSleeps.clear();
    pageOpen = false;
  });

  void ready;
}

export function deactivate() {
  // onDispose 已按逆序回收全部资源；保留导出以满足可选约定
}
