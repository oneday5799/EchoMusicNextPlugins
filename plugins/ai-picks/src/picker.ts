export interface Candidate {
  hash: string;
  title: string;
  artist: string;
  cover: string;
  album: string;
  albumId: string;
  /**
   * 酷狗歌曲号（MixSongID 的十进制串）。搜索行直接带它，`artistSongs` 在拿不到 album_audio_id 时
   * 会把 id 回填成 hash（artist_audios_new.rs:300-304），所以这里的值不保证是数字 ——
   * 进不进队列载荷由 `queue.ts` 的 `isUsableSongId` 判（十进制且非零，宿主拿它做身份键）。
   * 缺它会让宿主把自己解析出来的曲目判成另一首歌，详见 `queue.ts` 的 `toQueueTrack` 头注。
   */
  songId: string;
  /**
   * 酷狗行的 `artists[]`（ArtistRef{id, name}）。宿主发行内歌手链接用的就是同一份东西
   * （`PlaybackTrack.cpp:44-59` 的 `catalogArtistLinks`），所以这里逐条留 `{name, id}` 而不是只留名字串。
   * id 在入站那一层就判过型：非十进制 / 全零 / 非字符串一律抹成空串 —— 目标页自己 `toULongLong`
   * 判零（`ArtistDetailContext.cpp:391-394`），留着只会点出个「歌手标识无效」的坏页；空串的 chip
   * 由宿主 `EchoArtistLinks.navigable`（:39-41）自己禁掉。名字串仍由本数组拼出，两处不许分叉。
   */
  artistRefs: { name: string; id: string }[];
  durationMs: number;
  language: string;
  /** AI 说出的那位歌手，用来核对搜到的歌到底是不是它要的人。 */
  artistHint: string;
  /**
   * 该歌手头像（酷狗 artist search 命中行的 `avatar_url`），只给歌手卡片墙当封面。`toCandidate`
   * 拿不到它 —— 头像属于「搜歌手」那一次往返而不属于歌曲行，所以由 `artistSongs` 命中后盖到槽位里
   * 的每条候选上；点名列与补不上来的行留空串，页面回落 `EchoCover` 占位图。
   */
  artistCover: string;
}

export interface ComposeSettings {
  size: number;
}

