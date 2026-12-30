import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { validateManifest } from '../packages/tools/packages.mjs';
import { loadContract } from '../packages/tools/contract.mjs';

const read = (rel) => readFile(new URL(`../plugins/pitch-shift/${rel}`, import.meta.url), 'utf8');

const manifest = JSON.parse(await read('manifest.json'));
const contract = await loadContract();

const TARGETS = [
  'windows-x64',
  'windows-arm64',
  'macos-x64',
  'macos-arm64',
  'linux-x64',
  'linux-arm64',
];

test('manifest passes tool validation and pins six targets', async () => {
  assert.equal(manifest.id, 'pitch-shift');
  assert.equal(manifest.name, '简易升降调音效引擎');
  // 发布态清单由 publish-manifest 生成，platforms 按字母序重排——键集合须与六目标一致
  assert.deepEqual([...manifest.requires.platforms].sort(), [...TARGETS].sort());
  assert.deepEqual(manifest.capabilities, ['dspInstall']);
  for (const feature of [
    'lifecycle',
    'operations',
    'storage',
    'storage.removeOnUninstall',
    'manifest.platforms',
    'audio.dsp.install',
    'audio.dsp.removeOnUninstall',
    'ui.toast',
  ])
    assert.ok(manifest.requires.features.includes(feature), feature);
  // 无独立页面形态：页面/侧栏/状态/命令四类 feature 不得再声明
  for (const absent of ['ui.pages', 'ui.sidebar', 'ui.state', 'commands'])
    assert.ok(!manifest.requires.features.includes(absent), absent);
  await validateManifest(structuredClone(manifest));
});

test('every declared feature and capability exists in the host contract', () => {
  for (const feature of manifest.requires.features)
    assert.ok(contract.features.includes(feature), `feature ${feature}`);
  for (const capability of manifest.capabilities)
    assert.ok(contract.capabilities.includes(capability), `capability ${capability}`);
});

test('published manifest carries a six-target distribution block', () => {
  const targets = manifest.distribution.targets;
  assert.deepEqual(Object.keys(targets).sort(), [...TARGETS].sort());
  for (const [target, entry] of Object.entries(targets)) {
    assert.match(
      entry.artifact,
      new RegExp(
        `^https://github\\.com/oneday5799/EchoMusicNextPlugins/releases/download/` +
          `pitch-shift-v1\\.0\\.0/pitch-shift-1\\.0\\.0-${target}\\.echomod$`,
      ),
    );
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  }
});

test('distribution targets must match the six platforms once published', async () => {
  const published = structuredClone(manifest);
  published.distribution = {
    targets: Object.fromEntries(
      TARGETS.map((target) => [
        target,
        { artifact: `packages/pitch-shift-1.0.0-${target}.echomod`, sha256: 'f'.repeat(64) },
      ]),
    ),
  };
  await validateManifest(structuredClone(published));
  const partial = structuredClone(published);
  delete partial.distribution.targets['linux-arm64'];
  await assert.rejects(validateManifest(partial), /distribution targets must match platforms/);
});

import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const entry = await (async () => {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('../plugins/pitch-shift/src/entry.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'sdk-fixture',
        setup(b) {
          b.onResolve({ filter: /^echo:plugin-sdk$/ }, () => ({
            path: 'sdk',
            namespace: 'fixture',
          }));
          b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents:
              'export function awaitOperation(op){return op && op.promise ? op.promise : Promise.resolve(op && op.result)}',
          }));
        },
      },
    ],
  });
  return import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64')
  );
})();

const META = {
  file: 'engines/echo_pitch_shift_dsp.dll',
  sha256: 'a'.repeat(64),
  target: 'windows-x64',
  engineVersion: '1.0.0',
};

test('installEngine forwards the packaged path and digest', async () => {
  const calls = [];
  const audio = {
    installDspEngine: (file, sha256) => {
      calls.push({ file, sha256 });
      return { promise: Promise.resolve({ id: 'p', name: 'n', version: '1.0.0' }) };
    },
  };
  const seen = [];
  const outcome = await entry.installEngine(audio, META, (operation) => seen.push(operation));
  assert.deepEqual(calls, [{ file: META.file, sha256: META.sha256 }]);
  assert.equal(seen.length, 1);
  assert.deepEqual(outcome, { ok: true, engine: { id: 'p', name: 'n', version: '1.0.0' } });
});

test('installEngine maps host error codes', async () => {
  for (const [code, prefix] of [
    ['PermissionDenied', '未获授权'],
    ['Busy', '宿主正忙'],
    ['InstallFailed', '引擎安装失败'],
  ]) {
    const audio = {
      installDspEngine: () => ({
        promise: Promise.reject(Object.assign(new Error('细节'), { code })),
      }),
    };
    const outcome = await entry.installEngine(audio, META);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, code);
    assert.match(outcome.text, new RegExp('^' + prefix));
    assert.match(outcome.text, /细节$/);
  }
});

