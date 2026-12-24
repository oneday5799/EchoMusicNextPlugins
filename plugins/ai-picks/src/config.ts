import { awaitOperation, type EchoPluginContext, type JsonValue } from 'echo:plugin-sdk';

export interface AiSettings {
  apiBase: string;
  apiKey: string;
  model: string;
  temperature: number;
  size: number;
}

export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS: AiSettings = {
  apiBase: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  temperature: 0.6,
  size: 30,
};

export const MAX_SIZE = 100;
const MODEL_TEXT = 'Model 不能为空。';
const BASE_TEXT = 'API Base 不能为空。';
const SIZE_TEXT = '数量需要在 1 到 ' + MAX_SIZE + ' 之间。';
const TEMP_TEXT = '温度要填数字。';
/** 只有真正的回环 host 才允许明文；IPv6 字面量在解析时先脱掉方括号。 */
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

const text = (value: JsonValue | undefined): string =>
  typeof value === 'string' ? value.trim() : '';

const num = (value: JsonValue | undefined, fallback: number, low: number, high: number): number => {
  if (typeof value !== 'number' || !isFinite(value)) return fallback;
  return Math.min(high, Math.max(low, value));
};

/**
 * OpenAI 兼容地址：只允许 https，或 host 确实等于回环名的 http。
 * QuickJS 没有 URL 构造体，只能手工切分——而切分必须切准：
 * 对整串做子串判定会被 `http://localhost:11434@evil.com` 这类 userinfo 骗过
 * （真 host 是 evil.com，`localhost:11434` 只是 userinfo），密钥就会明文发出去。
 * 查询串按原样接在末尾保留（Azure 一类 `?api-version=` 的 base 要能用），锚点则一律拒绝。
 * 下列每一行的期望值都实测过，改动这个函数必须先把用例补齐再动。
 */
export function chatEndpoint(apiBase: string): string | null {
  const raw = String(apiBase || '').trim();
  if (raw.indexOf('#') !== -1) return null;
  const queryIndex = raw.indexOf('?');
  const stem = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : raw.slice(queryIndex);
  const scheme = /^(https?):\/\/(.*)$/i.exec(stem);
  if (!scheme) return null;
  const secure = scheme[1].toLowerCase() === 'https';
  const rest = scheme[2];
  const slash = rest.indexOf('/');
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  // userinfo（`@`）会把真 host 挪到后面，必须整段拒；`%` 转义只在 userinfo 里有意义，
  // 出现在 authority 里就是 `localhost%40evil.com` 这类伪装，合法 host 从不需要它。
  if (authority.indexOf('@') !== -1 || authority.indexOf('%') !== -1) return null;

  let host = authority.toLowerCase();
  let port = '';
  let hasPort = false;
  if (host.charAt(0) === '[') {
    const close = host.indexOf(']');
    // 未闭合的方括号在这里就该退场。它没有**独占**用例：close === -1 时 tail 必以 `[` 开头，
    // 下面「括号后只能是 :端口」会二次拦下，所以注掉这行测试仍全绿 —— 留它是为了让语义写在一处。
    if (close === -1) return null;
    const tail = host.slice(close + 1);
    host = host.slice(1, close);
    // 方括号里只可能是 IPv6 字面量；`http://[127.0.0.1]:11434` 这种写法没有解析器会接受。
    if (host.indexOf(':') === -1) return null;
    if (tail !== '') {
      if (tail.charAt(0) !== ':') return null;
      port = tail.slice(1);
      hasPort = true;
    }
  } else {
    const colon = host.indexOf(':');
    if (colon !== -1) {
      port = host.slice(colon + 1);
      host = host.slice(0, colon);
      hasPort = true;
    }
  }
  if (!host) return null;
  // 有冒号就必须是 1..65535 的十进制端口；`localhost:` 这种空端口是填错了。
  if (hasPort && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    return null;
  }
  if (!secure && LOOPBACK.indexOf(host) === -1) return null;
  // 幂等：把完整端点当 base 粘进来是常见误填，拼成双段只会让请求方拿到一个莫名的 404。
  // 判定用的是带斜杠的后缀，所以 `https://chat.completions`（点号）这类怪 host 不会被误认成端点。
  // 比小写而不比原串：`.../Chat/Completions` 也是同一个端点，返回时保留用户的大小写。
  const base = stem.replace(/\/+$/, '');
  const suffix = '/chat/completions';
  if (base.toLowerCase().endsWith(suffix)) return base + query;
  return base + suffix + query;
}

/**
 * 只重建已知字段，不原样透传存储对象。上一版存过、这一版已删的键（语种开关 `filterLanguage`，
 * 它已从设置里移除、收窄语种改为无条件行为）因此在这里被丢掉：装载时不再生效，下一次保存时
 * 从存储里消失。命令层再送这个键也只是「送了一个没人读的字段」，不会退回旧的关闭语义。
 */
