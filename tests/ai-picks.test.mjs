import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loadContract } from '../packages/tools/contract.mjs';

const MANIFEST = JSON.parse(
  await readFile(new URL('../plugins/ai-picks/manifest.json', import.meta.url), 'utf8'),
);

// 权威来源：packages/sdk/host-contract.json（不再手抄白名单，见 AGENTS.md「与宿主契约对齐」）
const contract = await loadContract();

// 计划绑定的取值（.planning/2026-12-22-ai-picks.md Task 1 Step 2）
const EXPECTED_FEATURES = [
  'lifecycle',
  'operations',
  'commands',
  'storage',
  'net.request',
  'kugou.api',
  'playback.queues',
  'ui.sidebar',
  'ui.pages',
  'ui.settings',
  'ui.toast',
  'ui.state',
];

test('manifest pins the plan-bound values exactly', () => {
  assert.equal(MANIFEST.format, 'echomod');
  assert.equal(MANIFEST.schemaVersion, 1);
  assert.equal(MANIFEST.id, 'ai-picks');
  assert.equal(MANIFEST.name, 'AI 推歌');
  assert.equal(MANIFEST.version, '1.0.0');
  assert.equal(
    MANIFEST.description,
    '说一句话描述想听什么，AI 负责挑歌手、搜歌、去重打散成一队连播。只写临时播放队列，不碰收藏也不建歌单。自备 API Key。',
  );
  assert.equal(MANIFEST.author, 'Oneday5799');
  assert.equal(MANIFEST.license, 'MIT');
  assert.equal(MANIFEST.icon, 'icon.svg');
  assert.equal(MANIFEST.kind, 'qml-js');
  assert.equal(MANIFEST.entry, 'entry.mjs');
  assert.equal(MANIFEST.requires.hostVersion, '>=0.1.16');
  assert.equal(MANIFEST.requires.sdkVersion, '>=1.0.0 <2.0.0');
  // 未发布版本不得带 distribution（AGENTS.md）
  assert.equal(MANIFEST.distribution, undefined);
  assert.deepEqual(MANIFEST.capabilities, ['kugouApi', 'unrestrictedNetwork']);
  assert.deepEqual(MANIFEST.contexts, ['main']);
  assert.deepEqual(MANIFEST.tags, ['AI', '歌单', 'playlist']);
  // features 比内容而非顺序：后续任务的无害重排不该让门禁变红
  assert.deepEqual([...MANIFEST.requires.features].sort(), [...EXPECTED_FEATURES].sort());
});

test('every declared feature exists in the real host contract', () => {
  for (const feature of MANIFEST.requires.features) {
    assert.ok(contract.features.includes(feature), `feature not in host contract: ${feature}`);
  }
});

// 终审 S-1：capabilities 此前只钉字面值（:48），从不与宿主契约核验。宿主哪天收掉一条
// capability，测试全绿而装包直接判 incompatible —— 与 features 同处理。
test('every declared capability exists in the real host contract', () => {
  for (const capability of MANIFEST.capabilities) {
    assert.ok(
      contract.capabilities.includes(capability),
      `capability not in host contract: ${capability}`,
    );
  }
});

import {
  chatEndpoint,
  DEFAULT_SETTINGS,
  loadSettings,
  normalizeSettings,
  rawInputProblem,
  saveSettings,
  validateSettings,
} from '../plugins/ai-picks/src/config.ts';

const opOk = (result) => ({ state: 2, result });
const opFail = (message) => ({
  state: 3,
  result: undefined,
  errorMessage: message,
  errorCode: 'busy',
});

test('chatEndpoint accepts https and loopback only', () => {
  assert.equal(
    chatEndpoint('https://api.openai.com/v1/'),
    'https://api.openai.com/v1/chat/completions',
  );
  assert.equal(
    chatEndpoint('http://127.0.0.1:11434/v1'),
    'http://127.0.0.1:11434/v1/chat/completions',
  );
  assert.equal(
    chatEndpoint('http://localhost:8000/v1'),
    'http://localhost:8000/v1/chat/completions',
  );
  assert.equal(chatEndpoint('http://LOCALHOST:8000'), 'http://LOCALHOST:8000/chat/completions');
  // 大写协议名合法（RFC 3986 大小写不敏感），但明文仍然只放行真回环 host。
  assert.equal(chatEndpoint('HTTP://127.0.0.1'), 'HTTP://127.0.0.1/chat/completions');
  assert.equal(chatEndpoint('HTTP://evil.com'), null);
  assert.equal(chatEndpoint('http://[::1]:11434/v1'), 'http://[::1]:11434/v1/chat/completions');
  assert.equal(chatEndpoint('http://[::1]/v1'), 'http://[::1]/v1/chat/completions');
  assert.equal(chatEndpoint('http://example.com/v1'), null);
  assert.equal(chatEndpoint('ftp://127.0.0.1/v1'), null);
  assert.equal(chatEndpoint('not a url'), null);
  assert.equal(chatEndpoint(''), null);
  assert.equal(chatEndpoint('https://'), null);
});

/**
 * 这一组是「loopback only」这条性质的锁。只测「合法地址通过」是不够的：
 * 把判定换成对整串做子串匹配（/localhost|127\.0\.0\.1/.test(raw)）也能过前面那条用例，
 * 而那种实现会把 `localhost:11434@evil.com` 这种 userinfo 地址放行 —— 真 host 是 evil.com，
 * 明文请求带着用户的 API Key 就发出去了。所以这里逐条钉住「host 之外位置出现回环名必须拒」。
 */
test('chatEndpoint rejects host spoofing, dead ports and non-path bases', () => {
  assert.equal(chatEndpoint('http://localhost:11434@evil.com/v1'), null);
  assert.equal(chatEndpoint('http://127.0.0.1@evil.com/v1'), null);
  // 上面两条明文形态会被端口规则/回环等值判断顺带拦掉；只有这两条 https 形态
  // 是**单靠** authority 的 `@` 拒绝才拦得住的（把那一行改成恒不成立，只有它们会红）。
  assert.equal(chatEndpoint('https://token@api.example.com/v1'), null);
  assert.equal(chatEndpoint('https://api.example.com@token.example/v1'), null);
  assert.equal(chatEndpoint('http://localhost.evil.com/v1'), null);
  assert.equal(chatEndpoint('http://evil.com/?base=http://localhost'), null);
  assert.equal(chatEndpoint('http://evil.com/#localhost'), null);
  assert.equal(chatEndpoint('http://localhost#localhost'), null);
  assert.equal(chatEndpoint('http://2130706433/v1'), null);
  assert.equal(chatEndpoint('http://0.0.0.0:11434/v1'), null);
  assert.equal(chatEndpoint('http://localhost:99999999/v1'), null);
  assert.equal(chatEndpoint('http://localhost:abc/v1'), null);
  assert.equal(chatEndpoint('http://localhost:/v1'), null);
  assert.equal(chatEndpoint('http://[::1/v1'), null);
  // 方括号后不带冒号的残段（`[::1]65535`）必须拒 —— 钉的是「括号后只能是 :端口」那一行。
  assert.equal(chatEndpoint('http://[::1]65535/v1'), null);
  // 带端口且带锚点的形态：只有「raw 含 # 即拒」这一条规则会拦它，去掉那行它就会拼出端点。
  assert.equal(chatEndpoint('http://localhost:8000/v1#frag'), null);
  assert.equal(chatEndpoint('http://localhost:8000\\evil.com'), null);
  assert.equal(chatEndpoint('http://localhost:8000\\@evil.com/v1'), null);
  assert.equal(chatEndpoint('http://127.0.0.1:11434.evil.com/v1'), null);
  assert.equal(chatEndpoint('http://localhost%2fevil.com/v1'), null);
  // `%` 伪装的 https 形态：只有 authority 里禁 `%` 这条会拦（`localhost%40evil.com` 真 host 不是回环名，
  // 但 https 侧本来就放行任意 host，所以它属于「拼出个没人能连的地址」而非明文泄漏 —— 仍然该拒）。
  assert.equal(chatEndpoint('https://localhost%40evil.com/v1'), null);
  // 方括号只该装 IPv6；`[127.0.0.1]` 任何解析器都不认，放行等于给用户一个必死的配置。
  assert.equal(chatEndpoint('http://[127.0.0.1]:11434/v1'), null);
  assert.equal(chatEndpoint('http://127.1'), null);
  assert.equal(
    chatEndpoint('  http://localhost:11434/v1  '),
    'http://localhost:11434/v1/chat/completions',
  );
  assert.equal(chatEndpoint('https://evil.com/v1'), 'https://evil.com/v1/chat/completions');
});

/** 查询串必须原样留在末尾（Azure 一类 base 靠它），不能把 `/chat/completions` 拼进查询串里。 */
test('chatEndpoint keeps the query string after the appended path', () => {
  assert.equal(
    chatEndpoint('https://x.openai.azure.com/openai/deployments/d?api-version=2024-10-01'),
    'https://x.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-10-01',
  );
  assert.equal(
    chatEndpoint('http://localhost:11434/v1?k=1'),
    'http://localhost:11434/v1/chat/completions?k=1',
  );
});

/** 粘完整端点是常见误填：幂等返回，不能拼成 `…/chat/completions/chat/completions`。 */
test('chatEndpoint is idempotent on an already-complete endpoint', () => {
  assert.equal(
    chatEndpoint('https://api.openai.com/v1/chat/completions'),
    'https://api.openai.com/v1/chat/completions',
  );
  assert.equal(
    chatEndpoint('http://localhost:11434/v1/chat/completions/'),
    'http://localhost:11434/v1/chat/completions',
  );
  // 后缀带斜杠，所以点号形态的怪 host 必须照常拼后缀（若把后缀写成 `chat.completions` 就会原样放过）。
  assert.equal(
    chatEndpoint('https://chat.completions'),
    'https://chat.completions/chat/completions',
  );
  assert.equal(
    chatEndpoint('http://localhost:11434/v1/chat/completions?k=1'),
    'http://localhost:11434/v1/chat/completions?k=1',
  );
  // 终审 S-5：判定比小写、返回保留原样。有些兼容网关的路径确实是大写形态，
  // 把它当「没填完」再拼一段就变成 404；把它按判定结果抹平又擅自改了用户填的地址。
  assert.equal(
    chatEndpoint('https://api.openai.com/v1/Chat/Completions'),
    'https://api.openai.com/v1/Chat/Completions',
  );
});

test('normalizeSettings fills defaults and clamps numbers', () => {
  const got = normalizeSettings({
    apiBase: ' https://api.deepseek.com/v1 ',
    temperature: 9,
    size: -3,
  });
  assert.equal(got.apiBase, 'https://api.deepseek.com/v1');
  assert.equal(got.model, DEFAULT_SETTINGS.model);
  assert.equal(got.temperature, 2);
  assert.equal(got.size, 1);
  assert.equal(got.filterLanguage, true);
  assert.equal(normalizeSettings(undefined).apiBase, DEFAULT_SETTINGS.apiBase);
  assert.equal(normalizeSettings('nope').model, DEFAULT_SETTINGS.model);
  // 设置页要能显式关掉语言过滤，也允许负数温度被钳到 0，Key 必须去掉首尾空白再落盘。
  assert.equal(normalizeSettings({ filterLanguage: false }).filterLanguage, false);
  assert.equal(normalizeSettings({ temperature: -5 }).temperature, 0);
  assert.equal(normalizeSettings({ apiKey: '  sk-1  ' }).apiKey, 'sk-1');
});

test('validateSettings reports the first problem in Chinese', () => {
  assert.equal(validateSettings({ ...DEFAULT_SETTINGS, apiKey: '' }), '');
  assert.match(validateSettings({ ...DEFAULT_SETTINGS, apiBase: 'http://a.com' }), /https/);
  assert.match(validateSettings({ ...DEFAULT_SETTINGS, model: '   ' }), /Model/);
  assert.match(validateSettings({ ...DEFAULT_SETTINGS, model: '' }), /Model/);
  assert.match(validateSettings({ ...DEFAULT_SETTINGS, size: 500 }), /数量/);
  // 残缺对象也必须返回错误串，而不是抛 TypeError —— 设置页可能直接拿表单原值来问。
  assert.match(validateSettings({}), /API Base/);
  assert.match(validateSettings({ apiBase: 'http://localhost' }), /Model/);
  assert.match(validateSettings({ apiBase: 'http://localhost', model: 'm' }), /数量/);
  assert.match(
    validateSettings({
      apiBase: 'http://localhost',
      model: 'm',
      size: 1,
      apiKey: 'x'.repeat(4097),
    }),
    /API Key/,
  );
  // 整个 apiKey 字段缺失也必须给出结论而不是抛 TypeError —— 钉的是 keyLength 那行的类型兜底。
  assert.equal(validateSettings({ apiBase: 'http://localhost', model: 'm', size: 1 }), '');
});

test('loadSettings falls back to defaults instead of throwing', async () => {
  const reads = [];
  const spy = (result) => (key) => {
    reads.push(key);
    return result();
  };
  const bad = { io: { readValue: spy(() => opFail('Busy')) } };
  assert.deepEqual(await loadSettings(bad), DEFAULT_SETTINGS);
  const empty = { io: { readValue: spy(() => opOk(undefined)) } };
  assert.deepEqual(await loadSettings(empty), DEFAULT_SETTINGS);
  const stored = {
    io: { readValue: spy(() => opOk({ apiBase: ' http://127.0.0.1:11434 ', size: 999 })) },
  };
  const got = await loadSettings(stored);
  assert.equal(got.apiBase, 'http://127.0.0.1:11434');
  assert.equal(got.size, 100);
  // 三次读都必须落在 SETTINGS_KEY 上：换键名不会报错，只会让已存设置（含 Key）静默失效。
  assert.deepEqual(reads, ['settings', 'settings', 'settings']);
});

test('saveSettings validates, normalizes and persists under SETTINGS_KEY', async () => {
  const store = {};
  const writes = [];
  const ctx = {
    io: {
      readValue: () => opOk(undefined),
      writeValue: (key, value) => {
        writes.push(key);
        store[key] = value;
        return opOk(null);
      },
      removeValue: () => opOk(null),
    },
  };
  const problem = await saveSettings(ctx, {
    ...DEFAULT_SETTINGS,
    apiBase: 'http://evil.com',
  });
  assert.match(problem, /API Base/);
  assert.deepEqual(writes, []);

  assert.equal(
    await saveSettings(ctx, { ...DEFAULT_SETTINGS, apiBase: 'http://[::1]:11434/v1', size: 500 }),
    '',
  );
  assert.deepEqual(writes, ['settings']);
  assert.equal(store.settings.apiBase, 'http://[::1]:11434/v1');
  assert.equal(store.settings.size, 100);
  assert.equal(store.settings.model, DEFAULT_SETTINGS.model);
});

