// 配置装配：环境变量 → 单一配置对象。命名沿用 CF 版 wrangler.toml 的 [vars]，
// 迁移时只需要把变量搬到容器 env，不需要重新理解语义。
import path from 'node:path';
import { DEFAULT_MIN_CLIENT_VERSION } from './constants.mjs';
import { parseCidrs } from './ip.mjs';

function intOf(raw, fallback, key) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new TypeError(`${key} 需为整数，实际为 ${raw}`);
  return value;
}

// 与 CF 版同语义（worker.js:101-104）：只有明确的 off 才关闭，其它任何写法都视为 on。
// 这里刻意不抛错——一个手抖的 `IDENTITY_CHECK=false` 会让容器崩溃循环，
// 而 CF 侧同样的值只是"照常开启"。
function onOffOf(raw) {
  return String(raw ?? 'on')
    .trim()
    .toLowerCase() === 'off'
    ? 'off'
    : 'on';
}

export function loadConfig(env = process.env) {
  const port = intOf(env.POOL_PORT ?? env.PORT, 6787, 'POOL_PORT');
  if (port < 1 || port > 65535) throw new TypeError(`POOL_PORT 超出范围: ${port}`);
  const ipPerMinute = intOf(env.IP_LIMIT_PER_MINUTE, 60, 'IP_LIMIT_PER_MINUTE');
  if (ipPerMinute < 1) throw new TypeError('IP_LIMIT_PER_MINUTE 需 ≥ 1');
  const maxActivePeriods = intOf(env.MAX_ACTIVE_PERIODS, 64, 'MAX_ACTIVE_PERIODS');
  const shutdownGraceMs = intOf(env.SHUTDOWN_GRACE_MS, 10_000, 'SHUTDOWN_GRACE_MS');

  return {
    listen: {
      host: env.POOL_LISTEN_HOST || '0.0.0.0',
      port,
    },
    dataDir: env.POOL_DATA_DIR || path.resolve(process.cwd(), 'data'),
    identityCheck: onOffOf(env.IDENTITY_CHECK),
    minClientVersion: env.MIN_CLIENT_VERSION || DEFAULT_MIN_CLIENT_VERSION,
    adminToken: env.ADMIN_TOKEN || '',
    // 可信代理网段：只有对端落在这里才采信 cf-connecting-ip。
    // 默认只信任 loopback——宿主 cloudflared 就在本机。
    trustedProxyCidrs: parseCidrs(env.TRUSTED_PROXY_CIDRS || '127.0.0.0/8,::1/128'),
    limits: {
      ipPerMinute,
      maxActivePeriods, // ≤0 表示不限制（仅调试用）
    },
    logLevel: (env.LOG_LEVEL || 'info').toLowerCase(),
    shutdownGraceMs,
    serviceName: env.POOL_SERVICE_NAME || 'echo-team-pool',
    implTag: env.POOL_IMPL_TAG ?? 'selfhost',
    // 备份：留空则关闭。写在巡检之后，不需要外部 cron 起第二个进程去抢文件锁。
    backupDir: env.POOL_BACKUP_DIR || '',
    backupKeep: intOf(env.BACKUP_KEEP, 7, 'BACKUP_KEEP'),
    backupIntervalMs: intOf(env.BACKUP_INTERVAL_HOURS, 24, 'BACKUP_INTERVAL_HOURS') * 3_600_000,
  };
}
