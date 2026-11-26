// 扫码登录会话：现场注册 DeviceOnly 设备 → 取二维码 → 轮询状态 → 交出标准版 token。
//
// 关键约束（KugouHelper 实测结论）：
//   - 每次流程必须现场注册一个新 dfid 并与 key 全程绑定：绑 uid 注册、复用旧 dfid、
//     或不带 dfid 都会交出「网页族」记录（约两月不刷新即过期，之后每次扫码都是同一个
//     死 token，报 20018）。因此 register_dev 与 qrcode/check 是同一事务。
//   - 轮询是单次定时器链（不重叠）：Qt 引擎里重叠轮询会堆积请求。
//   - 二维码 3 分钟未确认即过期，需要用户点刷新重新出码。

import {
  buildQrCheckRequest,
  buildQrCreateRequest,
  buildRegisterDeviceRequest,
  deviceFromGuid,
  generateGuid,
  generateSeed,
  parseQrCheckResponse,
  parseQrCreateResponse,
  parseRegisterDeviceResponse,
  type HttpRequest,
  type HttpResponse,
  type StdAccount,
  type StdDevice,
} from './kugou.ts';

export const QR_POLL_INTERVAL_MS = 3000;
/** 二维码有效期（秒），超时后本地判定过期，不必等服务端返回 status=0 */
export const QR_TTL_MS = 180_000;

export type LoginPhase =
  'idle' | 'registering' | 'waiting' | 'scanned' | 'authorizing' | 'done' | 'expired' | 'failed';

export const LOGIN_PHASE_LABEL: { [key in LoginPhase]: string } = {
  idle: '未登录',
  registering: '正在生成二维码',
  waiting: '等待扫码',
  scanned: '已扫码，请在手机上确认',
  authorizing: '正在登录',
  done: '已登录',
  expired: '二维码已过期',
  failed: '二维码加载失败',
};

export interface LoginState {
  phase: LoginPhase;
  /** 二维码 PNG data URL（服务端直接下发） */
  image: string;
  /** 二维码内容（图片缺失时的回退展示/复制） */
  url: string;
  message: string;
  /** 昵称与头像（登录成功后） */
  nickname: string;
  avatar: string;
  /** 本次流程绑定的 dfid（与 key 同事务，登录成功后随账号一起保存） */
  dfid: string;
}

export interface LoginDeps {
  send(request: HttpRequest): Promise<HttpResponse>;
  /** 单次延时（成功回调后由调用方决定是否继续） */
  setTimer(id: string, ms: number, callback: () => void): void;
  now(): number;
  active(): boolean;
  log(message: string): void;
  publish(): void;
  onAuthorized(account: StdAccount, device: StdDevice): void;
  /** 测试注入：默认 generateGuid() */
  newGuid?(): string;
  /** 测试注入：默认 generateSeed()（register_dev 的 AES 密钥派生用） */
  newSeed?(): string;
}

export interface LoginSession {
  readonly state: LoginState;
  /** 开始一轮新流程（重新出码） */
  start(): void;
  /** 停止轮询并清空二维码（面板关闭/插件停用） */
  stop(): void;
  /** 用已有账号直接进入已登录状态（启动时恢复会话） */
  restore(account: StdAccount, device: StdDevice): void;
  /** 退出登录 */
  signOut(): void;
}

function emptyState(): LoginState {
  return {
    phase: 'idle',
    image: '',
    url: '',
    message: '',
    nickname: '',
    avatar: '',
    dfid: '',
  };
}