test('missing operation or unknown code degrades without throwing', async () => {
  const unavailable = await entry.installEngine({ installDspEngine: () => null }, META);
  assert.deepEqual(unavailable, {
    ok: false,
    code: 'Unavailable',
    text: entry.FAILURE_TEXT.Unavailable,
  });
  const anonymous = await entry.installEngine(
    {
      installDspEngine: () => ({ promise: Promise.reject(new Error('boom')) }),
    },
    META,
  );
  assert.equal(anonymous.code, 'Error');
  assert.match(anonymous.text, /引擎安装失败：boom$/);
});

test('a synchronous throw from installDspEngine maps to a failure outcome', async () => {
  const outcome = await entry.installEngine(
    {
      installDspEngine: () => {
        throw new Error('桥未就绪');
      },
    },
    META,
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'Error');
  assert.equal(outcome.text, '引擎安装失败：桥未就绪');
});

test('closing the consent dialog counts as denial, not a crash', async () => {
  // 无页面形态没有取消按钮；宿主关窗的取消码不保证（echo-remote-win 先例），按拒绝呈现
  const outcome = await entry.installEngine(
    {
      installDspEngine: () => ({
        promise: Promise.reject(Object.assign(new Error('用户取消'), { code: 'Cancelled' })),
      }),
    },
    META,
  );
  assert.equal(outcome.code, 'PermissionDenied');
  assert.match(outcome.text, /^未获授权/);
});

function fakeCtx(audio, stored, readFails = false) {
  const toasts = [];
  const writes = [];
  const ctx = {
    active: true,
    audio,
    toast: {
      success: (m) => toasts.push(['success', m]),
      warning: (m) => toasts.push(['warning', m]),
      info: () => {},
      danger: () => {},
      dismiss: () => {},
    },
    io: {
      readValue: (key) => {
        assert.equal(key, entry.INSTALLED_KEY);
        return readFails
          ? { promise: Promise.reject(new Error('存储不可用')) }
          : { result: stored };
      },
      writeValue: (key, value) => (writes.push([key, value]), { result: undefined }),
    },
  };
  return { ctx, toasts, writes };
}

const okAudio = () => {
  const calls = [];
  return {
    calls,
    audio: {
      installDspEngine: (file, sha256) => {
        calls.push({ file, sha256 });
        return { promise: Promise.resolve({ id: 'p', name: '简易升降调', version: '1.0.0' }) };
      },
    },
  };
};

test('ensureEngine skips silently when the recorded version matches', async () => {
  const { calls, audio } = okAudio();
  const harness = fakeCtx(audio, '1.0.0');
  assert.equal(await entry.ensureEngine(harness.ctx), 'skipped');
  assert.deepEqual(calls, []);
  assert.deepEqual(harness.toasts, []);
  assert.deepEqual(harness.writes, []);
});

test('ensureEngine installs, records the version and toasts guidance to the sound settings', async () => {
  const { calls, audio } = okAudio();
  const harness = fakeCtx(audio, undefined);
  entry.activate(harness.ctx);
  await new Promise(setImmediate);
  // 源树占位 meta：file 为 dll 名、sha256 为 64 个 0（真值只在构建暂存副本里）
  assert.deepEqual(calls, [{ file: 'engines/echo_pitch_shift_dsp.dll', sha256: '0'.repeat(64) }]);
  assert.deepEqual(harness.writes, [[entry.INSTALLED_KEY, '1.0.0']]);
  assert.equal(harness.toasts.length, 1);
  assert.equal(harness.toasts[0][0], 'success');
  assert.match(harness.toasts[0][1], /引擎已安装：简易升降调 1\.0\.0/);
  assert.match(harness.toasts[0][1], /右下角「音效-音效引擎」/);
  entry.deactivate();
});

test('a bumped engine version reinstalls on next activation', async () => {
  const { calls, audio } = okAudio();
  const harness = fakeCtx(audio, '0.9.0');
  entry.activate(harness.ctx);
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.deepEqual(harness.writes, [[entry.INSTALLED_KEY, '1.0.0']]);
  entry.deactivate();
});

test('denial warns, records nothing, and will be asked again', async () => {
  const harness = fakeCtx(
    {
      installDspEngine: () => ({
        promise: Promise.reject(Object.assign(new Error('拒绝'), { code: 'PermissionDenied' })),
      }),
    },
    undefined,
  );
  entry.activate(harness.ctx);
  await new Promise(setImmediate);
  assert.deepEqual(harness.writes, []);
  assert.equal(harness.toasts.length, 1);
  assert.equal(harness.toasts[0][0], 'warning');
  assert.match(harness.toasts[0][1], /^未获授权/);
  entry.deactivate();
});

