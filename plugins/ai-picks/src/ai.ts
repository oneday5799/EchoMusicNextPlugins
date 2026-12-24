import { awaitOperation, type EchoPluginContext, type JsonValue } from 'echo:plugin-sdk';
import { chatEndpoint, type AiSettings } from './config.ts';

export interface SongHint {
  title: string;
  artist: string;
}

export interface AiPlan {
  artists: string[];
  songs: SongHint[];
  lang: string;
}

/**
 * 上限来自本插件自己的请求预算：Task 6 每位歌手要发 1~2 次搜索，12 位已经够凑出 30 首歌，
 * 再多只会让「等待时间」变长而不会更准。SYSTEM_PROMPT 要的目标是 8 位，12 是容错天花板。
 */
export const MAX_ARTISTS = 12;
/** 点名的歌是「用户说了哪首」的兜底，正常需求里只有个位数；10 足够，再多就是模型在自行加歌。 */
export const MAX_SONGS = 10;
/** 只在前 4000 字里找结构：模型跑飞时的长篇胡话不该整段喂给 JSON.parse。 */
const SCAN_LIMIT = 4000;
/** 回显给用户的片段统一截到 200 字，与 http 错误的快照口径一致。 */
const ECHO_LIMIT = 200;

export const SYSTEM_PROMPT = `你是「AI 推歌」插件里的选歌引擎，把手边随口说出的一句听歌愿望翻译成一批值得去搜的歌手名。
你看不见曲库，所以不要试图报歌名 —— 歌名交给后面的搜索去碰，你只负责决定该搜谁。

输出有且只有一个 JSON 对象：写完结构就停，不要前言后语，不要用代码围栏包住，也不要写注释。
{
  "artists": ["相关度降序的歌手或组合名，理想 8 个；少于 3 个说明你把需求想得太窄了"],
  "songs": [{ "title": "歌名", "artist": "歌手" }],
  "lang": "要听的语种，写成 粤语 / 国语 / 日语 这样的中文词；没提到就给空字符串"
}

artists 这一栏：
- 宁可少给，不要凑数。一个跟需求不相干的名字会把后面整轮搜索全带偏。
- 语种得对得上用户说的话：他说粤语，就别塞只在普通话市场红的名字；他说欧美，就别塞中文名字。
- 每位写你最有把握的那种常见叫法，同一位不要出现两遍；中英并列的写法更容易被搜到。
- 遇到自己没底的小众领域，给三四个就收手。

songs 这一栏：
- 仅当用户亲口点了某首歌的名字才填，别的都留空数组。
- 这些被点名的歌不参与 lang 的收窄，lang 只管 artists。`;

const asText = (value: JsonValue | undefined): string =>
  typeof value === 'string' ? value.trim() : '';

/** 数组元素既可能是字符串，也可能是 {name}/{artist}/{title} 形态的对象。 */
const artistName = (value: JsonValue): string => {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const box = value as Record<string, JsonValue>;
    return asText(box.name) || asText(box.artist) || asText(box.title) || asText(box.singer);
  }
  return '';
};

/** 歌曲条目可能是对象，也可能只是裸歌名 —— 裸歌名照样能搜，别丢。 */
const songHint = (value: JsonValue): SongHint | null => {
  if (typeof value === 'string') {
    const bare = value.trim();
    return bare ? { title: bare, artist: '' } : null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const box = value as Record<string, JsonValue>;
  const title = asText(box.title) || asText(box.name) || asText(box.song) || asText(box.songname);
  if (!title) return null;
  return { title: title, artist: asText(box.artist) || asText(box.singer) || asText(box.author) };
};

/** 先去重再截断：重复歌手会让搜索阶段白跑一整轮请求。 */
function capArtists(list: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || out.indexOf(item) !== -1) continue;
    out.push(item);
    if (out.length === MAX_ARTISTS) break;
  }
  return out;
}

/**
 * 按可能性从高到低给出候选 JSON 片段：先每个代码围栏（模型常先写一句说明再给答案围栏），
 * 然后最外层花括号跨度，最后方括号跨度。调用方依次试解析，第一个能解析的胜出。
 * 空围栏不登记：它不是候选，留着会让「压根没有括号」的回复错报成「括号里解析失败」。
 */
function candidates(raw: string): string[] {
  const out: string[] = [];
  const fence = /```[^\n]*\n?([\s\S]*?)```/g;
  let hit = fence.exec(raw);
  while (hit) {
    const body = hit[1].trim();
    if (body) out.push(body);
    hit = fence.exec(raw);
  }
  const objectStart = raw.indexOf('{');
  const objectEnd = raw.lastIndexOf('}');
  if (objectStart !== -1 && objectEnd > objectStart)
    out.push(raw.slice(objectStart, objectEnd + 1));
  const arrayStart = raw.indexOf('[');
  const arrayEnd = raw.lastIndexOf(']');
  if (arrayStart !== -1 && arrayEnd > arrayStart) out.push(raw.slice(arrayStart, arrayEnd + 1));
  return out;
}

