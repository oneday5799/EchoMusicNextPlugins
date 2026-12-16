// 极简结构化日志：JSON 行输出到 stdout，交给 Docker/宿主收集。
// 不引第三方库——本服务的运行依赖必须保持为零（arm64 上构建不联网）。
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger({
  level = 'info',
  sink = (line) => process.stdout.write(line + '\n'),
} = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (name, fields) => {
    if (LEVELS[name] < threshold) return;
    sink(JSON.stringify({ t: new Date().toISOString(), lvl: name, ...fields }));
  };
  return {
    level,
    debug: (fields) => emit('debug', fields),
    info: (fields) => emit('info', fields),
    warn: (fields) => emit('warn', fields),
    error: (fields) => emit('error', fields),
  };
}
