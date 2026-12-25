import {
  awaitOperation,
  type EchoPluginContext,
  type JsonValue,
  type QueueTrack,
} from 'echo:plugin-sdk';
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
import { buildCacheBox, clearCache, readCache, writeCache } from './cache.ts';
import {
  canOpenComments,
  isDetailRoute,
  songCommentsTarget,
  type NavigateTarget,
} from './detail.ts';
import { fillSongId, resolvePlanCandidates } from './kugou.ts';
import {
  createFavoriteIndex,
  favoriteOn,
  favoriteShown,
  loadFavorites,
  toggleFavorite,
  type FavoriteResult,
} from './favorite.ts';
import type { Candidate } from './picker.ts';
import { enqueue, insertInto, isUsableSongId, queueTitleFor, toQueueTrack } from './queue.ts';
import { createStuckWatchdog, shouldWatch, WATCH_ID } from './player.ts';
import { repairStoredQueue, type QueueRepairReport } from './repair.ts';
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
import { clipPoints } from './text.ts';

export const PHASES = { idle: 'idle', thinking: 'thinking', ready: 'ready', error: 'error' };

const BUSY_TEXT = 'AI 正在理解要求并搜歌…';
const NO_KEY_TEXT = '还没有 API Key，去「设置 → 插件 → AI 推歌」填一个。';
const NET_TEXT = 'AI 接口没接通，核对 API Base 有没有填错、本机代理在不在跑';
const TIMEOUT_TEXT = '等了 45 秒，AI 接口一个字都没吐';
const COMMANDS = [
  'ai.config.save',
  'ai.generate',
  'ai.openComments',
  'ai.openDetail',
  'ai.playAll',
  'ai.playOne',
  'ai.queue.insert',
  'ai.reset',
  'ai.toggleFavorite',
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
  /**
   * 把上一份生成结果从磁盘读回来铺在屏上（R62）。`activate` 已经自己跑过一次，这个方法存在
   * 只为测试与排障钩子能拿到那句结论；返回「有没有真的铺出一张表」。
   * 只恢复名单，不碰宿主播放队列 —— 静默改写用户的 temp 队列比少一个队列严重得多。
   */
  restoreCache(): Promise<boolean>;
  /**
   * 把升级前遗留的旧队列载荷换成带歌曲号的（R57）。`activate` 已经自己跑过一次，
   * 这个方法存在只为测试与排障钩子能拿到那句结论；重复调用拿同一次结果，不会二次重投。
   */
  repairStoredQueue(): Promise<QueueRepairReport>;
}

/**
 * ctx → controller 的模块级登记，只为 `activate` 的防重存在。**这不是全局单例**：键是宿主给的
 * 那个上下文对象，条目在 `onDispose` 里删掉，所以它既不会把旧上下文带进下一次装载（那正是
 * `activate` 头注禁止的事），也不让两个 ctx 共享任何状态。
 * 它拦的是这三件具体的坏：同一个 ctx 上重复装载若新建第二份 controller，那一份是全新空状态，
 * 各自 publish 同一个 `ui.state` → 已恢复的名单被一帧空表顶掉；各自 `watchdog.watch` 起表却共用
 * 同一个 `WATCH_ID` 定时器名 → 看门狗重复出声；`favorites` 索引（`:147`）与 `repairing` 单飞
 * （`:157`）各一份 → 收藏分成两本账、旧队列修复被整单重写两遍。
 * 宿主今天每次装载递的是新 ctx，所以这张表今天不拦任何东西；「卸载后重装」也照旧各走一遍全流程
 * —— 那是宿主的生命周期语义，不是本插件的缺陷。
 */
