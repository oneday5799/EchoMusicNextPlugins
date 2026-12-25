import type { JsonValue } from 'echo:plugin-sdk';
import type { Candidate } from './picker.ts';
import { clipPoints } from './text.ts';

export interface ViewQuery {
  tab: 'songs' | 'artists';
  sortField: number; // 1..5
  sortDirection: number; // 1 升 / 2 降（宿主表头口径）
  query: string;
}

/**
 * 默认 `sortField: 1` = 序号升序，也就是原样保留模型的推荐顺序 —— AI 推歌的排名本身是
 * 内容，不像本地库那样天然按歌名排（`local-music` 的默认是 2）。字段 1..5 = 序号/歌名/歌手/专辑/时长。
 * 方向沿用宿主表头口径：**1 = 升序、2 = 降序**（`SongListHeader.qml:39` 只在 2 时画下箭头，
 * `BrowserPage.qml` 顶部关于排序方向的注释同样写明 2 是降序），比较器内部要的 -1 乘数只在 `applyView` 折算一次。
 */
export const DEFAULT_VIEW: ViewQuery = { tab: 'songs', sortField: 1, sortDirection: 1, query: '' };

const SORT_KEYS = ['', 'index', 'title', 'artistText', 'albumText', 'durationMs'];
const MAX_QUERY = 80;
const LIMITS = { title: 160, artistText: 80, albumText: 120, coverUrl: 512 };

export interface SongRow {
  /** 候选原序号：`ai.playOne` 唯一认的入参，筛选后不连续是预期行为。 */
  index: number;
  resourceId: string;
  title: string;
  artistText: string;
  albumText: string;
  coverUrl: string;
  durationText: string;
  extraText: string;
  albumId: string;
  /** 宿主 EchoArtistLinks 逐委托读 `.id.length`，缺 id 会在每次重评估时抛；id 是真数字才点得动
   *  （`EchoArtistLinks.qml:39-41` 的 `navigable` = `Number(id) > 0`），来源见 `linksOf`。 */
  artistLinks: { name: string; id: string }[];
  original: boolean;
  privilegeTags: JsonValue[];
  qualityLabel: string;
  /** 只给装配层排序用，不进 ui.state（见 `publish`）。 */
  durationMs: number;
  /** 该行来自哪位歌手的搜索槽，头像由 `kugou.ts` 盖章；只喂歌手卡片墙，同样不进 ui.state。 */
  artistCover: string;
}

/** 文本钳制：先 trim 再截，纯空白落成空串（即「无专辑」）。与 `kugou.ts` 的 `clampText` 同口径，
 *  截那一刀共用 `text.ts` 的码点尺，行内标题压到上界时不会把表情劈成半个。 */
const cut = (value: string, max: number): string =>
  clipPoints(typeof value === 'string' ? value.trim() : '', max);

/** 行内时长：不折算小时，与宿主歌曲列表的 `m:ss` 同口径。 */
export function durationText(ms: number): string {
  const raw = typeof ms === 'number' && isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const minutes = Math.floor(raw / 60);
  const seconds = raw % 60;
  return minutes + ':' + (seconds < 10 ? '0' + seconds : String(seconds));
}

/** 头部统计：小时位丢秒，与本地音乐头部「N 小时 M 分」一致。 */
export function totalDurationText(ms: number): string {
  const raw = typeof ms === 'number' && isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  if (raw < 60) return raw + ' 秒';
  const hours = Math.floor(raw / 3600);
  const minutes = Math.floor((raw % 3600) / 60);
  if (hours > 0) return hours + ' 小时 ' + minutes + ' 分';
  const seconds = raw % 60;
  return seconds > 0 ? minutes + ' 分 ' + seconds + ' 秒' : minutes + ' 分';
}

/** 命令层闸门：与 `config.ts` 的 `rawInputProblem` 同口径 —— 拒绝，不静默改写。 */
export function viewProblem(args: Record<string, JsonValue>): string {
  const input = (args || {}) as Record<string, JsonValue>;
  if (input.tab !== undefined) {
    if (input.tab !== 'songs' && input.tab !== 'artists') return '页签只能是 songs 或 artists。';
  }
  if (input.sortField !== undefined) {
    const field = input.sortField;
    if (
      typeof field !== 'number' ||
      !isFinite(field) ||
      Math.floor(field) !== field ||
      field < 1 ||
      field > 5
    )
      return '排序列只能是 1 到 5 的整数。';
  }
  if (input.sortDirection !== undefined) {
    const direction = input.sortDirection;
    if (direction !== 1 && direction !== 2) return '排序方向只能是 1（升序）或 2（降序）。';
  }
  if (input.query !== undefined && typeof input.query !== 'string') return '搜索词要填字符串。';
  return '';
}