test('saveSettings reports a write failure instead of throwing', async () => {
  const ctx = {
    io: {
      readValue: () => opOk(undefined),
      writeValue: () => opFail('Disk full'),
      removeValue: () => opOk(null),
    },
  };
  assert.match(await saveSettings(ctx, DEFAULT_SETTINGS), /保存设置失败/);
});

import { parsePlan } from '../plugins/ai-picks/src/ai.ts';

test('parsePlan accepts plain JSON', () => {
  const plan = parsePlan('{"artists":["Radiohead","Nirvana"],"songs":[],"lang":"英语"}');
  assert.deepEqual(plan.artists, ['Radiohead', 'Nirvana']);
  assert.deepEqual(plan.songs, []);
  assert.equal(plan.lang, '英语');
});

test('parsePlan tolerates code fences and prose around the object', () => {
  const plan = parsePlan('好的：```json\n{"artists":["Beyond"]}\n```\n祝你听得开心');
  assert.deepEqual(plan.artists, ['Beyond']);
  assert.equal(plan.lang, '');
  // 围栏**之外**还有大括号时，必须先取围栏内容再找括号：否则会把 `{"note"…}` 到最后一个 `}` 的
  // 整段杂拼当 JSON，直接 bad-plan。这条钉的是 candidates() 的围栏候选（上面那条输入钉不住它）。
  const messy = parsePlan(
    '先看这个 {"note":"占位"} 再给你：```json\n{"artists":["Beyond"]}\n```\n完毕',
  );
  assert.deepEqual(messy.artists, ['Beyond']);
  // 围栏里压根不是 JSON、JSON 落在围栏**外**时，必须回退到括号跨度，不能抱着空围栏判 bad-plan。
  const outside = parsePlan('see ``` note ``` then {"artists":["A"]}');
  assert.deepEqual(outside.artists, ['A']);
  // 两个围栏（先说明、后答案）要逐个试：只取第一个围栏的话，`plan` 会把真答案挡在外面。
  const second = parsePlan('```txt\nplan``` ```json\n{"artists":["B"]}\n```');
  assert.deepEqual(second.artists, ['B']);
  // 先示例、后答案：围栏候选必须排在「最外层括号跨度」之前，否则示例对象会抢下答案位置。
  const example = parsePlan(
    '例子：{"artists":["示例"]} 说明文字 ```json\n{"artists":["Beyond"]}\n```',
  );
  assert.deepEqual(example.artists, ['Beyond']);
  // 第一个围栏是坏的、第二个才是正文：逐个围栏试才捡得回来（只认第一个围栏会直接 bad-plan）。
  const retry = parsePlan('```json\n{"artists": [} 抱歉重来\n```\n```json\n{"artists":["B"]}\n```');
  assert.deepEqual(retry.artists, ['B']);
});

/**
 * 合法 JSON ≠ 合法计划。`null` / `"好的"` / `3` 都能 parse 成功，要是当成答案收下，
 * 后面的真答案就没机会了 —— 用户看到的只是「没推出来」，而报错本该说清是解析失败。
 */
test('parsePlan skips candidates that parse to a primitive', () => {
  assert.deepEqual(parsePlan('```\nnull\n```\n{"artists":["A"]}').artists, ['A']);
  assert.deepEqual(parsePlan('```\n"好的"\n```\n{"artists":["B"]}').artists, ['B']);
  assert.deepEqual(parsePlan('```\n3\n```\n{"artists":["C"]}').artists, ['C']);
  assert.deepEqual(parsePlan('```true``` then {"artists":["D"]}').artists, ['D']);
  // 全是标量时仍然要报错，不能返回一份静默的空计划。
  assert.throws(() => parsePlan('```\nnull\n```'), /JSON 解析失败/);
});

test('parsePlan accepts a bare artist array', () => {
  assert.deepEqual(parsePlan('歌手：["A-Lin","徐佳莹"]').artists, ['A-Lin', '徐佳莹']);
});

test('parsePlan keeps string items and name fields of objects', () => {
  const plan = parsePlan('{"artists":[{"name":"陶喆"},{"artist":"方大同"},null,"周华健"]}');
  assert.deepEqual(plan.artists, ['陶喆', '方大同', '周华健']);
});

test('parsePlan keeps named songs and drops those without a title', () => {
  const plan = parsePlan(
    '{"artists":[],"songs":[{"title":"晴天","artist":"周杰伦"},{"song":"只此歌名"}]}',
  );
  assert.deepEqual(plan.songs, [
    { title: '晴天', artist: '周杰伦' },
    { title: '只此歌名', artist: '' },
  ]);
  // 上面那条输入里没有「只有歌手、没有歌名」的条目，所以它其实钉的是 `song` 别名，不是丢弃逻辑。
  // 这条才是：只有 artist 的项必须整条丢掉（去掉 `if (!title) return null;` 会多出一条 `{title:'',…}`）。
  const only = parsePlan('{"artists":[],"songs":[{"artist":"周杰伦"},{"title":"晴天"}]}');
  assert.deepEqual(only.songs, [{ title: '晴天', artist: '' }]);
  // 裸歌名同样能搜，不该因为没配对象就整条丢掉（歌手留空，由搜索层自己按歌名找）。
  const bare = parsePlan('{"artists":[],"songs":["晴天",{"title":"稻香"},"  "]}');
  assert.deepEqual(bare.songs, [
    { title: '晴天', artist: '' },
    { title: '稻香', artist: '' },
  ]);
});

test('parsePlan caps artists and songs', () => {
  const many = { artists: [], songs: [] };
  for (let i = 0; i < 40; i += 1) many.artists.push('S' + i);
  for (let i = 0; i < 40; i += 1) many.songs.push({ title: 'T' + i, artist: 'A' + i });
  const plan = parsePlan(JSON.stringify(many));
  assert.equal(plan.artists.length, 12);
  assert.equal(plan.songs.length, 10);
  // 只断言长度的话，「保留最后 12 个」也能过；而相关度从高到低是这份结果的立足点。
  assert.equal(plan.artists[0], 'S0');
  assert.equal(plan.artists[11], 'S11');
  assert.equal(plan.songs[0].title, 'T0');
  assert.equal(plan.songs[9].title, 'T9');
});

/** 重复歌手不是「多一个候选」，而是让搜索阶段白跑一整轮请求，所以必须在截断之前就去掉。 */
test('parsePlan dedupes artists before capping them', () => {
  const same = parsePlan(JSON.stringify({ artists: Array(40).fill('A') }));
  assert.deepEqual(same.artists, ['A']);
  const mixed = parsePlan(JSON.stringify({ artists: ['A', 'B', 'A', '', ' C ', 'B', 'C'] }));
  assert.deepEqual(mixed.artists, ['A', 'B', 'C']);
  // 先去重再截断：把两步顺序写反，前 12 项会被重复项占满，真歌手一个都进不来。
  const flooded = parsePlan(JSON.stringify({ artists: ['A', 'A', 'A', 'B', 'C'] }));
  assert.deepEqual(flooded.artists, ['A', 'B', 'C']);
});

test('parsePlan throws bad-plan on unusable content', () => {
  // 连括号都找不到 → 走「找不到成对的括号」分支（下面那条 /bad-plan/ 太宽，钉不住具体分支）。
  assert.throws(() => parsePlan('抱歉，我给不出具体名字'), /找不到成对的括号/);
  // 空围栏不该被当成候选：否则「有围栏但压根没有括号」会错报成「括号里解析失败」。
  assert.throws(() => parsePlan('好的 ```  ``` 没了'), /找不到成对的括号/);
  assert.throws(() => parsePlan(undefined), /bad-plan/);
  assert.throws(() => parsePlan(''), /bad-plan/);
  // 抠到了括号但括号里解析不动：钉的是「候选全都 JSON.parse 失败」那条分支，
  // 上面三条都走不到它（它们压根没有括号）。
  assert.throws(() => parsePlan('{"artists": [}'), /JSON 解析失败/);
  // 只读前 4000 个字符：噪声之后的 JSON 不该被翻出来，否则一条超长胡言就能把整段喂给 JSON.parse。
  assert.throws(() => parsePlan('x'.repeat(4200) + '{"artists":["A"]}'), /bad-plan/);
});

/**
 * 复审建议 4：`ai.ts:24` 的注释说 ECHO_LIMIT「与 http 错误的快照口径一致」，可这条一致性此前只有
 * http 分支有用例，两条 bad-plan 分支的截断长度没人钉 —— 把 ECHO_LIMIT 改成 2000，页面就会把
 * 一整屏模型胡言塞进错误横幅。这里把两条分支的回显长度都钉成精确值（字面 200 与 `ai.ts:25` 同值，
 * 改常量要连着改这条，属有意的高摩擦：ECHO_LIMIT 没导出，只为测试导出它不值得）。
 */
test('parsePlan echoes at most ECHO_LIMIT characters on both bad-plan branches', () => {
  const messageOf = (fn) => {
    try {
      fn();
    } catch (error) {
      return error.message;
    }
    throw new Error('expected parsePlan to throw');
  };
  assert.equal(
    messageOf(() => parsePlan('x'.repeat(2000))),
    'bad-plan: 回复里找不到成对的括号：' + 'x'.repeat(200),
  );
  // 有括号但解析不动：回显同样截到 200，且从括号本身开始（说明截的是 snippet 头部而不是尾巴）。
  assert.equal(
    messageOf(() => parsePlan('{' + 'y'.repeat(2000) + '}')),
    'bad-plan: 括号内的内容 JSON 解析失败：' + '{' + 'y'.repeat(199),
  );
});

import {
  artistMatches,
  bestArtistMatch,
  composeCandidates,
  filterLanguage,
  isKugouHash,
  normalizeKey,
  scoreSongHit,
  shuffle,
  uniqueCandidates,
} from '../plugins/ai-picks/src/picker.ts';

const SHUFFLE_ORDER = ['7', '2', '0', '3', '6', '5', '1', '4'];

const song = (overrides) => ({
  hash: 'a'.repeat(32),
  title: '完全占据',
  artist: 'Beyond',
  cover: '',
  durationMs: 254000,
  language: '粤语',
  artistHint: '',
  ...overrides,
});

test('normalizeKey strips separators used in band names', () => {
  assert.equal(normalizeKey(' Bon Jovi · 邦乔维 '), 'bonjovi邦乔维');
  assert.equal(normalizeKey(''), '');
  assert.equal(normalizeKey(undefined), '');
  assert.equal(normalizeKey('a/b (live)'), 'ablive');
});

test('artistMatches matches containment and shared tokens', () => {
  assert.ok(artistMatches(song({ artist: 'Beyond / 黄家驹' }), 'beyond'));
  assert.ok(artistMatches(song({ artist: 'Eason Chan' }), '陈奕迅 Eason'));
  assert.ok(artistMatches(song({ artist: 'Beyond' }), 'Beyond'));
  assert.ok(!artistMatches(song({ artist: 'Beyond' }), 'Beijing'));
  assert.ok(!artistMatches(song({ artist: '' }), 'Beyond'));
  assert.ok(!artistMatches(undefined, 'Beyond'));
});

/**
 * 终审 S-6 棘轮：`picker.ts:19` 的 SEPARATOR 与 `:29` 的 normalizeKey 字符类是逐字重复的两份
 * 正则（Task 5 已认定真重复并 defer 到本轮，本轮裁决仍不做「由同一份字符集生成」的重构——
 * 那要把字符类写成字符串再喂 new RegExp，转义面比现在更容易错）。
 * 替代方案是让它改一处就红：用两个导出的可观测行为分别探这两份集合。
 * - `strips` 读的是 normalizeKey 的删除集（它决定「同名/包含」判定看到什么）。
 * - `splits` 读的是 SEPARATOR 的切词集（它决定 namesMatch 第三条分词重叠能不能成立）。
 * 两者在实现里各走一条正则，谁也没借用谁，所以「只改一处」必然让二者对某个字符给出不同答案。
 */
const SEPARATORS_IN_USE = [
  ' ',
  '\t',
  '\n',
  '·',
  '・',
  ',',
  '，',
  '、',
  '&',
  '/',
  '\\',
  '|',
  '(',
  ')',
  '（',
  '）',
  '[',
  ']',
  '【',
  '】',
  "'",
  '"',
  '’',
  '-',
  '_',
];
/** 下一批最可能被加进来的候选：不钉死它们是不是分隔符，只钉两处必须同口径。 */
const SEPARATOR_CANDIDATES = SEPARATORS_IN_USE.concat([
  '~',
  '～',
  '+',
  '＋',
  ':',
  '：',
  ';',
  '；',
  '!',
  '！',
  '?',
  '？',
  '.',
  '。',
  '·',
  '×',
  // 复审建议 2：日中长音符与成对的弯引号/书名号是歌手名里下一批真要加的字符，
  // 表里没有就等于「只往一份正则里加」不会被行为棘轮抓到。
  'ー',
  '–',
  '—',
  '‘',
  '’',
  '“',
  '”',
  '《',
  '》',
  '「',
  '」',
  'x',
  '中',
  '1',
]);

test('SEPARATOR and normalizeKey stay in lockstep on every separator character', () => {
  const strips = (ch) => normalizeKey('a' + ch + 'b') === 'ab';
  // 短侧只有 1 字，namesMatch 的包含分支被 `>= 2` 挡掉，剩下的 true 只能来自分词重叠那条。
  const splits = (ch) => artistMatches(song({ artist: 'Ax' + ch + 'B' }), 'B');
  const label = (ch) => JSON.stringify(ch);
  for (const ch of SEPARATORS_IN_USE) {
    assert.ok(strips(ch), `normalizeKey must strip ${label(ch)}`);
    assert.ok(splits(ch), `SEPARATOR must split on ${label(ch)}`);
  }
  for (const ch of SEPARATOR_CANDIDATES) {
    assert.equal(
      strips(ch),
      splits(ch),
      `separator sets diverge on ${label(ch)} — fix both picker.ts:19 and picker.ts:29`,
    );
  }
});

/**
 * 复审建议 2 的另一半：行为棘轮只能覆盖测试字母表里的字符，「新增一个不在表里的字符且只加进一份正则」
 * 照样全绿。所以再加一条源文本断言 —— 这两份字符类现在逐字节相同，那就让「不同」当场红，
 * 不必把实现合并成 `new RegExp` 共享字符串（控制者拒绝 S-6 原方案的理由见台账 Ruling 55）。
 * 它同时兜住「有人把字符类拆成多行」这种让棘轮失效的形态：抓不到字面串就直接报找不到。
 */
