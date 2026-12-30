// 六平台分包构建：本机只出当前平台测试包（dist/pitch-shift-<version>-<target>.echomod）。
// 与 build-xiaomi-cast.mjs 同构：cargo → 暂存覆写 manifest/engine-meta → echo-plugin build。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'plugins/pitch-shift');
const out = path.join(root, 'build/pitch-shift');
const stage = path.join(out, 'local-package');
const LIB = 'echo_pitch_shift_dsp';

const OS = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const EXTENSION = { windows: 'dll', macos: 'dylib', linux: 'so' };

/** Cargo cdylib 产物名：Windows 无 lib 前缀，macOS/Linux 带（与 engine/tests/dll.rs 的 dll_name 同源）。 */
export function libraryFileName(os) {
  const extension = EXTENSION[os];
  if (!extension) throw Error(`Unsupported host platform for packaging: ${os}`);
  return `${os === 'windows' ? '' : 'lib'}${LIB}.${extension}`;
}

// 上游 platform-helpers.helperTarget 只认 Mach-O MH_EXECUTE；共享库要同时认
// MH_DYLIB(6) 与 ELF ET_DYN(3)，且本仓不允许改 packages/，故在此独立实现。
export function libraryTarget(bytes) {
  if (bytes.length < 64) return;
  if (bytes.readUInt32LE(0) === 0xfeedfacf && [2, 6].includes(bytes.readUInt32LE(12)))
    return { 0x1000007: 'macos-x64', 0x100000c: 'macos-arm64' }[bytes.readUInt32LE(4)];
  if (
    bytes.readUInt32BE(0) === 0x7f454c46 &&
    bytes[4] === 2 &&
    bytes[5] === 1 &&
    [2, 3].includes(bytes.readUInt16LE(16))
  )
    return { 62: 'linux-x64', 183: 'linux-arm64' }[bytes.readUInt16LE(18)];
  if (bytes.readUInt16LE(0) === 0x5a4d) {
    const offset = bytes.readUInt32LE(60);
    if (offset + 6 <= bytes.length && bytes.readUInt32LE(offset) === 0x4550)
      return { 0x8664: 'windows-x64', 0xaa64: 'windows-arm64' }[bytes.readUInt16LE(offset + 4)];
  }
}

export function engineMetaSource(meta) {
  return [
    'export type EngineMeta = {',
    '  file: string;',
    '  sha256: string;',
    '  target: string;',
    '  engineVersion: string;',
    '};',
    '',
    '// 由 scripts/build-pitch-shift.mjs 在暂存副本覆写的包内实际值。',
    `export const ENGINE_META: EngineMeta = ${JSON.stringify(meta, null, 2)};`,
    '',
  ].join('\n');
}

async function engineVersion() {
  const cargo = await readFile(path.join(source, 'engine/Cargo.toml'), 'utf8');
  const match = cargo.slice(cargo.indexOf('[package]')).match(/^version = "([^"]+)"/m);
  if (!match) throw Error('engine/Cargo.toml is missing [package] version');
  return match[1];
}

async function main() {
  if (!OS) throw Error('Unsupported host platform for packaging');
  const run = (file, args) => execFileSync(file, args, { cwd: root, stdio: 'inherit' });
  run('cargo', [
    'build',
    '--release',
    '--locked',
    '--manifest-path',
    path.join(source, 'engine/Cargo.toml'),
    '--target-dir',
    out,
  ]);
  const library = path.join(out, 'release', libraryFileName(OS));
  const bytes = await readFile(library);
  const target = libraryTarget(bytes);
  if (!target || !target.startsWith(OS + '-')) throw Error('Unexpected library architecture');
  const meta = {
    file: `engines/${path.basename(library)}`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    target,
    engineVersion: await engineVersion(),
  };

  const manifest = JSON.parse(await readFile(path.join(source, 'manifest.json'), 'utf8'));
  if (manifest.version !== meta.engineVersion)
    throw Error('Plugin and engine versions differ: bump them together');

  await rm(stage, { recursive: true, force: true });
  await mkdir(path.join(stage, 'engines'), { recursive: true });
  for (const file of ['icon.svg', 'LICENSE', 'NOTICE', 'plugin.config.json'])
    await copyFile(path.join(source, file), path.join(stage, file));
  // LICENSES/ 在 plugin.config.json 的 assets 里（LGPL-2.1 全文），漏拷会让打包器 ENOENT。
  await cp(path.join(source, 'LICENSES'), path.join(stage, 'LICENSES'), { recursive: true });
  // src 目录整体 cp 到不存在的目标名 → 落为 stage/src（勿预建同名目录，否则嵌套）
  await cp(path.join(source, 'src'), path.join(stage, 'src'), { recursive: true });
  await copyFile(library, path.join(stage, 'engines', path.basename(library)));
  await writeFile(path.join(stage, 'src/engine-meta.ts'), engineMetaSource(meta));

  delete manifest.distribution;
  manifest.requires.platforms = [target];
  await writeFile(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  run(process.execPath, ['packages/tools/cli.mjs', 'build', stage, '--out', 'dist']);
  const pkg = path.join(root, `dist/pitch-shift-${manifest.version}-${target}.echomod`);
  run(process.execPath, ['packages/tools/cli.mjs', 'validate', pkg]);
  console.log('built', path.relative(root, pkg));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
