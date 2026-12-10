import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register('./helpers/echo-sdk-hooks.mjs', import.meta.url);

const { createLyricEngine, clearLyricCache } = await import('../plugins/webdav-music/src/lyric.ts');

class FakeOperation {
  constructor() {
    this.state = 0;
    this.result = undefined;
    this.errorCode = '';
    this.errorMessage = '';
    this.listeners = [];
    this.cancelRequested = false;
  }

  get completed() {
    const op = this;
    return {
      connect(callback) {
        op.listeners.push(callback);
      },
      disconnect(callback) {
        const index = op.listeners.indexOf(callback);
        if (index >= 0) op.listeners.splice(index, 1);
      },
    };
  }

  settle(state, result, message = '') {
    if (this.state >= 2) return;
    this.state = state;
    this.result = result;
    this.errorMessage = message;
    for (const listener of [...this.listeners]) listener();
    this.listeners.length = 0;
  }

  resolve(result) {
    this.settle(2, result);
  }

  cancel() {
    if (this.state >= 2) return;
    this.cancelRequested = true;
    this.settle(4, undefined, 'Operation canceled');
  }
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createContext({ hangingSidecar = false, hangingKugou = false } = {}) {
  const timers = [];
  const netOperations = [];
  const kugouOperations = [];
  const kv = new Map();
  const ioValue = (value) => {
    const op = new FakeOperation();
    op.resolve(value);
    return op;
  };
  const context = {
    net: {
      request() {
        const op = new FakeOperation();
        netOperations.push(op);
        if (!hangingSidecar) op.resolve({ status: 404, data: new ArrayBuffer(0) });
        return op;
      },
    },
    kugou: {
      request(kind) {
        const op = new FakeOperation();
        kugouOperations.push({ kind, op });
        if (!hangingKugou) op.resolve(null);
        return op;
      },
    },
    io: {
      readValue(key) {
        return ioValue(kv.get(key));
      },
      writeValue(key, value) {
        kv.set(key, value);
        return ioValue(undefined);
      },
      removeValue(key) {
        kv.delete(key);
        return ioValue(undefined);
      },
    },
    setTimer(id, _intervalMs, _repeat, callback) {
      const handle = {
        id,
        callback,
        active: true,
        dispose() {
          handle.active = false;
        },
      };
      timers.push(handle);
      return handle;
    },
  };
  return { context, timers, netOperations, kugouOperations };
}

function trackFor(name) {
  return {
    id: `song-${name}`,
    sourceId: `webdav:lib1:song-${name}`,
    data: { p: `/${name}.mp3` },
    title: name,
    artist: '',
    durationMs: 0,
  };
}

function triggerLatestRaceTimer(timers) {
  const timer = [...timers]
    .reverse()
    .find((handle) => handle.active && handle.id.startsWith('webdav-race-'));
  assert.ok(timer, '存在活动的 raceTimeout 定时器');
  timer.callback();
}

async function createEngine(context) {
  return createLyricEngine(
    context,
    () => ({ serverUrl: 'http://dav', username: '', password: '', rootPath: '/' }),
    {
      coverLyricSource: () => 'embedded',
      readTags: async () => null,
    },
  );
}

test('伴生歌词读取超时会 cancel 当前 operation，不留下后台请求', async () => {
  clearLyricCache();
  const { context, timers, netOperations } = createContext({ hangingSidecar: true });
  const engine = await createEngine(context);
  const promise = engine.resolve({ track: trackFor('sidecar'), durationMs: 0 });
  await tick();
  assert.ok(netOperations.length > 0);
  triggerLatestRaceTimer(timers);
  await tick();
  assert.equal(netOperations[0].cancelRequested, true);
  for (const op of netOperations) op.cancel();
  for (const handle of timers) handle.dispose();
  await promise;
  engine.dispose();
});

test('invalidate 取消 in-flight sidecar，并阻止 .txt 继续探测', async () => {
  clearLyricCache();
  const { context, timers, netOperations } = createContext({ hangingSidecar: true });
  const engine = await createEngine(context);
  const promise = engine.resolve({ track: trackFor('invalidate-sidecar'), durationMs: 0 });
  await tick();
  assert.ok(netOperations.length > 0);
  const initialRequests = netOperations.length;
  engine.invalidate();
  await promise;
  assert.equal(netOperations[0].cancelRequested, true);
  assert.equal(netOperations.length, initialRequests, '旧 .lrc 被取消后不再启动 .txt');
  for (const op of netOperations) op.cancel();
  for (const handle of timers) handle.dispose();
});

test(
  'slow embedded read cannot exceed host 2500ms lyric callback watchdog',
  { timeout: 3200 },
  async () => {
    clearLyricCache();
    const { context } = createContext();
    const readOperations = [];
    const realTimerContext = {
      ...context,
      setTimer(id, intervalMs, repeat, callback) {
        const handle = setTimeout(callback, Math.max(0, intervalMs));
        return { dispose: () => clearTimeout(handle) };
      },
    };
    const engine = createLyricEngine(
      realTimerContext,
      () => ({ serverUrl: 'http://dav', username: '', password: '', rootPath: '/' }),
      {
        coverLyricSource: () => 'embedded',
        readTags: async (_libraryId, _endpoint, _path, onOperation) => {
          const op = new FakeOperation();
          readOperations.push(op);
          if (onOperation) onOperation(op);
          return new Promise(() => {});
        },
      },
    );
    const started = Date.now();
    const result = await engine.resolve({ track: trackFor('slow-tags'), durationMs: 0 });
    const elapsed = Date.now() - started;
    assert.equal(result, null);
    assert.ok(elapsed < 2450, `resolve returned in ${elapsed}ms`);
    assert.ok(readOperations.length > 0);
    assert.equal(readOperations[0].cancelRequested, true);
    for (const op of readOperations) op.cancel();
    engine.dispose();
  },
);

test('Kugou 歌词每一步超时会 cancel operation，不继续后台下载', async () => {
  clearLyricCache();
  const { context, timers, kugouOperations } = createContext({ hangingKugou: true });
  const engine = await createEngine(context);
  const promise = engine.resolve({ track: trackFor('kugou'), durationMs: 0 });
  for (let i = 0; i < 10 && kugouOperations.length === 0; i += 1) await tick();
  assert.ok(
    kugouOperations.some((entry) => entry.kind === 'search'),
    'Kugou search 已发起',
  );
  triggerLatestRaceTimer(timers);
  await tick();
  const search = kugouOperations.find((entry) => entry.kind === 'search');
  assert.ok(search);
  assert.equal(search.op.cancelRequested, true);
  for (const entry of kugouOperations) entry.op.cancel();
  for (const handle of timers) handle.dispose();
  await promise;
  engine.dispose();
});