export function mergeView(current: ViewQuery, patch: Record<string, JsonValue>): ViewQuery {
  const input = (patch || {}) as Record<string, JsonValue>;
  const next: ViewQuery = {
    // 两个合法值都要**显式认**，缺省才保留现值。旧写法只认 'artists'（`input.tab === 'artists' ?
    // 'artists' : current.tab === 'artists' ? 'artists' : 'songs'`），`{tab:'songs'}` 于是落进
    // 「保留现值」分支：从歌手页永远切不回来，且 ai.view 的「合出来逐键相同即空转」早返回把它
    // 当成没改，连一次 publish 都不发 —— 2026-12-23 真机回报「点『歌曲』没反应」就是这条洞。
    // 也不能写成 `input.tab ?? current.tab`：那会让绕过 `viewProblem` 的直调用把垃圾值写进视图，
    // 认两个枚举字面量才与命令层闸门（本文件 viewProblem 把 tab 限定为这两个值或 undefined）同口径。
    tab: input.tab === 'artists' || input.tab === 'songs' ? input.tab : current.tab,
    sortField: typeof input.sortField === 'number' ? input.sortField : current.sortField,
    sortDirection:
      typeof input.sortDirection === 'number' ? input.sortDirection : current.sortDirection,
    query:
      typeof input.query === 'string'
        ? cut(input.query, MAX_QUERY)
        : typeof current.query === 'string'
          ? current.query
          : '',
  };
  return next;
}

/**
 * chip 条的上限。宿主那侧不裁（`catalogArtistLinks` 有多少画多少），本插件裁一刀的理由是载荷预算：
 * 一行是 chip 条不是名单，而整包 `ui.state` 要留给 setState 的 1 MiB 静默上限（见 `entry.ts` publish 头注）。
 */
const ARTIST_LINK_MAX = 4;

/**
 * 行内歌手链接。优先级与宿主 `catalogArtistLinks`（`PlaybackTrack.cpp:45-60`）逐条同形：
 * 有 refs 一律按 refs 走，refs 空了才拿点名字串按 `[/,，]` 拆（宿主 :55 那个正则），
 * 每颗各钳 `LIMITS.artistText`（不是整串钳 —— 整串钳会把后面的歌手连名字一起削掉）。
 * 名字为空的条目丢掉：芯片画出来是颗点得动的空白。
 * 每颗都必须带 `id` 键，空串也要 —— 宿主 `EchoArtistLinks` 逐委托读 `.id`，缺字段每次重评估都抛。
 */
function linksOf(refs: unknown, fallback: string): { name: string; id: string }[] {
  const out: { name: string; id: string }[] = [];
  const push = (name: string, id: string): boolean => {
    out.push({ name: name, id: id });
    return out.length >= ARTIST_LINK_MAX;
  };
  const list = Array.isArray(refs) ? refs : [];
  for (const value of list) {
    const ref = (value || {}) as Record<string, JsonValue>;
    const name = cut(typeof ref.name === 'string' ? ref.name : '', LIMITS.artistText);
    const id = typeof ref.id === 'string' ? ref.id : '';
    if (!name) continue;
    if (push(name, id)) return out;
  }
  if (out.length) return out;
  for (const piece of (fallback || '').split(/[/,，]/)) {
    const name = cut(piece, LIMITS.artistText);
    if (!name) continue;
    if (push(name, '')) return out;
  }
  return out;
}

/** 投影成宿主 SongRow 认的键名；`durationMs` 只在装配层内部参与排序。 */
export function projectRows(candidates: Candidate[]): SongRow[] {
  const rows: SongRow[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i] || ({} as Candidate);
    // hash 必须钳到 64 再小写，与 queue.ts 的 toQueueTrack（clip(hash, 64).toLowerCase()）严格同形：
    // 页面把「当前播放行」的高亮与定位都比到这个 resourceId 上（PicksPage.qml 的 rowKeyOf 按宿主
    // 当前曲目的 hash 反推同一个键），截断口径分叉会让超长 hash 永远对不上。
    // 两边吃的都是 `text.ts` 那把码点尺（R67 D-10），不是各自一份 `slice` —— 否则「同形」只在 BMP 成立。
    const rawHash = typeof item.hash === 'string' ? item.hash : '';
    const hash = clipPoints(rawHash, 64).toLowerCase();
    const artist = typeof item.artist === 'string' ? item.artist : '';
    rows.push({
      index: i,
      resourceId: 'kugou:' + hash,
      title: cut(item.title || '', LIMITS.title),
      artistText: cut(artist, LIMITS.artistText),
      albumText: cut(item.album || '', LIMITS.albumText),
      coverUrl: cut(item.cover || '', LIMITS.coverUrl),
      durationText: durationText(item.durationMs),
      extraText: '',
      albumId: cut(item.albumId || '', 64),
      artistLinks: linksOf(item.artistRefs, artist),
      original: false,
      privilegeTags: [],
      qualityLabel: '',
      artistCover: cut(item.artistCover || '', LIMITS.coverUrl),
      durationMs:
        typeof item.durationMs === 'number' && isFinite(item.durationMs)
          ? Math.max(0, Math.round(item.durationMs))
          : 0,
    });
  }
  return rows;
}