test('the two separator character classes in picker.ts are the same literal', async () => {
  const source = await readFile(
    new URL('../plugins/ai-picks/src/picker.ts', import.meta.url),
    'utf8',
  );
  const separator = source.match(/const SEPARATOR = \/(\[[^\n]*\])\+\//);
  const stripper = source.match(/\.replace\(\/(\[[^\n]*\])\/g, ''\)/);
  assert.ok(separator, 'SEPARATOR literal not found on one line in picker.ts');
  assert.ok(stripper, 'normalizeKey strip literal not found on one line in picker.ts');
  assert.equal(separator[1], stripper[1]);
});

test('bestArtistMatch prefers exact, then containment, then null', () => {
  const pool = [
    { id: '1', name: '阿信' },
    { id: '2', name: '五月天' },
  ];
  assert.equal(bestArtistMatch('五月天', pool), '2');
  assert.equal(bestArtistMatch('五月天(A-STONE)', pool), '2');
  // 单字查询只做整串同名：允许包含会把「信」认成「阿信」，那是两个人。
  assert.equal(bestArtistMatch('信', pool), null);
  assert.equal(bestArtistMatch('信', [{ id: '9', name: '信' }]), '9');
  assert.equal(bestArtistMatch('徐佳莹', []), null);
  assert.equal(bestArtistMatch('', pool), null);
  assert.equal(bestArtistMatch('陈奕迅', [{ id: '7', name: 'Eason Chan 陈奕迅' }]), '7');
  // 同名与包含同时命中时必须取完全同名那条：官方号、翻唱号都「包含」本名。
  assert.equal(
    bestArtistMatch('五月天', [
      { id: '1', name: '五月天官方' },
      { id: '2', name: '五月天' },
    ]),
    '2',
  );
  assert.equal(bestArtistMatch('a', null), null);
  assert.equal(bestArtistMatch('a', [null, { id: '', name: 'a' }, { id: '5', name: 'a' }]), '5');
});

test('scoreSongHit rewards exact title then artist agreement', () => {
  const target = song({ title: '晴天', artist: '周杰伦' });
  assert.ok(scoreSongHit(target, '晴天', '周杰伦') > scoreSongHit(target, '晴天', '蔡依林'));
  assert.ok(scoreSongHit(song({ title: '晴天 (Live)' }), '晴天', '周杰伦') >= 50);
  assert.ok(scoreSongHit(song({ title: '安静' }), '晴天', '周杰伦') < 50);
  assert.equal(scoreSongHit(target, '', ''), 0);
  // 钉住分值本身：只比大小的话，「完全同名」和「互相包含」给同一个分也能过。
  assert.equal(scoreSongHit(target, '晴天', '周杰伦'), 140);
  assert.equal(scoreSongHit(target, '晴天', ''), 100);
  // 括号里的版本后缀该视作同名，否则「Live/Remix」一律掉到 50 分，点名的歌就找不回来了。
  assert.equal(
    scoreSongHit(song({ title: '晴天 (Live)', artist: '周杰伦' }), '晴天', '蔡依林'),
    100,
  );
  // 50 这一档（标题互相包含）是点名列 `SONG_HIT_MIN` 唯一的放行线：不钉分值，删掉整条包含分支也没人红。
  assert.equal(scoreSongHit(song({ title: '晴天 现场版', artist: '周杰伦' }), '晴天', ''), 50);
  assert.equal(scoreSongHit(song({ title: '晴' }), '晴天', ''), 50);
});

test('uniqueCandidates drops repeat hashes, repeat names and bad hashes', () => {
  const list = [
    song({ hash: '1'.repeat(32) }),
    song({ hash: '2'.repeat(32) }),
    song({ hash: '1'.repeat(32), title: '别的歌' }),
    song({ hash: '3'.repeat(32), artist: 'other' }),
  ];
  assert.deepEqual(
    uniqueCandidates(list).map((x) => x.hash),
    ['1'.repeat(32), '3'.repeat(32)],
  );
  assert.deepEqual(uniqueCandidates([]), []);
  assert.deepEqual(uniqueCandidates([null, undefined]), []);
  // 同一个 hash 换种大小写还是同一首歌（酷狗不同接口的大小写不统一），否则会占两个名额。
  assert.equal(
    uniqueCandidates([
      song({ hash: 'A1'.padEnd(32, 'f'), title: '甲' }),
      song({ hash: 'a1'.padEnd(32, 'F'), title: '乙' }),
    ]).length,
    1,
  );
  // 不是 32 位十六进制的 hash 会把整批入队带崩，必须在这儿就剔掉。
  assert.deepEqual(
    uniqueCandidates([song({ hash: 'zz'.repeat(16) }), song({ hash: 'f'.repeat(32) })]),
    [song({ hash: 'f'.repeat(32) })],
  );
  // 空壳行（既没标题也没歌手）不能互相吞：那是两首歌，不是一个名字。
  assert.equal(
    uniqueCandidates([
      song({ hash: '7'.repeat(32), title: '', artist: '' }),
      song({ hash: '8'.repeat(32), title: '', artist: '' }),
    ]).length,
    2,
  );
});

test('filterLanguage falls back to unfiltered when nothing survives', () => {
  const list = [
    song({ hash: '1'.repeat(32), language: '国语' }),
    song({ hash: '2'.repeat(32), language: '粤语' }),
  ];
  assert.deepEqual(
    filterLanguage(list, '粤语', true).map((x) => x.hash),
    ['2'.repeat(32)],
  );
  assert.equal(filterLanguage(list, '', true).length, 2);
  assert.equal(filterLanguage(list, '韩语', true).length, 2);
  assert.equal(filterLanguage(list, '粤语', false).length, 2);
  // 宿主的 language 常是「粤语/国语」这种复合串；只按相等匹配就一条不剩，然后整批原样放行，等于没过滤。
  assert.deepEqual(
    filterLanguage(
      [
        song({ hash: '4'.repeat(32), language: '粤语/国语' }),
        song({ hash: '5'.repeat(32), language: '国语' }),
      ],
      '粤语',
      true,
    ).map((x) => x.hash),
    ['4'.repeat(32)],
  );
});

test('shuffle is deterministic for a given rng and preserves membership', () => {
  const list = [];
  for (let i = 0; i < 8; i += 1) list.push(song({ hash: String(i).padStart(32, '0') }));
  let seed = 5;
  const rng = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const out = shuffle(list, rng);
  assert.equal(out.length, 8);
  assert.notEqual(out[0].hash, list[0].hash);
  assert.deepEqual(out.map((x) => x.hash).sort(), list.map((x) => x.hash).sort());
  // 钉住具体顺序：只断言「是个置换」的话，取随机数的下标差一位（分布偏斜）也照样能过。
  assert.deepEqual(
    out.map((x) => x.hash[31]),
    SHUFFLE_ORDER,
  );
  // 不传随机源时走 Math.random：不能抛异常，也不能改原数组。
  assert.equal(shuffle(list).length, 8);
  assert.equal(list[0].hash, '0'.padStart(32, '0'));
});

test('composeCandidates dedupes, shuffles and truncates to size', () => {
  const list = [];
  for (let i = 0; i < 50; i += 1)
    list.push(
      song({
        hash: String(i).padStart(32, '0'),
        title: '歌' + i,
        language: i % 2 ? '粤语' : '国语',
      }),
    );
  const out = composeCandidates(list, { size: 10 }, () => 0.5);
  assert.equal(out.length, 10);
  assert.equal(new Set(out.map((x) => x.hash)).size, 10);
  // Task 6 传的就是 undefined，缺省随机源不能让编排层抛异常。
  assert.equal(composeCandidates(list, { size: 10 }, undefined).length, 10);
  // size 坏值兜到 1：用户点一次「换一批」至少要有歌可播，也不能偷偷给他 30 首。
  assert.equal(composeCandidates(list, { size: 0 }).length, 1);
  assert.equal(composeCandidates(list, {}).length, 1);
  assert.equal(composeCandidates(list, { size: 'nope' }).length, 1);
  assert.equal(composeCandidates(list, { size: 7.4 }).length, 7);
  // 语言过滤已经前移到调用方，这里不该再按多数派偷偷收窄。
  assert.equal(new Set(composeCandidates(list, { size: 50 }).map((x) => x.language)).size, 2);
  // compose 自己还要再去重一次：调用方是把几批搜索结果直接拼起来的，重复项漏进来就会占掉名额。
  const dirty = list.concat(list.slice(0, 5));
  const clean = composeCandidates(dirty, { size: 100 }, () => 0.5);
  assert.equal(clean.length, 50);
  assert.equal(new Set(clean.map((x) => x.hash)).size, 50);
});

test('isKugouHash accepts exactly 32 hex characters', () => {
  assert.ok(isKugouHash('A1b2C3'.padEnd(32, '0')));
  assert.ok(!isKugouHash('too-short'));
  assert.ok(!isKugouHash('g'.repeat(32)));
  assert.ok(!isKugouHash(''));
  assert.ok(!isKugouHash(undefined));
  // 前后必须有锚：少了 `$`，33 个十六进制字符也能带着合法前缀过关。
  assert.ok(!isKugouHash('f'.repeat(33)));
  assert.ok(!isKugouHash('x' + 'f'.repeat(32)));
});

import { buildRequestBody, requestPlan, SYSTEM_PROMPT } from '../plugins/ai-picks/src/ai.ts';

function opResult(value) {
  return { state: 2, result: value, errorMessage: '', errorCode: '' };
}
function opFailure(code, message) {
  return { state: 3, result: undefined, errorMessage: message, errorCode: code };
}
/** 宿主的 ctx.net.request 同步返回 operation，由 awaitOperation 按 state 结算。 */
function hostNet(handler) {
  const calls = [];
  return {
    calls,
    ctx: {
      net: {
        request(options) {
          calls.push(options);
          return handler ? handler(options) : opFailure('Network', 'boom');
        },
      },
    },
  };
}

test('buildRequestBody sends an OpenAI compatible chat request', () => {
  const body = buildRequestBody('通勤要提神的老爵士', {
    ...DEFAULT_SETTINGS,
    model: 'deepseek-chat',
    temperature: 0.2,
  });
  assert.equal(body.model, 'deepseek-chat');
  assert.equal(body.temperature, 0.2);
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[0].content, SYSTEM_PROMPT);
  assert.equal(body.messages[1].role, 'user');
  assert.equal(body.messages[1].content, '通勤要提神的老爵士');
});

test('requestPlan rejects no-key before touching the network', async () => {
  const { ctx, calls } = hostNet(null);
  await assert.rejects(requestPlan(ctx, { ...DEFAULT_SETTINGS, apiKey: '' }, 'x'), (error) => {
    assert.equal(error.kind, 'no-key');
    return true;
  });
  assert.equal(calls.length, 0);
});

