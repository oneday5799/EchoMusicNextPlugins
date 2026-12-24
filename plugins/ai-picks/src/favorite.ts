import { awaitOperation, type EchoPluginContext, type JsonValue } from 'echo:plugin-sdk';
import { asRecord, clampText, itemsOf } from './kugou.ts';
import { isKugouHash, type Candidate } from './picker.ts';
import { isUsableSongId } from './queue.ts';

/**
 * 「收藏」这颗心背后的全部宿主事实都收在本文件。为什么不是 `ctx.favorites`：那个面对插件只有
 * `registerProvider`（packages/sdk/index.d.ts:1216-1221，是**替宿主上报**收藏态的口子），
 * `ctx.playlist` 又只管插件自己的临时队列（:1326-1346）—— 写用户真实收藏夹只剩酷狗桥这一条路：
 * `userPlaylists` 找「我喜欢的音乐」→ `addPlaylistTracks` / `removePlaylistTracks` 写它。
 * 宿主自己那一份是同一条链（`PlaybackLibraryActions.cpp:341-376`），下面每个常量与判定都对得上号。
 */

/** `userPlaylists` 的 pageSize 硬闸：`1..=200`（crates/echo-api/src/module/user_playlist.rs:234）。 */
const PLAYLIST_PAGE_SIZE = 200;
/** 歌单列表最多问几页。宿主是无界 fetchMore；这里 5 页 = 1000 张歌单，够任何真人用完。 */
const PLAYLIST_MAX_PAGES = 5;
/** `cloudPlaylistTracks` 的 pageSize 硬闸：`1..=300`（playlist_track_all_new.rs:226）。 */
const TRACK_PAGE_SIZE = 300;
/** 收藏表最多读多少页 —— 与宿主 `FavoriteSongIndex` 同一条上限（:598 `m_page >= 50` 即判没读全）。 */
const TRACK_MAX_PAGES = 50;

/** 收藏歌单标题的两条具名判据，逐字照抄宿主 `UserPlaylistModel::likedRow()`（:171、:174）。 */
const LIKED_TITLE = '我喜欢的音乐';
const LIKED_HINT = '喜欢';
const DEFAULT_TITLE = '默认收藏';

/** 翻完五页也没有一张属于当前账号的收藏歌单。宿主在同处报的是「未找到收藏歌单，请刷新歌单后重试」。 */
const NO_LIKED_LIST = '没找到「我喜欢的音乐」歌单，在宿主里刷新一次歌单再试。';

/** 与宿主同前缀（`FavoriteSongIndex::keys` :399-411 的 `mx:` / `hash:`），排障时两边能对同一份键。 */
const HASH_KEY = 'hash:';
const MIX_KEY = 'mx:';

/** 四键全必填 —— 少一键宿主 `parsePlaylistTrackInput` 直接判死（EchoPluginBusinessArguments.cpp:123-140）。
 *  写成显式 interface 而不是 `Record<string, string>`：SDK 的 `request('addPlaylistTracks')` 按
 *  `KugouPlaylistTrackInput` 收参，宽索引类型进不去那个形状。 */
export interface TrackInput {
  title: string;
  hash: string;
  albumId: string;
  songId: string;
}

export interface FavoriteResult {
  ok: boolean;
  /** 要报给用户的一句话；成功落地时为空串。`ok` 与非空 `error` 可以同时成立 —— 那是
   *  「本来就在收藏夹里」这种成功的多余动作，要说清但不能报成失败。 */
  error: string;
  /** 本次之后该行算不算已收藏。装配层拿它决定成功那句怎么说，心形本身由重投影的那一帧决定。 */
  favorite: boolean;
}

/**
 * 一个会话内共享的收藏索引。它是**账号级**事实，不随生成换单作废：换一批候选只需重读 `files`，
 * 不必再问一遍酷狗。`status` / `complete` 是行内 `actionsAvailable` 的唯一依据（见 `favoriteShown`）。
 */