/** 空查询恒真；命中歌名 / 歌手 / 专辑，小写包含，两侧空白吃掉。 */
export function matches(row: SongRow, query: string): boolean {
  const needle = (typeof query === 'string' ? query : '').trim().toLowerCase();
  if (!needle) return true;
  return (
    row.title.toLowerCase().indexOf(needle) >= 0 ||
    row.artistText.toLowerCase().indexOf(needle) >= 0 ||
    row.albumText.toLowerCase().indexOf(needle) >= 0
  );
}

/** 取排序键：时长必须走 durationMs，`'9:00' > '10:00'` 这种字符串比法是错的。 */
function sortKey(row: SongRow, field: string): number | string {
  if (field === 'durationMs') return row.durationMs;
  if (field === 'index') return row.index;
  if (field === 'title') return row.title;
  if (field === 'artistText') return row.artistText;
  return row.albumText;
}

export function applyView(rows: SongRow[], view: ViewQuery): SongRow[] {
  const field = view && SORT_KEYS[view.sortField] ? SORT_KEYS[view.sortField] : 'index';
  const direction = view && view.sortDirection === 2 ? -1 : 1;
  const needle = view && typeof view.query === 'string' ? view.query : '';
  // 先记原位置再排：同值行按位置稳定，否则降序会把相等行翻面，点一行播到另一首。
  const kept: { row: SongRow; position: number }[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (matches(rows[i], needle)) kept.push({ row: rows[i], position: i });
  }
  kept.sort((left, right) => {
    const a = sortKey(left.row, field);
    const b = sortKey(right.row, field);
    const value =
      typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
    return value !== 0 ? value * direction : left.position - right.position;
  });
  // 返回原对象引用，不复制：页面只读，且复制会让 identity 断言失去意义。
  return kept.map((entry) => entry.row);
}

/** ui.state 只发宿主 SongRow 认得的 13 个键；durationMs 与 artistCover 留在装配层内部。 */
const ROW_KEYS = [
  'index',
  'resourceId',
  'title',
  'artistText',
  'albumText',
  'coverUrl',
  'durationText',
  'extraText',
  'albumId',
  'artistLinks',
  'original',
  'privilegeTags',
  'qualityLabel',
];

export function publicRow(row: SongRow): Record<string, JsonValue> {
  const source = row as unknown as Record<string, JsonValue>;
  const box: Record<string, JsonValue> = {};
  for (const key of ROW_KEYS) box[key] = source[key];
  // 发布载荷不得与 allRows 共享数组引用：页面侧任何就地 push/sort 都不许回污装配层的行对象。
  box.artistLinks = row.artistLinks.slice();
  box.privilegeTags = row.privilegeTags.slice();
  return box;
}

/** 歌手卡片墙的一张卡。键名逐字对齐宿主 `Music/ContentCard.qml:14-19` 的 6 个 required string 角色，
 *  页面把 `ui.state.artists` 原样递给 `ContentGrid.sourceModel` —— 与 rows 走 `publicRow` 同一条口径：
 *  装配层发的是「宿主界面部件能直接吃的投影」，不是领域对象。 */
export interface ArtistCard {
  title: string;
  artistText: string;
  extraText: string;
  coverUrl: string;
  durationText: string;
  resourceId: string;
}

/**
 * 歌手聚合：多歌手行按 ` / ` 拆开各记一票；顺序按首次出现，不做字母序（用户认的是"哪几位先出现"）。
 * 封面随首次出现那一行定格：优先 `artistCover`（那位自己的头像），点名列那批没有头像就退回该行
 * 的专辑封面，两处都空交给 `EchoCover` 占位。副标题只报「N 首」—— 卡片宽约 160，代表曲名必被削尾。
 */
export function aggregateArtists(rows: SongRow[]): ArtistCard[] {
  const order: string[] = [];
  const byName: Record<string, { count: number; cover: string }> = {};
  for (const row of rows) {
    const names = (row.artistText || '')
      .split(' / ')
      .map((name) => name.trim())
      .filter(Boolean);
    for (const name of names) {
      if (!byName[name]) {
        byName[name] = { count: 0, cover: row.artistCover || row.coverUrl };
        order.push(name);
      }
      byName[name].count += 1;
    }
  }
  const out: ArtistCard[] = [];
  for (const name of order) {
    out.push({
      title: name,
      artistText: '',
      extraText: byName[name].count + ' 首',
      coverUrl: byName[name].cover,
      durationText: '',
      // resourceId 用艺人名而非歌手号：点击要落回既有的 ai.view{tab:'songs',query:<名>} 通路，
      // 宿主卡片只认它非空（ContentCard.qml:24 的 navigationAllowed）。
      resourceId: name,
    });
  }
  return out;
}

export interface Totals {
  shown: number;
  total: number;
  artistCount: number;
  durationText: string;
  filtering: boolean;
}

export function summarize(all: SongRow[], visible: SongRow[], view: ViewQuery): Totals {
  let ms = 0;
  for (const row of visible) ms += row.durationMs || 0;
  return {
    shown: visible.length,
    total: all.length,
    artistCount: aggregateArtists(visible).length,
    durationText: totalDurationText(ms),
    filtering:
      Boolean(view && typeof view.query === 'string' && view.query.trim()) &&
      visible.length !== all.length,
  };
}