test('a failing KV read still proceeds with the install', async () => {
  const { calls, audio } = okAudio();
  const harness = fakeCtx(audio, undefined, true);
  const outcome = await entry.ensureEngine(harness.ctx);
  assert.equal(outcome.ok, true);
  assert.equal(calls.length, 1);
});

test('deactivation mid-install suppresses the toast and the KV record', async () => {
  let settle = {};
  const harness = fakeCtx(
    { installDspEngine: () => ({ promise: new Promise((res) => (settle = { res })) }) },
    undefined,
  );
  entry.activate(harness.ctx);
  await new Promise(setImmediate); // KV 读先落一拍，installDspEngine 才拿到 promise
  entry.deactivate();
  settle.res({ id: 'p', name: '简易升降调', version: '1.0.0' });
  await new Promise(setImmediate);
  assert.deepEqual(harness.toasts, []);
  assert.deepEqual(harness.writes, []);
});

test('activate returns synchronously and never awaits the consent dialog', async () => {
  let settle = {};
  const harness = fakeCtx(
    { installDspEngine: () => ({ promise: new Promise((res) => (settle = { res })) }) },
    undefined,
  );
  // 宿主对 activate 的 promise 只给 5 秒：它必须同步返回，安装挂后台
  assert.equal(entry.activate(harness.ctx), undefined);
  await new Promise(setImmediate); // 等 KV 读落地、installDspEngine 被调用
  settle.res({ id: 'p', name: '简易升降调', version: '1.0.0' });
  await new Promise(setImmediate);
  assert.deepEqual(harness.writes, [[entry.INSTALLED_KEY, '1.0.0']]);
  entry.deactivate();
});

import { engineMetaSource, libraryFileName, libraryTarget } from '../scripts/build-pitch-shift.mjs';

function pe(machine) {
  const b = Buffer.alloc(512);
  b.write('MZ', 0, 'ascii');
  b.writeUInt32LE(64, 60);
  b.writeUInt32LE(0x4550, 64);
  b.writeUInt16LE(machine, 68);
  return b;
}
function macho(filetype, cpu) {
  const b = Buffer.alloc(512);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cpu, 4);
  b.writeUInt32LE(filetype, 12);
  return b;
}
function elf(machine) {
  const b = Buffer.alloc(512);
  b.write('\x7fELF', 0, 'binary');
  b[4] = 2;
  b[5] = 1;
  b.writeUInt16LE(3, 16); // ET_DYN（共享库）
  b.writeUInt16LE(machine, 18);
  return b;
}

test('libraryTarget reads shared-library headers, not file extensions', () => {
  assert.equal(libraryTarget(pe(0x8664)), 'windows-x64');
  assert.equal(libraryTarget(pe(0xaa64)), 'windows-arm64');
  assert.equal(libraryTarget(macho(6, 0x1000007)), 'macos-x64'); // MH_DYLIB
  assert.equal(libraryTarget(macho(6, 0x100000c)), 'macos-arm64');
  assert.equal(libraryTarget(elf(62)), 'linux-x64');
  assert.equal(libraryTarget(elf(183)), 'linux-arm64');
  assert.equal(libraryTarget(Buffer.alloc(512)), undefined);
});

test('libraryFileName maps the cargo cdylib artifact name per OS', () => {
  assert.equal(libraryFileName('windows'), 'echo_pitch_shift_dsp.dll');
  assert.equal(libraryFileName('macos'), 'libecho_pitch_shift_dsp.dylib');
  assert.equal(libraryFileName('linux'), 'libecho_pitch_shift_dsp.so');
});

test('engineMetaSource embeds the exact digest and target', () => {
  const source = engineMetaSource({ ...META, sha256: 'b'.repeat(64), target: 'linux-arm64' });
  assert.match(source, /export const ENGINE_META: EngineMeta = \{/);
  assert.match(source, new RegExp('"sha256": "' + 'b'.repeat(64) + '"'));
  assert.match(source, /"target": "linux-arm64"/);
  assert.match(source, /"file": "engines\/echo_pitch_shift_dsp\.dll"/);
});

test('plugin and engine versions are pinned together', async () => {
  const cargo = await read('engine/Cargo.toml');
  const section = cargo.slice(cargo.indexOf('[package]'));
  const version = section.match(/^version = "([^"]+)"/m)[1];
  assert.equal(version, manifest.version);
});

test('the plugin ships no standalone page and the packager copies no qml', async () => {
  const config = JSON.parse(await read('plugin.config.json'));
  assert.ok(!config.assets.includes('qml'), 'plugin.config assets must drop qml');
  await assert.rejects(read('qml/PitchShiftPage.qml'), { code: 'ENOENT' });
  const source = await read('src/entry.ts');
  assert.ok(!source.includes('registerPage'), 'entry must not register a page');
  assert.ok(!source.includes('registerCommand'), 'entry must not register commands');
  assert.ok(source.includes('音效-音效引擎'), 'success toast guides to the sound engine panel');
});