export interface FavoriteIndex {
  status: 'idle' | 'ready' | 'failed';
  /** 取不到歌单号或读表失败时的人话，只在 `status==='failed'` 时有值。 */
  error: string;
  listId: string;
  /** `listId` 是属于哪个账号解出来的。换号即作废重解（见 `resolveListId`），空串 = 还没解过。 */
  listOwner: string;
  /** 键 → 云歌单文件号。空串是「在收藏夹里但没有文件号」，即酷狗对重复添加回 206/fileid=0 的形状。 */
  files: Record<string, string>;
  /** 读到底了没有。没读到底时只敢肯定「命中=已收藏」，不敢肯定「未命中=未收藏」。 */
  complete: boolean;
  /** 单飞：并发调用共用同一次读表，别把一次打开页面变成 N 次整表扫描。 */
  loading: Promise<void> | null;
  /** 一次只放行一笔写：连点两颗心会让 add / remove 交叉，回包就不对应任何一颗了。 */
  writing: boolean;
  /**
   * 本地落账的次数（`markFavorite` / `clearFavorite` 各加一）。整表重读靠它判断「这一趟在途时
   * 有没有插进一笔写」：插了就不做收尾裁剪，否则会刚点下的那颗心被自己那份回包抹回去。
   */
  localSeq: number;
}

export function createFavoriteIndex(): FavoriteIndex {
  return {
    status: 'idle',
    error: '',
    listId: '',
    listOwner: '',
    files: {},
    complete: false,
    loading: null,
    writing: false,
    localSeq: 0,
  };
}

/** DTO 里的 id 可能是串也可能被宿主折成数字（publicValue 之前），统一收成十进制串再判型。 */
const asId = (value: JsonValue | undefined): string =>
  typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';

/**
 * 收藏侧所有「要拿去当号用」的字段都过这一道：不合法一律折成空串。
 * `'0'` 必须一起折掉 —— 它在字符串层是真值，留着会被当成一个文件号发给宿主，
 * 而 `cloudlist::id` 对 0 直接判死（cloudlist.rs:20-26「云歌单或文件 ID 无效」），
 * 正好是 206 重复添加回 `fileid=0` 那一形状（playlist_tracks_add.rs:1-3）。
 */
const usableId = (value: JsonValue | undefined): string => {
  const text = asId(value);
  return isUsableSongId(text) ? text : '';
};

/** 一行的索引键：hash 优先（写收藏用的就是它），可用歌曲号另补一条。 */
export function favoriteKeys(item: Candidate): string[] {
  const box = item || ({} as Candidate);
  const out: string[] = [];
  const hash = clampText(box.hash, 64).toLowerCase();
  if (isKugouHash(hash)) out.push(HASH_KEY + hash);
  const mix = clampText(box.songId, 64);
  if (isUsableSongId(mix)) out.push(MIX_KEY + mix);
  return out;
}

/**
 * 这一行到底能不能收藏，回绝的话就是给用户的那句。三条都是宿主侧硬闸，缺一条整笔被拒：
 * - hash 必须恰好 32 位十六进制（playlist_tracks_add.rs:103），否则酷狗不认这首歌；
 * - 歌曲号必须十进制非零 —— 它是必填键，写 `'0'` 会在用户**真实**收藏夹里落一条残行，
 *   比不写更糟，所以补不到号就拒绝而不是发 0（与 `detail.ts` 的「空壳评论页」同一条决定）；
 * - 歌名非空（`cloudlist::text(title, 4096, false)`，cloudlist.rs:27-31：trim 后非空且 ≤4096 **字节**，
 *   且不含 U+0000）。候选层的歌名已经钳到 1024 字符（`kugou.ts` 的 `clampText`），1024 个 4 字节字符
 *   正好 4096，越不到界；但 JS 的 `trim()` 不剥 NUL（U+0000 属 Cc 不属空白），所以那一条要自己挡。
 */