const ACTIVATED = new WeakMap<EchoPluginContext, Controller>();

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
  /**
   * 账号级的「我喜欢的音乐」索引（T4/T5）。挂在 controller 里而不是候选上：换一批候选不用
   * 重读一遍收藏表，而它确实会在会话里被本插件自己改写（`markFavorite` / `clearFavorite`）。
   * 读失败的复位点是「下次生成」与「下次点心形」，两处都走 `loadFavorites` 的单飞。
   */
  const favorites = createFavoriteIndex();
  /**
   * 宿主回收过这个 scope 就置真。它管两件事：**不再发帧**（`publish` 首句）与**不再出声**
   * （`say` 首句，含 `cacheWarn` 那一声 warning）。回收后仍可能跑完的在途回路（生成落地、收藏写、
   * 跳转被拒、补号往返）从此只有 epoch 守卫之外的这一道闸挡着 —— 加 `say` 之前这些点各自只有
   * epoch 守卫，而 `onDispose` 不 bump epoch，所以「插件已经停用/卸载了，屏上还弹一句『已为您新
   * 推荐 N 首歌曲』」是可能发生的（`docs/sdk.md:86` 只承诺失效桥接不崩，没承诺宿主吞掉 toast）。
   * 反过来 `reset()` 与回收都**不**取消在途请求：`awaitOperation` 的取消语义是「await 它」，
   * 本装配层从不持有 operation 句柄，所以我们只做拒收、不做掐断，别把 epoch 守卫读成 abort。
   */
  let disposed = false;
  /**
   * 唯一的发声口：四条 `ctx.toast.*` 一律走这里，为的是让 `disposed` 那一闸真的覆盖到「出声」。
   * 散着写 `ctx.toast.danger(...)` 时，每加一条 await 之后的回声都要记得自己补守卫 —— 这一批
   * 曾经漏掉六处（R66 审查 A-2）。
   */
  const say = (kind: 'info' | 'success' | 'warning' | 'danger', line: string): void => {
    if (disposed) return;
    ctx.toast[kind](line);
  };
  // 成功落盘过几次的单调计数（R67 D-08）。它唯一的用途是让「磁盘上那份没删掉」这句警告有资格说话：
  // 删除回执是异步的，而备份快照期宿主在入队**之前**就同步判 Busy，于是「删除失败」与「随后那份
  // 写成」可能反着落地。计数变过 = 磁盘上现在是更新的一份，旧名单既没留在盘上也不会「回来」，
  // 那句警告就成了假话（误报的失败比静默的失败更消耗信任）。只加不减，不做时间戳 —— 要的是
  // 「这期间有没有写成过」，不是「哪一刻写成」。
  let storedRounds = 0;
  // 装载期修复的在途 promise（R57）。单飞的理由不是省一次函数调用，是省一次「整单重写」：
  // `replace(..., -1)` 会让宿主队列 revision 再翻一次，跑两遍就是同一份内容重投两遍。
  let repairing: Promise<QueueRepairReport> | null = null;
  /**
   * 同一行的补号在途复用表（R67 D-09）。「点播」与「开评论区」两条惰性路都只管自己那一行，
   * 都不判「这一行是不是已经在问了」，所以连点同一行会按点击次数发同样几趟 `songPrivileges` ——
   * 白跑的那几趟正顶在用户等的毫秒上（`kugou.ts` 给批量补号定批大小用的是同一条理由）。
   * 只去重**在途**那一趟：登记在回包落地前就撤销，所以「生成那轮酷狗没启动、用户随后启动酷狗
   * 再点一次」这条路仍然通 —— 会话级负缓存会把它永久挡掉，那是 R67 明确判过的（见本批账本）。
   * 键取候选对象本身而不是 hash：`fillSongId` 是把号写回**它自己那一个**对象，两行同 hash 时
   * 共用一趟会让后一行拿不到写入；WeakMap 则在行随 `setList` 换代后自己清空。
   */
  const filling = new WeakMap<Candidate, Promise<boolean>>();
  const fillOnce = (item: Candidate): Promise<boolean> => {
    const live = filling.get(item);
    if (live) return live;
    const task = fillSongId(ctx, item).then((filled) => {
      // 撤销登记挂在这条链的最前面，两个调用方的续体都注册在它后面，所以回包之后再点击必走新往返。
      filling.delete(item);
      return filled;
    });
    filling.set(item, task);
    return task;
  };
  // 「点了却一直转」的兜底看门狗（R57 第三件）。它不改播放链路，只在插件确知自己欠了歌曲号、
  // 而宿主 15 秒后仍停在同一行加载时说一句实话；措辞与三条自律见 `player.ts`。
  const watchdog = createStuckWatchdog({
    loading: () => Boolean(ctx.player && ctx.player.loading),
    // 读宿主当前曲目原样：`songId` 是宿主侧的值，'0' / 空串在这里一律判「没号」，
    // 与补号、入队闸同一条判据（`queue.ts` 的 `isUsableSongId`）。
    current: () => {
      const track = ctx.player && ctx.player.currentTrack;
      return {
        hash: (track && track.hash) || '',
        songId: (track && track.songId) || '',
      };
    },
    setTimer: (delayMs, callback) => ctx.setTimer(WATCH_ID, delayMs, false, callback),
    // 只出声一句 danger：这是承认失败，不该伪装成成功提示（success/info 都会降低它的分量）。
    speak: (text) => say('danger', text),
  });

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
    const head = artists || clipPoints(prompt, 16);
    return head ? '按「' + head + '」' : '';
  };

  /**
   * 失败文案的尾巴。请求前不再清屏之后，「没搜到歌」旁边可能还留着上一批 —— 不说这一句，
   * 用户看到错误横幅就会以为整页空了，然后去做他没打算做的动作（去翻设置、重开软件）。
   * 由 `fail()` 自己拼，不在调用点手工加：R62 裁定①要的是**任何**一条失败路径都说明旧名单还在，
   * 手工拼接必然漏（旧实现只给了「没搜到歌」两支，漏了最高频的 AI 网络错与 45 秒超时那一支）。
   * R67 补了第二半：数字光说「内存里有几首」不够，带搜索词时屏上可能一行都没有，那句「12 首还在」
   * 就成了与画面相反的话 —— 正是上面那句理由想防的东西。所以有搜索词且它确实筛掉了行时，尾巴同时
   * 报屏上看得见的行数并说清另外那些去哪了。可见行数走投影层同一个 `applyView`（与载荷里的
   * `totals.shown` 同源），不在这里另写一套「匹配」逻辑；无筛选时文案与旧版逐字相同。
   */
  const keepHint = (): string => {
    const total = candidates.length;
    if (!total) return '';
    const head = '（上一份 ' + total + ' 首还在';
    const needle = typeof view.query === 'string' ? view.query.trim() : '';
    if (!needle) return head + '）';
    const shown = applyView(rows, view).length;
    if (shown >= total) return head + '）';
    return shown
      ? head + '，这个搜索词下屏上只有 ' + shown + ' 行，清掉搜索词才看得全）'
      : head + '，都被这个搜索词筛掉了，清掉搜索词就能看到）';
  };

  /**
   * 收藏投影（`{id, on, shown}`）。**刻意不并进 `rows`**：那 13 个键是宿主 `SongRow` 认的列，
   * 多一键就要动 `publicRow` 的门与整条投影口径；而行内那颗要的是「同一批行的另一条事实」，
   * 它随收藏索引逐页填充而变，变化频率与换单无关。页面把这份列表折成 `resourceId → 标记` 的
   * 映射（见 `PicksPage.qml` 的 `favoriteMap`），delegate 按 `resourceId` 自取 —— 于是刷心形
   * 不需要换 `rowsToken`，也就不会把滚动位置抖回顶部（`syncState` 只在换 token 时重投模型）。
   * 行数上限就是候选数（`settings.size`，最大 100 —— `config.ts:21` 的 `MAX_SIZE`），
   * 每条 `{id, on, shown}` 不过几十字节，整包离宿主 `setState` 那条 1 MiB 静默上限还远。
   */
  const favoriteBand = (): JsonValue[] => {
    const out: JsonValue[] = [];
    for (const row of rows) {
      // 按行自带的原始序号回取候选，而不是按数组下标配对：`index` 就是 `projectRows` 写进去的
      // 候选位次（view.ts:166），将来投影若加过滤也不会让这条配对悄悄错位。
      const item = candidates[row.index];
      if (!item) continue;
      out.push({
        id: row.resourceId,
        on: favoriteOn(favorites, item),
        shown: favoriteShown(favorites, item),
      });
    }
    return out;
  };

  const publish = (): void => {
    // 回收之后的迟到帧不发：预读 `.then(publish)` 与收藏写的回执都可能跑在 scope 结束之后，
    // 那时 `ctx.ui.setState` 的返回值已经不表示任何事（宿主在回收面怎么处理这条我没亲验，不赌）。
    if (disposed) return;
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
      rows: visible.map(publicRow),
      // 行内心形的另一条事实路，见 `favoriteBand` 头注（不进 rows，免得动那 13 个键的门）。
      favorites: favoriteBand(),
      // 与下面 totals 同一道门：`ArtistCard` 是具名 interface，TS 不给隐式索引签名，展开一层才进得去
      // JsonValue —— 比 `as unknown as` 保住字段检查（口径与出处见 totals 那条注释）。
      artists: aggregateArtists(visible).map((card) => ({ ...card })),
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
      // tab 不在里面（用户 2026-12-24 第四项）：页签换的是「哪个视图可见」，行与歌手还是同一批投影，
      // 把它算进来会让每次来回切页都重投一次模型并把列表弹回顶部，真机上就是一次闪。
      rowsToken: [generation, view.sortField, view.sortDirection, view.query].join('|'),
      // 装配层自己的存活标志被顺带登进载荷，供排障与将来使用：它当前唯一的读者是 handle 里
      // ai.queue.insert 的 `!queueLive` 分支（页面 grep 不到这个键，一次也不读）。别照这行注释
      // 在页面再设一道「队列没活就整单起播」的门 —— 队列归谁、还活不活着只在装配层判定，
      // 页面另起一套判据迟早和 entry 侧分叉。
      queueLive: queueLive,
    };
    if (!ctx.ui.setState(payload)) console.warn('ai-picks: ui.setState 被拒绝，界面可能未更新');
  };

  /**
   * 顶部那一行的主语（用户 2026-12-25 把副标题固定成「为您推荐「提示词」N首。」）。
   * 优先用户原话，原话是空的退化到 AI 挑的第一位歌手，两者都拿不出就不带引号 —— 宁可少个定语，
   * 也不能渲染出「为您推荐「」12首。」那种空壳。裁到 16 字这一把尺子按**码点**量，`planHead` 里
   * 那句 `prompt` 片段现在也是同一把（R67 D-10 把 `text.ts` 那把码点尺接到了所有文本出口，
   * 此前它是 UTF-16 码元，说法里带表情时失败文案末尾会劈开一个代理对）。
   */
  const picksSubject = (box: AiPlan, prompt: string): string => {
    const raw = (prompt || '').trim() || (box && box.artists ? box.artists[0] || '' : '');
    return clipPoints(raw.trim(), 16);
  };

  const picksLine = (subject: string, count: number): string =>
    (subject ? '为您推荐「' + subject + '」' : '为您推荐 ') + count + '首。';

  /**
   * 失败落点：切 phase、写错误、并把顶部那一行**留给屏上这一份**。
   * `statusText` 不再清成空串 —— R62 让失败时旧名单留在屏上，R63 又把页面的第三态兜底删了
   * （副标题是 `errorText` → `statusText` → 固定问候语，见 `PicksPage.qml`），清空就等于错误横幅
   * 复位之后，满屏行上面写着「今天想听什么类型的歌曲呢？」。屏上没有名单时这一行算不出来，
   * 那时留空落到问候语才是对的（`tracks.length` 与 `candidates.length` 同批写、恒等）。
   */
  const fail = (message: string): void => {
    phase = PHASES.error;
    errorText = message + keepHint();
    statusText = tracks.length ? picksLine(picksSubject(plan, lastPrompt), tracks.length) : '';
    errorSeq += 1;
    publish();
  };

  /**
   * 磁盘副本没落成的那一声。宿主在备份快照期对读写删一律同步判 `Busy`（`EchoPluginIo.cpp:116-117`），
   * 而落盘本身是 fire-and-forget（一次生成/清空不该被快照窗口挡住），于是「界面此刻的样子」与
   * 「重启后的样子」会相反：清空没删掉、这一份没存下。这属于对用户说了不算的事，必须说出来；
   * 宿主对同文案有合并（`ToastService.cpp:60-79`），连点不刷屏。不做重试与墓碑 —— 见 README 局限 4。
   */
  const cacheWarn = (line: string): void => {
    say('warning', line);
  };

  const generate = async (args: Record<string, JsonValue>): Promise<void> => {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (busy) {
      // 静默吞掉的话，用户连点「生成」只能看着转圈。这里只多说话，不加超时看门狗。
      say('info', '上一次还在跑，等它出结果。');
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
    // 上一批留着不动（R62，用户裁定「落地成功才顶掉旧列表」）：这一轮请求失败时界面上仍有歌可播，
    // 而不是像旧形态那样一开口就把数据扔掉、只剩一条错误横幅。
    // `lastPrompt` 与下面的 `plan` 因此都必须延到成功那一支才写 —— 提前写会让队列标题
    // （`queueTitleFor`）用「这一轮没成形的计划」去命名屏上那一份旧名单，那才是真撒谎。
    phase = PHASES.thinking;
    errorText = '';
    statusText = BUSY_TEXT;
    publish();
    try {
      const next = await requestPlan(ctx, settings, prompt);
      if (run !== epoch) return;
      const resolved = await resolvePlanCandidates(ctx, next, { size: settings.size });
      if (run !== epoch) return;
      if (!resolved.candidates.length) {
        // 空结果不改写 `plan` / `candidates`：`fail()` 那句「上一份还在」靠的就是它们没被动过。
        if (resolved.requested > 0 && resolved.succeeded === 0) {
          fail('酷狗本地接口没回应，确认它已经启动后再试。');
          return;
        }
        fail(planHead(next, prompt) + '没搜到歌，让要求更具体一点。');
        return;
      }
      // 计划与名单同批落地：从这一行起，屏上的行、状态行前缀、队列标题说的是同一份东西。
      plan = next;
      lastPrompt = prompt;
      setList(resolved.candidates);
      if (!tracks.length) {
        // 到这一步候选非空，`toQueueTrack` 与它逐行同长，理论上到不了；留着是因为它是
        // 播放链的唯一闸（空 `tracks` 时 `play()` 会拒绝），不许被静默跳过。
        fail(planHead(next, prompt) + '没搜到歌，让要求更具体一点。');
        return;
      }
      phase = PHASES.ready;
      // 并发命令（保存设置校验失败、播放被宿主拒）可能在本轮在途时写过 errorText，
      // 成功落地时统一抹掉，否则列表正常却长期挂着错误横幅。
      errorText = '';
      statusText = picksLine(picksSubject(next, prompt), tracks.length);
      publish();
      // 一句回执（用户 2026-12-24 要求）：新名单落地必须说清「新推荐了几首」，
      // 因为这一帧之前屏上一直是上一份，用户分不清哪一份是这一轮出来的。
      say('success', '已为您新推荐 ' + tracks.length + ' 首歌曲');
      // 落盘不 await：一次成功的生成不该被 `Busy`（宿主备份快照期）拖住。写不成的代价只是「下次
      // 重启恢复不了这一份」——这件事用户在这一刻看不见，所以补一声，而不是只留一行日志。
      // `buildCacheBox` 回 null 有两种：没有一行干净的可存、裁到一行仍超预算。两者都不对用户出声
      // （前者本来就不是失败，后者在 `cache.ts` 里留了 `console.warn`），界面这一帧仍然照常落地。
      const box = buildCacheBox({
        prompt: prompt,
        plan: next,
        // 取本轮局部的 `resolved.candidates`，与上一行的 `plan: next` 对称：磁盘上那份必须与
        // 刚落到屏上、刚起播的那一单同批。写 `candidates` 是对模块变量的隐式时序依赖（今天
        // `setList` 到这里之间没有 await，两者同值），哪天中间插进一次 await 就会把下一轮的
        // 候选存成这一轮的名单。
        candidates: resolved.candidates,
        savedAt: Date.now(),
      });
      if (box)
        void writeCache(ctx, box).then((stored) => {
          if (stored) storedRounds += 1;
          else cacheWarn('这一份没存进磁盘，重启后恢复不了它。');
        });
      // 心形得有账本才敢画：单子一成就把「我喜欢的音乐」读回来（整表上限与宿主同一条 50 页 × 300）。
      // 不 await —— 一次生成不该被收藏表的往返挡住。`publish` 挂两处：`onPage` 让在途命中的行逐页亮
      // 起来（几千首收藏不是一次性出现），读完再补一帧把「读到底」这批未命中的行也画成空心 ——
      // `index.complete` 与 `status` 都只在循环收尾才落定，缺这一帧整片空心就永远不出现。
      // 这里**不**套 epoch 守卫，与其余在途回包的规矩相反，理由是 `publish` 一个状态都不写：它只把
      // 当下的 phase / rows / 收藏索引重新投影一遍，迟到那一帧因此无害。反过来加了守卫会开出更糟的洞
      // —— 第二次生成并进第一次还在途的那次读表时（`loadFavorites` 的单飞）不登记自己的回调，
      // 读完就没有一帧会把心形亮起来。
      // 读失败留给下次生成与下次点心形重试（两处都过同一个单飞），主流程不带下水。
      if (favorites.status !== 'ready')
        loadFavorites(ctx, favorites, publish)
          .then(publish)
          .catch((error) => console.warn('ai-picks: 收藏索引没读成', error));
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
      say('danger', '歌单是空的，先生成一份。');
      return { ok: false, error: '歌单是空的，先生成一份。', code: '' };
    }
    // 取号排在 await 之前、空列表那句拒绝之后：播放不作废别的在途轮，它自己只是这一代状态的
    // 消费者，所以只读 epoch 不加一（与 generate 的 `run = epoch + 1` 相对）。
    const run = epoch;
    // 点播那一刻才补号（R57 第二条惰性路）：只问被点这一行，别把一次点击变成整单重查。
    // 它救的是「生成那一轮 privilege 整批失败」的单子（真机上就是酷狗当时没启动）——批量补号只在
    // 生成时跑那一次，错过就永远错过；而 stableKey 只要出生时非零就不再翻转，补在这一刻仍然有效。
    // 位置在取号之后、enqueue 之前，且**判代紧跟那次 await**：补号在途时 reset() 会 `epoch += 1`
    // 并把 `candidates`/`tracks` 换成新一代（`setList` 里三行同批），要是在那之后再写
    // `tracks[index]`，写的就是别人那一代的数组 —— 新一代更短时那一格落在数组尾部之外，
    // 发出去的载荷直接带洞。末尾那道闸（:377 之后）兜不住这件事，它在写数组与发载荷的后面。
    if (candidates[index]) {
      const item = candidates[index];
      const filled = await fillOnce(item);
      if (run !== epoch) return { ok: false, error: '这一轮已经作废。', code: '' };
      // 补不到也照常入队：漏号只是那一行可能转圈，拒绝入队则是整单放不出来（见 fillSongId 头注）。
      // 宿主对「与当前在播同键」的行本来就会静默跳过（`PlaybackQueueModel::append`，
      // 见下面 ai.queue.insert 分支的注）——那是宿主对「重播当前这首」的既定答案，不是这里的缺陷。
      if (filled) tracks[index] = toQueueTrack(item);
    }
    const result = await enqueue(ctx, tracks, queueTitleFor(plan, lastPrompt), index);
    // 世代守卫必须在 await 之后、任何写状态之前。换代只有两处，全仓可查（本文件 `epoch` 的写点）：
    // `reset()` 的 `epoch += 1` 与 `generate()` 的 `epoch = run`（:406）。被作废那一轮从此只回值、
    // 不发声 —— 不 fail、不写顶部那行、不 ctx.toast、也不许把 queueLive 重新抬成 true。
    // `restoreCache()` 与 `setList()` 都不 bump epoch：回填只在屏上没名单时进（它自己那三道让路闸），
    // 换单是同一轮内的写入，不构成换代 —— 所以别把这两处算进守卫的对手里。
    // 页面不读命令返回值，静默是对的：用户已经点了清空，
    // 此时任何提示都是把死轮回魂，而一次状态刷写会把已回 idle 的页面谎报成有队列。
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
    // 只盯「我们确实没带上歌曲号」的那一行（R57）：入队已经落地，这一行接下来若停在加载，
    // 缺陷就是我们自己造的那条死局。补到了号的行不盯 —— 那些慢与卡与本插件无关。
    const atRisk = shouldWatch(picked);
    if (atRisk) watchdog.watch(atRisk);
    // 起播回执不再写顶部那一行（用户 2026-12-25 把副标题固定成两态）：宿主自己会报在播哪首，
    // 而插件这一行从此只说「屏上这一份是什么」。这里仍然发一帧 —— `queueLive` 刚抬成 true，
    // 删掉这次 publish 会让「行内插下一首」那条回落慢一帧（载荷里的标志位是页面与命令共读的）。
    publish();
    return { ok: true, error: '', code: '' };
  };

  /**
   * 宿主有没有把评论页**正门**开放给插件（上游 #94：`song-comments` 进白名单，宿主 0.1.17 起）。
   * 每次点都现问而不缓存：在册与否是宿主当前路由表的状态，页面装载顺序能影响它。
   * `available()` 不过授权闸（`EchoPluginNavigation.cpp:38-49` 只看 scope 是否 active 与路由是否
   * 在册），所以这一问不会提前弹框；问不到名字就走侧门。
   *
   * 声明排在 `openComments` 之前：宿主对「先调用后声明」的 const 会落一条
   * `WARN [qt.qml.usedbeforedeclared]`（真机 2026-12-25），日志里混进一条与本插件无关的告警。
   *
   * 判定**不能用 `Array.isArray` 当闸**：`available()` 在 C++ 侧返回 `QStringList`，Qt 6 交给 JS 的
   * 是一个「像数组的序列对象」—— 真机 2026-12-25 实测 `Array.isArray` 为假、而
   * `constructor.name === "Array"`、`length` 23、下标可读。写成 `Array.isArray(...) && indexOf(...)`
   * 会在每台真机上恒假，正门永远走不到。这里只认 `length` + 下标这两样序列对象也有的东西。
   */
  const commentsRouteReady = (): boolean => {
    const nav = ctx.ui.navigation;
    if (!nav || typeof nav.available !== 'function') return false;
    const routes = nav.available();
    const n = Number(routes && routes.length);
    if (!Number.isFinite(n)) return false;
    for (let i = 0; i < n; i++) if (routes[i] === 'song-comments') return true;
    return false;
  };

  /**
   * 「点这行看评论」。单独抽出来是因为 `handle` 不是 async 方法（其余分支靠 `.then` 或
   * 直接返回 async 调用的 promise），而这里要两次 await 才知道跳哪一页。
   */
  const openComments = async (
    args: Record<string, JsonValue>,
  ): Promise<{ ok: boolean; error: string }> => {
    // 入参是候选位次而非 `resourceId`：页面已经用 `sourceIndex()` 把行换回原始序号，
    // 与本插件其它行内命令（ai.playOne / ai.queue.insert）同一套定位方式。
    const rawIndex = typeof args.index === 'number' ? args.index : NaN;
    const index = Number.isFinite(rawIndex) ? Math.round(rawIndex) : -1;
    // 守卫顺序、空列表与越界那两句都与 ai.playOne / ai.queue.insert 逐字同形：
    // 同一个状态在三条命令里必须说同一句话（见那两处的注）。
    if (!tracks.length) {
      say('danger', '歌单是空的，先生成一份。');
      return { ok: false, error: '歌单是空的，先生成一份。' };
    }
    if (index < 0 || index >= tracks.length) {
      say('danger', '这一行不在当前歌单里。');
      return { ok: false, error: '这一行不在当前歌单里。' };
    }
    const item = candidates[index];
    // 取号排在 await 之前：这里的世代守卫挡的不是「写脏状态」，而是「跳错页」——
    // 补号往返期间用户清空或换单，手上这个 candidate 已经不在屏幕上了。
    const run = epoch;
    // 没有可用歌曲号的行先补一次（点播那条惰性补号路，只问被点这一行）：评论页把资源号
    // 折成 `toULongLong`，没号就是拿 0 去问（SongDetailContext.cpp:598-602），开出来一页空评论。
    if (!canOpenComments(item)) await fillOnce(item);
    if (run !== epoch) return { ok: false, error: '这一轮已经作废。' };
    if (!canOpenComments(item)) {
      // 补不到就不开：一个能打开的空壳页比一句「开不了」更误导人。
      const text = '这首歌没有可用的歌曲号，开不了评论区。';
      say('danger', text);
      return { ok: false, error: text };
    }
    return openPage(songCommentsTarget(item, commentsRouteReady()));
  };

  /**
   * 把一次跳转落到宿主路由上。成功不发声（与播放、插队同一条口径，用户 2026-12-24 第二项），
   * 失败必须落一条 toast —— 页面不读命令返回值，静默拒绝就等于那颗按钮坏了。
   * 载荷闸在调用方：路由名与 id 形状越界宿主一律 `InvalidArgument`（`EchoPluginNavigation.cpp:66-91`），
   * 先自己判过才说得出人话（「这首歌没有可用的歌手号」vs 宿主那句 `InvalidArgument`）。
   * 这里**不**接 epoch 守卫：本命令一个状态都不写，迟到的只可能是一句失败提示，而它说的仍是
   * 用户刚做过的那次点击。`ai.openComments` 不同 —— 它 await 完才知道要跳哪一页，世代一变
   * 那页就不属于当前列表了，见那条分支。
   */
  const openPage = async (target: NavigateTarget): Promise<{ ok: boolean; error: string }> => {
    try {
      await awaitOperation(ctx.ui.navigation.navigate(target));
      return { ok: true, error: '' };
    } catch (error) {
      const text = '打不开宿主页面：' + String((error as Error).message || error);
      say('danger', text);
      return { ok: false, error: text };
    }
  };

  /**
   * 点一次心形（行内那颗与菜单那一条共用）。判据、写库、撤销、206 全在 `favorite.ts`，
   * 那里已经把每种拒绝翻成人话，这一层只做四件事：位次换行、回声、把收藏投影重发一帧、
   * 把结果原样交回调用方。
   */
  const flipFavorite = async (args: Record<string, JsonValue>): Promise<JsonValue> => {
    const rawIndex = typeof args.index === 'number' ? args.index : NaN;
    const index = Number.isFinite(rawIndex) ? Math.round(rawIndex) : -1;
    // 守卫顺序与 ai.playOne / ai.openComments 逐字同形：空列表先于越界，同一个状态三处同一句话。
    if (!tracks.length) {
      say('danger', '歌单是空的，先生成一份。');
      return { ok: false, error: '歌单是空的，先生成一份。' };
    }
    if (index < 0 || index >= tracks.length) {
      say('danger', '这一行不在当前歌单里。');
      return { ok: false, error: '这一行不在当前歌单里。' };
    }
    const item = candidates[index];
    // 取号排在 await 之前：本命令唯一会被换代污染的是「回声」——用户点的是这一行，而往返期间
    // 清空或换单之后那一行已经不在屏上了，此时报「已加入收藏」就是在说一件看不见的事。
    const run = epoch;
    // `awaitOperation` 对失败的运算是 **reject**，而 `toggleFavorite` 一路不 catch（`addTrack` /
    // `removeTrack` 都是裸 await）：不兜在这儿就会一路抛回 QML，用户看到的是「点心形什么也没发生」——
    // 没有回执、不发新帧、`writing` 已由它自己的 finally 复位所以第二下也放得出去。
    let result: FavoriteResult;
    try {
      result = await toggleFavorite(ctx, favorites, item);
    } catch (error) {
      const text = '收藏没写成：' + String((error as Error)?.message || error || '未知错误');
      if (run !== epoch) return { ok: false, error: '这一轮已经作废。' };
      say('danger', text);
      // 这一趟可能顺带把收藏表读完了（未就绪时先补读），失败也要把那一帧发出去。
      publish();
      return { ok: false, error: text, favorite: favoriteOn(favorites, item) };
    }
    if (run !== epoch) return { ok: false, error: '这一轮已经作废。' };
    // `ok` 与 `error` 同时为非空是有意形状（206「已经在收藏夹里了」、以及「它已经不在收藏夹里了」）：
    // 那两件事成功了但仍要说明，所以按 ok 分声部，而不是按 error 一律弹红。
    if (result.error) say(result.ok ? 'info' : 'danger', result.error);
    // 成功必须出声：这条写路绕开了 `ctx.favorites`（那面只能向宿主上报状态、没有写口），
    // 宿主自然也不会替我们弹回执。
    else say('success', result.favorite ? '已加入收藏' : '已取消收藏');
    // 一帧都要发：这一次往返可能顺带读完了整张收藏表（未就绪时 `toggleFavorite` 会先补读），
    // 别行的心形也在这一刻同时成立。
    publish();
    return { ok: result.ok, error: result.error, favorite: result.favorite };
  };

  const controller: Controller = {
    activate(): void {
      // 抬回闸门。覆盖面要说准：`activate(ctx)` 只在该 ctx 没见过时才新建 controller（见模块级
      // `ACTIVATED`），新对象的 `disposed` 本来就是 false，而回收过的 ctx 会从表里摘掉、下次走
      // 全新一份 —— 所以这一句今天只对「同一个 controller 被手工 activate 两次」生效，那是测试
      // 与排障钩子会做的事。别把它读成「重复装载的兜底」：防重复装载的是那张表，不是这个布尔。
      disposed = false;
      ctx.ui.registerPage('picks', 'qml/PicksPage.qml');
      ctx.ui.registerSidebarItem('picks', {
        title: 'AI 推歌',
        icon: 'sparkles',
        pageId: 'picks',
        section: 'plugins',
        order: 20,
      });
      ctx.ui.registerSettings('qml/Settings.qml');
      // 看门狗的耳朵（R57）：宿主加载态或曲目一变就重新取证 —— 起来就收工，不必等到超时才闭嘴。
      // 与 cloud-priority 的观察器同一套接法：connect 在注册期、disconnect 挂在 onDispose。
      if (ctx.player && ctx.player.loadingChanged && ctx.player.currentTrackChanged) {
        ctx.player.loadingChanged.connect(watchdog.observe);
        ctx.player.currentTrackChanged.connect(watchdog.observe);
        ctx.onDispose(() => {
          ctx.player.loadingChanged.disconnect(watchdog.observe);
          ctx.player.currentTrackChanged.disconnect(watchdog.observe);
        });
      }
      // 停定时器与「卸载后不再发帧」这两条**不取决于**上面那对信号在不在：`watchdog.watch` 起在
      // play() 里、走的是 `ctx.setTimer`，宿主没有 `loadingChanged` 时上面整个 if 被跳过，而定时器
      // 照样登记了 —— 收在同一个 if 里就留下一条卸载后仍会回调的孤儿定时器（`player.ts:40` 自己
      // 写下的禁忌）。同理，生成后的预读 `.then(publish)` 与在途的收藏写都不挂卸载钩，回收后
      // 那一帧仍会打过来；宿主让不让发我没亲验，所以自己挡：`disposed` 之后 `publish()` 直接不做事。
      ctx.onDispose(() => {
        disposed = true;
        watchdog.stop();
        // 撤销登记必须和抬闸在同一钩子里：少了这一句，宿主若回收后又在同一个 ctx 上重新装载，
        // `activate` 会走进「复用现有状态机」那一支直接返回 —— 页面从此再也注册不上。
        ACTIVATED.delete(ctx);
      });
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
          say('danger', '歌单是空的，先生成一份。');
          return { ok: false, error: '歌单是空的，先生成一份。', code: '' };
        }
        // 越界不夹到 0（与下面 ai.queue.insert 的越界分支同一条原则）：夹了就把
        // 「播这一首」变成「播第一首」。页面完全不读命令返回值，所以静默拒绝等于按钮看着坏了 ——
        // 回失败的同时补一句 toast，两条命令对同一种失败给同一种反馈。
        if (index < 0 || index >= tracks.length) {
          say('danger', '这一行不在当前歌单里。');
          return { ok: false, error: '这一行不在当前歌单里。', code: '' };
        }
        return play(index);
      }
      if (name === 'ai.queue.insert') {
        const placement = args.placement === 'last' ? 'last' : 'next';
        // 守卫顺序有讲究：空列表要早于 queueLive 判定，否则清空后点行内按钮会走到 append，
        // 拿到一句语义不明的「Queue does not exist」，而不是「歌单是空的」。
        if (!tracks.length) {
          say('danger', '歌单是空的，先生成一份。');
          return { ok: false, error: '歌单是空的，先生成一份。', code: '' };
        }
        // 越界只回一句、不夹到 0：夹了会把「插这一首」变成「插另一首」，比不响应更糟。
        // 与 ai.playOne 的越界分支同形：回值 + 同一句 toast（页面不读回值，光回值等于没反馈）。
        // 非有限值折 -1 也与 ai.playOne 同一条原则、同一句拒绝（NaN 过不了 < / >= 任何一边）。
        const rawIndex = typeof args.index === 'number' ? args.index : NaN;
        const raw = Number.isFinite(rawIndex) ? Math.round(rawIndex) : -1;
        if (raw < 0 || raw >= tracks.length) {
          say('danger', '这一行不在当前歌单里。');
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
              say('danger', '插入失败：' + result.error);
            }
            return { ok: false, error: result.error, code: result.code };
          }
          // 成功不弹 toast（用户 2026-12-24 第二项）：这句原本只是把宿主回执复述一遍，而它复述不来的
          // 东西更多 —— 宿主回成功只代表「接受命令」（docs/audio-sources-and-queues.md:89）。
          // PlaybackQueueModel::append :426-433 会静默跳过「不可播 / 与当前曲同键 / 锚点之后已存在
          // 同曲」的行，一行不插也算成功；:434-441 锚点不在本队列（我们不是活动队列）时
          // currentIndex=-1 → insert=0，歌落在一条不在播的队列队首。既然位次与数量都不敢承诺，
          // 就不如不说：队列面板自己会亮。失败仍然照弹（见上面两个分支）。
          return { ok: true, error: '', code: '' };
        });
      }
      if (name === 'ai.openDetail') {
        // 只放歌手页与专辑页（`isDetailRoute`）：其余名字即便在宿主白名单里也不是本插件该开的，
        // 与其等宿主回一句 `InvalidArgument` 再翻成中文，不如在这儿就挡住并说清楚。
        const route = typeof args.name === 'string' ? args.name : '';
        if (!isDetailRoute(route)) {
          const text = 'AI 推歌只跳歌手页和专辑页。';
          say('danger', text);
          return { ok: false, error: text };
        }
        // 必须是裸数字串：目标页自己 `toULongLong` 判零（ArtistDetailContext.cpp:391-394、
        // AlbumDetailContext.cpp:185-188），而行上的 `resourceId` 是队列键 `'kugou:<hash>'`，
        // 传过去就是「歌手标识无效」。闸与 `queue.ts` 的入队闸同一条（十进制、非零、≤19 位）。
        const id = typeof args.resourceId === 'string' ? args.resourceId.trim() : '';
        if (!isUsableSongId(id)) {
          const text =
            route === 'album-detail' ? '这首歌没有可用的专辑号。' : '这首歌没有可用的歌手号。';
          say('danger', text);
          return { ok: false, error: text };
        }
        return openPage({ name: route, resourceId: id });
      }
      if (name === 'ai.openComments') return openComments(args);
      if (name === 'ai.toggleFavorite') return flipFavorite(args);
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
        // R63 把副标题固定成两态之后，这条被拒的抱怨会占住页头那一行，而列表侧没有任何入口能复位它：
        // 用户把搜索框改对、再点一次排序，视图照常落地成功，横幅还挂着上一句「搜索词不合法」。
        // 所以成功那一支负责把它抹掉，判据见下面 `staleViewError`。
        // 视图键依旧零改动 —— 早返回，mergeView 不可达。
        const problem = viewProblem(args || {});
        if (problem) {
          errorText = problem;
          errorSeq += 1;
          publish();
          return { ok: false, error: problem };
        }
        const next = mergeView(view, args || {});
        // 只复位「视图层自己写的那条抱怨」。判据是 phase：`fail()` 写错误时一定同时把 phase 切成
        // error，所以「phase 不是 error 而 errorText 非空」这一组合只有上面那条拒绝造得出来 ——
        // 生成失败、起播被拒、保存被拒那种真失败不会被一次点表头抹掉。
        const staleViewError = phase !== PHASES.error && Boolean(errorText);
        if (staleViewError) errorText = '';
        // 合出来与现值逐键相同就是空转（重复点同一表头、`{}`、只改了会被 cut 吃掉的空白）：
        // 这时候 publish() 发的是同一份载荷，白跑一次整包 setState，所以直接回成功而不重发。
        // 但上面刚抹过一条错误就不算空转 —— 载荷变了，不重发会让横幅留在屏上与状态不符。
        const noop =
          next.tab === view.tab &&
          next.sortField === view.sortField &&
          next.sortDirection === view.sortDirection &&
          next.query === view.query;
        if (noop && !staleViewError) return { ok: true, error: '' };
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
      // 「清空」= 磁盘副本一起抹掉（用户明确要求的两个清除点之一）。与生成那轮的落盘同序发出：
      // 宿主把每条**已入队**的存储操作排进同一个 worker 线程的队列（`EchoPluginIo.cpp:142-158`），
      // 所以写在前、删在后一定按发出顺序落定，不会出现「清完又被迟到的旧名单复活」。
      // 串行只管顺序、不管删除有没有发生：备份快照期宿主在入队**之前**就同步判 `Busy`
      // （`EchoPluginIo.cpp:116-117`，`shutdown` 那句「serial barrier follows every queued database
      // write」（:200）说的不是这条）。所以这一支失败要出声 —— 不出声就是一次没被告知的删除失败。
      // 唯一的例外（R67 D-08）：回执落地之前又有一份写成，磁盘上此刻是新那份，那句「重启后还会
      // 回来」就是假话 —— 取号排在发删除之前，比对排在回执落地时，两者之间只有「有没有写成过」算数。
      const stored = storedRounds;
      void clearCache(ctx).then((gone) => {
        if (!gone && stored === storedRounds) {
          cacheWarn('磁盘上那份名单没删掉，重启后还会回来，稍后再点一次清空。');
        }
      });
      publish();
    },
    async restoreCache(): Promise<boolean> {
      // 取号在 await 之前：读盘期间用户可能已经点了生成，或按了清空 —— 两者都 bump epoch。
      const run = epoch;
      const cached = await readCache(ctx);
      if (!cached) return false;
      // 三道让路闸，缺一道都会让「回填」顶掉一件正在进行或已经成立的事：
      // `run !== epoch` 挡本方法在途期间的换代（生成、清空）；`busy` 挡**先开始生成、后排到这次
      // 回填**那种次序 —— 那时 epoch 已经等于 run，只有忙态看得出，不挡就会把「AI 正在理解要求并
      // 搜歌…」刷成一份压根没落地的 ready；`candidates.length` 挡屏上已有名单。
      if (run !== epoch || busy || candidates.length) return false;
      plan = cached.plan;
      lastPrompt = cached.prompt;
      // 份数受当前设置约束：这份缓存可能是上一次用更大的「每次推荐 N 首」跑出来的，原样铺回去会让
      // 用户以为设置没生效（接着点生成只拿得到 size 首，前后对不上）。磁盘那份不动，调大设置后
      // 下次启动仍能拿回全份。
      setList(cached.rows.slice(0, settings.size));
      phase = PHASES.ready;
      errorText = '';
      // 与新生成那一支逐字同形（用户 2026-12-25 选定「完全统一」）：顶部那行不再区分重启恢复与当场生成，
      // 分辨这件事交给落地那句回执 toast。
      statusText = picksLine(picksSubject(cached.plan, cached.prompt), tracks.length);
      publish();
      // 心形得有账本才敢画，与生成成功那段同一条路：不 await，读失败留给下次点心形重试。
      if (favorites.status !== 'ready')
        loadFavorites(ctx, favorites, publish)
          .then(publish)
          .catch((error) => console.warn('ai-picks: 收藏索引没读成', error));
      return true;
    },
    repairStoredQueue(): Promise<QueueRepairReport> {
      if (!repairing) {
        // QuickJS 的 `Promise.prototype.finally` 不保证有，清在途标志这件事两边各做一次。
        const done = () => {
          repairing = null;
        };
        repairing = repairStoredQueue(ctx).then(
          (got) => {
            done();
            return got;
          },
          (error) => {
            done();
            throw error;
          },
        );
      }
      return repairing;
    },
  };
  return controller;
}

