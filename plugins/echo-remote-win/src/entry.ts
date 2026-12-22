/**
 * 插件入口：生命周期编排。宿主的 webServer 只能监听回环地址，所以局域网访问靠两级结构：
 *   手机 → bin/echo-remote-bridge-x64.exe(C++ 反向代理，监听 0.0.0.0) → 插件 webServer(127.0.0.1 随机端口)
 * 这里负责起停这条链路、处理授权与进程退出，并把宿主 SDK 适配成 RemoteHost 交给 service.ts。
 */
import {
  awaitOperation,
  type EchoPluginContext,
  type EchoPluginRegistration,
  type EchoPluginWebSocket,
  type JsonValue,
  type PluginProcessInfo,
  type WebServerRequest,
  type WebServerResponse,
} from 'echo:plugin-sdk';
import { createQtHost } from './host.ts';
import { DEFAULT_SETTINGS, normalizeSettings, type RemoteSettings } from './settings.ts';
import {
  createRemote,
  type NotifyLevel,
  type RemoteController,
  type RemoteRequest,
  type RemoteResponse,
} from './service.ts';

const PLUGIN_NAME = '局域网遥控 (WIN)';
/** WebSocket 路径与上游页面一致；HTTP 请求走其它路径，互不影响。 */
const WS_PATH = '/ws';
/** 推送节拍：state 500ms，队列/歌词元数据 2s。 */
const TICK_MS = 500;
/** 一次操作里接连保存（改完端口直接切开关）在这个间隔内只提示一次。 */
const SAVE_NOTICE_GAP_MS = 500;
/** 桥接程序：插件只支持 Windows，其它系统的宿主按 manifest 的 requires.platforms 直接判为不兼容。 */
const BRIDGE_EXECUTABLE = 'bin/echo-remote-bridge-x64.exe';

type Phase = 'stopped' | 'starting' | 'running' | 'stopping';

