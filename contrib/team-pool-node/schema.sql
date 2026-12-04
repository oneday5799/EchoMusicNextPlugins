-- echo-team-pool 自托管版：单库多期次（每表以 period_id 前置列取代"每期一个 DO 实例"）。
-- 结构与 Cloudflare 版 worker.js:_init() 一一对应，差异见本目录 README「结构差异」。
-- 约定（沿用 CF 版）：全部 DDL 幂等、追加式；**新增表不得破坏既有数据**，
-- 需要重建时改 meta 里的 schema_version 并在 db.mjs 走显式迁移，而不是静默 DROP。
--
-- 表类刻意保持"rowid 表"（不加 WITHOUT ROWID）：CF 版的 TEXT 主键同样落在 rowid 表上，
-- 于是 adminData 里 `ORDER BY last_seen_at DESC LIMIT 500` 这类排序在时间戳并列时
-- 按插入序返回。改成 WITHOUT ROWID 会让并列行的先后与截断集合都变，属无谓分歧。

CREATE TABLE IF NOT EXISTS meta (
  period_id TEXT NOT NULL DEFAULT '',        -- ''=全局键（schema_version / 调度锚点）
  key       TEXT NOT NULL,
  value     TEXT NOT NULL,
  PRIMARY KEY (period_id, key)
);

-- 期次登记表：CF 版由 DO 隐式承担"每期一实例"，自托管版必须有显式行，
-- 否则既无法统计活跃期次、也无法做期次配额（worker.js:1324 承认的 F13 残留风险）。
CREATE TABLE IF NOT EXISTS periods (
  period_id    TEXT PRIMARY KEY,
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  period_id        TEXT NOT NULL,
  uid              TEXT NOT NULL,
  token            TEXT NOT NULL,
  last_joined_code TEXT NOT NULL DEFAULT '',
  created_at       INTEGER NOT NULL,
  last_seen_at     INTEGER NOT NULL,
  PRIMARY KEY (period_id, uid)
);
CREATE INDEX IF NOT EXISTS idx_users_seen   ON users(period_id, last_seen_at);
CREATE INDEX IF NOT EXISTS idx_users_joined ON users(period_id, last_joined_code);

CREATE TABLE IF NOT EXISTS teams (
  period_id    TEXT NOT NULL,
  code         TEXT NOT NULL,
  captain_uid  TEXT NOT NULL DEFAULT '',
  member_count INTEGER NOT NULL DEFAULT 1,
  -- 成员观测名单 [{userid,nick,role,reward}]，仅站长端点可见
  members_json TEXT NOT NULL DEFAULT '[]',
  -- 只落 open|full；stale/cooldown 由 snapshot_at / fail_until 查询时推导
  status       TEXT NOT NULL DEFAULT 'open',
  snapshot_at  INTEGER NOT NULL,
  fail_until   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (period_id, code)
);
CREATE INDEX IF NOT EXISTS idx_teams_open    ON teams(period_id, status, snapshot_at);
CREATE INDEX IF NOT EXISTS idx_teams_captain ON teams(period_id, captain_uid);

CREATE TABLE IF NOT EXISTS leases (
  id          TEXT PRIMARY KEY,            -- uuid，全局唯一，故不必复合主键
  period_id   TEXT NOT NULL,
  uid         TEXT NOT NULL,
  code        TEXT NOT NULL,
  status      TEXT NOT NULL,               -- pending|success|confirmed|failed|expired
  assigned_at INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_leases_uid   ON leases(period_id, uid, status, assigned_at);
CREATE INDEX IF NOT EXISTS idx_leases_code  ON leases(period_id, code, status, expires_at);
-- 清扫按 (status, expires_at) 范围走，避免热路径全表扫描（worker.js:200 同义）
CREATE INDEX IF NOT EXISTS idx_leases_expiry ON leases(status, expires_at);

CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  period_id TEXT NOT NULL,
  ts        INTEGER NOT NULL,
  kind      TEXT NOT NULL,
  uid       TEXT,
  code      TEXT,
  detail    TEXT
);
-- 环形日志按"每期 500 条"裁剪，故需要 (period_id, id) 的降序索引
CREATE INDEX IF NOT EXISTS idx_events_period ON events(period_id, id DESC);

-- 24h 统计的真实来源（环形日志只覆盖几十分钟，不能用于统计）
CREATE TABLE IF NOT EXISTS event_hourly (
  period_id TEXT NOT NULL,
  kind      TEXT NOT NULL,   -- snapshot|assign|result|expire|error|auth|rate|correct|admin_delete
  bucket    TEXT NOT NULL,   -- UTC 小时桶 YYYY-MM-DDTHH
  n         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (period_id, kind, bucket)
);