test('requestPlan rejects a non-https base before touching the network', async () => {
  const { ctx, calls } = hostNet(null);
  await assert.rejects(
    requestPlan(ctx, { ...DEFAULT_SETTINGS, apiKey: 'k', apiBase: 'http://a.com/v1' }, 'x'),
    (error) => {
      assert.equal(error.kind, 'bad-base');
      assert.equal(error.detail, 'http://a.com/v1');
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test('requestPlan posts bearer auth to chat/completions and parses the plan', async () => {
  const { ctx, calls } = hostNet(() =>
    opResult({
      status: 200,
      data: { choices: [{ message: { content: '{"artists":["Beyond"]}' } }] },
    }),
  );
  const plan = await requestPlan(ctx, { ...DEFAULT_SETTINGS, apiKey: 'sk-test' }, '来点粤语摇滚');
  assert.deepEqual(plan.artists, ['Beyond']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.Authorization, 'Bearer sk-test');
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.equal(calls[0].responseType, 'json');
  assert.equal(calls[0].timeoutMs, 45000);
  assert.equal(calls[0].maxResponseBytes, 1024 * 1024);
  assert.equal(calls[0].body.messages[1].content, '来点粤语摇滚');
});

test('requestPlan classifies transport failure and http status separately', async () => {
  const down = hostNet(() => opFailure('Network', 'Connection refused'));
  await assert.rejects(
    requestPlan(down.ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    (e) => e.kind === 'net' && /Connection refused/.test(e.detail),
  );

  // 超时与连不上必须是两条能分开的 detail，否则界面上那句「超过 45 秒」永远出不来。
  const timed = hostNet(() => opFailure('Timeout', 'HTTP request timed out'));
  await assert.rejects(
    requestPlan(timed.ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    (e) => e.kind === 'net' && /Timeout/.test(e.detail) && /timed out/.test(e.detail),
  );
  await assert.rejects(
    requestPlan(down.ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    (e) => !/Timeout/.test(e.detail),
  );

  const denied = hostNet(() => opResult({ status: 401, data: { error: { message: 'bad key' } } }));
  await assert.rejects(
    requestPlan(denied.ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    (e) => e.kind === 'http' && /401/.test(e.detail) && /bad key/.test(e.detail),
  );
});

test('requestPlan keeps http detail readable for odd error bodies', async () => {
  const empty = hostNet(() => opResult({ status: 503 }));
  await assert.rejects(
    requestPlan(empty.ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    (e) => e.kind === 'http' && e.detail === 'HTTP 503',
  );

  const huge = hostNet(() => opResult({ status: 500, data: 'e'.repeat(2000) }));
  await assert.rejects(
    requestPlan(huge.ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    // 终审 S-4 的后半：原来只断 `<= 209`，把回显窗口从 200 改成 2000 也照样绿。
    // 现在钉死长度 —— 与 `ai.ts:236` 用的是同一个 ECHO_LIMIT，改常量必须连带改这里，
    // 不能再让「注释说与快照口径一致」单独承重。
    (e) => e.kind === 'http' && e.detail === 'HTTP 500 ' + 'e'.repeat(200),
  );

  // 宿主把 operation 结算成 undefined 时，不能抛裸 TypeError。
  const shape = hostNet(() => opResult(undefined));
  await assert.rejects(
    requestPlan(shape.ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    (e) => e.kind === 'http' && e.detail === 'HTTP 0',
  );
});

test('requestPlan reports missing content as bad-json', async () => {
  const { ctx } = hostNet(() => opResult({ status: 200, data: { choices: [] } }));
  await assert.rejects(
    requestPlan(ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    (e) => e.kind === 'bad-json',
  );
});

/** 密钥只该出现在 Authorization 头里：任何一条失败文案都不能把它带出来。 */
test('requestPlan keeps the api key out of every failure message', async () => {
  const cases = [
    () => opFailure('Network', 'Connection refused'),
    () => opResult({ status: 401, data: 'unauthorized' }),
    () => opResult({ status: 200, data: { choices: [] } }),
    () =>
      opResult({ status: 200, data: { choices: [{ message: { content: '模型随口说了句话' } }] } }),
  ];
  for (const make of cases) {
    const { ctx } = hostNet(make);
    const err = await requestPlan(ctx, { ...DEFAULT_SETTINGS, apiKey: 'sk-topsecret' }, 'x').then(
      () => null,
      (e) => e,
    );
    assert.ok(err, 'expected a rejection');
    assert.equal(String(err.message).indexOf('sk-topsecret'), -1);
    assert.equal(String(err.detail).indexOf('sk-topsecret'), -1);
  }
  const noKey = await requestPlan(
    hostNet(() => opResult({ status: 200, data: {} })).ctx,
    { ...DEFAULT_SETTINGS, apiKey: '', apiBase: 'http://evil' },
    'x',
  ).then(
    () => null,
    (e) => e,
  );
  assert.equal(noKey.kind === 'no-key' || noKey.kind === 'bad-base', true);
  assert.equal(String(noKey.detail).indexOf('sk-topsecret'), -1);
});

test('requestPlan surfaces parser failure as bad-plan', async () => {
  const { ctx } = hostNet(() =>
    opResult({ status: 200, data: { choices: [{ message: { content: '抱歉，我不确定' } }] } }),
  );
  await assert.rejects(
    requestPlan(ctx, { ...DEFAULT_SETTINGS, apiKey: 'k' }, 'x'),
    (e) => e.kind === 'bad-plan',
  );
});

import {
  collectCandidates,
  resolvePlanCandidates,
  toCandidate,
} from '../plugins/ai-picks/src/kugou.ts';

const hex = (seed) => String(seed).padEnd(32, '0');

function kugouRow(seed, title, artist, albumId) {
  return {
    id: albumId || 'mix-' + seed,
    hash: hex(seed),
    title: title,
    artists: [{ id: 'a1', name: artist }],
    album_id: 'al' + seed,
    album_title: '专辑',
    duration_ms: 240000,
    cover_url: 'https://img/1.jpg',
    privilege: null,
  };
}

function hostKugou(script) {
  const calls = [];
  return {
    calls,
    ctx: {
      kugou: {
        request(method, args) {
          calls.push({ method, args });
          const value = typeof script === 'function' ? script(method, args, calls.length) : script;
          // 宿主的 request 返回 operation，不是 Promise：awaitOperation 读的是 state / result / errorMessage。
          // 用 thenable 假装 Promise 会让每个 awaitOperation 都抛错，测试却在另一条路径上「通过」。
          if (value && value.__fail) {
            return {
              state: 3,
              result: undefined,
              errorMessage: value.__fail,
              errorCode: value.__code || 'busy',
            };
          }
          return { state: 2, result: value };
        },
      },
    },
  };
}

test('toCandidate flattens a kugou song row', () => {
  const got = toCandidate(kugouRow('ab', '晴天', '周杰伦'), '周杰伦');
  assert.equal(got.hash, hex('ab'));
  assert.equal(got.title, '晴天');
  assert.equal(got.artist, '周杰伦');
  assert.equal(got.durationMs, 240000);
  assert.equal(got.cover, 'https://img/1.jpg');
  assert.equal(toCandidate(null, 'x'), null);
  assert.equal(toCandidate({ hash: 'not-a-hash', title: 'x', artists: [] }, 'x'), null);
});

test('collectCandidates resolves artists then pulls hot songs', async () => {
  const { ctx, calls } = hostKugou((method, args) => {
    if (method === 'search' && args.kind === 'artist') {
      return { kind: 'artists', page: { items: [{ id: '9527', name: 'Beyond' }] } };
    }
    if (method === 'artistSongs')
      return {
        items: [kugouRow('b1', '海阔天空', 'Beyond'), kugouRow('b2', '光辉岁月', 'Beyond')],
      };
    return { items: [] };
  });
  const got = await collectCandidates(ctx, { artists: ['Beyond'], songs: [], lang: '粤语' });
  assert.equal(got.candidates.length, 2);
  assert.deepEqual(
    calls.map((c) => c.method),
    ['search', 'artistSongs'],
  );
  assert.equal(calls[1].args.sort, 'hot');
  assert.equal(calls[1].args.artistId, '9527');
});

test('collectCandidates falls back to song search when the artist is not found', async () => {
  const { ctx, calls } = hostKugou((method, args) => {
    if (method === 'search' && args.kind === 'artist')
      return { kind: 'artists', page: { items: [] } };
    if (method === 'search' && args.kind === 'song')
      return { kind: 'songs', page: { items: [kugouRow('c1', '冷门歌', '冷门歌手')] } };
    return { items: [] };
  });
  const got = await collectCandidates(ctx, { artists: ['冷门歌手'], songs: [], lang: '' });
  assert.equal(got.candidates.length, 1);
  assert.deepEqual(
    calls.map((c) => [c.method, c.args.kind]),
    [
      ['search', 'artist'],
      ['search', 'song'],
    ],
  );
});

test('collectCandidates keeps going when one artist fails', async () => {
  const { ctx, calls } = hostKugou((method, args) => {
    if (method === 'search') return { __fail: 'rate limited', __code: '4291' };
    return { items: [] };
  });
  const got = await collectCandidates(ctx, { artists: ['A', 'B'], songs: [], lang: '' });
  assert.deepEqual(got.candidates, []);
  assert.equal(got.succeeded, 0);
  assert.equal(got.requested, 2);
  assert.equal(calls.length, 2);
});

test('collectCandidates resolves named songs with best-match scoring', async () => {
  const { ctx, calls } = hostKugou((method, args) => {
    if (method === 'search' && args.kind === 'artist')
      return { kind: 'artists', page: { items: [] } };
    if (method === 'search' && args.kind === 'song') {
      return {
        kind: 'songs',
        page: { items: [kugouRow('d1', '安静', '周杰伦'), kugouRow('d2', '晴天', '周杰伦')] },
      };
    }
    return { items: [] };
  });
  const got = await collectCandidates(ctx, {
    artists: [],
    songs: [{ title: '晴天', artist: '周杰伦' }],
    lang: '',
  });
  assert.deepEqual(
    got.candidates.map((c) => c.title),
    ['晴天'],
  );
  assert.equal(calls.length, 1);
});

test('resolvePlanCandidates enriches language through songPrivileges', async () => {
  const asked = [];
  const { ctx } = hostKugou((method, args) => {
    if (method === 'songPrivileges') {
      asked.push(args.resources.length);
      return [
        { hash: hex('e1'), language: '粤语' },
        { hash: hex('e2'), language: '国语' },
      ];
    }
    if (method === 'search' && args.kind === 'artist')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    if (method === 'artistSongs')
      return { items: [kugouRow('e1', '岁月如歌', '陈奕迅'), kugouRow('e2', 'K歌之王', '陈奕迅')] };
    return { items: [] };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '粤语' },
    { size: 10, filterLanguage: true },
  );
  assert.deepEqual(
    out.candidates.map((c) => c.hash),
    [hex('e1')],
  );
  assert.equal(out.requested, 1);
  // 分块默认值不能是摆设：丢掉 `|| DEFAULT_OPTIONS.privilegeChunk` 后 chunk 变成 undefined，
  // 一次问一首会把 30 首压成 30 个请求，界面上就是平白多出来的几秒等待。
  assert.deepEqual(asked, [2]);
});

/**
 * 终审 S-3：开关关掉的是「花一次网络往返去补语种」这件事本身，不只是「补完不过滤」。
 * kugou.ts 里 attachLanguages 与 filterLanguage 同处一个 `if`，把条件写成
 * `settings.filterLanguage !== false || true` 之类仍能过上一条用例，这里专门盯假分支：
 * 一轮 30 首就是 1 个多余请求，用户等的是它。
 */
test('resolvePlanCandidates skips songPrivileges entirely when the language filter is off', async () => {
  const { ctx, calls } = hostKugou((method, args) => {
    if (method === 'search' && args.kind === 'artist')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    if (method === 'artistSongs')
      return { items: [kugouRow('e1', '岁月如歌', '陈奕迅'), kugouRow('e2', 'K歌之王', '陈奕迅')] };
    if (method === 'songPrivileges') return [{ hash: hex('e1'), language: '粤语' }];
    return { items: [] };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '粤语' },
    { size: 10, filterLanguage: false },
  );
  assert.equal(calls.filter((call) => call.method === 'songPrivileges').length, 0);
  // 不补语种也不能顺手把候选丢了：两首都得留在列表里（语种为空 → 无命中 → 原样放行）。
  assert.deepEqual(out.candidates.map((c) => c.hash).sort(), [hex('e1'), hex('e2')].sort());
});
/** 并发上限必须真的起作用：把 `concurrency` 变成摆设的实现在这里会被抓（peak === 1）。 */
test('collectCandidates keeps artist work inside the concurrency bound and in plan order', async () => {
  let inflight = 0;
  let peak = 0;
  const names = [];
  const ctx = {
    kugou: {
      request(method, args) {
        inflight += 1;
        if (inflight > peak) peak = inflight;
        // 越靠后的歌手回得越快：完成顺序与计划顺序相反，才能真正钉住「按输入序号回收」。
        const rank = '甲乙丙丁戊己'.indexOf(String(args.keyword));
        const value =
          method === 'search'
            ? { kind: 'artists', page: { items: [{ id: 'x' + rank, name: args.keyword }] } }
            : {
                // hash 必须是 32 位十六进制，所以按歌手编号发一个合法 seed。
                items: [kugouRow(String(11 + rank), '一首', args.keyword)],
              };
        return {
          state: 2,
          // 慢响应才会把「串行」和「并发」区分开；awaitOperation 会把这个 Promise 等掉。
          result: new Promise((resolve) => {
            setTimeout(
              () => {
                inflight -= 1;
                resolve(value);
              },
              14 - rank * 2,
            );
          }),
        };
      },
    },
  };
  const plan = { artists: ['甲', '乙', '丙', '丁', '戊', '己'], songs: [], lang: '' };
  const got = await collectCandidates(ctx, plan, { concurrency: 2 });
  assert.ok(peak >= 2, 'concurrency is dead: ' + peak);
  assert.ok(peak <= 2, 'concurrency exceeded: ' + peak);
  assert.equal(got.requested, 6);
  assert.equal(got.succeeded, 6);
  names.push(...got.candidates.map((c) => c.artistHint));
  assert.deepEqual(names, ['甲', '乙', '丙', '丁', '戊', '己']);
});

/**
 * README 功能节与局限 2/6 把「每位最多留 5 条」写成了对用户的承诺（也直接决定填 100 为何凑不满），
 * 但这条上限此前没有任何用例钉着 —— 终审 S-7 只把它具名成 `PER_ARTIST_KEEP` 还不够，
 * 改成 6 或 50 都能让 README 变假话。两条路径都要过这个闸：匹配上的与「整位都没匹配上」的兜底。
 */
test('collectCandidates keeps at most five songs per artist on both paths', async () => {
  const rows = (n, artist) => {
    const out = [];
    for (let i = 0; i < n; i += 1) {
      out.push(kugouRow('a' + i, '歌' + i, typeof artist === 'function' ? artist(i) : artist));
    }
    return { items: out };
  };
  const ARTISTS = { kind: 'artists', page: { items: [{ id: '5', name: 'Beyond' }] } };
  const matched = hostKugou((method) => {
    if (method === 'search') return ARTISTS;
    if (method === 'artistSongs') return rows(9, 'Beyond');
    return { items: [] };
  });
  const hit = await collectCandidates(matched.ctx, { artists: ['Beyond'], songs: [], lang: '' });
  // 9 条全匹配 → 上限必须真的咬下去，否则这里会是 9。
  assert.equal(hit.candidates.length, 5, 'matched rows must be capped at PER_ARTIST_KEEP');
  assert.deepEqual(
    hit.candidates.map((c) => c.title),
    ['歌0', '歌1', '歌2', '歌3', '歌4'],
  );

  // 兜底路径（署名全对不上 → 原样留前 5 条）受同一个上限约束。
  const fallback = hostKugou((method) => {
    if (method === 'search') return ARTISTS;
    if (method === 'artistSongs') return rows(9, (i) => '路人' + i);
    return { items: [] };
  });
  const miss = await collectCandidates(fallback.ctx, { artists: ['Beyond'], songs: [], lang: '' });
  assert.equal(miss.candidates.length, 5, 'fallback rows must be capped at PER_ARTIST_KEEP');
});

/** 歌手署名写法对不上是常态：一条都不匹配时不能整位歌手空手而归，匹配得上时也不能把别人的歌混进来。 */
test('collectCandidates filters by artist name but still falls back to raw rows', async () => {
  const picky = hostKugou((method) => {
    if (method === 'search')
      return { kind: 'artists', page: { items: [{ id: '5', name: 'Beyond' }] } };
    if (method === 'artistSongs')
      return {
        items: [kugouRow('b1', '海阔天空', 'Beyond'), kugouRow('b2', '光辉岁月', '其他人')],
      };
    return { items: [] };
  });
  const got = await collectCandidates(picky.ctx, { artists: ['Beyond'], songs: [], lang: '' });
  assert.deepEqual(
    got.candidates.map((c) => c.title),
    ['海阔天空'],
  );
  const nobody = hostKugou((method) => {
    if (method === 'search')
      return { kind: 'artists', page: { items: [{ id: '5', name: 'Beyond' }] } };
    if (method === 'artistSongs') return { items: [kugouRow('f1', '海阔天空', '未知署名')] };
    return { items: [] };
  });
  const elseGot = await collectCandidates(nobody.ctx, { artists: ['Beyond'], songs: [], lang: '' });
  assert.deepEqual(
    elseGot.candidates.map((c) => c.title),
    ['海阔天空'],
  );
});

/** songPrivileges 是补充信息，不是必要条件：它挂了也不能把已经搜到的歌一起赔进去。 */
test('resolvePlanCandidates keeps candidates when songPrivileges fails', async () => {
  const { ctx } = hostKugou((method) => {
    if (method === 'songPrivileges') return { __fail: 'boom' };
    if (method === 'search')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    if (method === 'artistSongs')
      return { items: [kugouRow('e1', '岁月如歌', '陈奕迅'), kugouRow('e2', 'K歌之王', '陈奕迅')] };
    return { items: [] };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '粤语' },
    { size: 10, filterLanguage: true },
  );
  assert.equal(out.candidates.length, 2);
});

/** 点名的歌搜不到就留空：阈值一旦形同虚设，用户要的「晴天」会被无关歌顶替着塞进队列。 */
test('collectCandidates drops a named song when no search row is close enough', async () => {
  const { ctx } = hostKugou((method) => {
    if (method === 'search')
      return { kind: 'songs', page: { items: [kugouRow('d3', '完全无关', '路人甲')] } };
    return { items: [] };
  });
  const got = await collectCandidates(ctx, {
    artists: [],
    songs: [{ title: '晴天', artist: '周杰伦' }],
    lang: '',
  });
  assert.deepEqual(got.candidates, []);
  assert.equal(got.requested, 1);
  assert.equal(got.succeeded, 1);
});

/** succeeded 记的是「这一位的接口通了」，不是「拿到歌了」：混用会让健康的酷狗被报成没启动。 */
test('collectCandidates counts an artist that answered with nothing as succeeded', async () => {
  const { ctx } = hostKugou(() => ({ items: [] }));
  const got = await collectCandidates(ctx, { artists: ['查无此人'], songs: [], lang: '' });
  assert.deepEqual(got.candidates, []);
  assert.equal(got.requested, 1);
  // 「答了但没货」必须算通了：Task 8 用 `requested > 0 && succeeded === 0` 断言「酷狗本地接口
  // 没回应」，把空结果也记成失败会让一台正常运行的酷狗收到完全错误的提示。
  assert.equal(got.succeeded, 1);
});

/** 反过来的一半：真的连不上时必须报 0，否则「接口没启动」这条提示永远出不来。 */
test('collectCandidates counts an artist whose requests never answered as not succeeded', async () => {
  const { ctx } = hostKugou(() => ({ __fail: 'connection refused', __code: 'Network' }));
  const got = await collectCandidates(ctx, { artists: ['陈奕迅'], songs: [], lang: '' });
  assert.deepEqual(got.candidates, []);
  assert.equal(got.requested, 1);
  assert.equal(got.succeeded, 0);
});

/**
 * 语种批次半途失败必须退回「全体未知」：只放弃当前一片的话，已补上的那一片独享命中机会，
 * `filterLanguage` 见有命中就只回命中项，比整体失败还窄。这条与上一条一起把口径钉死。
 */
test('resolvePlanCandidates treats a half-failed language batch as unknown for everyone', async () => {
  let priv = 0;
  const { ctx } = hostKugou((method, args) => {
    if (method === 'songPrivileges') {
      priv += 1;
      if (priv === 1) return [{ hash: hex('e1'), language: '粤语' }];
      return { __fail: 'boom' };
    }
    if (method === 'search' && args.kind === 'artist')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    if (method === 'artistSongs')
      return { items: [kugouRow('e1', '岁月如歌', '陈奕迅'), kugouRow('e2', 'K歌之王', '陈奕迅')] };
    return { items: [] };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '粤语' },
    { size: 10, filterLanguage: true },
    { privilegeChunk: 1 },
  );
  assert.equal(priv, 2);
  assert.equal(out.candidates.length, 2);
});

/** 坏分块值不能让 `start += size` 原地打转 —— QuickJS 里没有「稍后报错」，只有整页冻死。 */
test(
  'resolvePlanCandidates survives a nonsense language chunk size',
  { timeout: 5000 },
  async () => {
    let priv = 0;
    const { ctx } = hostKugou((method, args) => {
      if (method === 'songPrivileges') {
        priv += 1;
        return [
          { hash: hex('e1'), language: '国语' },
          { hash: hex('e2'), language: '国语' },
        ];
      }
      if (method === 'search' && args.kind === 'artist')
        return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
      if (method === 'artistSongs')
        return {
          items: [kugouRow('e1', '岁月如歌', '陈奕迅'), kugouRow('e2', 'K歌之王', '陈奕迅')],
        };
      return { items: [] };
    });
    const out = await resolvePlanCandidates(
      ctx,
      { artists: ['陈奕迅'], songs: [], lang: '粤语' },
      { size: 10, filterLanguage: true },
      { privilegeChunk: -1 },
    );
    // 钳到 1 之后是「逐个问一遍」，两个候选就两次；问到的语种都不匹配，picker 原样放行。
    assert.equal(priv, 2);
    assert.equal(out.candidates.length, 2);
  },
);

import { enqueue, queueTitleFor, toQueueTrack } from '../plugins/ai-picks/src/queue.ts';

const HEX = /^[a-fA-F0-9]{32}$/;
const FIELDS = [
  'id',
  'hash',
  'title',
  'artist',
  'album',
  'cover',
  'albumId',
  'songId',
  'durationMs',
  'sourceId',
  'data',
];

/**
 * 逐条照抄宿主 EchoPluginPlaylist.cpp 的 replace / parse 校验：
 * 队列 id 正则、标题 1024、字段白名单、字符串形状、id 正则、四个文本字段的长度上限、
 * durationMs 区间、无 hash 需要 audioSource 能力、hash 必须 32 位十六进制、startIndex 区间。
 * 宿主返回的是 operation，不是 Promise，所以这里必须给 { state, result, errorMessage }。
 */
function hostPlaylist(state) {
  const idPattern = /^[a-zA-Z0-9_.:-]{1,512}$/;
  const hashPattern = HEX;
  const fail = (message) => ({
    state: 3,
    result: undefined,
    errorMessage: message,
    errorCode: 'InvalidArgument',
  });
  return {
    playlist: {
      replace(id, title, tracks, startIndex) {
        state.calls.push({ id, title, tracks, startIndex });
        if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(id)) {
          return fail('Queue id must contain 1..128 letters, digits, underscores, dots or hyphens');
        }
        if (title.length > 1024)
          return fail(`Queue title length ${title.length} exceeds limit 1024`);
        for (let index = 0; index < tracks.length; index += 1) {
          const track = tracks[index];
          for (const key of Object.keys(track)) {
            if (!FIELDS.includes(key)) {
              return fail(`tracks[${index}] contains an unsupported field: ${key}`);
            }
            if (key !== 'durationMs' && key !== 'data' && typeof track[key] !== 'string') {
              return fail(`tracks[${index}].${key} must be a string`);
            }
          }
          if (!idPattern.test(track.id || '')) {
            return fail(
              `tracks[${index}].id must contain 1..512 letters, digits, underscores, dots, colons or hyphens`,
            );
          }
          for (const field of ['title', 'artist', 'album', 'cover']) {
            const limit = field === 'cover' ? 16384 : 1024;
            const length = (track[field] || '').length;
            if (length > limit)
              return fail(`tracks[${index}].${field} length ${length} exceeds limit ${limit}`);
          }
          const duration = track.durationMs === undefined ? 0 : track.durationMs;
          if (
            typeof duration !== 'number' ||
            !isFinite(duration) ||
            duration < 0 ||
            duration > 86400000
          ) {
            return fail(`tracks[${index}].durationMs must be finite and within 0..86400000`);
          }
          if (!track.hash) {
            return fail(
              'tracks[0].sourceId requires audioSource capability for a track without hash',
            );
          }
          if (!hashPattern.test(track.hash)) {
            return fail(`tracks[${index}].hash must contain 32 hexadecimal characters`);
          }
        }
        if (startIndex < -1 || startIndex >= tracks.length) {
          return fail(
            `startIndex ${startIndex} must be -1 or a valid index in ${tracks.length} tracks`,
          );
        }
        return { state: 2, result: undefined };
      },
    },
  };
}

test('toQueueTrack emits only host-allowed fields', () => {
  const track = toQueueTrack({
    hash: 'A1B2C3D4E5F60718293A4B5C6D7E8F90',
    title: '海阔天空',
    artist: 'Beyond',
    cover: 'https://img/1.jpg',
    durationMs: 326000,
    language: '粤语',
    artistHint: 'Beyond',
  });
  assert.deepEqual(Object.keys(track).sort(), [
    'artist',
    'cover',
    'durationMs',
    'hash',
    'id',
    'title',
  ]);
  assert.equal(track.id, 'kugou:a1b2c3d4e5f60718293a4b5c6d7e8f90');
  assert.ok(HEX.test(track.hash));
  assert.equal(
    Object.keys(track).some((key) => !FIELDS.includes(key)),
    false,
  );
});

test('toQueueTrack keeps the host hash case rules and drops oversized text', () => {
  const track = toQueueTrack({
    hash: 'a'.repeat(32),
    title: 'x'.repeat(2000),
    artist: '',
    cover: 'y'.repeat(20000),
    durationMs: -5,
  });
  assert.equal(track.title.length, 1024);
  assert.equal(track.cover.length, 16384);
  assert.equal(track.durationMs, 0);
  assert.equal(track.artist, '');
  assert.equal(toQueueTrack({ hash: 'b'.repeat(32), durationMs: 86400001 }).durationMs, 0);
  assert.equal(toQueueTrack().hash, '');
  // 裁剪只是把超长垃圾压到 64 字符（宿主还要看整批 4 MiB），它**修不好** hash：
  // 32 位十六进制的闸在 `kugou.ts` 的 `isKugouHash` 与 `picker.ts` 的 `uniqueCandidates`，不在这层。
  assert.equal(toQueueTrack({ hash: 'c'.repeat(80) }).hash.length, 64);
  // durationMs 只认数字：字符串一律归零，别把「看起来像数」的东西交给宿主。
  assert.equal(toQueueTrack({ hash: 'a'.repeat(32), durationMs: '326000' }).durationMs, 0);
  assert.equal(toQueueTrack({ hash: 'a'.repeat(32), durationMs: NaN }).durationMs, 0);
  assert.equal(toQueueTrack().id, 'kugou:');
});

test('queueTitleFor summarises the artists and stays short', () => {
  assert.equal(
    queueTitleFor({ artists: ['Beyond', '陈奕迅'], songs: [], lang: '粤语' }, ''),
    'AI · Beyond / 陈奕迅 · 粤语',
  );
  assert.equal(queueTitleFor({ artists: [], songs: [], lang: '' }, '下雨天'), 'AI · 下雨天');
  // 只取前两位：写成「全部拼接」也能过 ≤40，所以这里钉死实际文案。
  assert.equal(
    queueTitleFor({ artists: ['A', 'B', 'C', 'D', 'E', 'F'], songs: [], lang: '' }, ''),
    'AI · A / B',
  );
  const long = queueTitleFor(
    { artists: [], songs: [], lang: '' },
    '一整句话描述想听的东西特别长特别长特别长',
  );
  assert.equal(long, 'AI · 一整句话描述想听的东西特别长特别');
  assert.ok(long.length <= 40);
  // MAX_TITLE 只在「真的挤到上限」时才有意义：把 40 调大必须让这条变红。
  assert.equal(
    queueTitleFor({ artists: ['x'.repeat(50), 'y'.repeat(50)], songs: [], lang: '' }, '').length,
    40,
  );
  assert.ok(queueTitleFor({ artists: [], songs: [], lang: '粤语' }, '').indexOf(' · 粤语') > 0);
  // 语种段自己也有上限（clip 8）：不裁剪的话长语种会把整条标题挤成截断的半句，
  // 只断言 ≤40 抓不到——把 8 改成 16 以上同样能过。
  assert.equal(
    queueTitleFor({ artists: ['A'], songs: [], lang: '一二三四五六七八九十' }, ''),
    'AI · A · 一二三四五六七八',
  );
});

test('enqueue replaces the plugin-owned queue and starts at the picked index', async () => {
  const state = { calls: [] };
  const ctx = hostPlaylist(state);
  const tracks = [
    toQueueTrack({ hash: 'a'.repeat(32), title: 't', artist: 'a', cover: '', durationMs: 1 }),
  ];
  const got = await enqueue(ctx, tracks, 'AI · 测试', 0);
  assert.deepEqual(got, { ok: true, error: '' });
  assert.equal(state.calls[0].id, 'temp');
  assert.equal(state.calls[0].startIndex, 0);
});

test('enqueue surfaces the host rejection instead of throwing', async () => {
  const state = { calls: [] };
  const ctx = hostPlaylist(state);
  const got = await enqueue(ctx, [{ id: 'kugou:x', title: 't' }], 'AI · 测试', 0);
  assert.equal(got.ok, false);
  assert.match(got.error, /hash|id|field|sourceId/);
  const bad = await enqueue(
    ctx,
    [{ id: 'kugou:' + 'z'.repeat(32), hash: 'z'.repeat(32) }],
    'AI · 测试',
    0,
  );
  assert.equal(bad.ok, false);
  assert.match(bad.error, /32 hexadecimal/);
});

test('enqueue refuses an empty track list without touching the host', async () => {
  const state = { calls: [] };
  const got = await enqueue(hostPlaylist(state), [], 'AI · 测试', 0);
  assert.equal(got.ok, false);
  assert.equal(got.error, '歌单是空的，先生成一份。');
  assert.equal(state.calls.length, 0);
  // 复审建议 3：S-9 把两处文案合成同一句，可这句在真实调用链上永远够不着（`entry.ts:194` 先拦），
  // 于是"统一"本身没有牙 —— 分叉只能靠人眼发现。直接对两份源码断言同一句字面串都在。
  const [queueSrc, entrySrc] = await Promise.all([
    readFile(new URL('../plugins/ai-picks/src/queue.ts', import.meta.url), 'utf8'),
    readFile(new URL('../plugins/ai-picks/src/entry.ts', import.meta.url), 'utf8'),
  ]);
  const copy = "'歌单是空的，先生成一份。'";
  assert.ok(queueSrc.includes(copy), 'queue.ts empty-list copy drifted from entry.ts');
  assert.ok(entrySrc.includes(copy), 'entry.ts intercept copy drifted from queue.ts');
});

test('enqueue clips the title to the host limit and repairs an out-of-range start', async () => {
  const state = { calls: [] };
  const ctx = hostPlaylist(state);
  const tracks = [
    toQueueTrack({ hash: 'a'.repeat(32), title: 'one', artist: 'a', cover: '', durationMs: 1 }),
    toQueueTrack({ hash: 'b'.repeat(32), title: 'two', artist: 'b', cover: '', durationMs: 1 }),
  ];
  const got = await enqueue(ctx, tracks, 'q'.repeat(2000), 7);
  assert.deepEqual(got, { ok: true, error: '' });
  assert.equal(state.calls[0].title.length, 1024);
  assert.equal(state.calls[0].startIndex, 0);
});

test('enqueue forwards a legal index and repairs every illegal one before the host sees it', async () => {
  const state = { calls: [] };
  const ctx = hostPlaylist(state);
  const tracks = [
    toQueueTrack({ hash: 'a'.repeat(32), title: 'one', artist: 'a', cover: '', durationMs: 1 }),
    toQueueTrack({ hash: 'b'.repeat(32), title: 'two', artist: 'b', cover: '', durationMs: 1 }),
  ];
  // 合法下标必须原样透传：把守卫写成「永远给 0」也能过前面那批用例，
  // 却会悄悄吃掉「从第 N 首开始播」这个功能。
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', 1), { ok: true, error: '' });
  assert.equal(state.calls[0].startIndex, 1);
  // 越界要自己修成 0：放行到宿主就是整批 InvalidArgument，用户看到的是点了没反应。
  // 这条专门钉 `< length` 的右边界——写成 `<= length` 时 2 会被原样送出去。
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', 2), { ok: true, error: '' });
  assert.equal(state.calls[1].startIndex, 0);
  // -1 在宿主侧是「只挂队列不起播」，本插件不供这个语义，归一到 0 而不是透传。
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', -1), { ok: true, error: '' });
  assert.equal(state.calls[2].startIndex, 0);
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', NaN), { ok: true, error: '' });
  assert.equal(state.calls[3].startIndex, 0);
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', '1'), { ok: true, error: '' });
  assert.equal(state.calls[4].startIndex, 0);
});

test('one dirty hash rejects the whole batch, which is why the projector does not filter', async () => {
  const state = { calls: [] };
  const ctx = hostPlaylist(state);
  const tracks = [
    toQueueTrack({ hash: 'a'.repeat(32), title: 'one', artist: 'a', cover: '', durationMs: 1 }),
    {
      id: 'kugou:bad',
      hash: 'not-32-hex',
      title: 'two',
      artist: 'b',
      cover: '',
      durationMs: 1,
    },
    toQueueTrack({ hash: 'c'.repeat(32), title: 'three', artist: 'c', cover: '', durationMs: 1 }),
  ];
  const got = await enqueue(ctx, tracks, 'AI · 测试', 0);
  assert.equal(got.ok, false);
  assert.match(got.error, /32 hexadecimal/);
  // 宿主没有「部分成功」：整批只发一次，两条好歌也不会悄悄进去。
  // 这条是 toQueueTrack 不做 hash 过滤的理由——少一首无声无息，整批失败至少有 toast。
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].tracks.length, 3);
});

import { activate, aiFailureText, createController } from '../plugins/ai-picks/src/entry.ts';
import { AiError } from '../plugins/ai-picks/src/ai.ts';

const hex32 = (seed) => String(seed).padEnd(32, '0');

/** 内容 → 一次成功的 AI 响应信封（宿主 net.request 的 result 形状）。 */
const aiResponse = (content) => ({
  status: 200,
  data: { choices: [{ message: { content: content } }] },
});

// 共享文件顶部的 opFail 把 errorCode 写死成 'busy'，装配用例要的是能带 Timeout / Network 的信封。
const failOp = (message, code) => opFailure(code || 'Failed', message);

/** Beyond 的两首粤语歌，走的是 Task 6 里已钉住的 search → artistSongs 路径。 */
function beyondKugou(method, args) {
  if (method === 'search' && args.kind === 'artist') {
    return { kind: 'artists', page: { items: [{ id: '7', name: 'Beyond' }] } };
  }
  if (method === 'artistSongs') {
    return {
      items: [
        {
          id: 'm1',
          hash: hex32('a1'),
          title: '海阔天空',
          artists: [{ name: 'Beyond' }],
          duration_ms: 326000,
          cover_url: 'https://c/1',
        },
        {
          id: 'm2',
          hash: hex32('a2'),
          title: '光辉岁月',
          artists: [{ name: 'Beyond' }],
          duration_ms: 296000,
          cover_url: 'https://c/2',
        },
      ],
    };
  }
  if (method === 'songPrivileges') {
    return [
      { hash: hex32('a1'), language: '粤语' },
      { hash: hex32('a2'), language: '粤语' },
    ];
  }
  return { items: [] };
}

/**
 * 全套宿主替身。每个接口都返回 operation（`{ state, result, errorMessage }`），
 * 因为宿主就是同步返回 EchoPluginOperation；写成 thenable 会让 awaitOperation 全抛。
 */
function fullHost(script) {
  const conf = script || {};
  const state = {
    calls: [],
    kugouCalls: [],
    netCalls: [],
    ioWrites: [],
    heldWrites: [],
    toasts: [],
    commands: {},
    ui: {},
    sidebar: null,
    page: null,
    settings: null,
  };
  state.ctx = {
    id: 'ai-picks',
    io: {
      readValue: (key) => {
        state.ioKey = key;
        return conf.readFail ? failOp(conf.readFail) : opOk(conf.settings);
      },
      writeValue: (key, value) => {
        state.ioWrites.push({ key, value });
        if (conf.writeFail) return failOp(conf.writeFail);
        // holdWrites：把写盘 promise 停在未决态，用来钉「写往返期间又来了一条错误」的时序。
        // settle() 由用例显式调用，形状照 SDK 桩的 awaitOperation 协议（state<2 等 completed）。
        if (conf.holdWrites) {
          const listeners = [];
          const op = {
            state: 1,
            result: undefined,
            completed: {
              connect: (fn) => listeners.push(fn),
              disconnect: (fn) => {
                const at = listeners.indexOf(fn);
                if (at >= 0) listeners.splice(at, 1);
              },
            },
            settle: () => {
              op.state = 2;
              listeners.slice().forEach((fn) => fn());
            },
          };
          state.heldWrites.push(op);
          return op;
        }
        return opOk(undefined);
      },
      removeValue: () => opOk(true),
    },
    net: {
      request: (options) => {
        state.netCalls.push(options);
        if (conf.netFail) return failOp(conf.netFail, conf.netCode || 'Network');
        return opOk(conf.ai);
      },
    },
    kugou: {
      request: (method, args) => {
        state.kugouCalls.push({ method, args });
        const value = typeof conf.kugou === 'function' ? conf.kugou(method, args) : conf.kugou;
        if (value && value.__fail) return failOp(value.__fail, 'KugouBusy');
        return opOk(value || { items: [] });
      },
    },
    playlist: {
      replace: (id, title, tracks, start) => {
        state.calls.push({ id, title, tracks, start });
        return conf.replaceFail ? failOp(conf.replaceFail) : opOk(undefined);
      },
    },
    ui: {
      registerSidebarItem: (id, definition) => {
        state.sidebar = { id, definition };
        return { dispose() {} };
      },
      registerPage: (id, qml) => {
        state.page = { id, qml };
        return { dispose() {} };
      },
      registerSettings: (qml) => {
        state.settings = qml;
        return { dispose() {} };
      },
      setState: (values) => {
        state.ui = values;
        return true;
      },
      state: {},
    },
    registerCommand: (id, callback) => {
      state.commands[id] = callback;
      return { dispose() {} };
    },
    toast: {
      info: (m) => state.toasts.push(['info', m]),
      success: (m) => state.toasts.push(['success', m]),
      danger: (m) => state.toasts.push(['danger', m]),
      warning: (m) => state.toasts.push(['warning', m]),
      dismiss() {},
    },
    onDispose: () => ({ dispose() {} }),
    setTimer: () => ({ dispose() {} }),
    supports: () => true,
  };
  state.ready = async (extra) => {
    await activate(state.ctx);
    await state.commands['ai.generate']({ prompt: (extra && extra.prompt) || '来点粤语摇滚' });
    return state;
  };
  return state;
}

const KEYED = {
  apiKey: 'sk-secret',
  apiBase: 'https://api.example.com/v1',
  model: 'gpt-mini',
  size: 2,
};

test('activate registers the page, the sidebar entry and the command set', async () => {
  const state = fullHost({});
  await activate(state.ctx);
  assert.deepEqual(state.page, { id: 'picks', qml: 'qml/PicksPage.qml' });
  assert.equal(state.settings, 'qml/Settings.qml');
  assert.equal(state.sidebar.id, 'picks');
  // 终审 S-2：整包钉死。逐项 `assert.equal` 只覆盖了 title/pageId，icon/section/order 这三个
  // 决定侧栏「长什么样、排在哪」的值改了也不会红；`deepEqual` 同时把 onClick 挡在外面
  // （多一个键就不同）—— 侧栏走 pageId 导航，onClick 开弹窗是老形态。
  assert.deepEqual(state.sidebar.definition, {
    title: 'AI 推歌',
    icon: 'sparkles',
    pageId: 'picks',
    section: 'plugins',
    order: 20,
  });
  assert.deepEqual(Object.keys(state.commands).sort(), [
    'ai.config.save',
    'ai.generate',
    'ai.playAll',
    'ai.playOne',
    'ai.reset',
  ]);
  // 这两行真正钉的是「activate 自己就 publish 过一帧，且那一帧不带密钥」；
  // phase/hasKey 的取值本身由下面的 backfill 用例负责，别在这里当第二个副本养着。
  assert.ok(state.ui && Object.keys(state.ui).length > 0, 'activate must publish an initial frame');
  assert.equal(state.ui.apiKey, undefined);
});

test('activate backfills persisted settings without publishing the key', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  assert.equal(state.ioKey, 'settings');
  assert.equal(state.ui.hasKey, true);
  assert.equal(state.ui.apiBase, 'https://api.example.com/v1');
  assert.equal(state.ui.model, 'gpt-mini');
  assert.equal(state.ui.size, 2);
});

test('generate without an api key stays in error phase and never touches the network', async () => {
  const state = fullHost({ settings: { ...KEYED, apiKey: '' } });
  await activate(state.ctx);
  await state.commands['ai.generate']({ prompt: '来点摇滚' });
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /API Key/);
  assert.equal(state.netCalls.length, 0);
});

test('a no-key click leaves the previous picks on screen', async () => {
  // ai.ts 自己也会挡 no-key，但那已经在「清屏 + 发请求」之后。entry 的守卫要挡在清屏前面：
  // 误点一下「生成」不该把刚推出来、用户还想播的单子抹掉。
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  assert.equal(state.ui.count, 2);
  await state.commands['ai.config.save']({ apiKey: '' });
  await state.commands['ai.generate']({ prompt: '换个口味' });
  assert.match(state.ui.errorText, /API Key/);
  assert.equal(state.ui.count, 2);
  assert.equal(state.netCalls.length, 1);
});

test('generate without a prompt complains before touching the network', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  await state.commands['ai.generate']({ prompt: '   ' });
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /先说一句想听什么/);
  assert.equal(state.netCalls.length, 0);
});

test('a dead kugou service is named as such instead of "没搜到歌"', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: () => ({ __fail: 'kugou is not running' }),
  });
  await state.ready();
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /酷狗本地接口没回应/);
  assert.equal(state.ui.count, 0);
});

test('a successful generate clears the previous error text', async () => {
  const state = fullHost({ settings: KEYED, ai: aiResponse('模型随口说了句话') });
  await state.ready();
  assert.match(state.ui.errorText, /模型回的不是那份约定结构/);
  state.ctx.net.request = () => opOk(aiResponse('{"artists":["Beyond"],"lang":"粤语"}'));
  state.ctx.kugou.request = (method, args) => opOk(beyondKugou(method, args));
  await state.commands['ai.generate']({ prompt: '再来一次' });
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.errorText, '');
});

