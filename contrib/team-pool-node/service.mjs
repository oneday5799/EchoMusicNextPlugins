// 组装根：把存储、审计、限速、访问护栏、账本、运维视图、维护调度与入口层接成一个服务。
// server.mjs 只负责 node:http ↔ handle(request) 的搬运，业务面全部从这里取。
import { createAccessGuard } from './access.mjs';
import { createAdmin } from './admin.mjs';
import { createAudit } from './audit.mjs';
import { openStore } from './db.mjs';
import { createLedger } from './ledger.mjs';
import { createMaintenance } from './maintenance.mjs';
import { createRateLimiter } from './ratelimit.mjs';
import { createRouter } from './router.mjs';
import {
  DEFAULT_MIN_CLIENT_VERSION,
  IP_LIMIT_PER_MINUTE,
  MAX_ACTIVE_PERIODS,
} from './constants.mjs';

export function createService(options = {}) {
  const {
    file = ':memory:',
    identityCheck = true,
    minClientVersion = DEFAULT_MIN_CLIENT_VERSION,
    adminToken = '',
    serviceName = 'echo-team-pool',
    implTag = '',
    ipLimitPerMinute = IP_LIMIT_PER_MINUTE,
    maxActivePeriods = MAX_ACTIVE_PERIODS,
    log = null,
    onTick = null,
  } = options;

  const store = openStore({ file });
  const audit = createAudit(store);
  const limiter = createRateLimiter();
  let identity = identityCheck !== false;
  const liveIdentity = () => identity;

  const ledger = createLedger({ store, audit, limiter, identityCheck: liveIdentity, log });
  const admin = createAdmin({ store, audit, ledger, limiter, identityCheck: liveIdentity, log });
  const maintenance = createMaintenance({ store, ledger, log });
  const access = createAccessGuard({ store, ipLimitPerMinute, maxActivePeriods });
  // /internal/tick 触发巡检时也要顺带做一次备份判定，否则 DEPLOY 里写的手动备份是空的。
  const maintenanceView = onTick
    ? {
        tick: () => {
          const done = maintenance.tick();
          try {
            onTick();
          } catch (error) {
            log?.warn?.({ msg: 'onTick hook failed', err: String(error?.message ?? error) });
          }
          return done;
        },
        nextDue: (at) => maintenance.nextDue(at),
      }
    : maintenance;
  const router = createRouter({
    ledger,
    admin,
    store,
    access,
    maintenance: maintenanceView,
    minClientVersion,
    adminToken,
    serviceName,
    implTag,
    log,
  });

  return {
    store,
    ledger,
    admin,
    maintenance,
    limiter,
    audit,
    access,
    handle: router.handle,
    // CF 版靠重新部署生效；本版提供运行时开关，供切流的 rebind 窗口使用（默认 on）。
    setIdentityCheck(value) {
      identity = String(value).toLowerCase() !== 'off';
    },
    get identityCheck() {
      return identity;
    },
    writes: () => store.writes(),
    resetWrites: () => store.resetWrites(),
    close: () => store.close(),
  };
}