export async function activate(ctx: EchoPluginContext): Promise<void> {
  // 同一个 ctx 上第二次 activate：复用已经装着的那份状态机，整套注册与装载一律不重跑。
  // 理由见 `ACTIVATED` 头注 —— 新建第二份会把已恢复的名单刷成一帧空表。
  if (ACTIVATED.get(ctx)) {
    console.warn('ai-picks: 同一个上下文被重复装载，已复用现有状态机');
    return;
  }
  // 不把 controller 存成模块级单例 —— QuickJS 会缓存 ES module 的顶层状态，
  // 一个裸变量会把上一世代的上下文带进下一次装载（docs/sdk.md）。上面那张表按 ctx 取、回收即删，
  // 带不过来。
  const controller = createController(ctx);
  // 注册段跑完才登记。反过来（先 set 再 activate）时，`controller.activate()` 一旦在
  // `registerPage` / `registerCommand` 中途抛错，这张表里就留下一个半成品：宿主重试装载时
  // 命中上面的早退分支直接 return，这个 ctx 此后每一次装载都「复用」那份没注册上的状态机 ——
  // 页面永远出不来，而日志里只有早退那一句。空着这张表，下次装载才会真的重来一遍。
  controller.activate();
  ACTIVATED.set(ctx, controller);
  // 旧队列修复（R57）：不 await，装载不该被一次网络往返挡住，何况此刻页面可能还没打开。
  // `repair.ts` 自己把该停的分支都停成了返回值（absent / empty / active / clean / read-failed /
  // unresolved / changed / blocked），所以正常路上这条 promise 不会红；这个 catch 只兜它兜不住的
  // 那一类 —— 宿主在 SDK 边界直接抛（`ctx.playlist.tracks` 之外的读、`ctx.io` 建操作失败）以及
  // `lookupSongIds` 之下任何没被就地接住的异常。少了它，装载期修复失败就一行痕迹都不留。
  controller
    .repairStoredQueue()
    .catch((error) => console.warn('ai-picks: 旧队列修复没走完', error));
  controller.applySettings(await loadSettings(ctx));
  // 上一份名单的回填（R62）：排在设置之后（那一帧要带着正确的 hasKey / size 出去），但**不挂在
  // activate 的 promise 上**。宿主对生命周期 promise 只给 5 秒（`PluginRuntimeActivation.cpp:20-34`，
  // 超时是 "Plugin lifecycle Promise timed out (5 s)" 并把该插件 retire 成 Failed，不是只丢这次回填），
  // 而每条 KV 读都要建目录、开库、抢 marker、建表、两次跨线程回话（`EchoPluginIo.cpp:53-94`）——
  // 冷盘或杀软占住 `values.sqlite` 时，第二条串在第一条后面的读会把装载推过那条线，代价从
  // 「少一份回填」升级成「整页打不开」。回填落地时自己 publish 一帧，晚到只是晚到。
  // 可见代价：装载那一瞬可能先是空态，名单随后补上一帧（`generation` 已换号，页面会重投模型）。
  void controller
    .restoreCache()
    .catch((error) => console.warn('ai-picks: 上次的歌单没回填成', error));
}
