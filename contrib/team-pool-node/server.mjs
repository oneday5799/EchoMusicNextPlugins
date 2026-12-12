// node:http 搬运层：请求 → handle(request) → 响应，加上优雅退出与维护调度。
// 本服务必须单进程运行：Durable Object 的"单实例串行"一致性在这里由
// 单事件循环 + node:sqlite 同步写入等价复现，多副本会同时破坏名额账本与租约 NOT EXISTS。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { MAX_BODY_SIZE } from './constants.mjs';
import { createService } from './service.mjs';
import { createLogger } from './log.mjs';
import { resolveClientIp } from './ip.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 读取请求体并硬封顶。CF 版依赖 content-length 判定，缺失时把 body 当空；
 * 这里改为按流读取计字节，超限即断开——既不静默丢体，也不给无界缓冲。
 */
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_SIZE) return { tooLarge: true };
    chunks.push(chunk);
  }
  return { text: Buffer.concat(chunks).toString('utf8') };
}

export async function startPool(overrides = {}) {
  const {
    env = process.env,
    limits: overrideLimits,
    ipLimitPerMinute,
    maxActivePeriods,
    ...rest
  } = overrides;
  const base = loadConfig(env);
  // limits 是嵌套的：整体浅合并会让调用方传的扁平键（ipLimitPerMinute 等）被静默丢弃，
  // 表现为"限速参数设了没生效"。这里显式合并，两种写法都吃。
  const config = {
    ...base,
    ...rest,
    limits: {
      ...base.limits,
      ...(overrideLimits ?? {}),
      ...(ipLimitPerMinute === undefined ? {} : { ipPerMinute: ipLimitPerMinute }),
      ...(maxActivePeriods === undefined ? {} : { maxActivePeriods }),
    },
  };
  const logger = config.logger ?? createLogger({ level: config.logLevel, sink: config.logSink });
  const dbFile =
    config.dbFile ??
    (config.dataDir === ':memory:' ? ':memory:' : path.join(config.dataDir, 'pool.sqlite'));

  const service = createService({
    file: dbFile,
    identityCheck: config.identityCheck !== 'off',
    minClientVersion: config.minClientVersion,
    adminToken: config.adminToken,
    serviceName: config.serviceName,
    implTag: config.implTag ?? 'selfhost',
    ipLimitPerMinute: config.limits.ipPerMinute,
    maxActivePeriods: config.limits.maxActivePeriods,
    log: logger,
    onTick: () => maybeBackup(),
  });

  const state = { inflight: 0, backups: 0, lastBackupAt: 0, warnedUntrusted: false };

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    state.inflight += 1;
    const peer = req.socket.remoteAddress;
    const { ip, source, trusted } = resolveClientIp({
      peerAddress: peer,
      headers: req.headers,
      trusted: config.trustedProxyCidrs,
    });
    // 带 CF 注入头却不被信任：整站会退化成"按网关 IP 计数"，这是最容易静默踩到的坑，
    // 只 warn 一次，避免变成日志洪水。
    if (!trusted && !state.warnedUntrusted && req.headers['cf-connecting-ip']) {
      state.warnedUntrusted = true;
      logger.warn({
        msg: 'cf-connecting-ip 被忽略：socket 对端不在可信网段',
        peer,
        trusted_proxy_cidrs: config.trustedProxyCidrs.map((entry) => entry.text),
        hint: '走 docker 端口映射时对端是 bridge 网关而非 loopback，请把该网段加入 TRUSTED_PROXY_CIDRS，否则每 IP 限速会把所有访客挤在同一个桶里',
      });
    }
    try {
      const reader = await readBody(req);
      // 体积超限交给入口层按 CF 的门禁顺序判定（版本门在前），传输层不抢先返回 413，
      // 否则老客户端发大 body 会收到误导性的 413 而不是 403 version_*。
      const url = new URL(req.url || '/', 'http://pool.internal');
      const out = service.handle({
        method: req.method || 'GET',
        url: url.href,
        headers: req.headers,
        body: reader.text,
        bodyOverflow: reader.tooLarge === true,
        clientIp: ip,
      });
      res.writeHead(out.status, out.headers);
      // 字符串视为已渲染好的正文（如欢迎页 HTML），只有对象才走 JSON 序列化。
      res.end(
        out.body === null || out.body === undefined
          ? undefined
          : typeof out.body === 'string'
            ? out.body
            : JSON.stringify(out.body),
      );
      if (reader.tooLarge) req.destroy();
      if (url.pathname !== '/') {
        logger.debug({
          msg: 'request',
          method: req.method,
          path: url.pathname,
          status: out.status,
          ip_source: source,
          ms: Date.now() - startedAt,
        });
      }
    } catch (error) {
      logger.error({ msg: 'request failed', path: req.url, err: String(error?.message ?? error) });
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ ok: false, error: 'internal_error', message: '服务内部错误' }));
    } finally {
      state.inflight -= 1;
    }
  });

  server.keepAliveTimeout = 20_000;
  server.headersTimeout = 25_000;
  server.requestTimeout = 30_000;

  let timer = null;
  const scheduleTick = () => {
    const at = Date.now();
    const delay = Math.max(1_000, service.maintenance.nextDue(at) - at);
    timer = setTimeout(() => {
      try {
        const done = service.maintenance.tick();
        if (done.swept || done.pruned || done.daily) logger.info({ msg: 'maintenance', ...done });
        // 巡检里至少每小时一次的分支才收敛 WAL：贴租约节奏（可能 2 分钟一次）会把
        // checkpoint 变成新的 fsync 来源，而放任不管则 -wal 会一路涨到重启。
        if (done.pruned || done.daily) service.store.checkpoint();
        maybeBackup();
      } catch (error) {
        logger.error({ msg: 'maintenance failed', err: String(error?.message ?? error) });
      } finally {
        scheduleTick();
      }
    }, delay);
    timer.unref?.();
  };

  // 备份挂在巡检之后而不是独立 cron：少一个进程与文件锁竞争，也不会漏跑。
  const maybeBackup = () => {
    if (!config.backupDir) return;
    const at = Date.now();
    if (config.backupIntervalMs > 0 && at - state.lastBackupAt < config.backupIntervalMs) return;
    let dest;
    try {
      // node:sqlite 的在线备份不会创建目录；目录不存在时 backupTo 直接 reject，
      // 于是"备份已启用"变成"备份从未成功过"——这里显式建好。
      fs.mkdirSync(config.backupDir, { recursive: true });
      dest = path.join(
        config.backupDir,
        `pool-${new Date(at).toISOString().replace(/[:.]/g, '-')}.sqlite`,
      );
      state.lastBackupAt = at;
    } catch (error) {
      logger.error({ msg: 'backup dir unusable', err: String(error?.message ?? error) });
      return;
    }
    service.store
      .backupTo(dest)
      .then(() => {
        state.backups += 1;
        logger.info({ msg: 'backup written', dest });
        pruneBackups();
      })
      .catch((error) =>
        logger.error({ msg: 'backup failed', err: String(error?.message ?? error) }),
      );
  };

  const pruneBackups = () => {
    const keep = config.backupKeep;
    if (!(keep > 0)) return;
    try {
      const names = fs
        .readdirSync(config.backupDir)
        .filter((name) => name.startsWith('pool-') && name.endsWith('.sqlite'))
        .sort();
      for (const name of names.slice(0, Math.max(0, names.length - keep))) {
        fs.rmSync(path.join(config.backupDir, name), { force: true });
      }
    } catch (error) {
      logger.warn({ msg: 'backup prune failed', err: String(error?.message ?? error) });
    }
  };

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: config.listen.host, port: config.listen.port }, resolve);
  });
  scheduleTick();

  logger.info({
    msg: 'listening',
    host: config.listen.host,
    port: server.address().port,
    identity_check: service.identityCheck ? 'on' : 'off',
    min_client_version: config.minClientVersion,
    admin_endpoints: config.adminToken ? 'enabled' : 'disabled',
    trusted_proxy_cidrs: config.trustedProxyCidrs.map((entry) => entry.text),
    db: dbFile,
  });
  if (!config.adminToken) {
    logger.warn({ msg: 'ADMIN_TOKEN 未配置，运维端点与 /internal/tick 全部关闭' });
  }

  async function close() {
    if (timer) clearTimeout(timer);
    // 先停止接受新连接并掐掉空闲 keep-alive，否则 close() 会一直等不到回调
    server.closeIdleConnections?.();
    const settled = new Promise((resolve) => server.close(resolve));
    const deadline = Date.now() + config.shutdownGraceMs;
    while (state.inflight > 0 && Date.now() < deadline) await sleep(50);
    server.closeAllConnections?.();
    await settled;
    try {
      service.store.checkpoint();
    } catch (error) {
      logger.warn({ msg: 'checkpoint failed', err: String(error?.message ?? error) });
    }
    service.close();
    logger.info({ msg: 'stopped', backups: state.backups });
  }

  return {
    server,
    service,
    config,
    logger,
    close,
    get port() {
      return server.address().port;
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const app = await startPool();
  let closing = false;
  const stop = (signal) => {
    if (closing) return;
    closing = true;
    app.logger.info({ msg: 'signal received', signal });
    app
      .close()
      .then(() => process.exit(0))
      .catch((error) => {
        app.logger.error({ msg: 'shutdown failed', err: String(error?.message ?? error) });
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