export function createLoginSession(deps: LoginDeps): LoginSession {
  let state = emptyState();
  let generation = 0;
  let startedAt = 0;
  let device: StdDevice | null = null;
  // 二维码 key 只在内部持有：state 面向面板，无需暴露轮询凭证
  let qrKey = '';

  function publish(patch: Partial<LoginState>): void {
    state = { ...state, ...patch };
    deps.publish();
  }

  function isCurrent(token: number): boolean {
    return token === generation && deps.active();
  }

  function schedulePoll(token: number): void {
    deps.setTimer('qr-poll', QR_POLL_INTERVAL_MS, () => {
      if (!isCurrent(token)) return;
      void poll(token);
    });
  }

  async function poll(token: number): Promise<void> {
    if (!device || !qrKey || !isCurrent(token)) return;
    // 本地过期判定：服务端 status=0 可能延迟，先按 TTL 收口
    if (deps.now() - startedAt > QR_TTL_MS) {
      publish({ phase: 'expired', message: '二维码已过期，请刷新后重新扫码' });
      return;
    }
    let response: HttpResponse;
    try {
      response = await deps.send(buildQrCheckRequest(device, qrKey));
    } catch (error) {
      if (!isCurrent(token)) return;
      deps.log('qr check failed: ' + String((error as Error)?.message || error));
      schedulePoll(token);
      return;
    }
    if (!isCurrent(token)) return;
    const result = parseQrCheckResponse(response);
    if (result.status === 0) {
      publish({ phase: 'expired', message: '二维码已过期，请刷新后重新扫码' });
      return;
    }
    if (result.status === -1) {
      publish({ phase: 'failed', message: result.message });
      return;
    }
    if (result.status === 2) {
      publish({ phase: 'scanned', message: '已扫码，请在手机酷狗中确认登录' });
      schedulePoll(token);
      return;
    }
    if (result.status === 4) {
      const account: StdAccount = {
        token: result.token,
        userid: result.userid,
        nickname: result.nickname,
        avatar: result.avatar,
      };
      const flowDevice: StdDevice = {
        guid: device.guid,
        mid: device.mid,
        dfid: device.dfid,
        uuid: device.uuid,
      };
      publish({
        phase: 'authorizing',
        message: '正在登录…',
        nickname: result.nickname,
        avatar: result.avatar,
      });
      generation += 1; // 终止轮询
      qrKey = '';
      publish({ phase: 'done', message: '登录成功' });
      deps.onAuthorized(account, flowDevice);
      return;
    }
    // status 1（等待扫码）或未知：继续轮询
    schedulePoll(token);
  }

  async function begin(token: number): Promise<void> {
    publish({ phase: 'registering', message: '正在注册设备并生成二维码…', image: '', url: '' });
    qrKey = '';
    // 每次流程新设备：guid 全新，dfid 由 register_dev 下发
    const guid = deps.newGuid ? deps.newGuid() : generateGuid();
    let candidate = deviceFromGuid(guid, '');
    const seed = deps.newSeed ? deps.newSeed() : generateSeed();
    let response: HttpResponse;
    try {
      response = await deps.send(buildRegisterDeviceRequest(candidate, seed));
    } catch (error) {
      if (!isCurrent(token)) return;
      publish({
        phase: 'failed',
        message: '设备注册失败：' + String((error as Error)?.message || error),
      });
      return;
    }
    if (!isCurrent(token)) return;
    const registered = parseRegisterDeviceResponse(seed, response);
    if (!registered.dfid) {
      publish({ phase: 'failed', message: registered.message });
      return;
    }
    candidate = deviceFromGuid(guid, registered.dfid);
    device = candidate;

    let qrResponse: HttpResponse;
    try {
      qrResponse = await deps.send(buildQrCreateRequest(candidate));
    } catch (error) {
      if (!isCurrent(token)) return;
      publish({
        phase: 'failed',
        message: '二维码创建失败：' + String((error as Error)?.message || error),
      });
      return;
    }
    if (!isCurrent(token)) return;
    const qr = parseQrCreateResponse(qrResponse);
    if (!qr.key) {
      publish({ phase: 'failed', message: qr.message });
      return;
    }
    qrKey = qr.key;
    startedAt = deps.now();
    publish({
      phase: 'waiting',
      image: qr.image,
      url: qr.url,
      message: '请使用标准版/概念版APP扫码登录',
      dfid: candidate.dfid,
    });
    schedulePoll(token);
  }

  return {
    get state() {
      return state;
    },
    start(): void {
      generation += 1;
      const token = generation;
      void begin(token);
    },
    stop(): void {
      generation += 1;
      qrKey = '';
      publish({ phase: state.phase === 'done' ? 'done' : 'idle', image: '', url: '', message: '' });
    },
    restore(account: StdAccount, restored: StdDevice): void {
      generation += 1;
      qrKey = '';
      device = restored;
      state = {
        ...emptyState(),
        phase: 'done',
        nickname: account.nickname,
        avatar: account.avatar,
        dfid: restored.dfid,
        message: '已登录',
      };
      deps.publish();
    },
    signOut(): void {
      generation += 1;
      qrKey = '';
      device = null;
      state = emptyState();
      deps.publish();
    },
  };
}
