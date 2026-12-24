import { type EchoPluginRegistration } from 'echo:plugin-sdk';
import { isUsableSongId } from './queue.ts';

/**
 * 从「点了这一行」到「说一句话」的等待上限。15 秒是刻意取大的：真机上这条缺陷是**永远**转圈，
 * 而慢网络、切音质、长队列首次缓冲都可能让 `loading` 挂上几秒 —— 阈值取低了就是在用户没出问题时
 * 报一次故障，比漏报更糟。宁可让真正确定的那一次多等十秒。
 */
export const STUCK_WAIT_MS = 15000;

/** 宿主 `setTimer` 的周期 id。同一个 id 顶掉上一个待触发的定时器，所以全程只会有一条在飞。 */
export const WATCH_ID = 'ai-picks-stuck';

/**
 * 卡住时那一句。措辞受两条约束：
 * 1. 只说确知的事。「这一行没带上可用歌曲号」是插件自己没补上的（`current()` 里宿主读回的
 *    `songId` 为 0 才出声），「一直停在加载」是可观察事实；「宿主把自己判成另一首歌」是根因，
 *    见 `queue.ts` 头注那条链路。
 * 2. 只承诺验过的退路。「重新生成一次」必然带来带歌曲号的新载荷，是插件自己能兑现的。
 *    「改音质」看着像能脱困（换一条取地址路径），但没在真机上验过，就不写。
 */
export const STUCK_TEXT =
  '这一首一直停在加载：它没带上可用歌曲号，宿主可能把自己判成了另一首歌。' +
  '重新生成一次再播，或先点别的行。';

/** 与装配层之间的接缝：测试喂假的加载态与曲目，真机接 `ctx.player` / `ctx.setTimer`。 */
export interface WatchdogHost {
  loading(): boolean;
  /** 当前在播曲目的 hash（原样大小写，本层折叠）与宿主读回的歌曲号。 */
  current(): { hash: string; songId: string };
  setTimer(delayMs: number, callback: () => void): EchoPluginRegistration | null;
  speak(text: string): void;
}

export interface StuckWatchdog {
  /** 点了一行已知缺号的曲目：开始盯它这一次加载。 */
  watch(hash: string): void;
  /** 宿主任何一次加载态 / 曲目变化都调它；好了就收工，不许等到超时才闭嘴。 */
  observe(): void;
  /** 插件卸载：清定时器，别把回调留成一个没有上下文的孤儿。 */
  stop(): void;
  /** 现在盯着哪一行（空串 = 没盯）。给测试与排障看，不给界面读。 */
  pending(): string;
}

/**
 * 「点了却一直在加载」的看门狗（R57 第三件）。
 *
 * 它不是修复，是承认失败的兜底：那条死局（`queue.ts` 头注）里宿主的 `m_loading` 只有失败/停止路径
 * 会清、自己没有任何看门狗，界面会一直转。用户此刻最需要的是一句实话，而不是以为软件坏了。
 *
 * 三条自律，缺一不可：
 * - **只说自己欠的号**：到点时若宿主读回的歌曲号是可用的，卡住就不是这个缺陷，一声不发。
 *   慢网络、别的插件的歌、同一 hash 从曲库播放，都不该由本插件下判断。
 * - **一次点击只盯一行**：新的 `watch` 顶掉旧的，绝不并发多个定时器（几条回调会在同一刻叠出
 *   好几条 toast）。
 * - **说过一次就住口**：`spoken` 记住说过的那一行，同一行重复触发不再刷；换一行才重新开口。
 *   刷 toast 是打断，用户已经知道这首歌不响了。
 */
export function createStuckWatchdog(host: WatchdogHost): StuckWatchdog {
  let watching = '';
  let spoken = '';
  let timer: EchoPluginRegistration | null = null;

  const disarm = (): void => {
    if (timer) {
      timer.dispose();
      timer = null;
    }
  };

  const giveUp = (): void => {
    watching = '';
    disarm();
  };

  const fire = (hash: string): void => {
    timer = null;
    // 触发这一刻重新取证，而不是信「15 秒前它缺号」：等待期间可能已经起播、可能用户切了歌、
    // 可能这一行后来被补上了号。「超时」本身不是证据，「超时时还停在同一行、仍缺号、仍在加载」才是。
    if (!watching || watching !== hash) return;
    const now = host.current();
    const key = String(now.hash || '').toLowerCase();
    if (key !== hash || !host.loading() || isUsableSongId(now.songId)) {
      giveUp();
      return;
    }
    if (spoken === hash) return;
    spoken = hash;
    host.speak(STUCK_TEXT);
  };

  return {
    watch(hash: string): void {
      const key = String(hash || '').toLowerCase();
      if (!key) return;
      watching = key;
      disarm();
      // QuickJS 里没有 `setTimeout`，只有 `ctx.setTimer`（宿主对同一 id 的再次登记会顶掉前一条）。
      // 返回 null = 宿主没给这条注册（作用域已结束一类），看门狗就此失效 —— 安静地不做任何事是对的。
      timer = host.setTimer(STUCK_WAIT_MS, () => fire(key));
    },
    observe(): void {
      if (!watching) return;
      const now = host.current();
      const key = String(now.hash || '').toLowerCase();
      // 换曲 = 盯的对象已经不在这一刻了。
      if (key !== watching) {
        giveUp();
        return;
      }
      // 不再加载 = 要么起播、要么宿主自己报了失败；两种都不该再说「一直停在加载」。
      // 歌曲号已经能用 = 缺陷不在这一行（多半是那条装载期修复刚落地），同样闭嘴。
      if (!host.loading() || isUsableSongId(now.songId)) {
        giveUp();
        return;
      }
      // 仍是那一行、仍缺号、仍在加载：留着定时器，让它到点再判一次。
    },
    stop(): void {
      watching = '';
      spoken = '';
      disarm();
    },
    pending(): string {
      return watching;
    },
  };
}

/**
 * 装配层要的那句判定：这一行值不值得盯。只有「我们把没带号的行发出去了」才出声，
 * 判据与补号那几处同一条（`isUsableSongId`），所以「补号补不上」与「看门狗会说话」永远同形。
 * 返回要盯的 hash（小写），不该盯时返回空串。
 */
export function shouldWatch(candidate: { hash?: string; songId?: string } | undefined): string {
  if (!candidate || isUsableSongId(candidate.songId)) return '';
  return String(candidate.hash || '').toLowerCase();
}
