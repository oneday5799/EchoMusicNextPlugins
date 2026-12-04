// 存储层：node:sqlite 的薄封装 + 事务边界 + 写入计数。
// 选 node:sqlite（Node 核心内置）而非 better-sqlite3：arm64 上零原生编译、镜像无需联网装包，
// 且同步 API 的单事件循环语义恰好等价于 Durable Object 的"单实例串行强一致"。
// 因此本服务**只能单进程运行**：多副本会同时破坏名额账本与租约 NOT EXISTS 两道不变式。
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA_SQL = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

// node:sqlite 的 prepare() 对多语句串只编译第一条且**不报错**；
// 而对 SELECT 误调 run() 会静默返回 changes=1。两条坑都必须显式避开：
// 分流依据用 stmt.columns() 是否非空（实测唯一可靠的 reader 判据，无 reader 属性）。
function isReader(stmt) {
  return stmt.columns().length > 0;
}

export function openStore(options = {}) {
  const { file = ':memory:', pragmas = {} } = options;
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  // SBC 会断电：保持 FULL（node:sqlite 默认值）。只有真机写放大实测超标时才降级。
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA busy_timeout = 5000');
  for (const [key, value] of Object.entries(pragmas)) {
    // PRAGMA 不能用参数绑定，故只接受标识符与简单字面量形状，杜绝配置串拼进 SQL。
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new TypeError(`非法 PRAGMA 名: ${key}`);
    if (!/^-?[A-Za-z0-9_]+$/.test(String(value))) {
      throw new TypeError(`非法 PRAGMA 值: ${key}=${value}`);
    }
    db.exec(`PRAGMA ${key} = ${value}`);
  }
  db.exec(SCHEMA_SQL);

  let writes = 0;
  let txDepth = 0;
  let closed = false;

  const store = {
    file,
    db,

    /** 只读查询。 */
    all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },

    one(sql, params = []) {
      const rows = store.all(sql, params);
      return rows.length > 0 ? rows[0] : null;
    },

    /** 写语句；返回 SQLite 的 changes。写行数以写入计数器累计，供契约测试断言"无变化不写"。 */
    run(sql, params = []) {
      const stmt = db.prepare(sql);
      if (isReader(stmt)) return { rows: stmt.all(...params), changes: 0 };
      const result = stmt.run(...params);
      writes += Number(result.changes) || 0;
      return { rows: [], changes: Number(result.changes) || 0 };
    },

    /** 多语句 DDL 或无需返回值的原语。不计入 writes。 */
    exec(sql) {
      db.exec(sql);
    },

    /**
      一个请求一个事务：既恢复"请求内不可分割"的 DO 直觉，又把每请求 fsync
      从每条语句一次降到一次。回调必须是**纯同步**的——node:sqlite 的写即时生效，
      跨 await 持有事务会让并发请求插在中间。
    */
    tx(fn) {
      if (txDepth > 0) return fn();
      db.exec('BEGIN IMMEDIATE');
      txDepth += 1;
      try {
        const result = fn();
        // 异步回调会在第一个 await 处就把控制权交回事件循环，而 COMMIT 紧随其后——
        // 后续写入就落在事务外了。这里宁可当场报错，也不留这种静默失效。
        if (result && typeof result.then === 'function') {
          throw new TypeError('tx() 回调必须是同步函数（返回了 Promise）');
        }
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 回滚本身失败时（连接已废）不再掩盖原始错误
        }
        throw error;
      } finally {
        txDepth -= 1;
      }
    },

    writes: () => writes,
    resetWrites: () => {
      writes = 0;
    },

    /** WAL 收敛，防止 -wal 文件在 SD 卡上无界增长。 */
    checkpoint: () => db.exec('PRAGMA wal_checkpoint(TRUNCATE)'),

    /** 在线备份（不阻塞后续写入），返回 Promise。 */
    backupTo: (dest) => sqliteBackup(db, dest),

    /** 关闭连接。重复调用（信号叠加、测试收尾）不报错——否则优雅退出会被二次触发打断。 */
    close: () => {
      if (closed) return;
      closed = true;
      db.close();
    },
  };

  return store;
}
