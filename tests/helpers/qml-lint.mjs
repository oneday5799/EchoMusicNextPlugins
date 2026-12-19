#!/usr/bin/env node
// QML 静态门：只拦「运行时必炸」的两类——赋给不存在的属性、语法错误。
// 宿主对前者直接判皮肤/插件加载失败（AppearanceHost 下线，日志里表现为
// Type X unavailable 的嵌套链，且含 file URL 的行会被宿主脱敏），而
// tsc / prettier / npm test 全绿。实测只有 qmllint 能抓这一类。
//
// 范围限定自研插件：上游官方插件的源码跟随上游，且 qmllint 对宿主未声明
// 的复合类型会误报 missing-property（folia-lyrics-skin 现有 4 条即此类）。
// 其余噪音（Unqualified access、Type "EchoPluginContext" not found、
// incomplete composite type）同样源于宿主类型不在 qmllint 可见范围，一律不拦。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FATAL = [/Could not find property/, /Syntax error/i, /Expected token/];

function findQmllint() {
  const candidates = [];
  if (process.env.ECHO_QSB) candidates.push(join(dirname(process.env.ECHO_QSB), exe('qmllint')));
  if (process.env.QT_ROOT_DIR)
    candidates.push(join(process.env.QT_ROOT_DIR, 'bin', exe('qmllint')));
  candidates.push(exe('qmllint'));
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return candidate;
  }
  const qtpaths = spawnSync(exe('qtpaths'), ['--query', 'QT_INSTALL_BINS'], { encoding: 'utf8' });
  if (!qtpaths.error && qtpaths.status === 0) {
    const fromQuery = join(qtpaths.stdout.trim(), exe('qmllint'));
    const probe = spawnSync(fromQuery, ['--version'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return fromQuery;
  }
  return null;
}

function exe(name) {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

function upstreamPlugins() {
  const build = JSON.parse(readFileSync(join(repoRoot, 'echo-plugin.build.json'), 'utf8'));
  return new Set(
    (build.plugins || []).map((entry) => entry.replace(/^plugins\//, '').replace(/\/$/, '')),
  );
}

function qmlFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) qmlFiles(full, out);
    else if (entry.endsWith('.qml')) out.push(full);
  }
  return out;
}

const official = upstreamPlugins();
const pluginsDir = join(repoRoot, 'plugins');
const files = readdirSync(pluginsDir)
  .filter((name) => !official.has(name) && statSync(join(pluginsDir, name)).isDirectory())
  .flatMap((name) => qmlFiles(join(pluginsDir, name)));

if (files.length === 0) {
  // 目录改名或整体被过滤掉时，零文件会让下面的判定无条件绿灯——门本身没跑
  console.error('qml-lint: 没有找到任何自研 QML 文件，属性门未运行——请勿当作绿灯。');
  process.exit(1);
}

const tool = findQmllint();
if (!tool) {
  console.error(
    'qml-lint: 找不到 qmllint（需要 PATH、QT_ROOT_DIR、qtpaths 或指向 Qt bin 的 ECHO_QSB）。' +
      '\nQML 属性门未运行——请勿把本次 check 当作绿灯。',
  );
  process.exit(1);
}

const run = spawnSync(tool, files, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (run.error || run.status === null) {
  // 启动失败或被信号杀掉（maxBuffer 溢出 / OOM）时输出为空，不能算无问题
  console.error(
    `qml-lint: qmllint 未能正常结束（${run.error ? run.error.message : `signal ${run.signal}`}）` +
      `，共 ${files.length} 个自研 QML 文件未校验——请勿当作绿灯。`,
  );
  process.exit(1);
}
const output = `${run.stdout || ''}${run.stderr || ''}`;
const fatal = output.split('\n').filter((line) => FATAL.some((pattern) => pattern.test(line)));
const rel = (line) => line.replace(repoRoot + '/', '').replace(/\\/g, '/');

if (fatal.length > 0) {
  console.error(`qml-lint: ${fatal.length} 处致命问题（共扫描 ${files.length} 个自研 QML 文件）`);
  for (const line of fatal) console.error('  ' + rel(line));
  process.exit(1);
}
console.log(`qml-lint: ${files.length} 个自研 QML 文件无 missing-property / 语法问题`);