export function parsePlan(content: JsonValue | undefined): AiPlan {
  const snippet = asText(content).slice(0, SCAN_LIMIT);
  const list = candidates(snippet);
  if (!list.length) {
    throw new Error('bad-plan: 回复里找不到成对的括号：' + snippet.slice(0, ECHO_LIMIT));
  }

  let parsed: JsonValue | undefined;
  let matched = false;
  for (let i = 0; i < list.length; i += 1) {
    try {
      const value = JSON.parse(list[i]) as JsonValue;
      // 数字、字符串、null 都是「合法 JSON、不是合法计划」。当答案收下会让整份计划静默变空，
      // 而用户看到的只是「没推出来」—— 必须换下一个候选，全都不像对象时才报 bad-plan。
      if (!value || typeof value !== 'object') continue;
      parsed = value;
      matched = true;
      break;
    } catch (error) {
      // 换下一个候选；全都失败时才报错，所以这里不需要留日志。
    }
  }
  if (!matched) {
    throw new Error('bad-plan: 括号内的内容 JSON 解析失败：' + snippet.slice(0, ECHO_LIMIT));
  }

  const box =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, JsonValue>)
      : Array.isArray(parsed)
        ? { artists: parsed as JsonValue }
        : {};

  const rawArtists = Array.isArray(box.artists) ? box.artists : [];
  const rawSongs = Array.isArray(box.songs) ? box.songs : [];
  return {
    artists: capArtists(rawArtists.map(artistName)),
    songs: rawSongs
      .map(songHint)
      .filter(function (item): item is SongHint {
        return item !== null;
      })
      .slice(0, MAX_SONGS),
    lang: asText(box.lang),
  };
}

const AI_TIMEOUT_MS = 45000;
const AI_MAX_RESPONSE_BYTES = 1024 * 1024;

export class AiError extends Error {
  kind: string;
  detail: string;
  constructor(kind: string, message: string, detail: string) {
    super(message);
    this.kind = kind;
    this.detail = detail;
  }
}

export function buildRequestBody(prompt: string, settings: AiSettings): Record<string, JsonValue> {
  return {
    model: settings.model,
    temperature: settings.temperature,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
  };
}

const asRecord = (value: unknown): Record<string, JsonValue> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};

export async function requestPlan(
  ctx: EchoPluginContext,
  settings: AiSettings,
  prompt: string,
): Promise<AiPlan> {
  if (!settings.apiKey) {
    throw new AiError('no-key', '还没有填 API Key，先到插件设置里配好再试。', '');
  }
  const url = chatEndpoint(settings.apiBase);
  if (!url) {
    throw new AiError(
      'bad-base',
      'API Base 要填 https 的接口地址；只有本机服务允许 http。',
      settings.apiBase,
    );
  }

  let response;
  try {
    response = await awaitOperation(
      ctx.net.request({
        url: url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.apiKey },
        body: buildRequestBody(prompt, settings),
        responseType: 'json',
        timeoutMs: AI_TIMEOUT_MS,
        maxResponseBytes: AI_MAX_RESPONSE_BYTES,
      }),
    );
  } catch (error) {
    // 把宿主的 errorCode 一起带进 detail：超时（Timeout）与连不上（Network）在界面上是两句话，
    // 只留 message 的话两者会塌成同一条提示，用户不知道该等还是该改地址。
    const code = String((error as { code?: string })?.code || '');
    const reason = String((error as Error)?.message || error);
    throw new AiError(
      'net',
      '请求没能发到 AI 接口，检查 API Base 与网络是否可达。',
      (code ? code + ': ' : '') + reason,
    );
  }

  // response 是宿主给的信封；result 为 undefined 的畸形返回也不该让插件抛裸 TypeError。
  const envelope = asRecord(response);
  const status = typeof envelope.status === 'number' ? envelope.status : 0;
  const data = envelope.data;
  if (status < 200 || status > 299) {
    const body = typeof data === 'string' ? data : (JSON.stringify(data) ?? '');
    throw new AiError(
      'http',
      'AI 接口回了非 2xx 状态（' + status + '）。',
      'HTTP ' + status + (body ? ' ' + body.slice(0, ECHO_LIMIT) : ''),
    );
  }

  const payload = asRecord(data);
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = asRecord(choices[0]);
  const message = asRecord(first.message);
  const content = typeof message.content === 'string' ? message.content : '';
  if (!content) {
    throw new AiError(
      'bad-json',
      '响应体里取不到 choices[].message.content，这个端点大概不是 OpenAI 兼容格式。',
      '',
    );
  }
  try {
    return parsePlan(content);
  } catch (error) {
    throw new AiError(
      'bad-plan',
      '模型的回话没能读成那份约定的结构，解析器拿不到可用对象。',
      String((error as Error)?.message || error),
    );
  }
}