test('generate publishes ready state with the resolved songs', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.count, 2);
  // 打散是真的：只钉集合与索引，别把随机顺序也钉成断言。
  assert.deepEqual(state.ui.songs.map((s) => s.title).sort(), ['光辉岁月', '海阔天空']);
  assert.deepEqual(
    state.ui.songs.map((s) => s.index),
    [0, 1],
  );
  assert.match(state.ui.statusText, /Beyond/);
  assert.match(state.ui.statusText, /2 首/);
  assert.equal(state.ui.loading, false);
  assert.deepEqual(
    state.kugouCalls.map((c) => c.method),
    ['search', 'artistSongs', 'songPrivileges'],
  );
});

test('ui.state never carries the api key', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  const dumped = JSON.stringify(state.ui);
  assert.equal(dumped.indexOf('sk-secret'), -1);
  assert.equal(Object.keys(state.ui).indexOf('apiKey'), -1);
});

test('generate maps AI failures to distinct user-facing text', async () => {
  const badPlan = fullHost({ settings: KEYED, ai: aiResponse('模型随口说了句话') });
  await badPlan.ready();
  assert.equal(badPlan.ui.phase, 'error');
  assert.equal(
    badPlan.ui.errorText,
    '模型回的不是那份约定结构，再跑一次，或者换一个更靠谱的模型。',
  );

  const empty = fullHost({ settings: KEYED, ai: { status: 200, data: { choices: [] } } });
  await empty.ready();
  assert.equal(empty.ui.errorText, '接口回包里读不到 content，换个模型或确认它有没有原样透传。');

  const http = fullHost({ settings: KEYED, ai: { status: 401, data: '{"error":"bad key"}' } });
  await http.ready();
  assert.match(http.ui.errorText, /AI 接口拒绝了这次请求/);
  assert.match(http.ui.errorText, /HTTP 401/);
});