export function canFavorite(item: Candidate): string {
  const box = item || ({} as Candidate);
  if (!isKugouHash(clampText(box.hash, 64))) return '这首歌缺音频指纹，收藏不了。';
  if (!isUsableSongId(clampText(box.songId, 64))) return '这首歌没有可用的歌曲号，收藏不了。';
  const title = clampText(box.title, 1024);
  if (!title) return '这首歌没有歌名，收藏不了。';
  if (title.indexOf('\u0000') >= 0) return '这首歌的歌名里有宿主不收的字符，收藏不了。';
  return '';
}

/** 发给 `addPlaylistTracks` 的那一条，逐字对齐宿主 `parsePlaylistTrackInput` 的必填四键。 */
export function trackInput(item: Candidate): TrackInput {
  const box = item || ({} as Candidate);
  const albumId = clampText(box.albumId, 64);
  return {
    title: clampText(box.title, 1024),
    hash: clampText(box.hash, 64).toLowerCase(),
    // 专辑号非十进制就发 '0'：`albumId` 是必填键，而宿主 `a.number` 对脏串一律 InvalidArgument；
    // 收藏侧 0 只表示「不知道是哪张专辑」，与宿主对 `album_audio_id` 缺省的用法一致。
    albumId: isUsableSongId(albumId) ? albumId : '0',
    songId: clampText(box.songId, 64),
  };
}

/** 在不在收藏夹里 —— 与宿主 `FavoriteSongIndex::contains`（:425-433）同判：索引里没有就是没有。 */
export function favoriteOn(index: FavoriteIndex, item: Candidate): boolean {
  for (const key of favoriteKeys(item)) if (index.files[key] !== undefined) return true;
  return false;
}

/**
 * 撤销需要**云歌单文件号**，这一行拿的是文件号而不是布尔：空串可能是「没收藏」，也可能是
 * 「收藏了但那条记录没有文件号」（206 重复添加的形状），两种都得让调用方自己再判一次，
 * 所以这里不返回布尔。
 */
export function favoriteFileId(index: FavoriteIndex, item: Candidate): string {
  if (!favoriteOn(index, item)) return '';
  for (const key of favoriteKeys(item)) {
    const hit = index.files[key];
    if (hit !== undefined && hit) return hit;
  }
  return '';
}

/**
 * 这一行的收藏状态读到过没有 —— 只看索引，不看行本身够不够收藏。**在途也算读到**：整表扫描
 * 进行中命中的行就该举手，否则几千首的收藏要等读完才一次性出现，而那期间用户点的每一颗都看不见。
 */
export function favoriteRead(index: FavoriteIndex): boolean {
  return index.status === 'ready' || index.loading !== null;
}

/**
 * 这一行的心形能不能点。两条独立的路：
 * - **撤销**：状态读到过、且索引里有可用文件号 —— 加歌那三条硬闸一条都不需要（`files` 键就够）。
 *   缺这一条会出现「实心红心亮着却点不动」：候选补不到歌曲号的行明明在收藏夹里，用户撤不掉。
 * - **加歌**：行本身够收藏，且要么读到底了（没命中=能说「没收藏」）、要么正好命中。
 * 没读到底时不肯定未命中那一侧 —— 那是猜，不是判。
 *
 * 注意这一行的作用面：宿主 `SongRow.qml:457-470` 的 `favoriteAction` **没有 `visible` 绑定**（同排的
 * `mvAction` :439 才有），只有 `enabled: row.actionsAvailable`（:465），再经 `EchoIconButton.qml:85`
 * 落到 `disabledOpacity: 0.6`（:66）。所以 false 的形态是**灰心占位点不动**，不是心形消失。
 */
export function favoriteShown(index: FavoriteIndex, item: Candidate): boolean {
  if (!favoriteRead(index)) return false;
  if (favoriteFileId(index, item)) return true;
  return canFavorite(item) === '' && (index.complete || favoriteOn(index, item));
}

