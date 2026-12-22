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
import { enqueue, insertInto, queueTitleFor, toQueueTrack } from './queue.ts';
import {
  DEFAULT_VIEW,
  aggregateArtists,
  applyView,
  mergeView,
  projectRows,
  publicRow,
  summarize,
  viewProblem,
  type SongRow,
  type ViewQuery,
} from './view.ts';

export const PHASES = { idle: 'idle', thinking: 'thinking', ready: 'ready', error: 'error' };

const BUSY_TEXT = 'AI 正在理解要求并搜歌…';
const NO_KEY_TEXT = '还没有 API Key，去「设置 → 插件 → AI 推歌」填一个。';
const NET_TEXT = 'AI 接口没接通，核对 API Base 有没有填错、本机代理在不在跑';
const TIMEOUT_TEXT = '等了 45 秒，AI 接口一个字都没吐';
const COMMANDS = [
  'ai.config.save',
  'ai.generate',
  'ai.playAll',
  'ai.playOne',
  'ai.queue.insert',
  'ai.reset',
  'ai.view',
];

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
  // 宿主侧本插件的 temp 队列还在、仍可 append —— 语义只是「队列归我们」，不是「队列内容等于当前这代候选」。
  // 宿主 playlist.append 在队列不存在时直接 `InvalidArgument: Queue does not exist`，所以「插下一首 /
  // 加队尾」要先认这个标志，没有就只能回落整单起播。标志落下的前提只能是宿主判死：宿主队列 key 是
  // `plugin/<插件ID>/<id>` 命名空间（EchoPluginPlaylist.cpp:168），别的插件既建不出也顶不掉我们那条，
  // 同一处命名空间也是 append 必须交全键的理由（宿主逐字比对，短 id 匹配不上，见 queue.ts queueKeyFor）；
  // 真实成因是用户在宿主里清空/移除队列、scope 结束、切号（:197/:207），或 next-tick 里行序已变触发
  // StaleQueue（:209，那种队列还在，不许顺手判死，见 ai.queue.insert 的分流）。
  // setList（换单 / 重生成）刻意不清它：换单后点行内「下一首」，把目标插进正在播的存活队列，比为了插
  // 一首而把整单重起（会打断当前播放）更贴合用户意图。标志只在宿主真判死（append 被拒）或 reset 明确
  // 清屏时落下；「跨代插入走 append 而不是整单重起」已由用例钉成契约（keeps appending into the live queue）。
  let queueLive = false;
  // 视图态（页签 / 排序 / 搜索）与候选态是两个世代：改视图不 bump generation，
  // 页面靠 payload 里的 rowsToken 决定要不要整表重排；反过来换单（setList）会把排序与搜索
  // 复位到默认、只留页签，视图的另一个复位点是 reset（连页签一起回默认）。
  let view: ViewQuery = { ...DEFAULT_VIEW };
  let rows: SongRow[] = [];

  // bump 的口径是「列表内容变了」，不是请求时序：页面拿 rowsToken（内含 generation）决定要不要整表
  // 重投，清空若不换新号就会把上一批行留在屏上，点一行却只得到「歌单是空的，先生成一份。」的守卫。
  const setList = (next: Candidate[]): void => {
    candidates = next;
    tracks = next.map(toQueueTrack);
    // 行与候选同代：换单即重投影，index 就是这一批的生成位次。
    rows = projectRows(candidates);
    // 换单时排序键与搜索词一起作废：新单的内容和旧单无关，留着上一单的 query 会把新单直接
    // 筛成空表，还顶着 totals.filtering 看着像「筛出来的」；上一单按时长排也不适用于新一单。
    // tab 反过来要留着 —— 「在看歌曲还是看歌手」是用户的浏览位置，在歌手页重生成不该被踢回歌曲页。
    view = { ...DEFAULT_VIEW, tab: view.tab };
    generation += 1;
  };

  /** 文案前缀：只点名歌曲的计划 artists 是空的，不能渲染成「按「」…」，退到 prompt 片段。 */
  const planHead = (box: AiPlan, prompt: string): string => {
    const artists = box && box.artists ? box.artists.slice(0, 3).join(' / ') : '';
    const head = artists || prompt.slice(0, 16);
    return head ? '按「' + head + '」' : '';
  };

  const publish = (): void => {
    // 展示串一律取投影层的值（view.ts 的 cut/LIMITS）：宿主 setState 超 1 MiB 是静默返 false，
    // 整页会冻住，所以进 payload 的文本必须就地收口，且不能和 rows 有两套口径。
    // 页面直接吃 `rows`（宿主 SongRow 的 13 个键）：这里不再另造一份 {index,title,artist} 简形，
    // 那份派生键既多花一次遍历与字节，又让同一批行在载荷里有两种字段名。
    const visible = applyView(rows, view);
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
      rows: visible.map(publicRow),
      artists: aggregateArtists(visible),
      // 展开一层再进载荷：`Totals` 是具名 interface，TS 不给它隐式索引签名，直接递进不去 JsonValue；
      // 匿名对象字面量有隐式索引签名，所以展开能过门又保住字段检查 —— `as unknown as` 那两道断言
      // 把类型检查整个剪掉，summarize 改了字段或类型都不会红。（源码层的展开由 esbuild 按 es2016
      // 降级，构建产物里不留展开，与上面 `{ ...DEFAULT_VIEW }` 同形。）
      totals: { ...summarize(rows, visible, view) },
      view: {
        tab: view.tab,
        sortField: view.sortField,
        sortDirection: view.sortDirection,
        query: view.query,
      },
      // 视图一改就必须换号：页面拿它决定「要不要整表重排」，只拼 generation 会让排序点了没反应。
      rowsToken: [generation, view.tab, view.sortField, view.sortDirection, view.query].join('|'),
      // 装配层自己的存活标志被顺带登进载荷，供排障与将来使用：它当前唯一的读者是 handle 里
      // ai.queue.insert 的 `!queueLive` 分支（页面 grep 不到这个键，一次也不读）。别照这行注释
      // 在页面再设一道「队列没活就整单起播」的门 —— 队列归谁、还活不活着只在装配层判定，
      // 页面另起一套判据迟早和 entry 侧分叉。
      queueLive: queueLive,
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

  /**
   * 整单 replace + 起播。返回值契约 `{ ok, error, code }`：ai.playAll / ai.playOne 与 ai.queue.insert
   * 的回落分支都直接透传它，code 对齐全族命令（队列类一律三键，与 queue.ts QueueWriteResult 同形）。
   * 旧形态回 `Promise<void>`、回落分支自造 `{ok:true}`，宿主拒 replace 时
   * 页面同时拿到「成功」返回值与「队列写入失败」横幅 —— 谎报一次成功比晚报一步更伤。
   */
  const play = async (index: number): Promise<{ ok: boolean; error: string; code: string }> => {
    if (!tracks.length) {
      ctx.toast.danger('歌单是空的，先生成一份。');
      return { ok: false, error: '歌单是空的，先生成一份。', code: '' };
    }
    // 取号排在 await 之前、空列表那句拒绝之后：播放不作废别的在途轮，它自己只是这一代状态的
    // 消费者，所以只读 epoch 不加一（与 generate 的 `run = epoch + 1` 相对）。
    const run = epoch;
    const result = await enqueue(ctx, tracks, queueTitleFor(plan, lastPrompt), index);
    // 世代守卫必须在 await 之后、任何写状态之前：reset()（epoch += 1）与 generate()（epoch = run）
    // 都会 bump epoch，被作废那一轮从此只回值、不发声 —— 不 fail、不 say、不 ctx.toast、
    // 也不许把 queueLive 重新抬成 true。页面不读命令返回值，静默是对的：用户已经点了清空，
    // 此时任何提示都是把死轮回魂，而一次「已播放整单」的刷写会把已回 idle 的页面谎报成有队列。
    // 一句实话：宿主的 temp 队列仍会被那次迟到的 replace 改写，本守卫保的是页面状态与标志
    // 不撒谎，不是把写入撤回 —— 撤回需要一条新命令，不在本轮。
    if (run !== epoch) {
      return { ok: false, error: '这一轮已经作废。', code: '' };
    }
    if (!result.ok) {
      fail('队列写入失败：' + result.error);
      return { ok: false, error: result.error, code: result.code };
    }
    // replace 落地成功 = temp 队列现在归本插件所有，后面的行内操作可以走 append 而不是整单重起。
    queueLive = true;
    const picked = candidates[index];
    const text =
      index === 0
        ? '已播放整单（' + tracks.length + ' 首）'
        : '从「' + (picked ? picked.title : '') + '」开始播';
    ctx.toast.success(text);
    say(text);
    return { ok: true, error: '', code: '' };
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
    handle(
      name: string,
      args: Record<string, JsonValue>,
    ): Promise<JsonValue | void> | JsonValue | void {
      if (name === 'ai.generate') return generate(args);
      if (name === 'ai.playAll') return play(0);
      if (name === 'ai.playOne') {
        // 非有限值（NaN / Infinity）先折成 -1，和「没给行号」走同一条拒绝：typeof number 对
        // NaN 也成立，而 NaN 的 < 与 >= 比较全为 false，不折就会直接 play(NaN)，落到
        // enqueue 的 start 上行为未定义。小数仍走 Math.round，语义不变。
        const raw = typeof args.index === 'number' ? args.index : NaN;
        const index = Number.isFinite(raw) ? Math.round(raw) : -1;
        // 守卫顺序有讲究（与下面 ai.queue.insert 同形）：空列表要早于越界判定，否则「还没生成」
        // 时点行内播放命中的是「这一行不在当前歌单里。」，和 playAll / queue.insert 的空列表句
        // 分叉成两句 —— 同一个状态在三条命令里必须说同一句话。
        if (!tracks.length) {
          ctx.toast.danger('歌单是空的，先生成一份。');
          return { ok: false, error: '歌单是空的，先生成一份。', code: '' };
        }
        // 越界不夹到 0（与下面 ai.queue.insert 的越界分支同一条原则）：夹了就把
        // 「播这一首」变成「播第一首」。页面完全不读命令返回值，所以静默拒绝等于按钮看着坏了 ——
        // 回失败的同时补一句 toast，两条命令对同一种失败给同一种反馈。
        if (index < 0 || index >= tracks.length) {
          ctx.toast.danger('这一行不在当前歌单里。');
          return { ok: false, error: '这一行不在当前歌单里。', code: '' };
        }
        return play(index);
      }
      if (name === 'ai.queue.insert') {
        const placement = args.placement === 'last' ? 'last' : 'next';
        // 守卫顺序有讲究：空列表要早于 queueLive 判定，否则清空后点行内按钮会走到 append，
        // 拿到一句语义不明的「Queue does not exist」，而不是「歌单是空的」。
        if (!tracks.length) {
          ctx.toast.danger('歌单是空的，先生成一份。');
          return { ok: false, error: '歌单是空的，先生成一份。', code: '' };
        }
        // 越界只回一句、不夹到 0：夹了会把「插这一首」变成「插另一首」，比不响应更糟。
        // 与 ai.playOne 的越界分支同形：回值 + 同一句 toast（页面不读回值，光回值等于没反馈）。
        // 非有限值折 -1 也与 ai.playOne 同一条原则、同一句拒绝（NaN 过不了 < / >= 任何一边）。
        const rawIndex = typeof args.index === 'number' ? args.index : NaN;
        const raw = Number.isFinite(rawIndex) ? Math.round(rawIndex) : -1;
        if (raw < 0 || raw >= tracks.length) {
          ctx.toast.danger('这一行不在当前歌单里。');
          return { ok: false, error: '这一行不在当前歌单里。', code: '' };
        }
        if (!queueLive) {
          // 队列还没建起来（或已真没了——宿主里被清空/移除、scope 结束、切号）：宿主会拒 append，
          // 这里改成从该行整单起播。
          // 直接透传 play 的 {ok,error,code}：整单 replace 同样可能被拒，不再自造一句成功。
          // 世代守卫不在这条分支里另写一遍 —— play() 取号判代，ai.playAll / ai.playOne / 本条回落
          // 三个调用方一起继承（这里的 `const run = epoch` 排在下面，够不着早退的这条路）。
          return play(raw);
        }
        // 迟到回包守卫（与 generate 的 run/epoch 同形）：reset 与 generate 都会 bump epoch，
        // 之前发出的插入回包一旦跨代，就丧失一切写状态与发声的资格，只向调用方报结果。
        const run = epoch;
        return insertInto(ctx, [tracks[raw]], placement).then((result) => {
          if (run !== epoch)
            return {
              ok: false,
              error: result.ok ? '这次插入已被新的动作作废。' : result.error,
              code: result.code,
            };
          if (!result.ok) {
            // 只有宿主真判「队列没了」才作废标志：Queue does not exist（:223，队列真没了）与
            // StaleQueue: Queue was replaced or removed（:197，model 对象换了，同样没了）。
            // 其余失败 —— StaleQueue: Queue changed before the command ran（:209，队列还在，
            // 只是 next-tick 里行序变了）、op->cancel()（:207，scope 结束/切号，重生成后会重建）、
            // 载荷被 parse 拒 —— 都不作废 queueLive、不切 phase，只落一条 toast。
            // code 单用分不清这些（不存在与被 parse 拒同为 InvalidArgument），所以认宿主原句。
            const dead =
              result.error.indexOf('Queue does not exist') >= 0 ||
              result.error.indexOf('Queue was replaced or removed') >= 0;
            if (dead) {
              queueLive = false;
              fail('队列写入失败：' + result.error);
            } else {
              // 不自动重试：一次点击的自动重试会和同时在途的换单/生成交织出更难解释的状态，
              // 用户再点一次的成本更低。
              ctx.toast.danger('插入失败：' + result.error);
            }
            return { ok: false, error: result.error, code: result.code };
          }
          const title = (candidates[raw] && candidates[raw].title) || '';
          // 不承诺位次与数量：宿主回成功只代表「接受命令」（docs/audio-sources-and-queues.md:89）。
          // PlaybackQueueModel::append :426-433 会静默跳过「不可播 / 与当前曲同键 / 锚点之后已存在
          // 同曲」的行，一行不插也算成功；:434-441 锚点不在本队列（我们不是活动队列）时
          // currentIndex=-1 → insert=0，歌落在一条不在播的队列队首。所以两个 placement 共用一句
          // 「已加入本插件队列」，写「将在下一首播放」就是谎报宿主不保证的效果。
          ctx.toast.success('已加入本插件队列：' + title);
          return { ok: true, error: '', code: '' };
        });
      }
      if (name === 'ai.reset') {
        controller.reset();
        return undefined;
      }
      if (name === 'ai.view') {
        // 与 ai.config.save 同一套「坏输入拒绝、不静默改写」，但落地面不同：保存失败说明用户面前的
        // 表单没落地，整页转错误态是对的；视图补丁被拒时**列表还是那张列表**，所以这里只落
        // errorText（保留 errorSeq 的世代语义），不切 phase、不清 statusText。真实触发者不是编程
        // 错误：viewProblem 要求 query 是字符串（view.ts:89），而 QML 的空字段序列化过来常是 null
        // —— 下面 ai.config.save 那条「非字符串（null / 缺省）视为没提供」的判定就是为它加的。
        // Task 6 把搜索框接上后，清空输入框这个最日常的动作就会把一份健康的单子打成错误页，
        // 并抹掉「找到 N 首 · 粤语」，一直挂到下次生成或重置。
        // 视图键依旧零改动 —— 早返回，mergeView 不可达。
        const problem = viewProblem(args || {});
        if (problem) {
          errorText = problem;
          errorSeq += 1;
          publish();
          return { ok: false, error: problem };
        }
        const next = mergeView(view, args || {});
        // 合出来与现值逐键相同就是空转（重复点同一表头、`{}`、只改了会被 cut 吃掉的空白）：
        // 这时候 publish() 发的是同一份载荷，白跑一次整包 setState，所以直接回成功而不重发。
        if (
          next.tab === view.tab &&
          next.sortField === view.sortField &&
          next.sortDirection === view.sortDirection &&
          next.query === view.query
        )
          return { ok: true, error: '' };
        view = next;
        publish();
        return { ok: true, error: '' };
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
      // 纵深，不是当前入口：清屏之后本就不该再有行内写，今天 ai.queue.insert 的空列表闸
      // （handle 首条守卫）已经把点行路径整个挡住；这一行防的是将来闸被改动后，行内点击
      // 绕过空列表闸、把歌 append 回装着上一批的旧队列。（队列内容是否等于当前候选从来不是
      // queueLive 的语义，跨代 append 是钉过的契约，别拿它当这里的理由。）
      queueLive = false;
      // 无条件清屏 + 换号：重置是用户明确的清屏动作，宁可让页面多同步一次也不留旧行。
      setList([]);
      // 重置是「清屏」，不是「换个看法」：setList 换单时故意留住 tab，这里连 tab 一起回默认，
      // 否则用户在歌手页按重置，下一单还会落在一个没有内容的歌手页上。
      view = { ...DEFAULT_VIEW };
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
