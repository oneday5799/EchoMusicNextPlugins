// 配置装配测试：默认值必须与部署约定一致（6787、IDENTITY_CHECK=on、只信任 loopback）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../config.mjs';

test('config：默认值符合部署约定', () => {
  const config = loadConfig({});
  assert.equal(config.listen.port, 6787);
  assert.equal(config.listen.host, '0.0.0.0');
  assert.equal(config.identityCheck, 'on');
  assert.equal(config.minClientVersion, '1.2.0');
  assert.equal(config.adminToken, '');
  assert.equal(config.limits.ipPerMinute, 60);
  assert.equal(config.limits.maxActivePeriods, 64);
  assert.deepEqual(
    config.trustedProxyCidrs.map((entry) => entry.text),
    ['127.0.0.0/8', '::1/128'],
  );
});

test('config：环境变量覆盖与 off 开关', () => {
  const config = loadConfig({
    POOL_PORT: '7000',
    IDENTITY_CHECK: 'off',
    MIN_CLIENT_VERSION: '1.3.0',
    ADMIN_TOKEN: 'sekret',
    IP_LIMIT_PER_MINUTE: '10',
    MAX_ACTIVE_PERIODS: '3',
    TRUSTED_PROXY_CIDRS: '10.0.0.0/8, 172.17.0.1',
  });
  assert.equal(config.listen.port, 7000);
  assert.equal(config.identityCheck, 'off');
  assert.equal(config.minClientVersion, '1.3.0');
  assert.equal(config.adminToken, 'sekret');
  assert.equal(config.limits.ipPerMinute, 10);
  assert.equal(config.limits.maxActivePeriods, 3);
  assert.equal(config.trustedProxyCidrs.length, 2);
});

test('config：非法取值直接拒绝启动，而不是带病运行', () => {
  assert.throws(() => loadConfig({ POOL_PORT: '0' }), TypeError);
  assert.throws(() => loadConfig({ POOL_PORT: '70000' }), TypeError);
  assert.throws(() => loadConfig({ POOL_PORT: 'http://x' }), TypeError);
  assert.throws(() => loadConfig({ IP_LIMIT_PER_MINUTE: '0' }), TypeError);
  assert.throws(() => loadConfig({ TRUSTED_PROXY_CIDRS: '10.0.0.0/99' }), TypeError);
  assert.throws(() => loadConfig({ TRUSTED_PROXY_CIDRS: 'not-an-ip' }), TypeError);
});

test('config：IDENTITY_CHECK 与 CF 同语义，只有 off 才关闭（写错不该崩溃循环）', () => {
  for (const value of ['on', '', 'true', 'false', '0', 'yes', '  OFF  ']) {
    assert.equal(
      loadConfig({ IDENTITY_CHECK: value }).identityCheck,
      value.trim().toLowerCase() === 'off' ? 'off' : 'on',
      value,
    );
  }
});