/**
 * 本地落账：写成功后立刻改索引，不等下一轮整表回读（页面心形与后续撤销都读它）。
 * `localSeq` 同时加一，`loadFavorites` 靠它判断这一趟在途时有没有插进本地写。
 */
export function markFavorite(index: FavoriteIndex, item: Candidate, fileId: string): void {
  for (const key of favoriteKeys(item)) index.files[key] = fileId;
  index.localSeq += 1;
}

export function clearFavorite(index: FavoriteIndex, item: Candidate): void {
  for (const key of favoriteKeys(item)) delete index.files[key];
  index.localSeq += 1;
}

/**
 * 当前账号的用户号。宿主把 `currentAccountUserId()` 折成字符串给出（`EchoPluginKugou.cpp:115-120`，
 * `userId` 在 :117），**未登录是 `'0'`** —— `loggedIn` 就是同一条判据（:118 `!= 0`）。
 * 取不到或没登录回空串，调用方据此作罢。
 */
export function accountUserId(ctx: EchoPluginContext): string {
  const account = (ctx.kugou && ctx.kugou.account) || null;
  const id = asId((account && account.userId) || '');
  if (!id || id === '0') return '';
  if (account && account.loggedIn === false) return '';
  return id;
}

/**
 * 从 `userPlaylists` 的行里挑出「我喜欢的音乐」。五级判定照抄宿主 `UserPlaylistModel::likedRow()`
 * （:158-178），顺序不能改：`default_kind==2` 是提供方显式标的默认收藏，优先级高于任何按名字的猜测。
 * 但候选行先要过宿主 `cloudIdAt(row)`（:254-263）那三条同判据 —— `kind==='owned'`、`source_code===1`、
 * `creator_id` 等于当前账号 —— 少一条宿主自己都不认这张表（它拿不到号就报「未找到收藏歌单」）。
 * 不照抄的后果不是「写失败」那么轻：别人的分享歌单里只要有一张叫「我喜欢的音乐」，五级阶梯的按名字
 * 那两级就会先命中它，于是这一笔收藏落进**陌生人的**歌单。`accountUserId` 为空（未登录）时一律不认。
 */
export function likedPlaylistId(rows: JsonValue, accountUserId: string): string {
  const list = Array.isArray(rows) ? rows : [];
  const uid = asId(accountUserId);
  const usable: { id: string; title: string; kind: number }[] = [];
  if (!uid || uid === '0') return '';
  for (const value of list) {
    const row = asRecord(value);
    const id = asId(row.cloud_list_id);
    // 借用歌曲号那道闸：酷狗这三种号（歌曲 / 歌单 / 文件）在宿主侧是同一套语义
    // ——`a.number` 只收 1..19 位十进制、`cloudlist::id` 再排掉 0（cloudlist.rs:20-26），
    // 判型口径与 `kugou.ts:68-71` 借歌手号时同一条理由，另写一个同形函数只会让「哪层判形状」分叉。
    if (!isUsableSongId(id)) continue;
    // 宿主那三条是 `!=` 判死，缺字段即「不为 owned / 不为 1 / 不等当前账号」，这里同口径：不做宽容。
    if (row.kind !== 'owned') continue;
    if (row.source_code !== 1) continue;
    if (asId(row.creator_id) !== uid) continue;
    usable.push({
      id: id,
      title: clampText(row.title, 200),
      kind: typeof row.default_kind === 'number' ? row.default_kind : 0,
    });
  }
  const byKind = (want: number) => {
    for (const entry of usable) if (entry.kind === want) return entry;
    return null;
  };
  const hit =
    byKind(2) ||
    usable.find((entry) => entry.title === LIKED_TITLE) ||
    usable.find((entry) => entry.title.indexOf(LIKED_HINT) >= 0) ||
    byKind(1) ||
    usable.find((entry) => entry.title === DEFAULT_TITLE);
  return hit ? hit.id : '';
}