test('aiFailureText distinguishes a timeout from an unreachable host', () => {
  assert.equal(
    aiFailureText(new AiError('net', '请求没能发到 AI 接口', 'HTTP request timed out')),
    '等了 45 秒，AI 接口一个字都没吐',
  );
  // Task 4 把宿主 errorCode 前置进 detail，所以光有 `Timeout:` 也得分到超时那一句。
  assert.equal(
    aiFailureText(new AiError('net', '请求没能发到 AI 接口', 'Timeout: request aborted')),
    '等了 45 秒，AI 接口一个字都没吐',
  );
  assert.equal(
    aiFailureText(new AiError('net', '请求没能发到 AI 接口', 'Network: Connection refused')),
    'AI 接口没接通，核对 API Base 有没有填错、本机代理在不在跑',
  );
  // 不是 AiError 的东西（宿主裸抛、编程错误）必须原样带出 message，不能被吞成空串。
  assert.equal(aiFailureText(new Error('boom')), 'boom');
  // 兜底分支自己不许抛：它在 catch 里跑，TypeError 会顺着命令回调冒到宿主外面。
  assert.equal(aiFailureText(undefined), '未知错误');
  assert.equal(aiFailureText(null), '未知错误');
  // 装配层自己的两条兜底文案，钉住「分支不是死的」。
  assert.equal(
    aiFailureText(new AiError('no-key', '没有密钥', '')),
    '还没有 API Key，去「设置 → 插件 → AI 推歌」填一个。',
  );
  assert.equal(
    aiFailureText(new AiError('bad-base', '地址不对', '')),
    'API Base 要填 https 的接口地址；只有本机服务允许 http。',
  );
});

test('a host timeout reaches the page as the 45-second text', async () => {
  // 全链路：宿主 operation.errorCode → ai.ts 的 detail 前缀 → aiFailureText → ui.errorText。
  // 少了任一环，界面上就永远只有「连不上」这一句。
  const slow = fullHost({ settings: KEYED, netFail: 'HTTP request failed', netCode: 'Timeout' });
  await activate(slow.ctx);
  await slow.commands['ai.generate']({ prompt: '来点粤语摇滚' });
  assert.equal(slow.ui.errorText, '等了 45 秒，AI 接口一个字都没吐');

  const down = fullHost({ settings: KEYED, netFail: 'Connection refused', netCode: 'Network' });
  await activate(down.ctx);
  await down.commands['ai.generate']({ prompt: '来点粤语摇滚' });
  assert.equal(down.ui.errorText, 'AI 接口没接通，核对 API Base 有没有填错、本机代理在不在跑');
});

