import { type EchoPluginContext, type JsonValue, type QueueTrack } from 'echo:plugin-sdk';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  normalizeSettings,
  rawInputProblem,
  saveSettings,
  validateSettings,
  type AiSettings,
} from './config.ts';
import { AiError, requestPlan, type AiPlan } from './ai.ts';
import { resolvePlanCandidates } from './kugou.ts';
import type { Candidate } from './picker.ts';
import { enqueue, queueTitleFor, toQueueTrack } from './queue.ts';

export const PHASES = { idle: 'idle', thinking: 'thinking', ready: 'ready', error: 'error' };

const BUSY_TEXT = 'AI 正在理解要求并搜歌…';
const NO_KEY_TEXT = '还没有 API Key，去「设置 → 插件 → AI 推歌」填一个。';
const NET_TEXT = 'AI 接口没接通，核对 API Base 有没有填错、本机代理在不在跑';
const TIMEOUT_TEXT = '等了 45 秒，AI 接口一个字都没吐';
const COMMANDS = ['ai.config.save', 'ai.generate', 'ai.playAll', 'ai.playOne', 'ai.reset'];

/**
 * 把 AiError 翻成用户看得懂的一句话。分流按 kind，不按 message 前缀：
 * `requestPlan` 抛的是中文 message 加独立的 kind，靠 `message.indexOf('bad-plan')` 永远命中不了。
 */
export function aiFailureText(error: unknown): string {
  const kind = error instanceof AiError ? error.kind : '';
  const detail = error instanceof AiError ? String(error.detail || '') : '';
  if (kind === 'bad-plan') return '模型回的不是那份约定结构，再跑一次，或者换一个更靠谱的模型。';
  if (kind === 'bad-json') return '接口回包里读不到 content，换个模型或确认它有没有原样透传。';
  if (kind === 'no-key') return NO_KEY_TEXT;
  if (kind === 'bad-base') return 'API Base 要填 https 的接口地址；只有本机服务允许 http。';
  if (kind === 'http') return 'AI 接口拒绝了这次请求：' + (detail || '未知状态码');
  // detail 是「<宿主 errorCode>: <原因>」（见 ai.ts 的 net 分支），所以代码和文案都要认：
  // 只认 `timed out` 的话，宿主哪天换成 `Request deadline exceeded` 就永远退回「连不上」那句。
  if (kind === 'net') return /Timeout|timed out/i.test(detail) ? TIMEOUT_TEXT : NET_TEXT;
  // error 可能是 undefined / null（宿主裸抛、Promise.reject()），兜底分支自己不许再抛 TypeError。
  return String((error as Error)?.message ?? error ?? '未知错误');
}

export interface Controller {
  activate(): void;
  state(): JsonValue;
  applySettings(value: AiSettings): void;
  handle(
    name: string,
    args: Record<string, JsonValue>,
  ): Promise<JsonValue | void> | JsonValue | void;
  reset(): void;
}