/** 把一页 `cloudPlaylistTracks` 并进索引，回本页行数、`page.total` 与**这次写到哪些键**（调用方据此算到没到底、收尾该留谁）。 */
export function mergeTrackPage(
  index: FavoriteIndex,
  payload: unknown,
): { filled: number; total: number; keys: string[] } {
  const box = asRecord(payload);
  const rows = itemsOf(box);
  const keys: string[] = [];
  for (const value of rows) {
    const row = asRecord(value);
    const song = asRecord(row.song);
    const fileId = usableId(row.file_id);
    const hash = clampText(song.hash, 64).toLowerCase();
    if (isKugouHash(hash)) {
      index.files[HASH_KEY + hash] = fileId;
      keys.push(HASH_KEY + hash);
    }
    // 收藏行的 `song.id` 就是 mixsongid（playlist_track_all_new.rs:176 `id: s.mixsongid.to_string()`），
    // 与候选层的 `songId` 同一个号，所以能直接对上。
    const mix = usableId(song.id);
    if (mix) {
      index.files[MIX_KEY + mix] = fileId;
      keys.push(MIX_KEY + mix);
    }
  }
  const page = asRecord(box.page);
  return {
    filled: rows.length,
    keys: keys,
    // 酷狗的 total 缺省或脏值时回 -1，交给 `morePages` 走「整页即可能还有」那条回落。
    total: typeof page.total === 'number' && isFinite(page.total) ? Math.floor(page.total) : -1,
  };
}

/** 还要不要下一页 —— 与宿主 `acceptCachedPage`（:593-601）同判：本页空即到底，否则看 total，没有 total 才看整页。 */
function morePages(seen: number, total: number, filled: number): boolean {
  if (filled <= 0) return false;
  if (total >= 0) return seen < total;
  return filled >= TRACK_PAGE_SIZE;
}

/**
 * 找「我喜欢的音乐」的歌单号，回给用户的那句话（空串 = 拿到了）。
 * 歌单号是**绑账号**的：换号后 `listId` 必须作废重解，否则上一任账号的收藏表号还在索引里，
 * 下一笔收藏就写进别人账号的歌单了。宿主那侧同一条防线是 `cloudIdAt` 开头的
 * `m_sessionRevision != m_api.sessionRevision()`（:255-256），我们没有会话修订可读，用账号号自证。
 */
async function resolveListId(ctx: EchoPluginContext, index: FavoriteIndex): Promise<string> {
  const uid = accountUserId(ctx);
  if (!uid) return '酷狗账号没登录，收藏状态问不到。';
  if (index.listId && index.listOwner === uid) return '';
  index.listId = '';
  index.listOwner = '';
  for (let page = 1; page <= PLAYLIST_MAX_PAGES; page += 1) {
    const result = await awaitOperation(
      ctx.kugou.request('userPlaylists', { page: page, pageSize: PLAYLIST_PAGE_SIZE }),
    );
    const rows = itemsOf(result);
    index.listId = likedPlaylistId(rows, uid);
    if (index.listId) {
      index.listOwner = uid;
      return '';
    }
    // 不满一页就是最后一页，没有下一页可问。
    if (rows.length < PLAYLIST_PAGE_SIZE) return NO_LIKED_LIST;
  }
  return NO_LIKED_LIST;
}

/**
 * 读收藏表。单飞：`loading` 在途时后来的调用共用同一次读。
 * 失败一律置 `failed` 而**不抛**：调用方是「让不让点心形」这种判断，读不到收藏
 * 不该把生成/播放主流程带下水。
 * `onPage` 每读进一页回一次（可省），用来把已读到的状态即时投影到行上。
 *
 * **在途不清空**（第二轮审查改的）：旧版一进门就 `files = {}` 并落下 `complete`，于是「命中却没
 * 文件号 → 强制重读」这一趟会让整片心形在几十页往返里全部熄灭 —— 用户刚点完那颗心，看着它和
 * 其余三十颗一起没了。现在改成读期间只并不改、收尾再裁，投影全程单调。
 */
