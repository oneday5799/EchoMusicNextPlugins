import { type EchoPluginContext } from 'echo:plugin-sdk';
import { lookupSongIds, PRIVILEGE_CHUNK } from './kugou.ts';
import {
  findStoredQueue,
  hashesNeedingIds,
  planQueueRepair,
  readQueueRows,
  retainQueue,
} from './queue.ts';

/**
 * 一次装载期修复的结论。`skipped` 是「为什么什么都没写」，空串代表真的重投过；
 * 它同时是排障时唯一能看见的东西（这一层不该弹 toast，见下），所以每个分支都得有自己的值。
 */
export interface QueueRepairReport {
  /** 宿主读回来的行数；认不出队列时是 0。 */
  checked: number;
  /** 这次真正补上歌曲号的行数。 */
  fixed: number;
  /** 问了也没问出号、原样保留的行数。 */
  unresolved: number;
  /** absent / empty / active / clean / unresolved / changed / read-failed / blocked: …；空串 = 已重投。 */
  skipped: string;
  /** 宿主拒了这次重投时的原话；写成功或没写时为空。 */
  error: string;
}

const report = (part: {
  checked?: number;
  fixed?: number;
  unresolved?: number;
  skipped?: string;
  error?: string;
}): QueueRepairReport => ({
  checked: part.checked || 0,
  fixed: part.fixed || 0,
  unresolved: part.unresolved || 0,
  skipped: part.skipped || '',
  error: part.error || '',
});

/**
 * 把升级前那批「没有歌曲号」的旧队列载荷换成带号的（R57）。
 *
 * 为什么需要：歌曲号只在**生成那一刻**补（`kugou.ts` 的语种轮与补号轮），用户留着上周那张单子
 * 升级到新版本，队列里那些行仍然是宿主 `unmatched:<hash>` 的死局形状（根因见 `queue.ts`），
 * 不重生成就永远点不响。这一层不新建队列、不改内容，只把宿主已有行原样重投一遍并补上号。
 *
 * 代价从小到大排好，闸门按这个顺序落：认队列（本地同步）→ 读回（本地同步）→ 问号（一次网络）→
 * 重投（一次写）。所以「不该修的三种情形」必须连网络都发不出去。**尤其活动队列那一条**：
 * `replace(..., -1)` 走宿主 retain，而 retain 在这个 model 正是活动队列时会先 `model->clear()`
 * （`PlaybackQueueCatalog.cpp:434-447`）—— 等于把用户正在听的那一首连传输一起停掉，
 * 那不是「重写几行」的代价，所以宁可放过一列不修。
 *
 * 静默：全程不 toast、不写 `ui.state`。装载那一刻页面可能还没打开，用户没要求任何反馈；
 * 真出问题由 `console.warn` 与返回值留下线索，看门狗（`player.ts`）负责唯一该出声的那种情形。
 */
export async function repairStoredQueue(ctx: EchoPluginContext): Promise<QueueRepairReport> {
  const queue = findStoredQueue(ctx);
  if (!queue.exists) return report({ skipped: 'absent' });
  const rows = readQueueRows(ctx, queue.key);
  // 读回半途抛错（`null`）时手里那份是**残缺**队列，而修复是整单重写 —— 照原样投回去就等于把没读
  // 回来的行删掉。这一支连问号都不该发：问号要花一次网络，而无论问出什么都还没有一份可信的整单可写。
  if (!rows) return report({ skipped: 'read-failed' });
  if (!rows.length) return report({ skipped: 'empty' });
  if (queue.active) return report({ checked: rows.length, skipped: 'active' });
  const hashes = hashesNeedingIds(rows);
  if (!hashes.length) return report({ checked: rows.length, skipped: 'clean' });
  const ids = await lookupSongIds(ctx, hashes, PRIVILEGE_CHUNK);
  const plan = planQueueRepair(rows, ids);
  // 有一行重投不出去就放弃整单：偷偷删掉它等于替用户改了队列内容，而宿主对非法载荷本来就是整批拒收。
  if (plan.blocked) return report({ checked: rows.length, skipped: 'blocked: ' + plan.blocked });
  // 一行都没补上就不重投 —— 整单重写必须有净收益，否则只是白动一次用户的队列。
  if (!plan.fixed)
    return report({ checked: rows.length, unresolved: plan.unresolved, skipped: 'unresolved' });
  // 写前复查代次：上面那次 `await` 是一次真实的网络往返，其间用户完全可能已经点了新的一单
  // （`enqueue` 走的 replace 会整条换掉 temp 队列）。宿主对 `replace` 没有代次闸
  // （`EchoPluginPlaylist.cpp:169-175` 直接把 key/title/tracks 交给宿主，只认 id），不复查就会拿旧名单
  // 盖掉刚点的新单——那是「修个号把用户的播放改了」，比不修严重得多。
  // `revision` 是宿主自己维护的代次串（snapshot 的 :33），别的写口（play/mutate）都拿它当闸（:196）。
  const now = findStoredQueue(ctx);
  if (!now.exists || now.revision !== queue.revision || now.active)
    return report({ checked: rows.length, unresolved: plan.unresolved, skipped: 'changed' });
  const write = await retainQueue(ctx, queue.title, plan.tracks);
  // 被宿主拒了就是「一行都没改」：`fixed` 与 `unresolved` 说的是落到队列里的结果，
  // 报一个没发生的数字会让排障的人以为旧载荷已经换掉了。原话进 `error`。
  if (!write.ok) return report({ checked: rows.length, error: write.error });
  return report({ checked: rows.length, fixed: plan.fixed, unresolved: plan.unresolved });
}