export function normalizeSettings(raw: JsonValue | undefined): AiSettings {
  const box =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, JsonValue>) : {};
  return {
    apiBase: text(box.apiBase) || DEFAULT_SETTINGS.apiBase,
    apiKey: typeof box.apiKey === 'string' ? box.apiKey.trim() : '',
    model: text(box.model) || DEFAULT_SETTINGS.model,
    temperature: num(box.temperature, DEFAULT_SETTINGS.temperature, 0, 2),
    size: Math.round(num(box.size, DEFAULT_SETTINGS.size, 1, MAX_SIZE)),
  };
}

/**
 * 独立守卫：调用方给的可能是未经 normalize 的对象，所以对每个字段先做类型兜底，
 * 绝不因为字段缺失而抛 TypeError。注意 `saveSettings` 仍走「先 normalize（越界数值被**钳制**
 * 而非报错）再校验」，而 `ai.config.save` 额外在合并与钳制前跑一次 `rawInputProblem` ——
 * 两条路径的口径都要写进注释，别当死码删。
 */
export function validateSettings(value: AiSettings): string {
  const apiBase = typeof value.apiBase === 'string' ? value.apiBase : '';
  const model = typeof value.model === 'string' ? value.model : '';
  const size = typeof value.size === 'number' ? value.size : 0;
  const keyLength = typeof value.apiKey === 'string' ? value.apiKey.length : 0;
  if (chatEndpoint(apiBase) === null) {
    return (
      'API Base 要填 https 的接口地址；只有跑在本机的服务才允许 http（127.0.0.1 / localhost / [::1]）。当前值：' +
      apiBase
    );
  }
  if (!model.trim()) return MODEL_TEXT;
  if (size < 1 || size > MAX_SIZE) return SIZE_TEXT;
  if (keyLength > 4096) return 'API Key 太长了。';
  return '';
}

/**
 * 只在**调用方实际提交的字段**上做「不许静默改写」判定。`normalizeSettings` 会把空的 apiBase/model
 * 回填成默认值、把越界数量钳平（`Number('') === 0` → 1）、把非数字的温度换成 0.6，设置页因此能在
 * 用户看不见任何原因的情况下换掉他的模型、把「取 30 首」变成「取 1 首」。缺键（没提交）照旧交给
 * 默认值兜底；提交了但类型不对（字符串数字、null、NaN）算「填了但填坏了」，同样拒绝 ——
 * 命令是注册给外部可调的，静默修好只会让调用方以为生效了。
 *
 * 数值范围仍归 `normalizeSettings` 钳制（温度按 0–2），这里拦的是「根本不是一个数」。
 * 数量是唯一的例外：它是表单可见字段，越界与填坏都当场拒（`SIZE_TEXT` 一句覆盖两者），非整数也拒，
 * 否则用户写 1.5 拿到 2 首同样是静默改写。
 *
 * 语种开关（`filterLanguage`）不在这张表里，这是有意的：设置项已删、收窄语种改为无条件行为，
 * 没有任何读取方，所以送什么都只是被 `normalizeSettings` 重建时丢掉，够不上「静默改写」。
 * 别为它补一条校验，那只会把已删的概念留在守卫里。
 *
 * `apiKey` 的口径与 base/model 不同，这是有意的，别当不一致抹平：Key 不回显，密码框里的空与空格在
 * 界面上是同一个「我没输入」，静默清空等于一次误触丢密钥，所以 null / 纯空白都算没提供；base 与
 * model 原样回显在框里，空字段就是用户主动清空了必填项，所以算填坏。显式提交空串 `''` 能清掉已存
 * 的 Key，但**设置页永远发不出这一笔**（那边的 trim 门只在非空时才带上这个字段），所以界面上没有
 * 清除入口；另一条会让 Key 没掉的路是卸载时勾「同时删除插件私有数据」。
 */
export function rawInputProblem(raw: JsonValue | undefined): string {
  const box =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, JsonValue>) : {};
  if ('apiBase' in box && (typeof box.apiBase !== 'string' || !box.apiBase.trim()))
    return BASE_TEXT;
  if ('model' in box && (typeof box.model !== 'string' || !box.model.trim())) return MODEL_TEXT;
  const size = box.size;
  if (
    'size' in box &&
    (typeof size !== 'number' ||
      !isFinite(size) ||
      Math.round(size) !== size ||
      size < 1 ||
      size > MAX_SIZE)
  )
    return SIZE_TEXT;
  const temperature = box.temperature;
  if ('temperature' in box && (typeof temperature !== 'number' || !isFinite(temperature)))
    return TEMP_TEXT;
  return '';
}

export async function loadSettings(ctx: EchoPluginContext): Promise<AiSettings> {
  try {
    return normalizeSettings(await awaitOperation(ctx.io.readValue(SETTINGS_KEY)));
  } catch (error) {
    console.warn('ai-picks: 读取设置失败，使用默认值', error);
    return normalizeSettings(undefined);
  }
}

export async function saveSettings(ctx: EchoPluginContext, next: AiSettings): Promise<string> {
  const value = normalizeSettings(next as unknown as JsonValue);
  const problem = validateSettings(value);
  if (problem) return problem;
  try {
    await awaitOperation(ctx.io.writeValue(SETTINGS_KEY, value as unknown as JsonValue));
  } catch (error) {
    return '保存设置失败：' + String((error as Error).message || error);
  }
  return '';
}