export function loadFavorites(
  ctx: EchoPluginContext,
  index: FavoriteIndex,
  onPage?: () => void,
): Promise<void> {
  if (index.loading) return index.loading;
  const run = (async (): Promise<void> => {
    try {
      const ownerBefore = index.listOwner;
      const problem = await resolveListId(ctx, index);
      if (problem) {
        index.status = 'failed';
        index.error = problem;
        return;
      }
      if (ownerBefore && index.listOwner !== ownerBefore) {
        // 换号了：这批键是**另一个账号**的收藏表读出来的，一格都不能留。
        // 从「没解过」（空串）到解出号不算换号 —— 那一趟本来就还没有表，抹一把本地落账反而会把
        // 「刚写成、还没回表」的那颗心自己灭掉。
        index.files = {};
        index.complete = false;
      }
      const marksBefore = index.localSeq;
      const touched: Record<string, boolean> = {};
      let seen = 0;
      let revision = '';
      let scanComplete = false;
      for (let page = 1; page <= TRACK_MAX_PAGES; page += 1) {
        const result = await awaitOperation(
          ctx.kugou.request('cloudPlaylistTracks', {
            id: index.listId,
            page: page,
            pageSize: TRACK_PAGE_SIZE,
          }),
        );
        const box = asRecord(result);
        const next = asId(box.revision);
        // 读到一半表被人改过（宿主同款判定 FavoriteSongIndex.cpp:580-585）：这份快照不再自洽，
        // 保留已读到的命中结果、认自己没读到底，别拿半截表断言「这首歌没收藏」。
        if (revision && next && next !== revision) break;
        if (!revision) revision = next;
        const merged = mergeTrackPage(index, box);
        for (const key of merged.keys) touched[key] = true;
        seen += merged.filled;
        scanComplete = !morePages(seen, merged.total, merged.filled);
        // 每落一页喊一声：收藏表几千首时（最多 50 页）心形是逐页亮起来的，
        // 而不是等整表读完才一次性出现 —— 用户点第一行的时候往往已经读到它了。
        // `complete` 不在这里落：它是「读到底」这句话，半截表说不出口，也不能把上一趟的结论抹掉。
        if (onPage) onPage();
        if (scanComplete) break;
      }
      // 收尾才换结论：读到底了，本轮回包里没出现的键就是「现在不在收藏夹里」，裁掉；
      // 没读到底不裁（没看到的页里可能就有它）。这一趟在途时若插进过一笔本地写也不裁 ——
      // 那行很可能酷狗那边还没回进表里，裁掉等于把刚说过「已加入收藏」的那颗心自己抹灭。
      if (scanComplete && index.localSeq === marksBefore) {
        for (const key of Object.keys(index.files)) if (!touched[key]) delete index.files[key];
      }
      index.complete = scanComplete;
      index.status = 'ready';
      index.error = '';
    } catch (error) {
      index.status = 'failed';
      index.error = '收藏状态没读到：' + String((error as Error)?.message || error || '未知错误');
    } finally {
      index.loading = null;
    }
  })();
  index.loading = run;
  return run;
}

/** 加歌回包的判读。`outcomes` 缺省即全成功（宿主 :607 用 `toInt(1)` 默认值，同判）。 */
function writeOutcome(payload: unknown): { rejected: boolean; code: number; fileId: string } {
  const outcomes = asRecord(payload).outcomes;
  const list = Array.isArray(outcomes) ? outcomes : [];
  if (!list.length) return { rejected: false, code: 1, fileId: '' };
  const first = asRecord(list[0]);
  const code = typeof first.resource_code === 'number' ? first.resource_code : 1;
  return { rejected: code !== 1, code: code, fileId: usableId(first.file_id) };
}