export function createController(ctx: EchoPluginContext): Controller {
  let settings: AiSettings = { ...DEFAULT_SETTINGS };
  let candidates: Candidate[] = [];
  let tracks: QueueTrack[] = [];
  let plan: AiPlan = { artists: [], songs: [], lang: '' };
  let phase = PHASES.idle;
  let statusText = '';
  let errorText = '';
  // 错误世代号：每落一条 fail 就 +1。写入回包是异步的，成功路径要靠它分清
  // 「这条错误是我这次保存之前留下的」还是「写盘往返期间又来了一条更新的」，后者不许抹。
  let errorSeq = 0;
  let generation = 0;
  /** epoch 管「谁还有权写状态」，与 generation（列表第几版）是两件事，别复用。 */
  let epoch = 0;
  let busy = false;
  let lastPrompt = '';

  // bump 的口径是「列表内容变了」，不是请求时序：Task 9 的 syncSongs() 拿 generation 相等就提前返回，
  // 清空若不换新号就会把上一批行留在屏上，点一行却只得到「歌单是空的，先生成一份。」（:195 的守卫）。
  const setList = (next: Candidate[]): void => {
    candidates = next;
    tracks = next.map(toQueueTrack);
    generation += 1;
  };

  /** 进 ui.state 的展示串就地收口：宿主 setState 超 1 MiB 是静默返 false，整页会冻住。 */
  const display = (value: string, max: number): string =>
    typeof value === 'string' && value.length > max ? value.slice(0, max) : value || '';

  /** 文案前缀：只点名歌曲的计划 artists 是空的，不能渲染成「按「」…」，退到 prompt 片段。 */
  const planHead = (box: AiPlan, prompt: string): string => {
    const artists = box && box.artists ? box.artists.slice(0, 3).join(' / ') : '';
    const head = artists || prompt.slice(0, 16);
    return head ? '按「' + head + '」' : '';
  };

  const publish = (): void => {
    const songs: JsonValue[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      songs.push({
        index: i,
        title: display(candidates[i].title, 160),
        artist: display(candidates[i].artist, 80),
      });
    }
    const payload: JsonValue = {
      phase: phase,
      loading: phase === PHASES.thinking,
      hasKey: Boolean(settings.apiKey),
      apiBase: settings.apiBase,
      model: settings.model,
      statusText: statusText,
      errorText: errorText,
      generation: generation,
      count: candidates.length,
      size: settings.size,
      filterLanguage: settings.filterLanguage,
      songs: songs,
    };
    if (!ctx.ui.setState(payload)) console.warn('ai-picks: ui.setState 被拒绝，界面可能未更新');
  };

  const say = (text: string): void => {
    statusText = text;
    publish();
  };

  const fail = (message: string): void => {
    phase = PHASES.error;
    errorText = message;
    statusText = '';
    errorSeq += 1;
    publish();
  };

  const generate = async (args: Record<string, JsonValue>): Promise<void> => {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (busy) {
      // 静默吞掉的话，用户连点「生成」只能看着转圈。这里只多说话，不加超时看门狗。
      ctx.toast.info('上一次还在跑，等它出结果。');
      return;
    }
    if (!prompt) {
      fail('先说一句想听什么，例如「通勤路上提神的英文老歌」。');
      return;
    }
    if (!settings.apiKey) {
      fail(NO_KEY_TEXT);
      return;
    }
    busy = true;
    // 本轮的世代号：reset 会把它作废，晚到的回包就不许再写状态。
    const run = epoch + 1;
    epoch = run;
    lastPrompt = prompt;
    // 新一轮一开口就丢掉上一批：这样请求失败时界面只剩错误横幅，不会出现「写着失败、点播放却推旧队列」。
    // 空列表不 bump —— 空 prompt / 无 key 那两条提前 return 不该产生无意义的换号。
    if (candidates.length) setList([]);
    phase = PHASES.thinking;
    errorText = '';
    statusText = BUSY_TEXT;
    publish();
    try {
      const next = await requestPlan(ctx, settings, prompt);
      if (run !== epoch) return;
      plan = next;
      const resolved = await resolvePlanCandidates(ctx, next, {
        size: settings.size,
        filterLanguage: settings.filterLanguage,
      });
      if (run !== epoch) return;
      setList(resolved.candidates);
      if (!tracks.length) {
        if (resolved.requested > 0 && resolved.succeeded === 0) {
          fail('酷狗本地接口没回应，确认它已经启动后再试。');
          return;
        }
        fail(planHead(next, prompt) + '没搜到歌，让要求更具体一点。');
        return;
      }
      phase = PHASES.ready;
      // 并发命令（保存设置校验失败、播放被宿主拒）可能在本轮在途时写过 errorText，
      // 成功落地时统一抹掉，否则列表正常却长期挂着错误横幅。
      errorText = '';
      statusText =
        planHead(next, prompt) +
        '找到 ' +
        tracks.length +
        ' 首' +
        (next.lang ? ' · ' + next.lang : '');
      publish();
    } catch (error) {
      if (run === epoch) fail(aiFailureText(error));
    } finally {
      // 守卫必须留在这里：被作废那轮的收尾不许抹掉新一轮的 busy。
      if (run === epoch) busy = false;
    }
  };

  const play = async (index: number): Promise<void> => {
    if (!tracks.length) {
      ctx.toast.danger('歌单是空的，先生成一份。');
      return;
    }
    const result = await enqueue(ctx, tracks, queueTitleFor(plan, lastPrompt), index);
    if (!result.ok) {
      fail('队列写入失败：' + result.error);
      return;
    }
    const picked = candidates[index];
    const text =
      index === 0
        ? '已播放整单（' + tracks.length + ' 首）'
        : '从「' + (picked ? picked.title : '') + '」开始播';
    ctx.toast.success(text);
    say(text);
  };

  const controller: Controller = {
    activate(): void {
      ctx.ui.registerPage('picks', 'qml/PicksPage.qml');
      ctx.ui.registerSidebarItem('picks', {
        title: 'AI 推歌',
        icon: 'sparkles',
        pageId: 'picks',
        section: 'plugins',
        order: 20,
      });
      ctx.ui.registerSettings('qml/Settings.qml');
      for (const id of COMMANDS) {
        ctx.registerCommand(id, (args: Record<string, JsonValue>) =>
          controller.handle(id, args || {}),
        );
      }
      publish();
    },
    state(): JsonValue {
      // 读者是跨插件快照 / 将来 Task 10 的排障钩子，不是 QML 页面（页面只读 ui.state）。
      return { phase: phase, count: candidates.length };
    },
    applySettings(value: AiSettings): void {
      settings = normalizeSettings(value as unknown as JsonValue);
      publish();
    },
    handle(name: string, args: Record<string, JsonValue>) {
      if (name === 'ai.generate') return generate(args);
      if (name === 'ai.playAll') return play(0);
      if (name === 'ai.playOne') {
        const index = typeof args.index === 'number' ? Math.round(args.index) : -1;
        return play(index >= 0 && index < tracks.length ? index : 0);
      }
      if (name === 'ai.reset') {
        controller.reset();
        return undefined;
      }
      if (name === 'ai.config.save') {
        // 设置页不回显已存的 apiKey：字段缺省就沿用现值，显式传空串才是清除。
        // 判定必须落在**合并之前**的原始输入上：normalizeSettings 会回填默认值、钳平越界数量，
        // 等 merged 成形再查就分不清「用户没填」和「用户填了个空的/坏的」，只能静默改写。
        // 早返回即可，settings 一个字段都不许动 —— 拒绝不能留下半套内存态。
        const input = (args || {}) as Record<string, JsonValue>;
        const problem = rawInputProblem(input);
        if (problem) {
          fail(problem);
          return { ok: false, error: problem };
        }
        const merged: Record<string, JsonValue> = Object.assign(
          {},
          settings as unknown as Record<string, JsonValue>,
        );
        for (const key of Object.keys(input)) merged[key] = input[key];
        // 非字符串（null / 缺省）与「纯空白」都视为没提供。密码框里看不见空格，把 `'   '` 当成清除指令
        // 会让用户一次误触就静默丢掉已存密钥；只有显式空串才是清除（设置页的 trim 门不会送空串）。
        // 注意不能 delete 这个键：merged 的初值就是 settings，删掉后 normalizeSettings 同样给 ''。
        if (typeof merged.apiKey !== 'string' || (merged.apiKey && !merged.apiKey.trim()))
          merged.apiKey = settings.apiKey;
        const next = normalizeSettings(merged as unknown as JsonValue);
        const invalid = validateSettings(next);
        if (invalid) {
          fail(invalid);
          return { ok: false, error: invalid };
        }
        const previous = settings;
        settings = next;
        // 落盘之前不 publish：先显示未持久化的设置、失败再回滚，界面会闪一下假象。
        // stamp 要在所有闸门之后取，它代表「本次保存开始时的错误世代」。
        const stamp = errorSeq;
        return saveSettings(ctx, next).then((error) => {
          if (error) {
            settings = previous;
            // 必须走 fail：只 publish() 的话设置页那一行仍读旧的 errorText，写入失败毫无提示。
            fail(error);
            return { ok: false, error: error };
          }
          // 上一轮的拒绝不能挂着不走：设置已落库，界面那行还写着「Model 不能为空。」就成了
          // 「保存成功却显示失败」。只清自己这一次之前的错误；写盘往返期间新落的错误（另一次被拒
          // 的保存、在途生成失败）是用户最新的失败线索，抹掉它比留着旧的更糟。
          if (phase === PHASES.error && errorSeq === stamp) {
            errorText = '';
            phase = tracks.length ? PHASES.ready : PHASES.idle;
          }
          publish();
          return { ok: true, error: '' };
        });
      }
      return undefined;
    },
    reset(): void {
      // 作废在途轮：思考态最长 45 s，其间点重置的用户不期待旧轮回来把单子铺回去。
      epoch += 1;
      busy = false;
      // 无条件清屏 + 换号：重置是用户明确的清屏动作，宁可让页面多同步一次也不留旧行。
      setList([]);
      plan = { artists: [], songs: [], lang: '' };
      // 今天没有任何路径在清屏后还读 lastPrompt（play 被 !tracks.length 挡着），但它唯一的用途
      // 就是 queueTitleFor 的空 artists 退路。一并抹掉，免得将来加「只入队不播」时把标题串到上一句。
      lastPrompt = '';
      statusText = '';
      errorText = '';
      phase = PHASES.idle;
      publish();
    },
  };
  return controller;
}

export async function activate(ctx: EchoPluginContext): Promise<void> {
  const controller = createController(ctx);
  // 先注册再回填设置；不把 controller 挂到模块顶层 —— QuickJS 会缓存 ES module 的顶层状态，
  // 重复激活会拿到上一世代的上下文（docs/sdk.md）。
  controller.activate();
  controller.applySettings(await loadSettings(ctx));
}