test('generate clears the previous result before searching again', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  assert.equal(state.ui.count, 2);
  const dirty = state.commands['ai.generate'];
  assert.equal(typeof dirty, 'function');
  state.ctx.net.request = () => opOk(aiResponse('{"artists":["查无此人"]}'));
  // 有行返回（succeeded > 0）但 hash 全是脏的 → 一个候选都留不下，这才是「没搜到歌」。
  state.ctx.kugou.request = (method, args) => {
    if (method === 'search' && args.kind === 'artist')
      return opOk({ kind: 'artists', page: { items: [{ id: '9', name: '查无此人' }] } });
    return opOk({
      items: [{ id: 'x', hash: 'zzzz', title: '脏行', artists: [{ name: '查无此人' }] }],
    });
  };
  await state.commands['ai.generate']({ prompt: '换个口味' });
  assert.equal(state.ui.count, 0);
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /没搜到歌/);
  await state.commands['ai.playAll']({});
  // 旧队列不能复活：清空之后点播放只剩提示，不会把上一批歌写回宿主。
  assert.equal(state.calls.length, 0);
  assert.equal(
    state.toasts.some((t) => t[0] === 'danger'),
    true,
  );
});

test('a failed regeneration empties the list instead of leaving the old rows', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  assert.equal(state.ui.count, 2);
  state.ctx.net.request = () => failOp('Connection refused', 'Network');
  await state.commands['ai.generate']({ prompt: '换个口味' });
  assert.equal(state.ui.phase, 'error');
  assert.equal(state.ui.count, 0);
  assert.deepEqual(state.ui.songs, []);
  await state.commands['ai.playAll']({});
  assert.equal(state.calls.length, 0);
});

test('a song-only plan titles the queue from the prompt', async () => {
  // artists 为空时 queueTitleFor 退到 lastPrompt，这条兜底只有「用户只点名歌」才走得到。
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":[],"songs":[{"title":"海阔天空","artist":"Beyond"}],"lang":""}'),
    kugou: (method, args) => {
      if (method === 'search' && args.kind === 'song') {
        return {
          items: [
            {
              id: 's1',
              hash: hex32('b1'),
              title: '海阔天空',
              artists: [{ name: 'Beyond' }],
              duration_ms: 326000,
              cover_url: 'https://c/9',
            },
          ],
        };
      }
      return { items: [] };
    },
  });
  await state.ready();
  assert.equal(state.ui.count, 1);
  assert.deepEqual(
    state.kugouCalls.map((c) => [c.method, c.args.kind]),
    [['search', 'song']],
  );
  await state.commands['ai.playAll']({});
  assert.match(state.calls[0].title, /来点粤语摇滚/);
});

test('playAll writes the plugin queue from the first track', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  await state.commands['ai.playAll']({});
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].id, 'temp');
  assert.equal(state.calls[0].start, 0);
  assert.equal(state.calls[0].tracks.length, 2);
  assert.match(state.calls[0].title, /^AI · Beyond/);
  assert.deepEqual(state.calls[0].tracks.map((t) => t.hash).sort(), [hex32('a1'), hex32('a2')]);
  assert.equal(
    state.toasts.some((t) => /已播放整单/.test(t[1])),
    true,
  );
  // 提示不只飘在 toast 上，页面状态行也要留下「刚播过什么」的痕迹。
  assert.match(state.ui.statusText, /已播放整单/);
});

test('playOne starts at the requested row and clamps a bad index', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  await state.commands['ai.playOne']({ index: 1 });
  assert.equal(state.calls[0].start, 1);
  assert.match(state.toasts[state.toasts.length - 1][1], /开始播/);
  await state.commands['ai.playOne']({ index: 99 });
  assert.equal(state.calls[1].start, 0);
  // 夹回 0 之后文案也得跟着换：enqueue 自己也会夹，但那样 toasts 会说「从「」开始播」。
  assert.match(state.toasts[state.toasts.length - 1][1], /已播放整单/);
});

test('a rejected queue write surfaces the host error instead of pretending success', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
    replaceFail: 'Queue id must contain 1..128 letters',
  });
  await state.ready();
  await state.commands['ai.playAll']({});
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /队列写入失败/);
  assert.match(state.ui.errorText, /Queue id/);
});

test('config.save keeps the stored key when the form omits it and rejects a bad base', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  const ok = await state.commands['ai.config.save']({ model: 'other' });
  assert.deepEqual(ok, { ok: true, error: '' });
  assert.equal(state.ioWrites.length, 1);
  assert.equal(state.ioWrites[0].value.apiKey, 'sk-secret');
  assert.equal(state.ioWrites[0].value.model, 'other');
  assert.equal(state.ui.model, 'other');

  const bad = await state.commands['ai.config.save']({ apiBase: 'ftp://nope' });
  assert.equal(bad.ok, false);
  assert.equal(state.ui.phase, 'error');
  assert.equal(state.ioWrites.length, 1);

  const cleared = await state.commands['ai.config.save']({ apiKey: '' });
  assert.deepEqual(cleared, { ok: true, error: '' });
  assert.equal(state.ui.hasKey, false);
});

test('config.save rolls the in-memory settings back when the write fails', async () => {
  const state = fullHost({ settings: KEYED, writeFail: 'quota exceeded' });
  await activate(state.ctx);
  const got = await state.commands['ai.config.save']({ apiBase: 'https://other.example.com/v1' });
  assert.equal(got.ok, false);
  assert.match(got.error, /保存设置失败/);
  assert.equal(state.ui.apiBase, 'https://api.example.com/v1');
  assert.equal(state.ui.hasKey, true);
});

test('reset clears the result and bumps the generation counter', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  const before = state.ui.generation;
  await state.commands['ai.reset']({});
  assert.equal(state.ui.phase, 'idle');
  assert.equal(state.ui.count, 0);
  assert.deepEqual(state.ui.songs, []);
  assert.equal(state.ui.generation > before, true);
});

test('generation only moves when the song list actually changes', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  const seen = state.ui.generation;
  await state.commands['ai.generate']({});
  assert.equal(state.ui.generation, seen);
});

test('a round that yields songs bumps the generation, and so does the round that clears it', async () => {
  // bump 的口径是列表内容变了；清空也算变，否则 QML 的生成号闸门会留住旧行。
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  const seen = state.ui.generation;
  assert.equal(seen > 0, true);
  await state.commands['ai.generate']({ prompt: '再来一次' });
  assert.equal(state.ui.generation > seen, true);
  const twice = state.ui.generation;
  state.ctx.net.request = () => failOp('Connection refused', 'Network');
  await state.commands['ai.generate']({ prompt: '又点了一次' });
  assert.equal(state.ui.generation > twice, true);
  assert.equal(state.ui.count, 0);
  assert.deepEqual(state.ui.songs, []);
});

test(
  'a second generate while busy is dropped instead of double-firing the API',
  { timeout: 5000 },
  async () => {
    let release;
    const state = fullHost({ settings: KEYED });
    state.ctx.net.request = (options) => {
      state.netCalls.push(options);
      return {
        state: 1,
        completed: {
          connect: (fn) => {
            release = fn;
          },
          disconnect: () => {},
        },
      };
    };
    await activate(state.ctx);
    const first = state.commands['ai.generate']({ prompt: '甲' });
    const second = state.commands['ai.generate']({ prompt: '乙' });
    assert.equal(state.ui.loading, true);
    await second;
    // 被 busy 挡下的点击要说话，否则用户只能对着转圈连点。
    assert.equal(
      state.toasts.some((t) => t[0] === 'info' && /上一次还在跑/.test(t[1])),
      true,
    );
    release();
    await first;
    assert.equal(state.netCalls.length, 1);
  },
);

test('createController exposes a compact state() snapshot for other plugins', async () => {
  const state = fullHost({ settings: KEYED });
  const controller = createController(state.ctx);
  controller.activate();
  assert.deepEqual(controller.state(), { phase: 'idle', count: 0 });
});

/**
 * 把 net.request 换成「先挂着、由测试决定何时结算」的宿主替身。
 * results[i] 是第 i 次请求结算时带回的信封；undefined 表示结算成一个空结果（让 ai.ts 自己判畸形回包）。
 * 竞态类用例必须要这种形状：同步返回的 operation 让 await 两侧永远挨不着。
 */
function hangingNet(state, results) {
  const waiters = [];
  state.ctx.net.request = (options) => {
    state.netCalls.push(options);
    const index = waiters.length;
    const box = {
      state: 1,
      result: undefined,
      completed: {
        connect: (fn) => {
          waiters.push(() => {
            box.state = 2;
            box.result = results[index];
            fn();
          });
        },
        disconnect: () => {},
      },
    };
    return box;
  };
  return { release: () => waiters.shift()() };
}

const PLAN_BEYOND = '{"artists":["Beyond"],"lang":"粤语"}';

test(
  'the clearing publish already carries a new generation so the page can drop old rows',
  { timeout: 5000 },
  async () => {
    const state = fullHost({ settings: KEYED, ai: aiResponse(PLAN_BEYOND), kugou: beyondKugou });
    await state.ready();
    const g1 = state.ui.generation;
    assert.equal(state.ui.count, 2);
    const hang = hangingNet(state, [undefined]);
    const second = state.commands['ai.generate']({ prompt: '再来一次' });
    // 请求还挂着，屏上那两行已经是过期数据：清屏的那次 publish 就得带着新号，
    // 否则 Task 9 的 syncSongs() 按 generation 相等提前返回，旧行留在屏上。
    assert.equal(state.ui.generation, g1 + 1);
    assert.equal(state.ui.count, 0);
    assert.deepEqual(state.ui.songs, []);
    hang.release();
    await second;
  },
);

test(
  'a reset while a round is in flight voids that round instead of letting it rewrite the screen',
  { timeout: 5000 },
  async () => {
    const state = fullHost({ settings: KEYED, kugou: beyondKugou });
    await activate(state.ctx);
    const hang = hangingNet(state, [aiResponse(PLAN_BEYOND), aiResponse(PLAN_BEYOND)]);
    let asked = 0;
    const innerKugou = state.ctx.kugou.request;
    state.ctx.kugou.request = (method, args) => {
      asked += 1;
      return innerKugou(method, args);
    };
    const first = state.commands['ai.generate']({ prompt: '甲' });
    assert.equal(state.ui.loading, true);
    state.commands['ai.reset']({});
    // 用户在思考态点了重置，随后旧轮带着完整的两份歌回来。
    hang.release();
    await first;
    assert.equal(state.ui.phase, 'idle');
    assert.equal(state.ui.count, 0);
    assert.equal(state.ui.loading, false);
    assert.deepEqual(state.ui.songs, []);
    // 作废要作废在「还没开始问酷狗」之前：被取消那轮不许再为一堆歌手发请求。
    assert.equal(asked, 0);
    // 重置也必须是「这一轮不算了」的哨兵，而不是只改界面：紧接着的点击要真发得出请求。
    const next = state.commands['ai.generate']({ prompt: '乙' });
    assert.equal(state.netCalls.length, 2);
    hang.release();
    await next;
    assert.equal(state.ui.count, 2);
  },
);

test(
  'a success clears an errorText left behind by a concurrent command',
  { timeout: 5000 },
  async () => {
    const state = fullHost({ settings: KEYED, kugou: beyondKugou });
    await activate(state.ctx);
    const hang = hangingNet(state, [aiResponse(PLAN_BEYOND)]);
    const first = state.commands['ai.generate']({ prompt: '甲' });
    // 在途期间并发一条会走 fail() 的命令（设置校验失败），它写的横幅跟本轮无关。
    const bad = await state.commands['ai.config.save']({ apiBase: 'ftp://nope' });
    assert.equal(bad.ok, false);
    assert.match(state.ui.errorText, /API Base/);
    hang.release();
    await first;
    assert.equal(state.ui.phase, 'ready');
    assert.equal(state.ui.count, 2);
    // 改前：列表正常却长期挂着「API Base 要填 https…」的错误横幅。
    assert.equal(state.ui.errorText, '');
  },
);

test('a song-only plan never renders an empty bracket pair in the status line', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":[],"songs":[{"title":"海阔天空","artist":"Beyond"}],"lang":""}'),
    kugou: (method) => {
      if (method === 'search') {
        return {
          items: [
            {
              id: 's1',
              hash: hex32('b1'),
              title: '海阔天空',
              artists: [{ name: 'Beyond' }],
              duration_ms: 326000,
              cover_url: 'https://c/9',
            },
          ],
        };
      }
      return { items: [] };
    },
  });
  await state.ready({ prompt: '放一下海阔天空' });
  assert.equal(state.ui.count, 1);
  assert.equal(state.ui.statusText.indexOf('「」'), -1);
  assert.match(state.ui.statusText, /放一下海阔天空/);
});

test('a song-only plan that finds nothing never renders an empty bracket pair either', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":[],"songs":[{"title":"查无此歌","artist":"Beyond"}],"lang":""}'),
    kugou: () => ({ items: [] }),
  });
  await state.ready({ prompt: '放一下查无此歌' });
  assert.equal(state.ui.phase, 'error');
  assert.equal(state.ui.errorText.indexOf('「」'), -1);
  assert.match(state.ui.errorText, /没搜到歌/);
});

test('ui rows are clipped for display while the queue keeps the full artist', async () => {
  const long = 'Beyond' + 'x'.repeat(600);
  const longTitle = '海阔天空' + 'y'.repeat(400);
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse(PLAN_BEYOND),
    kugou: (method) => {
      if (method === 'search') {
        return { kind: 'artists', page: { items: [{ id: '7', name: 'Beyond' }] } };
      }
      if (method === 'artistSongs') {
        return {
          items: [
            {
              id: 'm1',
              hash: hex32('a1'),
              title: longTitle,
              artists: [{ name: long }, { name: long }],
              duration_ms: 326000,
              cover_url: 'https://c/9',
            },
          ],
        };
      }
      if (method === 'songPrivileges') {
        return [{ hash: hex32('a1'), language: '粤语' }];
      }
      return { items: [] };
    },
  });
  await state.ready();
  assert.equal(state.ui.count, 1);
  // 宿主 setState 超 1 MiB 是静默返 false，整个页面会冻住：进 payload 的展示串必须就地收口。
  assert.equal(state.ui.songs[0].artist.length, 80);
  assert.equal(state.ui.songs[0].title.length, 160);
  await state.commands['ai.playAll']({});
  // 播出去的仍是完整字段，收口只发生在展示层。
  assert.equal(state.calls[0].tracks[0].artist.length > 80, true);
  assert.equal(state.calls[0].tracks[0].title.length > 160, true);
});

test('config.save treats a non-string apiKey as absent instead of as a clear', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  // QML 空字段序列化过来常是 null；normalizeSettings 把非字符串归成 ''，等于静默清掉用户密钥。
  const kept = await state.commands['ai.config.save']({ apiKey: null });
  assert.deepEqual(kept, { ok: true, error: '' });
  assert.equal(state.ioWrites[0].value.apiKey, 'sk-secret');
  assert.equal(state.ui.hasKey, true);
  // 显式空串仍是清除，这条语义不许被上面那条带跑。
  const cleared = await state.commands['ai.config.save']({ apiKey: '' });
  assert.deepEqual(cleared, { ok: true, error: '' });
  assert.equal(state.ioWrites[1].value.apiKey, '');
  assert.equal(state.ui.hasKey, false);
});