/**
 * 点一次心形：未收藏就写进去，已收藏就删掉。调用方负责把结果落到行上并 publish。
 * 撤销需要文件号，所以「命中但没文件号」那一行先强制重读一遍再试 —— 宿主在同处也是这么绕的
 * （`toggleFavoriteTrack` :356-361 设 `m_favoriteIntent` 后 `ensureLoaded(true)`）。
 * `canFavorite` 只管加歌那一路：撤销发的是 `files`，候选缺歌曲号也撤得掉（第二轮审查 D-C1）。
 */
export async function toggleFavorite(
  ctx: EchoPluginContext,
  index: FavoriteIndex,
  item: Candidate,
): Promise<FavoriteResult> {
  if (index.writing)
    return {
      ok: false,
      error: '上一次收藏还没落地，等它一下。',
      favorite: favoriteOn(index, item),
    };
  index.writing = true;
  try {
    if (index.status !== 'ready') await loadFavorites(ctx, index);
    if (index.status !== 'ready')
      return {
        ok: false,
        error: index.error || '收藏状态没读到，稍后再试。',
        favorite: favoriteOn(index, item),
      };
    if (!favoriteOn(index, item)) {
      const problem = canFavorite(item);
      if (problem) return { ok: false, error: problem, favorite: false };
      return await addTrack(ctx, index, item);
    }
    const fileId = favoriteFileId(index, item);
    if (fileId) return await removeTrack(ctx, index, item, fileId);
    await loadFavorites(ctx, index);
    // 重读**失败**不能顺着落到下面那句「已经不在收藏夹里了」：`loadFavorites` 是吞异常的，
    // 那一枪网络断了 / 掉登录了，账本仍是空的，`favoriteOn` 也假 —— 报喜等于把「取消收藏」
    // 翻成「重新收藏」，下一次点就真的又加回去，两颗心来回跳（第二轮审查 A-I1）。
    if (index.status !== 'ready')
      return {
        ok: false,
        error: index.error || '收藏状态没读到，稍后再试。',
        favorite: true,
      };
    const fresh = favoriteFileId(index, item);
    if (!fresh) {
      // 重读之后干脆不在了：那是「已经取消过了」，不是「取消不了」。
      if (!favoriteOn(index, item))
        return { ok: true, error: '这首歌已经不在收藏夹里了。', favorite: false };
      return {
        ok: false,
        error: '这首歌在收藏里没有文件号，取消不了，在宿主里刷新一次歌单再试。',
        favorite: true,
      };
    }
    return await removeTrack(ctx, index, item, fresh);
  } finally {
    index.writing = false;
  }
}

async function addTrack(
  ctx: EchoPluginContext,
  index: FavoriteIndex,
  item: Candidate,
): Promise<FavoriteResult> {
  const result = await awaitOperation(
    ctx.kugou.request('addPlaylistTracks', { id: index.listId, tracks: [trackInput(item)] }),
  );
  const verdict = writeOutcome(result);
  // 206 = 酷狗对重复添加的答复（playlist_tracks_add.rs:1-3 头注：顶层成功里可以夹 code=206/fileid=0）。
  // 它不是失败，是本就在收藏夹里 —— 说清并把心形抬成已收藏（文件号留空，撤销时自会重读）。
  if (verdict.code === 206) {
    markFavorite(index, item, '');
    return { ok: true, error: '这首歌已经在收藏夹里了。', favorite: true };
  }
  if (verdict.rejected)
    return {
      ok: false,
      error: '收藏失败（歌曲错误码 ' + verdict.code + '）。',
      favorite: false,
    };
  markFavorite(index, item, verdict.fileId);
  return { ok: true, error: '', favorite: true };
}

/** 撤销没有逐项错误码可看（宿主 :607 对 `m_removing` 直接放行），请求落地就算成。 */
async function removeTrack(
  ctx: EchoPluginContext,
  index: FavoriteIndex,
  item: Candidate,
  fileId: string,
): Promise<FavoriteResult> {
  await awaitOperation(
    ctx.kugou.request('removePlaylistTracks', { id: index.listId, files: [fileId] }),
  );
  clearFavorite(index, item);
  return { ok: true, error: '', favorite: false };
}
