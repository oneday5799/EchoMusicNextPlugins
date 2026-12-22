import { awaitOperation, type EchoPluginContext, type QueueTrack } from 'echo:plugin-sdk';
import type { AiPlan } from './ai.ts';
import type { Candidate } from './picker.ts';

/** 宿主要求队列 id 匹配 ^[a-zA-Z0-9_.-]{1,128}$；实际 key 是 plugin/ai-picks/temp。 */
export const QUEUE_ID = 'temp';
const MAX_TITLE = 40;

const clip = (value: string | undefined, max: number): string => {
  const raw = typeof value === 'string' ? value : '';
  return raw.length > max ? raw.slice(0, max) : raw;
};

export function queueTitleFor(plan: AiPlan, fallback: string): string {
  const artists = (plan && plan.artists ? plan.artists : []).slice(0, 2).join(' / ');
  const lang = plan && plan.lang ? ' · ' + clip(plan.lang, 8) : '';
  const head = artists || clip(fallback, 16);
  return clip('AI · ' + head + lang, MAX_TITLE);
}

/**
 * 只输出宿主 EchoPluginPlaylist.cpp 认得、且我们手上真有值的字段：
 * album / albumId / songId 留空不如不写（写了宿主会当字符串校验，多一处能错的地方）。
 */
export function toQueueTrack(candidate?: Candidate | null): QueueTrack {
  const box: Partial<Candidate> = candidate || {};
  const hash = clip(box.hash, 64).toLowerCase();
  const raw = typeof box.durationMs === 'number' ? box.durationMs : 0;
  const duration = isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  return {
    id: 'kugou:' + hash,
    hash: hash,
    title: clip(box.title, 1024),
    artist: clip(box.artist, 1024),
    cover: clip(box.cover, 16384),
    durationMs: duration > 86400000 ? 0 : duration,
  };
}

export async function enqueue(
  ctx: EchoPluginContext,
  tracks: QueueTrack[],
  title: string,
  startIndex: number,
): Promise<{ ok: boolean; error: string }> {
  // 与 entry 侧的拦截文案同句（`play()` 在调用前就用 `!tracks.length` 挡下并 toast），
  // 免得同一件事在本模块里留下第二个版本。
  if (!tracks || !tracks.length) return { ok: false, error: '歌单是空的，先生成一份。' };
  // 越界一律回落到 0 而不是报错：点「播放全部」时列表刚被别的插件改短，
  // 静默从第一首起播比整批 InvalidArgument（表现成「点了没反应」）好懂。
  // 注意这里刻意**不透传 -1**：宿主把 -1 当「只挂队列不起播」
  // （EchoPluginPlaylist.cpp:165-174 的 retain 分支），而本插件每条路径都要立刻播，
  // 所以 -1 归一到 0。将来真做「只入队不播」，要改的是这个守卫，不是指望调用方传 -1。
  const start =
    typeof startIndex === 'number' && startIndex >= 0 && startIndex < tracks.length
      ? startIndex
      : 0;
  try {
    await awaitOperation(ctx.playlist.replace(QUEUE_ID, clip(title, 1024), tracks, start));
  } catch (error) {
    return { ok: false, error: String((error as Error).message || error) };
  }
  return { ok: true, error: '' };
}