test('a rejected ui.setState only warns and leaves the flow running', async () => {
  const state = fullHost({ settings: KEYED, ai: aiResponse(PLAN_BEYOND), kugou: beyondKugou });
  const controller = createController(state.ctx);
  controller.activate();
  controller.applySettings(KEYED);
  const seen = [];
  const original = console.warn;
  console.warn = (...args) => seen.push(args);
  try {
    // 宿主对 scope 未激活 / payload 超 1 MiB / 往返不等价是静默返 false。
    state.ctx.ui.setState = () => false;
    await state.commands['ai.generate']({ prompt: '甲' });
  } finally {
    console.warn = original;
  }
  assert.equal(seen.length > 0, true);
  assert.deepEqual(controller.state(), { phase: 'ready', count: 2 });
  state.ctx.ui.setState = (values) => {
    state.ui = values;
    return true;
  };
  state.commands['ai.reset']({});
  assert.deepEqual(controller.state(), { phase: 'idle', count: 0 });
});

test('a round whose setState is accepted publishes without warning', async () => {
  const state = fullHost({ settings: KEYED, ai: aiResponse(PLAN_BEYOND), kugou: beyondKugou });
  const seen = [];
  const original = console.warn;
  console.warn = (...args) => seen.push(args);
  try {
    await state.ready();
  } finally {
    console.warn = original;
  }
  // 上一条只钉了「被拒要告警」，这条钉反面：entry.ts 的守卫一旦被写成无条件告警就得红。
  assert.deepEqual(seen, []);
  // 同时证明这轮真的整包发布了（首轮只在列表真变时换一次号）。
  assert.equal(state.ui.generation, 1);
  assert.equal(state.ui.count, 2);
});

/**
 * 把 ctx.kugou.request 换成「先挂着、由我放行」的形状。取歌那一段是多请求（歌手搜索 →
 * artistSongs → songPrivileges），放行一个会引出下一个，所以 releaseAll 要在每次放行后让出
 * 一轮宏任务，否则新的挂起信封还没被创建就被判定成「没有待办」了。
 */
function hangingKugou(state, log) {
  const waiters = [];
  state.ctx.kugou.request = (method, args) => {
    log.push(method);
    const box = {
      state: 1,
      result: undefined,
      completed: {
        connect: (fn) => {
          waiters.push(() => {
            box.state = 2;
            box.result = beyondKugou(method, args);
            fn();
          });
        },
        disconnect: () => {},
      },
    };
    return box;
  };
  return {
    releaseAll: async () => {
      for (let guard = 0; guard < 60; guard += 1) {
        const next = waiters.shift();
        if (next) {
          next();
          continue;
        }
        await new Promise((resolve) => setImmediate(resolve));
        if (!waiters.length) return;
      }
      throw new Error('releaseAll 没能收敛，取歌循环卡住了');
    },
  };
}

test(
  'a reset while the kugou fan-out is in flight voids that round too',
  { timeout: 5000 },
  async () => {
    // 真正会慢的是这一段：AI 早就回了，酷狗还在按歌手逐个问。此时点重置的用户最不该看到旧单浮回来。
    const state = fullHost({ settings: KEYED, ai: aiResponse(PLAN_BEYOND) });
    await activate(state.ctx);
    const log = [];
    const hang = hangingKugou(state, log);
    const first = state.commands['ai.generate']({ prompt: '甲' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.ui.loading, true);
    assert.equal(log.length > 0, true);
    state.commands['ai.reset']({});
    await hang.releaseAll();
    await first;
    assert.equal(state.ui.phase, 'idle');
    assert.equal(state.ui.count, 0);
    assert.deepEqual(state.ui.songs, []);
  },
);

test(
  'the very first round does not burn a generation while there is nothing to clear',
  { timeout: 5000 },
  async () => {
    const state = fullHost({ settings: KEYED, kugou: beyondKugou });
    await activate(state.ctx);
    assert.equal(state.ui.generation, 0);
    const hang = hangingNet(state, [aiResponse(PLAN_BEYOND)]);
    const first = state.commands['ai.generate']({ prompt: '甲' });
    assert.equal(state.ui.loading, true);
    // 屏上本来就没有行，清屏不该换号；换号只属于「列表内容真的变了」。
    assert.equal(state.ui.generation, 0);
    hang.release();
    await first;
    assert.equal(state.ui.generation, 1);
  },
);

test(
  'a voided round cannot unlock the busy flag of the round that replaced it',
  { timeout: 5000 },
  async () => {
    const state = fullHost({ settings: KEYED, kugou: beyondKugou });
    await activate(state.ctx);
    const hang = hangingNet(state, [aiResponse(PLAN_BEYOND), aiResponse(PLAN_BEYOND)]);
    const first = state.commands['ai.generate']({ prompt: '甲' });
    state.commands['ai.reset']({});
    const second = state.commands['ai.generate']({ prompt: '乙' });
    assert.equal(state.netCalls.length, 2);
    hang.release(); // 先落地的是被作废那轮
    await first;
    // 它收尾时若把 busy 抹了，第三次点击就能和第二轮并发发请求。
    state.commands['ai.generate']({ prompt: '丙' });
    assert.equal(state.netCalls.length, 2);
    assert.equal(
      state.toasts.some((t) => t[0] === 'info' && /上一次还在跑/.test(t[1])),
      true,
    );
    hang.release();
    await second;
    assert.equal(state.ui.count, 2);
  },
);

test(
  'a voided round that dies late cannot paint its error over the reset screen',
  { timeout: 5000 },
  async () => {
    const state = fullHost({ settings: KEYED });
    await activate(state.ctx);
    let settle;
    state.ctx.net.request = (options) => {
      state.netCalls.push(options);
      const box = {
        state: 1,
        result: undefined,
        completed: {
          connect: (fn) => {
            settle = () => {
              box.state = 3;
              box.errorMessage = 'Connection refused';
              box.errorCode = 'Network';
              fn();
            };
          },
          disconnect: () => {},
        },
      };
      return box;
    };
    const first = state.commands['ai.generate']({ prompt: '甲' });
    state.commands['ai.reset']({});
    settle();
    await first;
    // 用户已经重置完了，迟到的失败不该把界面切成错误态。
    assert.equal(state.ui.phase, 'idle');
    assert.equal(state.ui.errorText, '');
  },
);

test('the prompt fallback in the status line is capped so a long ask stays readable', async () => {
  const prompt = '想在深夜加班的时候听一点温柔的粤语老歌，越老越好';
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":[],"songs":[{"title":"海阔天空","artist":"Beyond"}],"lang":""}'),
    kugou: (method) => {
      if (method === 'search') {
        return {
          items: [
            {
              id: 's1',
              hash: hex32('b1'),
              title: '海阔天空',
              artists: [{ name: 'Beyond' }],
              duration_ms: 326000,
              cover_url: 'https://c/9',
            },
          ],
        };
      }
      return { items: [] };
    },
  });
  await state.ready({ prompt });
  assert.equal(state.ui.statusText.includes(prompt.slice(0, 16)), true);
  assert.equal(state.ui.statusText.indexOf(prompt.slice(0, 17)), -1);
});

test('the status line names at most three artists from the plan', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond","达明一派","林忆莲","陈百强"],"lang":""}'),
    kugou: (method, args) => {
      if (method === 'search' && args.kind === 'artist') {
        return { page: { items: [{ id: '7', name: args.keyword }] } };
      }
      if (method === 'artistSongs') {
        return {
          items: [
            {
              id: 'm1',
              hash: hex32('a1'),
              title: '海阔天空',
              artists: [{ name: 'Beyond' }],
              duration_ms: 326000,
              cover_url: 'https://c/1',
            },
          ],
        };
      }
      return { items: [] };
    },
  });
  await state.ready({ prompt: '老歌' });
  assert.equal(state.ui.count > 0, true);
  assert.match(state.ui.statusText, /Beyond \/ 达明一派 \/ 林忆莲/);
  assert.equal(state.ui.statusText.indexOf('陈百强'), -1);
});

test('rawInputProblem only judges fields the caller actually submitted', () => {
  assert.match(rawInputProblem({ size: 0 }), /数量需要在 1 到 100 之间/);
  assert.match(rawInputProblem({ size: Number('abc') }), /数量/);
  assert.match(rawInputProblem({ size: 101 }), /数量/);
  // 口径翻转（task-10-fix1）：字符串数字是「填了但填坏了」，不再放行给归一化兜底。
  assert.match(rawInputProblem({ size: '30' }), /数量/);
  assert.match(rawInputProblem({ size: '500' }), /数量/);
  assert.match(rawInputProblem({ model: '' }), /Model 不能为空/);
  assert.match(rawInputProblem({ model: '   ' }), /Model 不能为空/);
  assert.match(rawInputProblem({ model: null }), /Model 不能为空/);
  assert.match(rawInputProblem({ apiBase: '' }), /API Base 不能为空/);
  // 复审建议 1：提交即负责要覆盖到剩余字段，别让归一化把开关悄悄翻开、把温度换成默认值。
  assert.match(rawInputProblem({ size: 1.5 }), /数量/);
  assert.match(rawInputProblem({ temperature: '0.5' }), /温度/);
  assert.match(rawInputProblem({ temperature: null }), /温度/);
  assert.match(rawInputProblem({ temperature: Number('abc') }), /温度/);
  assert.match(rawInputProblem({ filterLanguage: 'false' }), /语种开关/);
  assert.match(rawInputProblem({ filterLanguage: null }), /语种开关/);
  // 缺键 = 没提交，交给默认值兜底；非对象入参不许抛。
  assert.equal(rawInputProblem({}), '');
  assert.equal(rawInputProblem({ size: 1 }), '');
  assert.equal(rawInputProblem({ size: 100 }), '');
  assert.equal(rawInputProblem({ temperature: 0 }), '');
  assert.equal(rawInputProblem({ temperature: 9 }), '');
  assert.equal(rawInputProblem({ filterLanguage: false }), '');
  assert.equal(rawInputProblem(undefined), '');
  assert.equal(rawInputProblem([1, 2]), '');
});

test('config.save rejects a blank or out-of-range count before touching storage', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  // KEYED.size = 2：拒绝路径必须既不落库也不动内存态。
  assert.equal(state.ui.size, 2);
  const blank = await state.commands['ai.config.save']({ size: Number('') });
  assert.equal(blank.ok, false);
  assert.match(blank.error, /数量需要在 1 到 100 之间/);
  assert.equal(state.ioWrites.length, 0);
  assert.equal(state.ui.size, 2);
  const huge = await state.commands['ai.config.save']({ size: 500 });
  assert.equal(huge.ok, false);
  assert.match(huge.error, /数量/);
  assert.equal(state.ioWrites.length, 0);
  assert.equal(state.ui.size, 2);
  assert.match(state.ui.errorText, /数量/);
  const str = await state.commands['ai.config.save']({ size: '500' });
  assert.equal(str.ok, false);
  assert.match(str.error, /数量/);
  assert.equal(state.ioWrites.length, 0);
  assert.equal(state.ui.size, 2);
  // 连着两次拒绝之后再来一次合法保存：不被污染，照常成功。
  const ok = await state.commands['ai.config.save']({ size: 12 });
  assert.deepEqual(ok, { ok: true, error: '' });
  assert.equal(state.ioWrites.length, 1);
  assert.equal(state.ioWrites[0].value.size, 12);
  assert.equal(state.ui.size, 12);
});

test('config.save rejects a blank model and treats a whitespace-only key as absent', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  const bad = await state.commands['ai.config.save']({ model: '' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Model 不能为空/);
  assert.equal(state.ioWrites.length, 0);
  assert.equal(state.ui.model, 'gpt-mini');
  // 纯空白密钥 = 没提供，不是清除；落库载荷里仍是原密钥（与 null 保留、空串清除两条用例对齐）。
  const kept = await state.commands['ai.config.save']({ apiKey: '   ' });
  assert.deepEqual(kept, { ok: true, error: '' });
  assert.equal(state.ioWrites.length, 1);
  assert.equal(state.ioWrites[state.ioWrites.length - 1].value.apiKey, 'sk-secret');
  assert.equal(state.ui.hasKey, true);
});

test('config.save clears a stale rejection once a later save lands', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  const bad = await state.commands['ai.config.save']({ model: '   ' });
  assert.equal(bad.ok, false);
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /Model 不能为空/);
  // 用户照提示改好再存：设置页那一行只剩 errorText，留着旧拒绝就等于说「保存成功却显示失败」。
  const good = await state.commands['ai.config.save']({ model: 'gpt-mini' });
  assert.deepEqual(good, { ok: true, error: '' });
  assert.equal(state.ui.errorText, '');
  assert.equal(state.ui.phase, 'idle');
  assert.equal(state.ioWrites.length, 1);
});

test('config.save reports a storage write failure on the settings page', async () => {
  const state = fullHost({ settings: KEYED, writeFail: 'quota exceeded' });
  await activate(state.ctx);
  const got = await state.commands['ai.config.save']({ model: 'other-model' });
  assert.equal(got.ok, false);
  assert.match(got.error, /保存设置失败/);
  // 旧写法只 publish()，界面读到的还是空 errorText —— 写入失败在设置页完全看不出来。
  assert.match(state.ui.errorText, /保存设置失败/);
  assert.equal(state.ui.phase, 'error');
  assert.equal(state.ui.model, 'gpt-mini');
});

test('config.save returns to ready when a stale rejection is cleared with a list in hand', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.count > 0, true);
  const bad = await state.commands['ai.config.save']({ size: 0 });
  assert.equal(bad.ok, false);
  assert.equal(state.ui.phase, 'error');
  const good = await state.commands['ai.config.save']({ size: 3 });
  assert.deepEqual(good, { ok: true, error: '' });
  // 候播列表还在，清完陈旧错误必须回 ready；写成 idle 就是把「有歌可播」的页面谎报成空页。
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.errorText, '');
  assert.equal(state.ui.count > 0, true);
});

test('config.save keeps a newer rejection that landed during its own write roundtrip', async () => {
  const state = fullHost({ settings: KEYED, holdWrites: true });
  await activate(state.ctx);
  const first = state.commands['ai.config.save']({ model: 'deepseek-chat' });
  assert.equal(state.heldWrites.length, 1);
  // 写盘 promise 未决期间，另一条提交被当场拒绝 —— 那是用户最后一次操作，也是他唯一的失败线索。
  const second = await state.commands['ai.config.save']({ model: '' });
  assert.equal(second.ok, false);
  assert.match(state.ui.errorText, /Model 不能为空/);
  state.heldWrites[0].settle();
  assert.deepEqual(await first, { ok: true, error: '' });
  // 没有错误世代门的话，前一轮保存的成功结算会把这条**更新**的拒绝连字带相位一起抹掉。
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /Model 不能为空/);
  assert.equal(state.ui.model, 'deepseek-chat');
});
