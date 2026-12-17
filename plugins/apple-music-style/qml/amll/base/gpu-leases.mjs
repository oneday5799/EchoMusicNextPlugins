/**
 * GPU 墨源租约的窗口规划（纯数据，Node 可单测）。
 *
 * 宿主的 canvas 墨池按（窗口, 插件域）共享：至多 8 页 × 1024² 纹素，租约
 * 存续期间其墨被钉住、不参与回收，超出即租约级错误。渲染器因此不借全曲
 *（长曲/高分屏必超预算），而是围绕「在屏且可交 GPU 的行」维护一个滑动
 * 窗口：容量够就整曲全借（此后换行零切换），否则向前多备 aheadMax 行、
 * 向后保留 behind 行——窗口耗尽才触发一次「整体交还原生 → 补借 → 重新
 * 接管」（让位期，见 AmlGpuRenderer 文件头）。
 */

/** 宿主墨池容量（GlyphRun.h：MaxPages 8 × PageSize 1024）。 */
export const POOL_TEXELS = 8 * 1024 * 1024;

/**
 * 窗口预算占墨池的比例。其余留给页内矩形打包的碎片与「旧租约延后释放 +
 * 新租约已就绪」的瞬时并存（AmlGpuRenderer.releaseDelayTicks）。
 */
export const BUDGET_FRACTION = 0.42;

/** 窗口在可见行之后（播放方向）最多多备的行数。 */
export const MAX_AHEAD = 16;

/** 窗口在可见行之前保留的行数（回滚/向上滚动时不必立即让位）。 */
export const BEHIND = 4;

// 四级 mip（DPR、/2、/4、/8）的面积和 × 页内矩形打包余量
const LEVEL_FACTOR = 1 + 1 / 4 + 1 / 16 + 1 / 64;
const PACK_FACTOR = 1.25;

/**
 * 一行墨占用的纹素估算值（墨池页内按矩形放置，每片带 1px 采样边框）。
 * 入参非有限/非正一律按 0（宽高）或 1（dpr）处理。
 *
 * @param {number} width 行宽（逻辑 px，即换行宽度上限）
 * @param {number} height 行高（逻辑 px）
 * @param {number} dpr 设备像素比
 * @returns {number} 纹素数（≥ 0）
 */
export function inkEstimate(width, height, dpr) {
  const w = Number(width) > 0 ? Number(width) : 0;
  const h = Number(height) > 0 ? Number(height) : 0;
  const ratio = Number(dpr) > 0 ? Number(dpr) : 1;
  return w * h * ratio * ratio * LEVEL_FACTOR * PACK_FACTOR;
}

/**
 * 规划租约窗口 [lo, hi)。
 *
 * - 整曲装得下（count ≤ capacity）→ 全借；
 * - 可见行自身已占满容量 → 窗口只覆盖可见行；
 * - 否则在可见范围两侧按 BEHIND / MAX_AHEAD 铺开，一侧用不完的额度顺延
 *   给另一侧（曲首多备后方、曲尾多留前方）。
 *
 * @param {number} count 行数
 * @param {number} first 可见范围首行下标（含），无可见行为 -1
 * @param {number} last 可见范围末行下标（含）
 * @param {number} capacity 容量（能容纳的行数，≥ 1）
 * @returns {{lo: number, hi: number, full: boolean}|null} 行数非正或可见
 *   范围非法时返回 null（调用方维持现状）
 */
export function planWindow(count, first, last, capacity) {
  const total = Math.floor(count);
  if (!(total > 0)) return null;
  const cap = Math.max(1, Math.floor(capacity));
  if (total <= cap) return { lo: 0, hi: total, full: true };
  if (!(
    Number.isInteger(first) &&
    Number.isInteger(last) &&
    first >= 0 &&
    last >= first &&
    last < total
  ))
    return null;
  const span = last - first + 1;
  if (span >= cap) return { lo: first, hi: last + 1, full: false };
  const extra = cap - span;
  const aheadRoom = total - 1 - last;
  // 一侧到头的剩余额度顺延给另一侧
  const behindWant = Math.min(first, BEHIND + Math.max(0, MAX_AHEAD - aheadRoom));
  const aheadWant = Math.min(MAX_AHEAD + (BEHIND - Math.min(BEHIND, first)), aheadRoom);
  let behind = Math.min(behindWant, Math.floor(extra / 2));
  const ahead = Math.min(aheadWant, extra - behind);
  behind = Math.min(behindWant, extra - ahead);
  return {
    lo: Math.max(0, first - behind),
    hi: Math.min(total, last + 1 + ahead),
    full: false,
  };
}

/**
 * 借入顺序：离可见范围越近越先（可见行当帧就要），等距时先前方（播放
 * 方向）后后方。不修改入参。
 *
 * @param {number[]} indices 待借行下标
 * @param {number} first 可见范围首行下标
 * @param {number} last 可见范围末行下标
 * @returns {number[]} 排序后的下标
 */
export function importOrder(indices, first, last) {
  const distance = (index) => (index < first ? (first - index) * 2 + 1 : (index - last) * 2);
  return indices.slice().sort((a, b) => distance(a) - distance(b) || a - b);
}
