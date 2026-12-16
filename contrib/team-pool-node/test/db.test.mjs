// 存储层冒烟测试：只验 db.mjs 自身的语义，不碰码池业务（业务在 contract.mjs）。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../db.mjs';

function tempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-pool-node-'));
  return path.join(dir, name);
}

test('db：DDL 幂等，重复打开保留数据并确认 WAL', () => {
  const file = tempFile('pool.sqlite');
  const first = openStore({ file });
  assert.equal(first.one('PRAGMA journal_mode').journal_mode, 'wal');
  first.run('INSERT INTO periods (period_id, first_seen_at, last_seen_at) VALUES (?,?,?)', [
    'p1',
    1,
    1,
  ]);
  first.close();

  const second = openStore({ file });
  assert.equal(second.one('SELECT period_id FROM periods').period_id, 'p1');
  second.close();
});

test('db：事务提交与回滚，嵌套调用不重复 BEGIN', () => {
  const store = openStore();
  store.tx(() => {
    store.run('INSERT INTO periods (period_id, first_seen_at, last_seen_at) VALUES (?,?,?)', [
      'a',
      1,
      1,
    ]);
    store.tx(() => {
      store.run('INSERT INTO periods (period_id, first_seen_at, last_seen_at) VALUES (?,?,?)', [
        'b',
        1,
        1,
      ]);
    });
  });
  assert.equal(store.all('SELECT period_id FROM periods').length, 2);

  assert.throws(() =>
    store.tx(() => {
      store.run('INSERT INTO periods (period_id, first_seen_at, last_seen_at) VALUES (?,?,?)', [
        'c',
        1,
        1,
      ]);
      throw new Error('boom');
    }),
  );
  assert.equal(store.all('SELECT period_id FROM periods').length, 2, '回滚后不得留行');
  store.close();
});

test('db：写入计数只统计写语句，SELECT 不误计', () => {
  const store = openStore();
  store.resetWrites();
  store.all('SELECT COUNT(*) c FROM teams');
  store.run('SELECT COUNT(*) c FROM teams');
  assert.equal(store.writes(), 0, '读操作不得计入写入');

  store.run(
    'INSERT INTO teams (period_id, code, snapshot_at, created_at, updated_at) VALUES (?,?,?,?,?)',
    ['p1', 'T1', 1, 1, 1],
  );
  assert.equal(store.writes(), 1);
  store.run('UPDATE teams SET member_count = 3 WHERE period_id = ? AND code = ?', ['p1', 'NOPE']);
  assert.equal(store.writes(), 1, '命中 0 行的更新不增加计数');
  store.close();
});

test('db：period_id 复合主键带来天然期次隔离', () => {
  const store = openStore();
  const insert =
    'INSERT INTO teams (period_id, code, snapshot_at, created_at, updated_at) VALUES (?,?,?,?,?)';
  store.run(insert, ['p1', 'T1', 1, 1, 1]);
  store.run(insert, ['p2', 'T1', 1, 1, 1]);
  // 第二参数必须是校验器而不是消息字符串：写成字符串时 assert.throws 对任何错误都放行
  assert.throws(() => store.run(insert, ['p1', 'T1', 1, 1, 1]), /UNIQUE constraint/);
  assert.equal(store.all('SELECT code FROM teams WHERE period_id = ?', ['p1']).length, 1);
  store.close();
});

test('db：在线备份产出可直接打开的副本', async () => {
  const store = openStore();
  store.run('INSERT INTO periods (period_id, first_seen_at, last_seen_at) VALUES (?,?,?)', [
    'p9',
    7,
    7,
  ]);
  const dest = tempFile('backup.sqlite');
  await store.backupTo(dest);
  store.close();

  const copy = openStore({ file: dest });
  assert.equal(copy.one('SELECT period_id FROM periods').period_id, 'p9');
  assert.equal(copy.one('PRAGMA journal_mode').journal_mode, 'wal');
  copy.close();
});

test('db：PRAGMA 覆盖串必须是合法标识符形状', () => {
  assert.throws(
    () => openStore({ pragmas: { 'journal_mode; DROP TABLE users': 'wal' } }),
    TypeError,
  );
  assert.throws(() => openStore({ pragmas: { synchronous: 'FULL; SELECT 1' } }), TypeError);
  const store = openStore({ pragmas: { busy_timeout: 1234 } });
  store.close();
});
