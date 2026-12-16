// 令牌桶限速。CF 版用的是"DO 实例内存桶"（worker.js:360），本版按 key 建桶：
// uid 桶保持协议语义，IP 桶复用同一实现补上原先寄托给 WAF 的那道防线。
import { RATE_BURST, RATE_REFILL_PER_SEC } from './constants.mjs';
import { refillTokens } from './utils.mjs';

export function createRateLimiter({
  burst = RATE_BURST,
  refillPerSec = RATE_REFILL_PER_SEC,
  idleEvictMs = 600_000,
} = {}) {
  const buckets = new Map();
  const warnAt = new Map();

  return {
    /** 消耗 1 个令牌；返回 true 表示放行。 */
    allow(key, now) {
      const prev = buckets.get(key);
      const tokens = prev ? refillTokens(prev.tokens, prev.last, now, burst, refillPerSec) : burst;
      if (tokens < 1) {
        buckets.set(key, { tokens, last: now });
        return false;
      }
      buckets.set(key, { tokens: tokens - 1, last: now });
      // 内存护栏：先清闲置项，仍超标就按最久未活动逐个淘汰。
      // CF 版是直接 clear()（worker.js:383），但那会把刚建立的桶一起抹掉、等于给洪水让路。
      if (buckets.size > 2000) {
        for (const [k, v] of buckets) if (now - v.last > idleEvictMs) buckets.delete(k);
        if (buckets.size > 4000) {
          const oldest = [...buckets.entries()].sort((a, b) => a[1].last - b[1].last);
          for (const [k] of oldest.slice(0, buckets.size - 2000)) buckets.delete(k);
        }
      }
      return true;
    },

    /** 丢弃某个键的桶；返回是否真的存在过（运维端点用它写审计）。 */
    reset(key) {
      return buckets.delete(key);
    },

    /** 限速审计按作用域（期次）60s 至多一条，防止刷掉环形日志（worker.js:370）。 */
    warnSlot(scopeKey, now) {
      if (now - (warnAt.get(scopeKey) ?? 0) < 60_000) return false;
      warnAt.set(scopeKey, now);
      if (warnAt.size > 4000) warnAt.clear();
      return true;
    },
  };
}
