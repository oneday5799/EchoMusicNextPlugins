// qmllint 的定位：`npm run check` 的属性门与 miaomiao-tools 的 QML 棘轮必须用同一套查找顺序，
// 否则会出现「门跑过、测试静默跳过」这类假绿灯（AGENTS.md 只承诺 PATH / QT_ROOT_DIR / qtpaths /
// ECHO_QSB 四种配置，测试里那份副本此前还多认 ECHO_QMLLINT 与 ECHO_QT_DIR）。
// 两个调用方的缺工具策略不同（门 exit 1，测试 t.skip），所以这里只返回 null，不替调用方决定。
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';

const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

const runnable = (candidate) => {
  const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
  return !probe.error && probe.status === 0;
};

export function findQmllint() {
  const candidates = [];
  if (process.env.ECHO_QMLLINT) candidates.push(process.env.ECHO_QMLLINT);
  // ECHO_QSB 指向 Qt bin 里的 qsb.exe，同目录就有 qmllint。
  if (process.env.ECHO_QSB) candidates.push(join(dirname(process.env.ECHO_QSB), exe('qmllint')));
  for (const root of [process.env.QT_ROOT_DIR, process.env.ECHO_QT_DIR]) {
    if (root) candidates.push(join(root, 'bin', exe('qmllint')));
  }
  const qtpaths = spawnSync(exe('qtpaths'), ['--query', 'QT_INSTALL_BINS'], { encoding: 'utf8' });
  if (!qtpaths.error && qtpaths.status === 0 && qtpaths.stdout.trim()) {
    candidates.push(join(qtpaths.stdout.trim(), exe('qmllint')));
  }
  for (const root of ['D:/Code/Qt', 'C:/Qt', join(os.homedir(), 'Qt')]) {
    for (const kit of ['6.12.1/mingw_64', '6.12.1/msvc2022_64']) {
      candidates.push(join(root, kit, 'bin', exe('qmllint')));
    }
  }
  candidates.push(exe('qmllint'), 'qmllint');
  return candidates.find(runnable) || null;
}