/** 宿主要求 hash 为 32 位十六进制，否则整批入队被拒。 */
const HASH = /^[a-fA-F0-9]{32}$/;
/** 切词用的分隔符：歌手名里常见的连接符、斜杠与括号。 */
const SEPARATOR = /[\s·・,，、&/\\|()（）[\]【】'"’\-_]+/;

export function isKugouHash(hash: string): boolean {
  return typeof hash === 'string' && HASH.test(hash);
}

export function normalizeKey(value: string): string {
  if (value === undefined || value === null) return '';
  return String(value)
    .toLowerCase()
    .replace(/[\s·・,，、&/\\|()（）[\]【】'"’\-_]/g, '');
}

/** 分隔符切词：`陈奕迅 Eason` 切成 ['陈奕迅','eason']，用来认中英并列的写法。 */
function tokens(value: string): string[] {
  const out: string[] = [];
  const parts = String(value === undefined || value === null ? '' : value).split(SEPARATOR);
  for (const part of parts) {
    const key = normalizeKey(part);
    if (key) out.push(key);
  }
  return out;
}

/**
 * 名字是否指同一人，按可靠性从高到低：整串同名 → 整串互相包含（短的一侧至少 2 字，
 * 免得「信」被认成「阿信」）→ 有同一个分词（认「陈奕迅 Eason」这类中英并列写法）。
 * 三条都不满足就不算：认错歌手会让整批候选跑偏，宁缺毋滥。
 */
function namesMatch(a: string, b: string): boolean {
  const left = normalizeKey(a);
  const right = normalizeKey(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const shorter = left.length <= right.length ? left : right;
  if (shorter.length >= 2 && (left.indexOf(right) !== -1 || right.indexOf(left) !== -1))
    return true;
  const theirs = tokens(b);
  const mine = tokens(a);
  for (const item of mine) {
    if (theirs.indexOf(item) !== -1) return true;
  }
  return false;
}

export function artistMatches(candidate: Candidate, artist: string): boolean {
  return namesMatch(candidate && candidate.artist, artist);
}

/** 歌手搜索里挑一个：完全同名 > 互相包含或同词 > 无匹配（宁缺毋滥，避免认错人）。 */
export function bestArtistMatch(
  queried: string,
  artists: { id: string; name: string }[],
): string | null {
  const want = normalizeKey(queried);
  if (!want || !Array.isArray(artists)) return null;
  for (const item of artists) {
    if (item && item.id && normalizeKey(item.name) === want) return item.id;
  }
  for (const item of artists) {
    if (item && item.id && namesMatch(queried, item.name)) return item.id;
  }
  return null;
}

/**
 * 点名列的收录门槛：`scoreSongHit` 给「歌名部分对得上」这一档 50 分，够不到就说明歌名没对上，
 * 宁缺毋滥不收这一行。写成一个具名常量，调用处不必再供着一个来历不明的 49。
 */
export const SONG_HIT_MIN = 50;

/** 歌名 + 歌手一起打分，>= 50 才认为这首歌就是用户张口要的那一首（与「最佳匹配」同口径）。 */
export function scoreSongHit(candidate: Candidate, title: string, artist: string): number {
  const strip = (value: string): string =>
    normalizeKey(
      String(value === undefined || value === null ? '' : value)
        .replace(/\([^)]*\)/g, ' ')
        .replace(/（[^）]*）/g, ' '),
    );
  const wantTitle = strip(title);
  const gotTitle = strip(candidate && candidate.title);
  let score = 0;
  if (wantTitle && gotTitle) {
    if (gotTitle === wantTitle) score += 100;
    else if (gotTitle.indexOf(wantTitle) !== -1 || wantTitle.indexOf(gotTitle) !== -1)
      score += SONG_HIT_MIN;
  }
  if (namesMatch(candidate && candidate.artist, artist)) score += 40;
  return score;
}

export function uniqueCandidates(list: Candidate[]): Candidate[] {
  const hashes: Record<string, boolean> = {};
  const names: Record<string, boolean> = {};
  const out: Candidate[] = [];
  for (const item of list || []) {
    if (!item || !isKugouHash(item.hash)) continue;
    const nameKey = normalizeKey(item.title) + '|' + normalizeKey(item.artist);
    if (hashes[item.hash.toLowerCase()] || (nameKey !== '|' && names[nameKey])) continue;
    hashes[item.hash.toLowerCase()] = true;
    if (nameKey !== '|') names[nameKey] = true;
    out.push(item);
  }
  return out;
}

/**
 * 指定语种时只保留匹配条目；一条都不剩就原样放行 —— 空列表比不准的列表更让用户困惑。
 * 没有「关掉过滤」这一档：设置项已删，只要 `lang` 非空就收窄，`lang` 为空时等价于整体放行。
 */
export function filterLanguage(list: Candidate[], lang: string): Candidate[] {
  const want = normalizeKey(lang);
  if (!want) return (list || []).slice();
  const hits = (list || []).filter(
    (item) => normalizeKey(item && item.language).indexOf(want) !== -1,
  );
  return hits.length ? hits : (list || []).slice();
}

export function shuffle(list: Candidate[], random?: () => number): Candidate[] {
  const out = (list || []).slice();
  const next = typeof random === 'function' ? random : Math.random;
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const swap = out[i];
    out[i] = out[j];
    out[j] = swap;
  }
  return out;
}

/**
 * 出片前的最后一步：去重 → 打散 → 截到 size。
 * 语言过滤不在这里做 —— 它要等到 Task 6 补完 privilege 的 language 字段之后、
 * 由调用方用 filterLanguage 显式执行，compose 只负责「同样的候选换个顺序」。
 */
export function composeCandidates(
  list: Candidate[],
  settings: ComposeSettings,
  random?: () => number,
): Candidate[] {
  // 数量的合法域由 Task 2 的 normalizeSettings 保证；这里只兜住「调用方给了个坏值」，
  // 宁可就给 1 首，也不要在这里藏一个和 DEFAULT_SETTINGS 平行的默认值。
  const raw = Number(settings && settings.size);
  const size = Number.isFinite(raw) && raw >= 1 ? Math.round(raw) : 1;
  return shuffle(uniqueCandidates(list), random).slice(0, size);
}