/** 统一 toast：固定插件名前缀，插件停用后静默。 */
function toast(ctx: EchoPluginContext, level: NotifyLevel, message: string): void {
  if (ctx.active) void ctx.toast[level](`[${PLUGIN_NAME}] ${message}`);
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  return String(error);
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

/** 用户拒绝授权时宿主取消操作，错误码不保证；码或文案里带 cancel 都按取消处理。 */
function isCancelled(error: unknown): boolean {
  return /cancel/i.test(codeOf(error) + ' ' + messageOf(error));
}

/** 桥接进程的退出码约定（见 bridge-src/bridge.hpp 的 kExit*）。 */
function bridgeExitMessage(info: PluginProcessInfo, port: number): string {
  if (info.exitCode === 3)
    return `端口 ${port} 无法监听（可能被占用或没有权限），换一个端口后再启动`;
  if (info.exitCode === 4) return '插件本地服务无响应';
  if (info.exitCode === 2) return '桥接程序参数错误，请重新安装插件';
  // 5 = 本机没有可用的网卡 IPv4 地址：断网/飞行模式/只有虚拟网卡，重装插件解决不了。
  if (info.exitCode === 5)
    return '本机没有可用的网卡 IPv4 地址（未联网、飞行模式或只有虚拟网卡），连上网络后再启动';
  const code = info.exitCode === undefined ? '未知' : String(info.exitCode);
  return `桥接程序异常退出（代码 ${code}）`;
}

function toWebResponse(response: RemoteResponse): WebServerResponse {
  return {
    status: response.status,
    headers: response.headers,
    body: response.body as WebServerResponse['body'],
  };
}

/** 宿主 WS 待发操作 ≥64 时拒绝下发；这里把「没被接受」告诉 service，下一拍重发。 */
function sendText(socket: EchoPluginWebSocket, text: string): boolean {
  if (socket.readyState !== 1) return false;
  try {
    // 文档约定：Pending0/Running1/Succeeded2/Failed3/Canceled4，终态只发生一次。
    // 3 和 4 都是「这一帧没发出去」，只有 0/1/2 可能被宿主接受。
    const state = socket.sendText(text).state;
    return state === 0 || state === 1 || state === 2;
  } catch {
    return false;
  }
}

export function activate(ctx: EchoPluginContext) {
  let settings: RemoteSettings = DEFAULT_SETTINGS;
  /** 代数：每次起停/会话失效自增，在途的启动链收尾时据此判断自己是否已经过期。 */
  let session = 0;
  let phase: Phase = 'stopped';
  /** 主动停止中：此时桥接进程退出是预期内的，不按意外处理。 */
  let stopping = false;
  let loopbackPort = 0;
  let bridgeId = '';
  /** launch 回包前 bridge 就退出时暂存退出信息，回包后立即按失败处理。 */
  let launchingRound = 0;
  const earlyExits = new Map<string, PluginProcessInfo>();
  let tickTimer: EchoPluginRegistration | null = null;
  /** 在途的收尾任务；非空表示正在停，此时不能再起，也不能重复收尾。 */
  let teardownJob: Promise<void> | null = null;
  const remote: RemoteController = createRemote(createQtHost(ctx));

  function fail(message: string): void {
    remote.setStatus({ running: false, busy: false, message });
    toast(ctx, 'warning', `局域网遥控启动失败：${message}`);
  }

  // ---------- 宿主接口注册 ----------

  function registerHandlers(): void {
    if (
      !ctx.webServer.onRequest(
        'remote-http',
        (request: WebServerRequest): Promise<WebServerResponse> => {
          const remoteRequest: RemoteRequest = {
            method: request.method,
            path: request.path,
            query: request.query,
            body: request.body,
          };
          return remote.handleRequest(remoteRequest).then(toWebResponse);
        },
      )
    )
      throw new Error('无法注册遥控 HTTP 处理器');
    // 路径校验由宿主完成（只放行 listen 时声明的 WS_PATH），这里只需放行升级
    if (!ctx.webServer.onUpgrade('remote-ws', () => ({ accept: true })))
      throw new Error('无法注册遥控 WebSocket 升级处理器');
    if (
      !ctx.webServer.onConnection('remote-ws', (socket) => {
        let onText: (text: string) => void = () => undefined;
        let onClosed: () => void = () => undefined;
        const messageSlot = (data: string | ArrayBuffer): void => {
          if (typeof data === 'string') onText(data);
        };
        const closedSlot = (): void => onClosed();
        const detach = remote.attachSocket(
          {
            send: (text) => sendText(socket, text),
            close: () => socket.close(1001, 'server stopping'),
          },
          {
            onMessage: (handler) => {
              onText = handler;
            },
            onClosed: (handler) => {
              onClosed = handler;
            },
          },
        );
        socket.message.connect(messageSlot);
        socket.closed.connect(closedSlot);
        return () => {
          detach();
          socket.message.disconnect(messageSlot);
          socket.closed.disconnect(closedSlot);
        };
      })
    )
      throw new Error('无法注册遥控 WebSocket 连接处理器');
  }

  // ---------- 起停 ----------

  function launchBridge(round: number): Promise<boolean> {
    const args = [
      '--listen',
      `0.0.0.0:${settings.port}`,
      '--target',
      `http://127.0.0.1:${loopbackPort}`,
    ];
    earlyExits.clear();
    launchingRound = round;
    return awaitOperation(ctx.process.launch({ executable: BRIDGE_EXECUTABLE, args })).then(
      (info) => {
        if (launchingRound === round) launchingRound = 0;
        if (round !== session) {
          // 等待授权期间链路已被取代：进程已起来，立即收掉
          void ctx.process.terminate(info.id);
          return false;
        }
        const early = earlyExits.get(info.id);
        earlyExits.delete(info.id);
        if (early) {
          // 进程在 launch 回包前就退了：不进 running，按既有失败路径收尾
          remote.setStatus({ message: bridgeExitMessage(early, settings.port) });
          return false;
        }
        bridgeId = info.id;
        return true;
      },
      (error: unknown) => {
        if (launchingRound === round) launchingRound = 0;
        if (round !== session) return false;
        if (isCancelled(error)) {
          remote.setStatus({
            message: '已取消启动桥接程序，局域网功能不可用（重新点击「启动服务」可再次尝试）',
          });
        } else if (codeOf(error) === 'InvalidArgument') {
          // 宿主在弹授权框之前就拒绝：可执行文件缺失或不在包内
          remote.setStatus({
            message:
              '没有可运行的桥接程序：安装包缺少 bin/echo-remote-bridge-x64.exe，请重新安装插件',
          });
        } else remote.setStatus({ message: `桥接程序启动失败：${messageOf(error)}` });
        return false;
      },
    );
  }

  function start(): Promise<void> {
    // 正在收尾：等上一个链路收完再起，避免两次起停交错
    if (teardownJob) return teardownJob.then(() => start());
    if (phase !== 'stopped') return Promise.resolve();
    const round = ++session;
    phase = 'starting';
    remote.setPort(settings.port);
    remote.setStatus({ busy: true, message: '' });
    // 处理器是激活作用域内的注册，会话失效后会被回收，所以每次启动都重新注册
    try {
      registerHandlers();
    } catch (error) {
      phase = 'stopped';
      fail(messageOf(error));
      return Promise.resolve();
    }
    return awaitOperation(ctx.webServer.listen({ port: 0, path: WS_PATH }))
      .then((listener) => {
        if (round !== session) {
          // 等待授权期间链路已被取代：这个端口没人用了。close() 关的是「当前」监听，
          // 新一轮已经拿到端口时不能误伤，只能留给宿主在会话结束时回收
          if (!loopbackPort)
            void awaitOperation(ctx.webServer.close()).then(undefined, () => undefined);
          return false;
        }
        loopbackPort = listener.port;
        remote.setLoopback(loopbackPort);
        remote.setServing(true);
        return launchBridge(round);
      })
      .then((launched) => {
        if (round !== session) return undefined;
        if (!launched) return tearDown().then(() => fail(remote.status().message || '启动失败'));
        phase = 'running';
        remote.setStatus({ running: true, busy: false, message: '' });
        tickTimer = ctx.setTimer('remote-tick', TICK_MS, true, () => remote.tick());
        if (!tickTimer) toast(ctx, 'warning', '无法创建推送定时器，页面将退回轮询');
        toast(ctx, 'info', `正在启动局域网服务(端口 ${settings.port})…`);
        return undefined;
      })
      .catch((error: unknown) => {
        if (round !== session) return undefined;
        return tearDown().then(() =>
          fail(
            isCancelled(error)
              ? '已拒绝「启动本机 HTTP / WebSocket 服务」的授权，局域网遥控不可用'
              : messageOf(error),
          ),
        );
      });
  }

  function stopTick(): void {
    if (tickTimer) tickTimer.dispose();
    tickTimer = null;
  }

  /** 收掉桥接进程与本地监听；收尾进行中时重复调用共用同一个在途任务。 */
  function tearDown(): Promise<void> {
    if (teardownJob) return teardownJob;
    phase = 'stopping';
    stopping = true;
    stopTick();
    remote.setServing(false);
    // 开关先回弹、保持忙碌态，等进程与端口都收完再解除
    remote.setStatus({ running: false, busy: true });
    const processId = bridgeId;
    bridgeId = '';
    const port = loopbackPort;
    loopbackPort = 0;
    const jobs: Array<Promise<void>> = [];
    if (processId)
      jobs.push(awaitOperation(ctx.process.terminate(processId)).then(undefined, () => undefined));
    if (port) jobs.push(awaitOperation(ctx.webServer.close()).then(undefined, () => undefined));
    const job = Promise.all(jobs).then(() => {
      // 等待期间会话已失效：宿主回收了一切，状态由新的代数负责，这里不能回写
      if (teardownJob !== job) return;
      teardownJob = null;
      phase = 'stopped';
      stopping = false;
      remote.setStatus({ running: false, busy: false });
    });
    teardownJob = job;
    return job;
  }

  function stop(): Promise<void> {
    if (phase === 'stopped' && !teardownJob) return Promise.resolve();
    const round = ++session;
    return tearDown().then(() => {
      if (round === session) toast(ctx, 'info', '局域网遥控已停止');
    });
  }

  /** 会话失效或插件停用：宿主已经回收了进程与端口，这里只清本地引用。 */
  function resetRuntime(): void {
    phase = 'stopped';
    stopping = false;
    tickTimer = null;
    bridgeId = '';
    launchingRound = 0;
    earlyExits.clear();
    loopbackPort = 0;
    teardownJob = null;
    remote.setServing(false);
    remote.setStatus({ running: false, busy: false });
  }

  function scheduleStart(): void {
    // 等激活提交后再起服务：处理器注册在提交后才生效，授权弹窗也不该卡住激活
    if (!ctx.active) return;
    if (
      !ctx.setTimer('remote-start', 1, false, () => {
        void start();
      })
    )
      console.warn(`[${PLUGIN_NAME}] 无法创建启动任务`);
  }

  /** 落盘请求排队执行：面板的失焦、开关、按钮会接连触发保存，后提交的必须后落盘。 */
  let saveChain: Promise<unknown> = Promise.resolve();
  let lastSaveNoticeAt = 0;

  /** 面板每次都带完整字段；缺的字段沿用当前值。 */
  function settingsFrom(args: unknown): RemoteSettings {
    const patch = (args ?? {}) as Record<string, unknown>;
    return normalizeSettings({
      port: patch.port !== undefined ? patch.port : settings.port,
      autoStart: typeof patch.autoStart === 'boolean' ? patch.autoStart : settings.autoStart,
    });
  }

  /** 面板有没有带设置字段过来。 */
  function carriesSettings(args: unknown): boolean {
    const patch = args as { port?: unknown; autoStart?: unknown } | null | undefined;
    return !!patch && (patch.port !== undefined || patch.autoStart !== undefined);
  }

  /** 落盘成功才生效：失败时运行中的链路与设置都保持原样。返回端口是否变了。 */
  function persistSettings(next: RemoteSettings): Promise<boolean> {
    const previous = settings;
    // 与当前生效的设置相同就不重写、不重复提示：在途的重复提交，或没改设置就点了按钮
    if (previous.port === next.port && previous.autoStart === next.autoStart)
      return Promise.resolve(false);
    return awaitOperation(ctx.io.writeValue('settings', next as unknown as JsonValue)).then(() => {
      settings = next;
      remote.setPort(next.port);
      remote.setAutoStart(next.autoStart);
      const now = Date.now();
      if (now - lastSaveNoticeAt >= SAVE_NOTICE_GAP_MS) {
        lastSaveNoticeAt = now;
        toast(ctx, 'success', '设置已保存');
      }
      return next.port !== previous.port;
    });
  }

  /**
   * stopIfRunning：端口变了且链路在跑（或正在起停）时把服务停下，新端口要手动点「启动服务」才生效。
   * 面板点按钮时传 false：随后的启停自己决定运行状态，点「启动服务」不会刚起来就被停掉。
   */
  function saveSettings(next: RemoteSettings, stopIfRunning = true): Promise<void> {
    const job = saveChain.then(() => persistSettings(next));
    // 队列只排落盘：失败不挡住后面的保存
    saveChain = job.catch(() => undefined);
    return job.then((portChanged) => {
      if (!stopIfRunning || !portChanged || (phase === 'stopped' && !teardownJob)) return undefined;
      return stop();
    });
  }

  // ---------- 初始化 ----------

  return awaitOperation(ctx.io.readValue('settings'))
    .then(
      (stored) => normalizeSettings(stored),
      () => DEFAULT_SETTINGS,
    )
    .then((loaded) => {
      if (!ctx.active) return undefined;
      settings = loaded;
      remote.setPort(settings.port);
      remote.setAutoStart(settings.autoStart);
      remote.setStatus({});

      ctx.registerCommand('remote.start', () => start());
      ctx.registerCommand('remote.stop', () => stop());
      ctx.registerCommand('remote.toggle', (args) => {
        // 面板点按钮时带上面板上的设置：先落盘再启停，改完端口直接点「启动服务」就用新端口
        const saved = carriesSettings(args)
          ? saveSettings(settingsFrom(args), false)
          : Promise.resolve();
        return saved.then(() => (phase === 'stopped' ? start() : stop()));
      });
      ctx.registerCommand('remote.save', (args) => saveSettings(settingsFrom(args)));
      ctx.registerCommand('remote.copy', (args) => {
        const urls = remote.status().urls;
        const wanted = args && typeof args.url === 'string' ? args.url : '';
        const url = urls.includes(wanted) ? wanted : urls[0];
        if (!url) {
          toast(ctx, 'info', '暂未获取到局域网地址，请稍候');
          return undefined;
        }
        return awaitOperation(ctx.clipboard.write(url)).then(() => {
          toast(ctx, 'success', `已复制: ${url}`);
        });
      });

      ctx.process.exited.connect((info) => {
        if (info.id !== bridgeId) {
          // 退出早于 launch 回包（bridgeId 还没赋值）：记下来，回包时按启动失败处理
          if (launchingRound === session) earlyExits.set(info.id, info);
          return;
        }
        bridgeId = '';
        if (stopping) return;
        // 意外退出（端口被占用、被系统结束等）：停掉本地服务，原因留在面板上
        const reason = bridgeExitMessage(info, settings.port);
        session += 1;
        remote.setStatus({ message: reason });
        void tearDown().then(() => {
          remote.setStatus({ message: reason });
          toast(ctx, 'warning', `局域网遥控已停止：${reason}`);
        });
      });
      // 会话失效（账号切换等）：宿主已 beginRetire——ctx.active 变 false，定时器、命令、处理器
      // 全部回收，进程与本地监听也已关闭，同一个上下文不会再被接受。这里只清本地引用；
      // 插件若被重新激活会重新走 activate，autoStart 在那里生效。
      ctx.sessionInvalidated.connect(() => {
        session += 1;
        resetRuntime();
      });
      ctx.onDispose(() => {
        session += 1;
        resetRuntime();
      });
      if (!ctx.ui.registerSettings('qml/Settings.qml')) throw new Error('无法注册设置面板');
      if (settings.autoStart) scheduleStart();
      return undefined;
    });
}
