import type { HostRoute } from 'echo:plugin-sdk';
import type { Candidate } from './picker.ts';
import { isUsableSongId } from './queue.ts';
import { clipPoints } from './text.ts';

/**
 * 本插件认的两种页。宿主的路由名白名单还含 `song-detail` / `mv-detail` 等
 * （`EchoPluginNavigation.cpp:12-17`），但本插件只在「行内点歌手名 / 点专辑名」这两处需要跳转，
 * 白名单外一律 `InvalidArgument` —— 与其把宿主的拒绝原样吐成一句 toast，不如在这里就不发出去。
 * 类型取 SDK 的 `HostRoute` 字面量联合（`packages/sdk/index.d.ts:2841-2864`），别写成 `string`：
 * `navigate` 的入参按它收窄，白名单与「能发出去」就并成同一条判定（见 `isDetailRoute`）。
 */
export const DETAIL_ROUTES: HostRoute[] = ['artist-detail', 'album-detail'];

/** 白名单判定 + 类型窄化一次做完：调用方拿到的是能直接发给 `navigate` 的名字。 */
export function isDetailRoute(name: string): name is HostRoute {
  return DETAIL_ROUTES.indexOf(name as HostRoute) >= 0;
}

/**
 * 评论态落在 `song-detail` 上：白名单里没有 `song-comments` 那个名字（:12-17），而宿主自己
 * 也是用同一条路由 + query 区分两种形态 —— `SongDetailPage.qml:14-15` 与
 * `SongDetailContext.cpp:568-572`：`type` 不是 `music` 就是评论区。填 `music` 会开成信息页。
 */
const COMMENT_ROUTE = 'song-detail';
const COMMENT_TAB = 'song';

/**
 * navigate 的入参闸（`EchoPluginNavigation.cpp:48-73`）：query ≤32 键、每值 QString ≤4096。
 * 本表最多 9 键，长度靠下面的 `clip` 收 —— 候选层的 `cover` 预算是 16384（`kugou.ts`），
 * 不钳就会被宿主整条拒收，表现成「点了没反应」。
 */
const MAX_VALUE = 4096;

/** 与 `queue.ts` 的 `clip` 同一把码点尺（理由见 `text.ts`）：这里的值会原样进宿主路由的 query，
 *  劈开的代理对等于把残缺码位送到宿主页面上去显示。 */
const clip = (value: string | undefined, max: number): string => clipPoints(value, max);

/** 空值不进键：宿主 `hydrate` 对缺键与空串同判（`SongDetailContext.cpp:126-136`），少一键也省载荷。 */
function put(query: Record<string, string>, key: string, value: string): void {
  if (value) query[key] = value;
}

export interface NavigateTarget {
  name: HostRoute;
  resourceId: string;
  /** 缺键与空表在宿主侧同判（`EchoPluginNavigation.cpp:57-73` 只在键存在时逐条校验），
   *  所以只跳页的命令不构造这个键。 */
  query?: Record<string, string>;
}

/**
 * 一行能不能开评论区。判据不是「有没有 hash」而是「有没有可用歌曲号」：
 * 评论页把 `mixSongId` 折成 `toULongLong` 当资源号（`SongDetailContext.cpp:598-602` 发的是
 * `QString::number(m_mix)`），`'0'` 与非数字都变成 0 —— 酷狗按 mixsongid=0 回一页空的评论，
 * 开出来是个空壳页，比不开更误导。`artistSongs` 在拿不到 album_audio_id 时会把 id 回填成 hash
 * （`artist_audios_new.rs:300-304`），那种行就是这里要挡的。
 */
export function canOpenComments(item: Candidate): boolean {
  return Boolean(item) && isUsableSongId(clip(item.songId, 64));
}

/**
 * 歌曲页（评论态）的跳转目标，逐键对照宿主自己那一份（`ShellController.cpp:494-530`）：
 * `resourceId` 是歌曲号（宿主 `:524` 同形），头部字段从 query 预填（`SongDetailContext.cpp:131-136`
 * 读 title/artist/album/cover/artistId/albumId），所以这些值传了就能立刻看到歌名与封面，
 * 不传要等它自己回查。`artistId` 只取第一位、且必须是数字（宿主 `:512-517` 的 `artist_refs` +
 * `toULongLong` 数字闸），意图见 `SongDetailContext.cpp:656` 那句注释
 * 「Author and album IDs come from metadata, never from name guesses」。
 * 调用方必须先用 `canOpenComments` 判过，这里假定 `songId` 可用。
 */
export function songCommentsTarget(item: Candidate): NavigateTarget {
  const mix = clip(item.songId, 64);
  const query: Record<string, string> = { type: COMMENT_TAB };
  put(query, 'hash', clip(item.hash, 64));
  query.mixSongId = mix;
  // 专辑号只要十进制就发（宿主只用它显示与跳专辑页，不参与身份键），歌手号取 refs 第一位。
  const albumId = clip(item.albumId, 64);
  if (isUsableSongId(albumId)) put(query, 'albumId', albumId);
  put(query, 'album', clip(item.album, MAX_VALUE));
  put(query, 'title', clip(item.title, MAX_VALUE));
  put(query, 'artist', clip(item.artist, MAX_VALUE));
  const first = item.artistRefs && item.artistRefs[0];
  const artistId = first ? clip(first.id, 64) : '';
  if (isUsableSongId(artistId)) put(query, 'artistId', artistId);
  put(query, 'cover', clip(item.cover, MAX_VALUE));
  return { name: COMMENT_ROUTE, resourceId: mix, query: query };
}
