// 码池访问护栏：CF 版把这两道防线寄托在 Cloudflare 边缘（worker.js:1324 明确记为"残留风险"），
// 自托管版必须在应用层补回来。
//   1) IP 令牌桶：取代 WAF 的 60 次/分钟/IP；
//   2) 期次配额：单库下不再有"换 period_id 即新建 DO"的放大，但仍要限制已知期次总量，
//      否则任意合法格式的串仍会各留一行 periods 记录。
import { createRateLimiter } from './ratelimit.mjs';
import { fail, failOf } from './utils.mjs';

export function createAccessGuard({ store, ipLimitPerMinute = 60, maxActivePeriods = 64 } = {}) {
  const ipLimiter = createRateLimiter({
    burst: ipLimitPerMinute,
    refillPerSec: ipLimitPerMinute / 60,
  });

  return {
    checkIp({ ip, now = Date.now() }) {
      if (!ip || ip === 'unknown') return { ok: true };
      return ipLimiter.allow(`ip|${ip}`, now) ? { ok: true } : failOf('rateLimited');
    },

    checkPeriod({ periodId }) {
      if (!store || !(maxActivePeriods > 0)) return { ok: true };
      const known = store.one('SELECT 1 AS x FROM periods WHERE period_id = ? LIMIT 1', [periodId]);
      if (known) return { ok: true };
      const row = store.one('SELECT COUNT(*) AS c FROM periods');
      if (Number(row?.c ?? 0) >= maxActivePeriods) {
        return fail('period_quota', '活跃期次数已达上限，请稍后重试', 503);
      }
      return { ok: true };
    },
  };
}
