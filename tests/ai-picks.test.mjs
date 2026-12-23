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
  'playback.controls',
  'ui.sidebar',
  'ui.pages',
  'ui.settings',
  'ui.toast',
  'ui.state',
  // 「去设置」直开包内设置弹层，对应宿主登记的 feature id `ui.dialogs`（host-contract.json:282，
  // 宿主允许清单 PluginPackage.cpp:345）。实测 `EchoPluginUi::showDialog` 自身不查 features，
  // 所以这条声明守的是清单与授权面，不是运行时开关——别指望漏声明会让宿主拦住调用。
  'ui.dialogs',
  // 页头那颗恒定的主题色封面走 `plugin.cover.createThemedIconCoverUrl`，对应宿主登记的 feature id
  // `cover.themed`（宿主允许清单 PluginPackage.cpp:242；host-contract.json:179）。它是清单口径的声明：
  // 宿主该实现自身不 authorize（EchoPluginCover.cpp:18-50 只判作用域与键名），所以**不**新增 capability
  // ——`cover` 那条授权只挂在 setFallback 上（:51-57）。contract membership 由下面
  // 'every declared feature exists in the real host contract' 那条遍历自动兜住。
  'cover.themed',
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
  assert.equal(MANIFEST.requires.hostVersion, '>=0.1.17');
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

test('toCandidate keeps the album pair from the kugou DTO', () => {
  const ok = toCandidate(
    {
      hash: 'A1B2C3D4E5F60718293A4B5C6D7E8F90',
      title: '海阔天空',
      artists: [{ name: 'Beyond' }],
      album_id: '  72771  ',
      album_title: ' Surprise ',
      cover_url: 'https://img/1.jpg',
      duration_ms: 326000,
    },
    'Beyond',
  );
  assert.equal(ok.album, 'Surprise');
  assert.equal(ok.albumId, '72771');
  // 显式 null 与非字符串都必须落到空串，不能变成字符串 'null'
  const nul = toCandidate(
    { hash: 'b'.repeat(32), title: 'x', album_title: null, album_id: null },
    '',
  );
  assert.equal(nul.album, '');
  assert.equal(nul.albumId, '');
  const junk = toCandidate({ hash: 'b'.repeat(32), title: 'x', album_title: 7, album_id: {} }, '');
  assert.equal(junk.album, '');
  assert.equal(junk.albumId, '');
  // 长度闸：专辑名压到 1024、id 压到 64（宿主白名单同口径）
  const long = toCandidate(
    { hash: 'b'.repeat(32), title: 'x', album_title: 'z'.repeat(2000), album_id: 'q'.repeat(200) },
    '',
  );
  assert.equal(long.album.length, 1024);
  assert.equal(long.albumId.length, 64);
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
 * README 功能节的「生成流程」一条与「已知局限」里「歌手只按名字认人」「结果经常凑不满」两条
 * （现编号 2/11）把「每位最多留 5 条」写成了对用户的承诺（也直接决定填 100 为何凑不满），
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

import {
  DEFAULT_VIEW,
  aggregateArtists,
  applyView,
  durationText,
  matches,
  mergeView,
  projectRows,
  publicRow,
  summarize,
  totalDurationText,
  viewProblem,
} from '../plugins/ai-picks/src/view.ts';

const cand = (over) =>
  Object.assign(
    {
      hash: 'a'.repeat(32),
      title: 'T',
      artist: 'A',
      cover: '',
      album: '',
      albumId: '',
      durationMs: 0,
      language: '',
      artistHint: 'A',
    },
    over,
  );

test('projectRows emits the host SongRow shape and keeps the original index', () => {
  const rows = projectRows([
    cand({
      hash: 'B'.repeat(32),
      title: '海阔天空',
      artist: 'Beyond / 刘德华',
      album: ' Surprise ',
      albumId: '72771',
      cover: 'https://c/1.jpg',
      durationMs: 326000,
    }),
    cand({ hash: 'c'.repeat(32), title: 'T2', durationMs: 75000 }),
  ]);
  assert.equal(rows.length, 2);
  const first = rows[0];
  assert.deepEqual(
    Object.keys(first).sort(),
    [
      'albumId',
      'albumText',
      'artistLinks',
      'coverUrl',
      'durationMs',
      'durationText',
      'extraText',
      'index',
      'original',
      'privilegeTags',
      'qualityLabel',
      'resourceId',
      'title',
      'artistText',
    ].sort(),
    '视图层的行多带一个 durationMs 供排序，发布时由 publicRow 剥掉',
  );
  assert.equal(first.index, 0, 'index 必须是候选原序号，不是可见位置');
  assert.equal(first.resourceId, 'kugou:' + 'b'.repeat(32), 'resourceId 与入队 id 同形且小写');
  assert.equal(first.title, '海阔天空');
  assert.equal(first.artistText, 'Beyond / 刘德华');
  assert.equal(first.albumText, 'Surprise');
  assert.equal(first.durationText, '5:26');
  assert.deepEqual(
    first.artistLinks,
    [{ name: 'Beyond / 刘德华', id: '' }],
    '缺 id 会让宿主 EchoArtistLinks 每次重评估抛错',
  );
  assert.equal(first.original, false);
  assert.deepEqual(first.privilegeTags, []);
  assert.equal(first.qualityLabel, '', '不显示语种标签，也不许编质量标');
});

test('projectRows truncates every text field to the payload budget', () => {
  const rows = projectRows([
    cand({
      hash: 'f'.repeat(100),
      title: 'x'.repeat(400),
      artist: 'a'.repeat(300),
      album: 'b'.repeat(400),
      cover: 'https://c/' + 'z'.repeat(4000),
    }),
  ]);
  assert.equal(rows[0].title.length, 160);
  assert.equal(rows[0].artistText.length, 80);
  assert.equal(rows[0].albumText.length, 120);
  assert.equal(
    rows[0].coverUrl.length,
    512,
    '封面留 512：签名串被截会出坏链接，又必须给 setState 的 1 MiB 留余量',
  );
  assert.equal(
    rows[0].resourceId,
    'kugou:' + 'f'.repeat(64),
    'hash 钳到 64 再小写，与 queue.ts 的 clip(hash,64).toLowerCase() 同形，Task 6 定位当前播放行才不分叉',
  );
});

test('publicRow drops the sort-only durationMs and matches folds case across three columns', () => {
  const row = projectRows([cand({ album: 'Del Action', durationMs: 326000 })])[0];
  const box = publicRow(row);
  assert.equal(Object.keys(box).length, 13);
  assert.equal('durationMs' in box, false, '载荷里多一个键就多一处能被宿主挑毛病的地方');
  assert.equal(box.durationText, '5:26');
  assert.equal(matches(row, ''), true, '空查询不过滤');
  assert.equal(matches(row, 'del'), true);
  assert.equal(matches(row, 'DEL'), true);
  assert.equal(matches(row, '  del  '), true, '两侧空白要吃掉');
  assert.equal(matches(row, '不存在'), false);
  assert.deepEqual(box.artistLinks, row.artistLinks, '浅拷贝不改内容');
  assert.notEqual(box.artistLinks, row.artistLinks, '发布载荷不得与 allRows 共享 artistLinks 引用');
  assert.notEqual(
    box.privilegeTags,
    row.privilegeTags,
    '发布载荷不得与 allRows 共享 privilegeTags 引用',
  );
});

test('applyView returns the same row objects so the page can compare identity cheaply', () => {
  const rows = projectRows([cand({ hash: 'a'.repeat(32) }), cand({ hash: 'b'.repeat(32) })]);
  const got = applyView(rows, DEFAULT_VIEW);
  assert.equal(got[0] === rows[0], true);
  assert.equal(got.length, 2);
  assert.notEqual(rows, got, '排序结果是新数组，不许原地改调用方的顺序');
});

test('durationText and totalDurationText cover the boundary formats', () => {
  assert.equal(durationText(0), '0:00');
  assert.equal(durationText(-5), '0:00');
  assert.equal(durationText(NaN), '0:00');
  assert.equal(durationText(75000), '1:15');
  assert.equal(durationText(3600000 + 61000), '61:01', '行内不折算小时，与宿主 m:ss 同口径');
  assert.equal(totalDurationText(0), '0 秒');
  assert.equal(totalDurationText(45000), '45 秒');
  assert.equal(totalDurationText(326000), '5 分 26 秒');
  assert.equal(totalDurationText(3600000), '1 小时 0 分');
  assert.equal(
    totalDurationText(3600000 + 45000),
    '1 小时 0 分',
    '小时位丢秒，与本地音乐的头部统计同口径',
  );
});

test('applyView filters by title, artist and album case-folded and sorts each column', () => {
  const rows = projectRows([
    cand({
      hash: 'a'.repeat(32),
      title: '光辉岁月',
      artist: 'Beyond',
      album: '命运派对',
      durationMs: 300000,
    }),
    cand({
      hash: 'b'.repeat(32),
      title: '海阔天空',
      artist: 'Beyond',
      album: 'Del Action',
      durationMs: 326000,
    }),
    cand({
      hash: 'c'.repeat(32),
      title: '青花瓷',
      artist: '周杰伦',
      album: '我很念旧',
      durationMs: 220000,
    }),
  ]);
  assert.deepEqual(
    applyView(rows, Object.assign({}, DEFAULT_VIEW, { query: '' })).map((r) => r.index),
    [0, 1, 2],
  );
  assert.deepEqual(
    applyView(rows, Object.assign({}, DEFAULT_VIEW, { query: 'BEYOND' })).map((r) => r.index),
    [0, 1],
    '歌手命中',
  );
  assert.deepEqual(
    applyView(rows, Object.assign({}, DEFAULT_VIEW, { query: 'del' })).map((r) => r.index),
    [1],
    '专辑命中',
  );
  assert.deepEqual(
    applyView(rows, Object.assign({}, DEFAULT_VIEW, { query: '不存在' })),
    [],
    '空结果就是空数组，页面自己出空态',
  );
  const byDuration = applyView(
    rows,
    Object.assign({}, DEFAULT_VIEW, { sortField: 5, sortDirection: 1 }),
  );
  assert.deepEqual(
    byDuration.map((r) => r.index),
    [2, 0, 1],
    '时长按数值比，不是字符串比',
  );
  const desc = applyView(rows, Object.assign({}, DEFAULT_VIEW, { sortField: 5, sortDirection: 2 }));
  assert.deepEqual(
    desc.map((r) => r.index),
    [1, 0, 2],
  );
  const byIndex = applyView(
    rows,
    Object.assign({}, DEFAULT_VIEW, { sortField: 1, sortDirection: 2 }),
  );
  assert.deepEqual(
    byIndex.map((r) => r.index),
    [2, 1, 0],
  );
  assert.deepEqual(
    rows.map((r) => r.index),
    [0, 1, 2],
    'applyView 不许改调用方的数组',
  );
});

test('applyView sorts duration numerically across the 9/10-minute digit boundary', () => {
  // 上面那簇夹具 300000/326000/220000 全在个位数分钟档，'5:00'/'5:26'/'3:40' 的字典序与数值序同序,
  // 杀不死「按 durationText 字符串排序」的变异。这里跨 9/10 分钟位：'9:00' > '10:00' 字典序必翻反。
  const rows = projectRows([
    cand({ hash: 'a'.repeat(32), title: 'Nine', durationMs: 540000 }),
    cand({ hash: 'b'.repeat(32), title: 'Ten', durationMs: 600000 }),
  ]);
  assert.equal(rows[0].durationText, '9:00');
  assert.equal(rows[1].durationText, '10:00');
  assert.deepEqual(
    applyView(rows, Object.assign({}, DEFAULT_VIEW, { sortField: 5, sortDirection: 1 })).map(
      (r) => r.index,
    ),
    [0, 1],
    '540000 必须排在 600000 前：字符串序会把 10:00 排到 9:00 前面',
  );
  assert.deepEqual(
    applyView(rows, Object.assign({}, DEFAULT_VIEW, { sortField: 5, sortDirection: 2 })).map(
      (r) => r.index,
    ),
    [1, 0],
    '降序同理按数值翻面',
  );
});

test('applyView sorts fields 3 and 4 by artist then album text', () => {
  // 表头把「序号/歌名/歌手/专辑/时长」报成 field 1..5（宿主 modules/EchoMusic/Music/
  // SongListHeader.qml:60-110 的 field: 1..5），页面 onSortPicked 原样转成 ai.view。
  // SORT_KEYS 里 3/4 一旦错位（互换、或退到 title），rowsToken 照样换号、页面一声不响，
  // 只有落序能看出来 —— 表头箭头说按歌手、行序却按专辑，是静默错排，不是崩溃。
  // 夹具三列两两不同序（artist 升 [2,1,0]、album 升 [1,0,2]、title 升 [0,2,1]），
  // 所以「3/4 互换」和「3/4 都指向 title」两种错位都会红。
  const rows = projectRows([
    cand({ hash: '1'.repeat(32), title: 'aa', artist: 'cc', album: 'bb' }),
    cand({ hash: '2'.repeat(32), title: 'cc', artist: 'bb', album: 'aa' }),
    cand({ hash: '3'.repeat(32), title: 'bb', artist: 'aa', album: 'cc' }),
  ]);
  const orderOf = (field, direction) =>
    applyView(
      rows,
      Object.assign({}, DEFAULT_VIEW, { sortField: field, sortDirection: direction }),
    ).map((r) => r.index);
  assert.deepEqual(orderOf(3, 1), [2, 1, 0], 'field 3 = 歌手升序');
  assert.deepEqual(orderOf(3, 2), [0, 1, 2], 'field 3 降序翻面');
  assert.deepEqual(orderOf(4, 1), [1, 0, 2], 'field 4 = 专辑升序');
  assert.deepEqual(orderOf(4, 2), [2, 0, 1], 'field 4 降序翻面');
  // 第三列单独钉一次，坐实「比较的是 artistText/albumText，不是 title」——不新增断言种类，
  // 只让三条期望互不相同。
  assert.deepEqual(orderOf(2, 1), [0, 2, 1], 'field 2 = 歌名，与歌手、专辑两列都不同序');
});

test('applyView keeps ties stable by original index so re-sorting never shuffles rows', () => {
  const rows = projectRows([
    cand({ hash: '1'.repeat(32), title: 'same', artist: 'A' }),
    cand({ hash: '2'.repeat(32), title: 'same', artist: 'B' }),
    cand({ hash: '3'.repeat(32), title: 'same', artist: 'C' }),
  ]);
  const asc = applyView(rows, Object.assign({}, DEFAULT_VIEW, { sortField: 2, sortDirection: 1 }));
  assert.deepEqual(
    asc.map((r) => r.index),
    [0, 1, 2],
  );
  assert.deepEqual(
    applyView(asc, Object.assign({}, DEFAULT_VIEW, { sortField: 2 })).map((r) => r.index),
    [0, 1, 2],
    '默认方向是升序',
  );
});

test('aggregateArtists splits multi-artist rows and keeps first-seen order', () => {
  const rows = projectRows([
    cand({ hash: '1'.repeat(32), artist: 'Beyond' }),
    cand({ hash: '2'.repeat(32), artist: 'Beyond / 黄家驹' }),
    cand({ hash: '3'.repeat(32), artist: '周杰伦' }),
    cand({ hash: '4'.repeat(32), artist: '' }),
  ]);
  const got = aggregateArtists(rows);
  assert.deepEqual(
    got.map((a) => [a.name, a.count]),
    [
      ['Beyond', 2],
      ['黄家驹', 1],
      ['周杰伦', 1],
    ],
  );
  assert.equal(got[0].sample, 'T');
});

test('summarize reports shown versus total and an empty-safe duration', () => {
  const candidates = [
    cand({ durationMs: 300000 }),
    cand({ durationMs: 326000 }),
    cand({ durationMs: NaN }),
  ];
  const rows = projectRows(candidates);
  const all = summarize(rows, applyView(rows, DEFAULT_VIEW), DEFAULT_VIEW);
  assert.deepEqual(all, {
    shown: 3,
    total: 3,
    artistCount: 1,
    durationText: '10 分 26 秒',
    filtering: false,
  });
  const filtered = summarize(
    rows,
    applyView(rows, Object.assign({}, DEFAULT_VIEW, { query: 'nope' })),
    Object.assign({}, DEFAULT_VIEW, { query: 'nope' }),
  );
  assert.equal(filtered.shown, 0);
  assert.equal(filtered.total, 3);
  assert.equal(filtered.durationText, '0 秒');
  assert.equal(filtered.filtering, true, '筛空了要能和「一首都没生成」区分开');
});

test('viewProblem rejects the values the command layer must not silently coerce', () => {
  assert.equal(viewProblem({}), '');
  assert.equal(
    viewProblem({ tab: 'artists', sortField: 5, sortDirection: 2, query: '  rock ' }),
    '',
  );
  assert.match(viewProblem({ tab: 'songs2' }), /页签/);
  assert.match(viewProblem({ tab: 1 }), /页签/);
  assert.match(viewProblem({ sortField: 0 }), /排序列/);
  assert.match(viewProblem({ sortField: 6 }), /排序列/);
  assert.match(viewProblem({ sortField: 1.5 }), /排序列/);
  assert.match(viewProblem({ sortField: '2' }), /排序列/);
  assert.match(viewProblem({ sortDirection: 0 }), /排序方向/);
  assert.match(
    viewProblem({ sortDirection: -1 }),
    /排序方向/,
    '宿主表头不认 -1，喂进来只会在第 2 列画错箭头',
  );
  assert.match(viewProblem({ sortDirection: 3 }), /排序方向/);
  assert.equal(
    viewProblem({ sortDirection: 2 }),
    '',
    '2 = 降序是宿主口径（SongListHeader.qml:39）',
  );
  assert.match(viewProblem({ sortDirection: true }), /排序方向/);
  assert.match(viewProblem({ query: 7 }), /搜索词/);
  assert.match(viewProblem({ query: null }), /搜索词/);
});

test('mergeView takes only the supplied keys and trims the query', () => {
  assert.deepEqual(mergeView(DEFAULT_VIEW, {}), DEFAULT_VIEW);
  assert.deepEqual(mergeView(DEFAULT_VIEW, { query: '  粤语  ' }).query, '粤语');
  assert.deepEqual(mergeView(DEFAULT_VIEW, { tab: 'artists' }), {
    tab: 'artists',
    sortField: 1,
    sortDirection: 1,
    query: '',
  });
  assert.equal(
    mergeView(Object.assign({}, DEFAULT_VIEW, { query: 'x' }), { sortField: 5 }).query,
    'x',
    '缺省键必须保留现值',
  );
  assert.equal(mergeView(DEFAULT_VIEW, { query: 'q'.repeat(400) }).query.length, 80);
  assert.equal(DEFAULT_VIEW.query, '', 'mergeView 不许把入参就地改脏');
  assert.equal(DEFAULT_VIEW.tab, 'songs', 'mergeView 不许把入参就地改脏');
});

/**
 * 2026-12-23 真机回报「切到歌手页签后点『歌曲』整页毫无动静」的根因层。
 * 旧写法 `tab: input.tab === 'artists' ? 'artists' : current.tab === 'artists' ? 'artists' : 'songs'`
 * 只把 'artists' 当输入，`'songs'` 落进「保留现值」分支，于是歌手页永远切不回来；entry.ts 的
 * ai.view 又按「合出来逐键相同即空转」早返回，连一次 publish 都不发。同一条洞还让「点歌手行 →
 * 切回歌曲页并填入名字」只改搜索词不切页。三档分开钉：显式合法值 / 缺省 / 非法值。
 */
test('mergeView honours an explicit tab and only keeps the current one when absent', () => {
  const artists = Object.assign({}, DEFAULT_VIEW, { tab: 'artists' });
  const songs = Object.assign({}, DEFAULT_VIEW, { tab: 'songs' });
  // ① 显式合法值一律按它切 —— 'songs' 必须能切回，这是本轮修的那条洞
  assert.equal(mergeView(artists, { tab: 'songs' }).tab, 'songs');
  assert.equal(mergeView(songs, { tab: 'artists' }).tab, 'artists');
  assert.equal(mergeView(artists, { tab: 'artists' }).tab, 'artists');
  assert.equal(mergeView(songs, { tab: 'songs' }).tab, 'songs');
  // 切页签与改搜索词同时落地时两件事都要生效（点歌手行就是这一档）
  const both = mergeView(artists, { tab: 'songs', query: 'Beyond' });
  assert.equal(both.tab, 'songs', '只吃 query 不吃 tab 就是当年那个形状');
  assert.equal(both.query, 'Beyond');
  // ② 缺省才保留现值 —— entry.ts 的「逐键相同即空转」早返回靠这一档
  assert.equal(mergeView(artists, {}).tab, 'artists');
  assert.equal(mergeView(songs, {}).tab, 'songs');
  assert.equal(mergeView(artists, { query: 'x' }).tab, 'artists');
  assert.equal(mergeView(artists, { tab: undefined }).tab, 'artists');
  // ③ 非法值保留现值：viewProblem（同文件）已把 tab 限定成这两个字面量或 undefined，命令层先挡一次；
  // mergeView 这里不许替绕过闸门的直调用把垃圾写进视图 —— 所以不能写成 input.tab ?? current.tab。
  assert.equal(mergeView(artists, { tab: 'albums' }).tab, 'artists');
  assert.equal(mergeView(songs, { tab: 'albums' }).tab, 'songs');
  assert.equal(mergeView(songs, { tab: 'SONGS' }).tab, 'songs', '大小写敏感的枚举，不做静默归一');
  assert.equal(mergeView(songs, { tab: null }).tab, 'songs');
  assert.equal(mergeView(songs, { tab: 1 }).tab, 'songs');
  assert.equal(mergeView(songs, { tab: { toString: () => 'songs' } }).tab, 'songs');
  // 入参仍然不许被就地改脏（上面用的是副本，这里再对 DEFAULT_VIEW 本体走一遍）
  mergeView(DEFAULT_VIEW, { tab: 'artists', query: '  改一下  ' });
  assert.equal(DEFAULT_VIEW.tab, 'songs', 'mergeView 不许把入参就地改脏');
  assert.equal(DEFAULT_VIEW.query, '', 'mergeView 不许把入参就地改脏');
});

import { enqueue, insertInto, queueTitleFor, toQueueTrack } from '../plugins/ai-picks/src/queue.ts';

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
 * 逐条复刻宿主 EchoPluginPlaylist.cpp：`validateTracks` 照抄 parse(:50-146)，replace(:149-176)
 * 与 append(:217-239) 共用，闸序也照宿主 —— replace = id 正则 → title 长度 → parse → startIndex；
 * append = 队列存在 → parse → placement。R2 F2 之前的桩缺十进制闸 / data 对象闸 / 批次上限，
 * 且 append 连 id 正则都没抄 —— F1 就是这么溜过去的。三处刻意偏离，如实记录：
 * - 4 MiB 闸用 `JSON.stringify(tracks).length` 近似宿主 QJsonDocument::Compact 的字节数
 *   （JS 数 UTF-16 码元、宿主数 UTF-8 字节，ASCII 同序、中文量级相同，不追字节级相等）；
 * - albumId/songId 十进制闸写死 /^\d{1,19}$/，与 toQueueTrack 同源（都比宿主更严）：宿主走 toULongLong
 *   （:111-121），空串 / '0x1f' / '12.5' / 负号一律 ok=false；ULLONG_MAX =
 *   18446744073709551615 本身就是 20 位，更大的 20 位串 Qt 判溢出同样整批拒收，19 位恒在范围内。
 *   桩与实现同正则，都不往下抠「20 位但 ≤ ULLONG_MAX」的宿主合法值——宁可省略键，不赌整批拒收；
 *   更严的那一处是 ' 12'：Qt toULongLong 忽略首尾空白且宿主没先 trim，宿主其实收，我们仍省略键。
 * - append 不建模 `model->rowCount() + tracks.size() > 10000`（:228）：要模拟它得给桩引入
 *   行存储，收益低于噪声。批次级 10000 行闸（parse:50-51）是有的。
 * replace 成功置 state.exists = true 并记 state.queueKey = 'plugin/ai-picks/' + id —— 宿主 replace 就是
 * 「队列从此归本插件、后续 append 有目标」（:168-175），「建队 → 可追加」这条因果链必须是桩的一部分；
 * append 的存在性闸因此按全键逐字匹配（对齐宿主 modelForKey，:217-223 + PlaybackQueueCatalog.cpp:35-41），
 * 这是对齐而非偏离，不进上面三处。
 * 返回值带 id: 'ai-picks'（同 fullHost 的 state.ctx），queue.ts 的 queueKeyFor 才有 ctx.id 可拼全键。
 * audioSource 能力由 state.audioSource 开关（默认关），让「空 hash 被拒」这条闸可测。
 * 宿主返回的是 operation，不是 Promise，所以这里必须给 { state, result, errorMessage, errorCode }。
 */
function hostPlaylist(state) {
  const idPattern = /^[a-zA-Z0-9_.:-]{1,512}$/;
  const hashPattern = HEX;
  const sourceIdPattern = /^[a-zA-Z0-9_.:/-]{1,256}$/;
  const decimalId = /^\d{1,19}$/;
  const fail = (message) => ({
    state: 3,
    result: undefined,
    errorMessage: message,
    errorCode: 'InvalidArgument',
  });
  /** 返回宿主原句错误；空串 = 通过。文案前缀 `tracks[N].field …` 照宿主 invalid()（:61-63）。 */
  const validateTracks = (tracks) => {
    if (tracks.length > 10000) return `tracks count ${tracks.length} exceeds limit 10000`;
    const bytes = JSON.stringify(tracks).length; // 近似，见头注
    if (bytes > 4 * 1024 * 1024) return `tracks JSON byte length ${bytes} exceeds limit 4194304`;
    for (let index = 0; index < tracks.length; index += 1) {
      const track = tracks[index];
      if (!track || typeof track !== 'object' || Array.isArray(track))
        return `tracks[${index}] must be an object`;
      for (const key of Object.keys(track)) {
        if (!FIELDS.includes(key))
          return `tracks[${index}] contains an unsupported field: ${key.slice(0, 64)}`;
        if (key !== 'durationMs' && key !== 'data' && typeof track[key] !== 'string')
          return `tracks[${index}].${key} must be a string`;
      }
      // 宿主要的是 QVariant::QVariantMap（:76-82）：null 的 typeof 也是 'object'，必须显式点名才拦得住。
      if (
        track.data !== undefined &&
        (track.data === null || typeof track.data !== 'object' || Array.isArray(track.data))
      )
        return `tracks[${index}].data must be a JSON object`;
      if (!idPattern.test(track.id || '')) {
        return `tracks[${index}].id must contain 1..512 letters, digits, underscores, dots, colons or hyphens`;
      }
      for (const field of ['title', 'artist', 'album', 'cover']) {
        const limit = field === 'cover' ? 16384 : 1024;
        const length = (track[field] || '').length;
        if (length > limit)
          return `tracks[${index}].${field} length ${length} exceeds limit ${limit}`;
      }
      const hasDuration = track.durationMs !== undefined;
      if (hasDuration && typeof track.durationMs !== 'number')
        return `tracks[${index}].durationMs must be a number`;
      const duration = hasDuration ? track.durationMs : 0;
      if (!isFinite(duration) || duration < 0 || duration > 86400000)
        return `tracks[${index}].durationMs must be finite and within 0..86400000`;
      for (const field of ['albumId', 'songId']) {
        // 宿主对缺省键用 map.value(field, '0')（:112）——不带键合法，带键就必须十进制串。
        if (track[field] !== undefined && !decimalId.test(track[field]))
          return `tracks[${index}].${field} must be an unsigned integer string`;
      }
      if (!track.hash) {
        if (!state.audioSource)
          return `tracks[${index}].sourceId requires audioSource capability for a track without hash`;
        if (!sourceIdPattern.test(track.sourceId || ''))
          return `tracks[${index}].sourceId must contain 1..256 letters, digits, underscores, dots, colons, slashes or hyphens`;
      } else if (!hashPattern.test(track.hash)) {
        return `tracks[${index}].hash must contain 32 hexadecimal characters`;
      }
    }
    return '';
  };
  return {
    id: 'ai-picks',
    playlist: {
      replace(id, title, tracks, startIndex) {
        state.calls.push({ id, title, tracks, startIndex });
        if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(id)) {
          return fail('Queue id must contain 1..128 letters, digits, underscores, dots or hyphens');
        }
        if ((title || '').length > 1024)
          return fail(`Queue title length ${(title || '').length} exceeds limit 1024`);
        const error = validateTracks(tracks);
        if (error) return fail(error);
        if (startIndex < -1 || startIndex >= tracks.length) {
          return fail(
            `startIndex ${startIndex} must be -1 or a valid index in ${tracks.length} tracks`,
          );
        }
        state.exists = true;
        // 宿主 replace 在末尾才拼命名空间（EchoPluginPlaylist.cpp:168），catalog 里存的是全键。
        state.queueKey = 'plugin/ai-picks/' + id;
        return { state: 2, result: undefined };
      },
      append(key, tracks, placement) {
        if (!state.appendCalls) state.appendCalls = [];
        state.appendCalls.push({ key, tracks, placement });
        // 宿主 modelForKey 是 entry.key == key 的线性精确匹配（PlaybackQueueCatalog.cpp:35-41），
        // 所以 Queue does not exist 有两种成因：队列真没了，以及键形状写错（短 id 顶不上全键）。
        // 桩必须两种都给得出来 —— 只看 exists 的闸会让「append 传短 id」这种真机必炸的写法全绿过关。
        if (!state.exists || key !== state.queueKey) return fail('Queue does not exist');
        const error = validateTracks(tracks);
        if (error) return fail(error);
        if (!['last', 'next', 'after'].includes(placement))
          return fail('placement must be last, next or after');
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
  // 宿主对 albumId 走十进制校验（EchoPluginPlaylist.cpp:111-121），空串会整批拒收，所以
  // 这份没带可用专辑 id 的夹具只出 7 键 —— 键省略不是丢字段，是保住整单 replace 的唯一姿势。
  assert.deepEqual(Object.keys(track).sort(), [
    'album',
    'artist',
    'cover',
    'durationMs',
    'hash',
    'id',
    'title',
  ]);
  // 带十进制专辑 id 才是原来的 8 键形态：钉住「合法就进键」，与上面的省略成对。
  assert.deepEqual(Object.keys(toQueueTrack({ hash: 'a'.repeat(32), albumId: '72771' })).sort(), [
    'album',
    'albumId',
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

test('toQueueTrack carries the album pair inside the host whitelist', async () => {
  // 队列层只做长度收口，不做 trim：去空白是 kugou.ts clampText 的活（`toCandidate` 出来就没有首尾空格）。
  const track = toQueueTrack(cand({ hash: 'A'.repeat(32), album: 'Surprise', albumId: '72771' }));
  assert.equal(track.album, 'Surprise');
  assert.equal(track.albumId, '72771');
  assert.equal(
    toQueueTrack(cand({ hash: 'a'.repeat(32), album: 'z'.repeat(2000) })).album.length,
    1024,
  );
  assert.equal(
    toQueueTrack(cand({ hash: 'a'.repeat(32) })).album,
    '',
    'album 是纯文本字段，空串合法，缺专辑也带键',
  );
  // R2 F1：宿主对 albumId 走 toULongLong 十进制校验（:111-121），空串 ok=false ——
  // 「缺专辑也要带键写空串」是假话，会把手上每一单 replace 都炸成 InvalidArgument。
  assert.equal(
    'albumId' in toQueueTrack(cand({ hash: 'a'.repeat(32) })),
    false,
    '没有可用专辑 id 时整键省略（宿主缺省值本来就是 0），写空串键会让整批被拒',
  );
  // 闸比宿主严的那一格是 ' 12'：Qt toULongLong 忽略首尾空白、宿主也没先 trim（:111-115），宿主其实收。
  // 这条钉的是我们「宁可省略键」的行为，不是宿主判拒 —— 把它写成宿主行为，下一轮就会有人来「放宽对齐」。
  for (const junk of ['q'.repeat(200), 'abc', '0x1f', ' 12', '12.5', '1'.repeat(21), '-3', '0x0']) {
    assert.equal(
      'albumId' in toQueueTrack(cand({ hash: 'a'.repeat(32), albumId: junk })),
      false,
      `非十进制的 ${JSON.stringify(junk)} 必须整键省略；旧断言「钳到 64 字符」保不住它——64 个 q 照样拒收`,
    );
  }
  // 合法边界反向也要钉：1 位与 19 位十进制（含前导零）照样进键，别把闸收紧成「只认小数字」。
  assert.equal(toQueueTrack(cand({ hash: 'a'.repeat(32), albumId: '0' })).albumId, '0');
  assert.equal(toQueueTrack(cand({ hash: 'a'.repeat(32), albumId: '007' })).albumId, '007');
  assert.equal(
    toQueueTrack(cand({ hash: 'a'.repeat(32), albumId: '7'.repeat(19) })).albumId,
    '7'.repeat(19),
    '19 位是 ULLONG_MAX 位数的安全上界，必须进键',
  );
  // R3-1 溢出窗口：ULLONG_MAX = 18446744073709551615 本身就是 20 位，更大的 20 位串宿主
  // toULongLong 判溢出 → ok=false → 整批 replace/append 拒收。闸收到 19 位后这两条必须整键省略
  // ——把 DECIMAL_ID 放宽回 {1,20} 这条就红。
  for (const overflow20 of ['9'.repeat(20), '7'.repeat(20)]) {
    assert.equal(
      'albumId' in toQueueTrack(cand({ hash: 'a'.repeat(32), albumId: overflow20 })),
      false,
      `大于 ULLONG_MAX 的 20 位串（${overflow20.slice(0, 4)}…）必须整键省略，写进去会让整批被拒`,
    );
  }
  // 端到端（R2 F1）：候选缺 album_id 时整条链在忠实桩下仍 ok —— 新鲜 state 不带 exists，
  // enqueue 能成功本身就吃住了「replace 建队 → 之后可 append」这条因果链（桩见 hostPlaylist 头注）。
  const state = { calls: [], appendCalls: [] };
  const ctx = hostPlaylist(state);
  const bare = toQueueTrack(cand({ hash: 'a'.repeat(32), title: '没专辑的歌' }));
  const got = await enqueue(ctx, [bare], 'AI · Beyond', 0);
  assert.equal(got.ok, true, '缺专辑 id 的候选不能把整单挤成 InvalidArgument');
  assert.equal(state.exists, true, 'replace 落地后桩要认队列存在');
  const appended = await insertInto(ctx, [bare], 'next');
  assert.equal(appended.ok, true, '建队之后的追加闸要能过');
  // R4-1：replace 落地后桩要按宿主形状记**全键**（短 id 是宿主自己拼前缀前的入参，:168）。
  assert.equal(state.queueKey, 'plugin/ai-picks/temp');
  // 同一个已建队的 state：裸短键打 append 必被拒，全键必过 —— 桩不钉这一条，
  // 「append 传短 id」这种真机上每次都说 Queue does not exist 的写法就能一路全绿。
  const bareKeyOp = ctx.playlist.append('temp', [bare], 'next');
  assert.equal(bareKeyOp.state, 3, '宿主 modelForKey 逐字相等，短 id 顶不上全键');
  assert.match(bareKeyOp.errorMessage, /Queue does not exist/);
  const fullKeyOp = ctx.playlist.append('plugin/ai-picks/temp', [bare], 'next');
  assert.equal(fullKeyOp.state, 2, '全键才过得去存在性闸');
  const rejected = await insertInto(
    hostPlaylist({ calls: [], appendCalls: [], exists: false }),
    [bare],
    'next',
  );
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /Queue does not exist/);
  assert.equal(rejected.code, 'InvalidArgument', 'code 要透传宿主 errorCode 供 entry 分流');
  const empty = await insertInto(
    hostPlaylist({ calls: [], appendCalls: [], exists: true, queueKey: 'plugin/ai-picks/temp' }),
    [],
    'last',
  );
  assert.equal(empty.ok, false, '空批次必须自己挡在宿主调用之前');
});

test('the host playlist stub really enforces the parse gates it claims', async () => {
  // R2 F2.5 桩见证：桩的严格性本身要有测试引用，否则下一轮又会像 F1 那样被悄悄放宽。
  // 全部手拼载荷、不经过 toQueueTrack —— 这里钉的是桩，不是实现。
  const valid = { id: 'kugou:' + 'a'.repeat(32), hash: 'a'.repeat(32), title: 't' };
  // exists 预置成「队列已在，且键是全键」——R4-1 后 append 的键闸也属于「exists」这一闸，
  // 不记 queueKey 会让下面两条 parse/placement 断言先被 Queue does not exist 拦下、测不到靶子。
  const state = { calls: [], appendCalls: [], exists: true, queueKey: 'plugin/ai-picks/temp' };
  const ctx = hostPlaylist(state);
  // 宿主原句 must be an unsigned integer string（:111-121）：空串 toULongLong ok=false。
  const emptyAlbum = await enqueue(ctx, [{ ...valid, albumId: '' }], 'AI · 测试', 0);
  assert.equal(emptyAlbum.ok, false, 'albumId 空串必须被桩拒掉');
  assert.match(emptyAlbum.error, /tracks\[0\]\.albumId must be an unsigned integer string/);
  const badSong = await insertInto(ctx, [{ ...valid, songId: '0x1f' }], 'next');
  assert.equal(badSong.ok, false);
  assert.match(badSong.error, /tracks\[0\]\.songId must be an unsigned integer string/);
  // 闸序照宿主 append（:221-227）：exists 先于 parse 先于 placement。
  const gone = await insertInto(
    hostPlaylist({ calls: [], appendCalls: [], exists: false }),
    [{ ...valid, albumId: 'zzz' }],
    'middle',
  );
  assert.match(gone.error, /Queue does not exist/, '队列存在性闸必须先于载荷校验');
  const badPlacement = await insertInto(ctx, [{ ...valid, albumId: 'zzz' }], 'middle');
  assert.match(
    badPlacement.error,
    /albumId must be an unsigned integer string/,
    'parse 先于 placement',
  );
  // data 必须是普通对象（:76-81）；durationMs 给字符串吃的是「must be a number」（:100-106），
  // 不是白名单循环的 must be a string（那两个字段被排除在外，:72-74）。
  const badData = await enqueue(ctx, [{ ...valid, data: [1] }], 'AI · 测试', 0);
  assert.match(badData.error, /tracks\[0\]\.data must be a JSON object/);
  // R4-4：宿主 :76-82 要的是 QVariantMap，null 不是 —— 而 typeof null === 'object'，
  // 少了显式的 === null 判定这条就漏网（宿主给的原句与 [1] 同句）。
  const nullData = await enqueue(ctx, [{ ...valid, data: null }], 'AI · 测试', 0);
  assert.equal(nullData.ok, false, 'data: null 必须被桩拒掉');
  assert.match(nullData.error, /tracks\[0\]\.data must be a JSON object/);
  const badDuration = await enqueue(ctx, [{ ...valid, durationMs: '123' }], 'AI · 测试', 0);
  assert.match(badDuration.error, /tracks\[0\]\.durationMs must be a number/);
  // audioSource 能力开关（:122-130）：默认关 → 空 hash 拒；开 → 还要过 sourceId 正则。
  const noHash = { id: 'kugou:stream', title: 't' };
  const needCap = await enqueue(ctx, [noHash], 'AI · 测试', 0);
  assert.match(needCap.error, /requires audioSource capability for a track without hash/);
  const capCtx = hostPlaylist({ calls: [], appendCalls: [], exists: true, audioSource: true });
  const badSource = await enqueue(capCtx, [noHash], 'AI · 测试', 0);
  assert.match(badSource.error, /sourceId must contain 1\.\.256/);
  const goodSource = await enqueue(
    capCtx,
    [{ ...noHash, sourceId: 'ai-picks/stream/1' }],
    'AI · 测试',
    0,
  );
  assert.equal(goodSource.ok, true);
  // 批次行数闸（:50-51）：10001 行整批拒。
  const flooded = new Array(10001).fill(valid);
  const tooMany = await enqueue(ctx, flooded, 'AI · 测试', 0);
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /tracks count 10001 exceeds limit 10000/);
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
  assert.deepEqual(got, { ok: true, error: '', code: '' });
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
  assert.deepEqual(got, { ok: true, error: '', code: '' });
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
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', 1), { ok: true, error: '', code: '' });
  assert.equal(state.calls[0].startIndex, 1);
  // 越界要自己修成 0：放行到宿主就是整批 InvalidArgument，用户看到的是点了没反应。
  // 这条专门钉 `< length` 的右边界——写成 `<= length` 时 2 会被原样送出去。
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', 2), { ok: true, error: '', code: '' });
  assert.equal(state.calls[1].startIndex, 0);
  // -1 在宿主侧是「只挂队列不起播」，本插件不供这个语义，归一到 0 而不是透传。
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', -1), { ok: true, error: '', code: '' });
  assert.equal(state.calls[2].startIndex, 0);
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', NaN), { ok: true, error: '', code: '' });
  assert.equal(state.calls[3].startIndex, 0);
  assert.deepEqual(await enqueue(ctx, tracks, 'AI · 测试', '1'), { ok: true, error: '', code: '' });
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
    appendCalls: [],
    kugouCalls: [],
    netCalls: [],
    ioWrites: [],
    heldWrites: [],
    heldAppends: [],
    heldReplaces: [],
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
        // 有意的轻桩：只记录调用 + 可注失败，不跑 validateTracks —— 载荷合法性由 hostPlaylist
        // 忠实桩与 toQueueTrack 用例在队列层钉（见其头注与本文件端到端那条），这里是路由层分工，不是漏抄。
        state.calls.push({ id, title, tracks, start });
        if (conf.replaceFail) return failOp(conf.replaceFail);
        // replaceHold：把 replace 的回包停在未决态、由用例显式放行（形状照下面的 appendHold），
        // 钉的是「宿主写往返期间点了清空」这条时序。settle 默认落**成功** —— 最伤的一种正是
        // 成功回包：它会把 queueLive 抬回 true、给已回 idle 的页面刷一句「已播放整单」。
        if (conf.replaceHold) {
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
            // settle() 不带参数 = 放行成成功；settle(code, message) = 让宿主拒绝这次写入。
            settle: (code, message) => {
              if (code) {
                op.state = 3;
                op.errorMessage = message || 'InvalidArgument: queue write rejected';
                op.errorCode = code;
              } else {
                op.state = 2;
              }
              listeners.slice().forEach((fn) => fn());
            },
          };
          state.heldReplaces.push(op);
          return op;
        }
        return opOk(undefined);
      },
      append: (key, tracks, placement) => {
        // 与 replace 同款轻桩分工：记录 + 注失败，载荷闸在 hostPlaylist，不在这里重复。
        state.appendCalls.push({ key, tracks, placement });
        if (conf.appendFail) {
          // 纯字符串保持向后兼容（老用例只喂 message）；{ message, code } 形态用来分型：
          // 宿主失败至少四类 —— InvalidArgument: Queue does not exist（:223）、
          // StaleQueue: Queue was replaced or removed（:197）、
          // StaleQueue: Queue changed before the command ran（:209）、op->cancel()（:207），
          // 语义不同，桩必须能把 code 递到 awaitOperation 抛出的 error.code（sdk.mjs:13-15）。
          const box =
            typeof conf.appendFail === 'string' ? { message: conf.appendFail } : conf.appendFail;
          return failOp(box.message || '', box.code);
        }
        // appendHold：把回包停在未决态由用例显式 settle（形状照 holdWrites），钉的是
        // 「在途 append 遇上 epoch 变更，迟到回包不许写状态」。settle 默认落一句队列没了 ——
        // 正是守卫缺席时最伤的一种：会把新队列判死、把页面打成错误页。
        if (conf.appendHold) {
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
            settle: (code, message) => {
              op.state = 3;
              op.errorMessage = message || 'Queue does not exist';
              op.errorCode = code || 'InvalidArgument';
              listeners.slice().forEach((fn) => fn());
            },
          };
          state.heldAppends.push(op);
          return op;
        }
        return opOk(undefined);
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

const KEYED3 = { ...KEYED, size: 3 };
const AI3 = aiResponse('{"artists":["Beyond"],"songs":[],"lang":""}');

/**
 * Beyond 的三首不同时长，专门给排序 / 筛选用例用。形状照上面的 `beyondKugou`：`fullHost` 的 kugou
 * 桩在 `typeof conf.kugou === 'function'` 时按 `(method, args)` 分派，`search(kind='artist')`
 * 必须回 `{kind:'artists', page:{items}}`，直接给 `{items}` 会让 bestArtistMatch 拿不到歌手、
 * 候选归零。语种留空是因为 `songPrivileges` 回空数组时 `attachLanguages` 只会把 `language` 全抹成
 * `''`，`filterLanguage` 见无命中就原样放行（`kugou.ts:95-98` 注释里钉过这条）。
 */
function beyond3(method, args) {
  if (method === 'search' && args.kind === 'artist') {
    return { kind: 'artists', page: { items: [{ id: '7', name: 'Beyond' }] } };
  }
  if (method === 'artistSongs') {
    return {
      items: [
        {
          hash: hex32('b1'),
          title: 'A',
          artists: [{ name: 'Beyond' }],
          album_title: 'Al',
          album_id: '11',
          duration_ms: 100000,
        },
        {
          hash: hex32('b2'),
          title: 'B',
          artists: [{ name: 'Beyond' }],
          album_title: 'Bb',
          album_id: '12',
          duration_ms: 300000,
        },
        {
          hash: hex32('b3'),
          title: 'C',
          artists: [{ name: 'Beyond' }],
          album_title: 'Cc',
          album_id: '13',
          duration_ms: 200000,
        },
      ],
    };
  }
  return { items: [] };
}

/**
 * 候选出片前过 `composeCandidates` → `shuffle(list, Math.random)`（picker.ts:163），顺序是随机的。
 * 本簇钉的是「A 在原序号 0 / B 在 1 / C 在 2」这类位次断言（`rows[0].resourceId`、降序后的
 * `[1, 2, 0]`、`artists[0].sample`、`calls[0].start`），不钉住随机源就是六次里红五次。
 * 随机源只有一个入口：`value` 是喂给 `Math.random` 的常量，默认 `0.9` 让 Fisher-Yates 每步都取到
 * `j === i`（恒等置换，位次 = 夹具顺序）；传 `0` 得到另一端的非恒等置换（实测 A B C 出成 B C A），
 * 给「换一种出片顺序」的用例用。桩在 `finally` 里立刻还原，不外漏给同文件后面的用例 ——
 * 本文件没有用过 `t.mock`，这里也不为一条用例引入第二套打桩机制。
 */
async function readyWithRandom(state, value) {
  const ratio = value === undefined ? 0.9 : value;
  const real = Math.random;
  Math.random = () => ratio;
  try {
    await state.ready();
  } finally {
    Math.random = real;
  }
}

/**
 * ui.rows 每行恰好是宿主 SongRow 认的那 13 个键。`view.ts` 里的同名 `ROW_KEYS` 是模块私有的
 * （`publicRow` 用它挑键），import 不到，所以测试侧立一份当契约：载荷多一个键（比如漏出
 * `durationMs`）或少一个键都红。本簇两处用例共用这一份，别再抄第三种写法。
 */
const HOST_ROW_KEYS = [
  'albumId',
  'albumText',
  'artistLinks',
  'artistText',
  'coverUrl',
  'durationText',
  'extraText',
  'index',
  'original',
  'privilegeTags',
  'qualityLabel',
  'resourceId',
  'title',
];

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
    'ai.queue.insert',
    'ai.reset',
    'ai.view',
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
  assert.deepEqual(state.ui.rows.map((s) => s.title).sort(), ['光辉岁月', '海阔天空']);
  assert.deepEqual(
    state.ui.rows.map((s) => s.index),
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

test('publish projects host-ready rows plus view state into ui.state', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  const ui = state.ui;
  assert.equal(ui.count, 3, '夹具没接上就先看这里');
  assert.ok(Array.isArray(ui.rows) && ui.rows.length === 3);
  assert.deepEqual(
    Object.keys(ui.rows[0]).sort(),
    HOST_ROW_KEYS,
    'durationMs 只在装配层内部排序，不进载荷',
  );
  assert.equal(ui.rows[0].resourceId, 'kugou:' + hex32('b1'));
  assert.equal(ui.rows[0].albumText, 'Al');
  assert.equal(ui.rows[0].durationText, '1:40');
  assert.deepEqual(ui.totals, {
    shown: 3,
    total: 3,
    artistCount: 1,
    durationText: '10 分',
    filtering: false,
  });
  assert.deepEqual(ui.view, { tab: 'songs', sortField: 1, sortDirection: 1, query: '' });
  assert.deepEqual(ui.artists, [{ name: 'Beyond', count: 3, sample: 'A' }]);
  assert.ok(typeof ui.rowsToken === 'string' && ui.rowsToken.length > 0);
  // Task 6 起页面直接吃 rows（宿主 SongRow 认的 13 个键），载荷不再另发一份 {index,title,artist}
  // 简形：同一批行两套字段名既白烧一次遍历与字节，又让「页面渲染的是哪一份」变成两可。
  // AI 计划里的 plan.songs 是用户自选的种子歌，同名不同物，不在这条约束之内。
  assert.equal(
    Object.keys(ui).indexOf('songs'),
    -1,
    'the derived songs key must stay out of ui.state',
  );
});

test('ai.view merges the patch, reorders rows and bumps rowsToken only', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  const before = state.ui.generation;
  const beforeToken = state.ui.rowsToken;
  await state.commands['ai.view']({ sortField: 5, sortDirection: 2 });
  assert.deepEqual(state.ui.view, { tab: 'songs', sortField: 5, sortDirection: 2, query: '' });
  assert.deepEqual(
    state.ui.rows.map((r) => r.index),
    [1, 2, 0],
    'B(300s) C(200s) A(100s)',
  );
  assert.equal(state.ui.generation, before, '视图改动不是换单，generation 不许动');
  assert.notEqual(state.ui.rowsToken, beforeToken);
  await state.commands['ai.view']({ query: 'nope' });
  assert.deepEqual(state.ui.rows, []);
  assert.equal(state.ui.totals.filtering, true);
  assert.equal(state.ui.totals.shown, 0);
  assert.equal(state.ui.totals.total, 3);
});

test('ai.view rejects bad patches with a sentence instead of coercing them', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  const token = state.ui.rowsToken;
  const bad = await state.commands['ai.view']({ sortField: 9 });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /排序列/);
  assert.equal(state.ui.errorText, bad.error, '拒绝要在页面上看得见');
  assert.equal(state.ui.rowsToken, token, '被拒的补丁不许留下半套状态');
  const worse = await state.commands['ai.view']({ tab: 'albums' });
  assert.match(worse.error, /页签/);
});

test('a rejected view patch flags the command without wrecking the healthy list', async () => {
  // Task 6 把 ai.view 接到搜索框之后，最日常的清空动作送来的就是 null（QML 空字段序列化过来常是
  // null，见 entry.ts 里 ai.config.save 那段注释），viewProblem 按「搜索词要填字符串」拒掉它。
  // 拒绝要在页面上看得见，但它改的只是「这次命令没生效」：列表还是那张列表，所以 phase 与
  // statusText 这两个**列表**的状态不许被顺手改写 —— 否则一次误触就把健康的单子打成错误页。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  assert.equal(state.ui.phase, 'ready', '前置：这是一份健康的列表');
  const beforeStatus = state.ui.statusText;
  const beforeView = state.ui.view;
  const beforeToken = state.ui.rowsToken;
  const bad = await state.commands['ai.view']({ query: null });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /搜索词/);
  assert.equal(state.ui.phase, 'ready', '被拒的视图补丁不许把列表写成错误态');
  assert.equal(state.ui.statusText, beforeStatus, '「找到 3 首」这类列表状态文案不许被抹');
  assert.equal(state.ui.errorText, bad.error, '拒绝本身要看得见');
  assert.deepEqual(state.ui.view, beforeView, '视图键一个都不许动');
  assert.equal(state.ui.rowsToken, beforeToken, '被拒的补丁不许留下半套状态');
  assert.equal(state.ui.rows.length, 3, '行还是那三行');
});

test('a filtered row still asks for its own song', async () => {
  // spec §8.7：筛过之后「可视第 1 行」不是原始第 1 首。这里用载荷自带的 index 走一遍，
  // 证明 ai.playOne 认的是候选原序号；QML 侧的 sourceIndex() 是同一条链的另一半（Task 6 棘轮）。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  await state.commands['ai.view']({ sortField: 5, sortDirection: 2 });
  await state.commands['ai.view']({ query: 'Cc' });
  assert.equal(state.ui.rows.length, 1, '只有 C 的专辑命中');
  assert.equal(state.ui.rows[0].index, 2, '序号是生成时的位次，不是可见下标 0');
  await state.commands['ai.playOne']({ index: state.ui.rows[0].index });
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].start, 2, '入队起点必须是 C，落在 0 就是把可视下标当原序号');
});

test('ai.view is registered and reset returns the view to defaults', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  await state.commands['ai.view']({ query: '海', tab: 'artists' });
  assert.equal(state.ui.view.tab, 'artists');
  state.commands['ai.reset']({});
  await Promise.resolve();
  assert.deepEqual(state.ui.view, { tab: 'songs', sortField: 1, sortDirection: 1, query: '' });
  assert.deepEqual(state.ui.rows, []);
});

test('a new generation drops the stale sort and query but keeps the current tab', async () => {
  // 换单成功时为什么只复位排序与搜索：新单的内容与旧单毫无关系，旧的排序键（如按时长）
  // 和旧的搜索词都是上一单的属性，延续过来会把新单筛成空表，还被 totals.filtering 说成
  // 「筛出来的」。但「在看歌曲还是看歌手」是用户的浏览位置，在歌手页重生成不该被踢回歌曲页。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  await state.commands['ai.view']({ tab: 'artists' });
  await state.commands['ai.view']({ sortField: 5, sortDirection: 2, query: '不存在的词' });
  assert.equal(state.ui.rows.length, 0, '前置：旧搜索词确实把这一单的三首筛空了');
  const beforeGeneration = state.ui.generation;
  await state.commands['ai.generate']({ prompt: '再来一次' });
  assert.equal(state.ui.phase, 'ready');
  assert.ok(state.ui.generation > beforeGeneration, '换单要换新号');
  assert.equal(state.ui.rows.length, 3, '新单不许被上一单的搜索词筛成空表');
  assert.deepEqual(
    state.ui.view,
    { tab: 'artists', sortField: 1, sortDirection: 1, query: '' },
    '排序与搜索回默认，页签留在用户所在的那一页',
  );
  assert.equal(state.ui.totals.filtering, false, '没筛过就不许自称在筛');
  assert.equal(state.ui.totals.shown, 3);
});

test('the artists tab does not filter rows out of the payload', async () => {
  // applyView 完全不看 view.tab：页签是页面自己的分流（Task 6 拿 rows 渲歌曲、拿 artists 渲歌手），
  // 载荷里的行始终是「排序 + 搜索之后」的那一批。将来谁在 applyView 里按 tab 过滤行，这条就得红 ——
  // 那时两页共用一份 rows 的口径就塌了，页面会凭空少一半内容。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  await state.commands['ai.view']({ tab: 'artists' });
  assert.equal(state.ui.view.tab, 'artists');
  assert.equal(state.ui.rows.length, 3, '切到歌手页不许把行滤掉');
});

/**
 * 2026-12-23 真机回报「切到歌手页后回不到歌曲页」的命令层：那条洞在 view.ts 的 mergeView，
 * 但**症状出在这里** —— 合出来与现值逐键相同就被 entry.ts 的空转早返回吃掉，一次 publish 都不发，
 * 整页于是毫无动静。所以这一条既断落值，也断「真的重发了」：桩里 setState 每次都换新载荷对象，
 * `state.ui` 的引用不变就是这一趟没发（同 `a no-op view patch does not republish the whole payload`）。
 */
test('an explicit switch back to the songs tab lands and republishes', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  const toArtists = await state.commands['ai.view']({ tab: 'artists' });
  assert.deepEqual(toArtists, { ok: true, error: '' });
  assert.equal(state.ui.view.tab, 'artists');
  const artistFrame = state.ui;
  const back = await state.commands['ai.view']({ tab: 'songs' });
  assert.deepEqual(back, { ok: true, error: '' }, '切回歌曲页是合法补丁，不许被当成错误');
  assert.equal(state.ui.view.tab, 'songs', '显式给 songs 必须落值');
  assert.notEqual(state.ui, artistFrame, '改动视图的补丁必须重发，不能被空转早返回吞掉');
  // 已经在歌曲页再点一次仍是空转：早返回本身是对的，别为了修上面那条把它一起拆掉。
  const songsFrame = state.ui;
  assert.deepEqual(await state.commands['ai.view']({ tab: 'songs' }), { ok: true, error: '' });
  assert.equal(state.ui, songsFrame, '同页签重复点是空转，不重发整包 setState');
  // 「点歌手行 = 切回歌曲页并填入那位名字」是同一条通路的另一半：两件事必须一起落地。
  await state.commands['ai.view']({ tab: 'artists' });
  const rowFrame = state.ui;
  await state.commands['ai.view']({ tab: 'songs', query: 'Beyond' });
  assert.equal(state.ui.view.tab, 'songs', '点歌手行只改了搜索词没切页，就是当年那个形状');
  assert.equal(state.ui.view.query, 'Beyond');
  assert.equal(state.ui.rows.length, 3, 'Beyond 命中这一单的全部三行');
  assert.notEqual(state.ui, rowFrame, '切页 + 带词也要真的重发');
});

test('a query-only view patch still bumps rowsToken', async () => {
  // rowsToken 是页面决定「要不要整表重排 / 重绘」的唯一信号，query 是它的一个分量：
  // 少拼这一项，搜索看着就像没生效（列表还停在旧词命中的那几行）。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  const before = state.ui.rowsToken;
  const beforeGeneration = state.ui.generation;
  const beforePhase = state.ui.phase;
  await state.commands['ai.view']({ query: 'a' });
  assert.notEqual(state.ui.rowsToken, before, '只改搜索词也必须换号');
  assert.equal(state.ui.generation, beforeGeneration, '改视图不是换单');
  assert.equal(state.ui.phase, beforePhase, '改视图不该把 phase 挤到别的态');
});

test('a no-op view patch does not republish the whole payload', async () => {
  // 视图合出来与现值完全相同时不重发：一次 publish 是整份载荷（含全部行）走一遍宿主 setState。
  // 三个空转入口都在真实路径上 —— 重复点同一个表头、`{}`、只改了会被 mergeView 的 cut 吃掉的空白。
  // 桩里 setState 是 `state.ui = values`，每次 publish 都给一个新的载荷对象，所以引用不变就是
  // 「这一趟没发」的现成计数器，不必另造调用计数。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  await state.commands['ai.view']({ sortField: 5, sortDirection: 2 });
  const frame = state.ui;
  const again = await state.commands['ai.view']({ sortField: 5, sortDirection: 2 });
  assert.deepEqual(again, { ok: true, error: '' });
  assert.equal(state.ui, frame, '重复点同一个表头不该重发整包');
  const empty = state.commands['ai.view']({});
  assert.deepEqual(empty, { ok: true, error: '' });
  assert.equal(state.ui, frame, '空补丁 {} 是空转');
  await state.commands['ai.view']({ query: '   ' });
  assert.equal(state.ui, frame, '只有空白的搜索词被 cut 吃掉，同样是空转');
  // 反过来：真改了就必须重发，否则这条早退会静默吞掉用户的排序。
  await state.commands['ai.view']({ sortField: 2 });
  assert.notEqual(state.ui, frame, '真正改动视图的补丁必须重发');
});

test('the projection does not depend on the pick order', async () => {
  // `readyWithRandom` 默认钉 `() => 0.9`，Fisher-Yates 每步 j === i，也就是恒等置换 —— 本簇那一批
  // 位次断言全建立在「没打散」的巧合上。这条换一个非恒等的固定随机源（`0` 实测把 A B C 出成
  // B C A），只问**与出片顺序无关**的那几件事：行数、index 恰好是这批生成位次的集合、行的键名契约。
  // 它也钉不住「出片顺序变了载荷顺序会变」，而且方向和字面直觉相反：默认 `sortField: 1` 排的就是
  // `index`，而 `index` 本身是打散后的位次 —— 换随机源必然换可见顺序，那半条没有稳定的对错可钉。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state, 0);
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.count, 3);
  assert.equal(state.ui.rows.length, 3);
  assert.deepEqual(
    state.ui.rows
      .map((r) => r.index)
      .slice()
      .sort((a, b) => a - b),
    [0, 1, 2],
    'index 必须是这批生成位次的排列，顺序交给排序层决定',
  );
  assert.deepEqual(
    Object.keys(state.ui.rows[0]).sort(),
    HOST_ROW_KEYS,
    '换一种出片顺序，载荷行的键名契约不许变（尤其不许混进 durationMs）',
  );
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
  assert.deepEqual(state.ui.rows, []);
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

test('playOne starts at the requested row and refuses an out-of-range one', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  await state.commands['ai.playOne']({ index: 1 });
  assert.equal(state.calls[0].start, 1);
  assert.match(state.toasts[state.toasts.length - 1][1], /开始播/);
  // 越界不再夹到 0：夹了就把「播这一首」变成「播第一首」，正是自家 ai.queue.insert
  // 那句注释批评的事。页面完全不读命令返回值，所以拒绝必须同时落一条 toast。
  const calls = state.calls.length;
  const toasts = state.toasts.length;
  const got = await state.commands['ai.playOne']({ index: 99 });
  assert.deepEqual(got, { ok: false, error: '这一行不在当前歌单里。', code: '' });
  assert.equal(state.calls.length, calls, '越界那一次不许发出任何宿主队列写入');
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['danger', '这一行不在当前歌单里。']);
  assert.equal(state.toasts.length, toasts + 1, '只回值不发声，页面看起来就是按钮坏了');
  assert.equal(state.ui.phase, 'ready', '越界拒绝不许把页面打成错误态');
  // 缺 index 与负数同一条路：老写法都会 play(0)，把「没给行号」也当成「播第一首」。
  const missing = await state.commands['ai.playOne']({});
  assert.deepEqual(missing, { ok: false, error: '这一行不在当前歌单里。', code: '' });
  const negative = await state.commands['ai.playOne']({ index: -1 });
  assert.deepEqual(negative, { ok: false, error: '这一行不在当前歌单里。', code: '' });
  assert.equal(state.calls.length, calls, '三种越界入参都得原封不动');
});

test('playOne and queue.insert refuse non-finite indexes without touching the host', async () => {
  // R3-3：旧写法 `typeof args.index === 'number' ? Math.round(args.index) : -1` 对 NaN 放行 ——
  // typeof NaN === 'number'，而 NaN < 0 与 NaN >= length 全为 false，直接 play(NaN)，落到
  // enqueue 的 start 上行为未定义（今天页面只送整数，这是外部/失同步调用面的防御）。
  // 修法是 Number.isFinite 把非有限值折成 -1，走既有的越界拒绝；小数仍归 Math.round，语义不变。
  // Infinity 单独钉一次是有实测依据的：Number.isFinite(Infinity) === false，它在 Math.round
  // **之前**就被拦下；若去掉 isFinite 只留 typeof，Infinity >= tracks.length 也会拒 ——
  // 同句、同零写入，所以 Infinity 那条是冗余的形状钉，价值只在证明「拦截发生在 Math.round 前」。
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  const calls = state.calls.length;
  const appends = state.appendCalls.length;
  const toasts = state.toasts.length;
  const nan = await state.commands['ai.playOne']({ index: NaN });
  assert.deepEqual(nan, { ok: false, error: '这一行不在当前歌单里。', code: '' });
  assert.equal(state.calls.length, calls, 'NaN 不许落成任何宿主 replace');
  assert.equal(state.appendCalls.length, appends, 'NaN 不许落成任何宿主 append');
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['danger', '这一行不在当前歌单里。']);
  const inf = await state.commands['ai.playOne']({ index: Infinity });
  assert.deepEqual(inf, { ok: false, error: '这一行不在当前歌单里。', code: '' });
  assert.equal(state.toasts.length, toasts + 2, '两条拒绝各发一声，静默等于按钮坏了');
  assert.equal(state.ui.phase, 'ready', '非有限入参的拒绝不许把页面打成错误态');
  // queue.insert 侧同一条原则、同一句拒绝：NaN 若不折 -1，会带着 NaN 进 append/回落分支。
  const ins = await state.commands['ai.queue.insert']({ index: NaN, placement: 'next' });
  assert.deepEqual(ins, { ok: false, error: '这一行不在当前歌单里。', code: '' });
  assert.equal(state.calls.length, calls, 'NaN 的插入不许回落到整单起播');
  assert.equal(state.appendCalls.length, appends, 'NaN 也不许落进 append');
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['danger', '这一行不在当前歌单里。']);
});

test('playAll on an empty list refuses without touching the host', async () => {
  // entry.ts 的 play() 首行是空列表守卫（toast + 回三键），但 ai.playAll 家族的用例全在 ready()
  // 之后跑 —— 那条守卫从没被执行过：删掉它，playAll 会带着空 tracks 去 enqueue，落到 queue.ts
  // 的兜底再被 play() 包成「队列写入失败：…」并打错误页，宿主侧行为变成未定义。
  // 前置态用「activate 但不 generate」（同 config.save 那批用例的写法），钉四件事：
  // 返回值三键齐备、零 replace、零 append、末尾那句 toast。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await activate(state.ctx);
  assert.equal(state.ui.count, 0, '前置条件：还没生成过，一条候选都没有');
  const got = await state.commands['ai.playAll']({});
  assert.deepEqual(got, { ok: false, error: '歌单是空的，先生成一份。', code: '' });
  assert.equal(state.calls.length, 0, '空列表的整单起播不许向宿主发 replace');
  assert.equal(state.appendCalls.length, 0, '空列表的整单起播不许向宿主发 append');
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['danger', '歌单是空的，先生成一份。']);
  // ai.playOne 的空列表同一条通路（R3-4 对齐）：空列表守卫排在越界判定**之前**，与 ai.queue.insert
  // 的守卫顺序同形 —— 同一个「还没生成」状态在 playAll / playOne / queue.insert 三条命令里说同一句话。
  // 两条都是「回值 + 发声」同形，零宿主写入的口径与 playAll 一致。删掉这条前置守卫会退回越界句
  // （0 >= tracks.length === 0 先命中），本条必须红；把守卫挪到越界之后同样红。
  const one = await state.commands['ai.playOne']({ index: 0 });
  assert.deepEqual(one, { ok: false, error: '歌单是空的，先生成一份。', code: '' });
  assert.equal(state.calls.length, 0, '空列表的行内播放同样不许落宿主');
  assert.equal(state.appendCalls.length, 0);
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['danger', '歌单是空的，先生成一份。']);
  assert.equal(state.ui.phase, 'idle', '没生成过的空列表拒绝不许把页面打成错误态');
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

test('ai.queue.insert appends when our queue is live', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  // 位次断言（index 2 是 C 那首）要恒等置换才成立，见 `readyWithRandom`。
  await readyWithRandom(state);
  await state.commands['ai.playOne']({ index: 0 });
  state.appendCalls.length = 0;
  const got = await state.commands['ai.queue.insert']({ index: 2, placement: 'next' });
  assert.equal(got.ok, true);
  assert.equal(state.appendCalls.length, 1);
  // 宿主 modelForKey 是逐字相等（PlaybackQueueCatalog.cpp:35-41），append 收的是**全键**，
  // 短 id 在真机上每次都吃 Queue does not exist —— 这里钉住请求端的形状（R4-1）。
  assert.equal(state.appendCalls[0].key, 'plugin/ai-picks/temp');
  assert.equal(state.appendCalls[0].placement, 'next');
  assert.equal(state.appendCalls[0].tracks.length, 1);
  assert.equal(state.appendCalls[0].tracks[0].id, 'kugou:' + hex32('b3'), 'index 2 是 C 那首');
  // R2 F4：成功回执不许承诺宿主不保证的效果（append :426-433 静默跳行、:434-441 非活动队列
  // 落队首）。文案钉死「已加入本插件队列」，两个 placement 同句；写回「将在下一首播放」这条红。
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['success', '已加入本插件队列：C']);
  assert.equal(state.ui.phase, 'ready', '行内插入成功不许动 phase');
});

test('ai.queue.insert tells placements apart in the request but not in the promise', async () => {
  // 两条 placement 的请求端仍有区别（next/last 各落各的），回执端共用同一句不承诺位次的话术。
  // 与上一条合起来钉住「placement 透传」与「文案不承诺」可以各自演化而互不遮蔽。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  await state.commands['ai.playAll']({});
  state.toasts.length = 0;
  const got = await state.commands['ai.queue.insert']({ index: 1, placement: 'last' });
  assert.equal(got.ok, true);
  assert.equal(state.appendCalls[0].placement, 'last');
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['success', '已加入本插件队列：B']);
});

test('ai.queue.insert falls back to a full enqueue before the queue exists', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await state.ready();
  const got = await state.commands['ai.queue.insert']({ index: 1, placement: 'next' });
  assert.equal(got.ok, true);
  assert.equal(
    state.appendCalls.length,
    0,
    '宿主会拒「Queue does not exist」，不能把首次点击送上去',
  );
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].start, 1, '回落到整单起播，从该行开始');
});

test('ai.queue.insert surfaces a host rejection and forgets a dead queue', async () => {
  const state = fullHost({
    settings: KEYED3,
    ai: AI3,
    kugou: beyond3,
    appendFail: 'Queue does not exist',
  });
  await state.ready();
  await state.commands['ai.playAll']({});
  state.calls.length = 0;
  const got = await state.commands['ai.queue.insert']({ index: 1, placement: 'last' });
  assert.equal(got.ok, false);
  assert.match(state.ui.errorText, /队列写入失败/);
  const again = await state.commands['ai.queue.insert']({ index: 1, placement: 'last' });
  assert.equal(again.ok, true, '被宿主判「不存在」之后要忘掉队列活着，下一次直接回落');
  assert.equal(state.calls.length, 1);
});

test('ai.queue.insert ignores an out-of-range index without touching the queue', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await state.ready();
  // R2 F6：旧写法在 queueLive === false 态下发越界 index，appendCalls 空本来就恒成立（近乎恒真）。
  // 先 playAll 把队列真养起来，越界闸必须**早于 queueLive 分流**生效：既不走 append 也不回落整单。
  await state.commands['ai.playAll']({});
  assert.equal(state.ui.queueLive, true, '前置条件：队列活着，分流闸此刻是放行态');
  state.calls.length = 0;
  state.appendCalls.length = 0;
  const got = await state.commands['ai.queue.insert']({ index: 99, placement: 'next' });
  assert.equal(got.ok, false);
  assert.equal(got.error, '这一行不在当前歌单里。');
  assert.equal(state.appendCalls.length, 0, '越界行不许被塞进 append');
  assert.equal(state.calls.length === 0, true, '越界不许回落到整单起播');
  // R1-7：与 ai.playOne 的越界分支同一种反馈 —— 同一个失败句在两条命令里都得发声，
  // 否则页面（不读返回值）上「下一首播放」点了像坏了。
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['danger', '这一行不在当前歌单里。']);
});

test('a stale-but-live append failure keeps the queue flag and stays off the error page', async () => {
  // R2 F3：宿主 :209 的 `Queue changed before the command ran` 只说 next-tick 里行序变了，
  // 队列还在。无差别 queueLive = false + fail() 会把能用的队列判死、把能看的页面打成错误页。
  const state = fullHost({
    settings: KEYED3,
    ai: AI3,
    kugou: beyond3,
    appendFail: { message: 'Queue changed before the command ran', code: 'StaleQueue' },
  });
  await state.ready();
  await state.commands['ai.playAll']({});
  const token = state.ui.rowsToken;
  const got = await state.commands['ai.queue.insert']({ index: 1, placement: 'next' });
  assert.equal(got.ok, false);
  assert.match(got.error, /Queue changed before the command ran/);
  assert.equal(got.code, 'StaleQueue', 'code 要透传宿主 errorCode 供调用方分型');
  assert.equal(state.ui.queueLive, true, '队列还在：一次行序变更不许把它判死');
  assert.equal(state.ui.phase, 'ready', '不能因此把页面切成错误态');
  assert.equal(state.ui.rowsToken, token, '失败分型不该扰动列表载荷');
  assert.equal(state.ui.errorText, '');
  assert.deepEqual(state.toasts[state.toasts.length - 1], [
    'danger',
    '插入失败：Queue changed before the command ran',
  ]);
  // 标志保住 = 下一次行内点击仍走 append，而不是回落整单重起。
  state.calls.length = 0;
  state.appendCalls.length = 0;
  await state.commands['ai.queue.insert']({ index: 0, placement: 'last' });
  assert.equal(state.appendCalls.length, 1);
  assert.equal(state.calls.length, 0, '没被判死的队列不该回落整单');
});

test('a queue the host replaced or removed is declared dead, not merely toasted', async () => {
  // R4-2：dead 分型的第二个 disjunct —— 宿主 mutate 里取不到 model 或 revision 已变 →
  // StaleQueue: Queue was replaced or removed（EchoPluginPlaylist.cpp:195-198）。它是 next-tick
  // 行序变更之外唯一该判死队列的句子，与上一条（changed before the command ran 不判死）成镜像：
  // 那句钉「不该死的没死」，这句钉「该死的死了」。删掉 entry.ts 这一 disjunct 必须让本条变红。
  const conf = {
    settings: KEYED3,
    ai: AI3,
    kugou: beyond3,
    appendFail: { message: 'Queue was replaced or removed', code: 'StaleQueue' },
  };
  const state = fullHost(conf);
  await state.ready();
  await state.commands['ai.playAll']({});
  assert.equal(state.ui.queueLive, true, '前置条件：replace 刚落地，队列此刻归我们');
  const got = await state.commands['ai.queue.insert']({ index: 1, placement: 'next' });
  assert.equal(got.ok, false);
  assert.equal(got.code, 'StaleQueue', 'code 要透传宿主 errorCode 供调用方分型');
  assert.match(got.error, /Queue was replaced or removed/);
  assert.equal(state.ui.queueLive, false, 'model 对象换了 = 队列真没了，标志必须落下');
  assert.equal(state.ui.phase, 'error', '该死的死了：打成错误页，不能只落一条 toast 继续宣称活着');
  assert.match(state.ui.errorText, /队列写入失败/);
  // 标志真被作废 = 下一次行内点击不再白发一次 append，而是回落整单起播。
  // fullHost 的 playlist 桩在**调用点**读 conf，所以就地摘掉注入的失败即可，不必另起 state。
  delete conf.appendFail;
  state.calls.length = 0;
  state.appendCalls.length = 0;
  const again = await state.commands['ai.queue.insert']({ index: 1, placement: 'next' });
  assert.equal(again.ok, true);
  assert.equal(state.appendCalls.length, 0, '已被判死的队列不该再走 append');
  assert.equal(state.calls.length, 1, '回落点要落回宿主，且只落一次');
});

test('a late append reply across an epoch bump writes no page state', async () => {
  // R2 F3 迟到回包守卫：append 在途时 generate bump epoch（:202-203），回包若是「队列没了」
  // 也无权作废**新一代表决为活**的队列、不打错误页、不发 toast。没有守卫时这条必红
  // （dead 分流会 fail() + queueLive=false）。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3, appendHold: true });
  await state.ready();
  await state.commands['ai.playAll']({});
  const inFlight = state.commands['ai.queue.insert']({ index: 1, placement: 'next' });
  assert.equal(state.appendCalls.length, 1, '前置条件：append 已发出且未回');
  await state.commands['ai.generate']({ prompt: '再来一轮' });
  // 新一轮把整单重新起播（新队列活着），迟到的失败回包若再走 dead 分支就会错杀它。
  await state.commands['ai.playAll']({});
  assert.equal(state.ui.queueLive, true, '前置条件：新队列已落地为活');
  const toastCount = state.toasts.length;
  state.heldAppends[0].settle('InvalidArgument', 'Queue does not exist');
  const got = await inFlight;
  assert.equal(got.ok, false, '迟到的回包只能向调用方报失败');
  assert.match(got.error, /Queue does not exist/, '失败回包透传宿主原句');
  assert.equal(state.ui.queueLive, true, '旧世代无权作废新队列');
  assert.equal(state.ui.phase, 'ready', '迟到回包不许把页面打成错误页');
  assert.equal(state.toasts.length, toastCount, '迟到回包连 toast 都不许补发');
});

test('a late play reply across a reset writes no page state', async () => {
  // F-1：play() 在 await enqueue 之前取号、之后判代。清空（reset 会 epoch += 1）落在 replace
  // 往返期间时，迟到的成功回包既不许抬 queueLive、不许刷「已播放整单」、不许补 toast。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3, replaceHold: true });
  await state.ready();
  const inFlight = state.commands['ai.playAll']({});
  assert.equal(state.calls.length, 1, '前置条件：replace 已发出且未回');
  assert.equal(state.heldReplaces.length, 1);
  state.commands['ai.reset']({});
  assert.equal(state.ui.phase, 'idle', '前置条件：清空已把页面打回 idle');
  const toastCount = state.toasts.length;
  state.heldReplaces[0].settle();
  const got = await inFlight;
  assert.deepEqual(
    got,
    { ok: false, error: '这一轮已经作废。', code: '' },
    '被作废那轮只向调用方报失败，三键形状与其余队列命令齐平',
  );
  assert.equal(state.ui.phase, 'idle', '迟到的成功回包不许把 idle 打成 ready');
  assert.deepEqual(state.ui.rows, [], '清屏之后不许再落回上一批行');
  assert.equal(state.ui.statusText, '', '「已播放整单（N 首）」不许写进已清空的页面');
  assert.equal(state.ui.errorText, '', '守卫排在 result.ok 之前，被拒的那轮也不该打成错误横幅');
  assert.equal(state.ui.queueLive, false, '上一轮的 replace 无权宣告队列活着');
  assert.equal(state.toasts.length, toastCount, '被作废那轮连一声都不许发');
});

test('a late play reply across a rejected replace stays silent too', async () => {
  // 同一条守卫的另一半：replace 被宿主拒了也照样不许发声 —— 少了「判代排在 !result.ok 之前」
  // 这一条，清空后的 idle 页面会被迟到的失败回包直接打成错误横幅。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3, replaceHold: true });
  await state.ready();
  const inFlight = state.commands['ai.playOne']({ index: 1 });
  state.commands['ai.reset']({});
  const toastCount = state.toasts.length;
  state.heldReplaces[0].settle('InvalidArgument', 'Queue does not exist');
  const got = await inFlight;
  assert.deepEqual(got, { ok: false, error: '这一轮已经作废。', code: '' });
  assert.equal(state.ui.phase, 'idle', '迟到的失败回包不许把页面打成错误态');
  assert.equal(state.ui.errorText, '');
  assert.equal(state.ui.queueLive, false);
  assert.equal(state.toasts.length, toastCount);
});

test('the replace hold fixture still lands when nothing resets it', async () => {
  // 正向对照（与上面那条共用夹具）：证明 replaceHold 不是恒真闸门——不点清空时同一挂起照常落地，
  // queueLive 抬起、状态文案与 toast 照旧，命令回 { ok: true, error: '', code: '' }。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3, replaceHold: true });
  await state.ready();
  const inFlight = state.commands['ai.playAll']({});
  assert.equal(state.heldReplaces.length, 1, '前置条件：回包停在未决态');
  assert.equal(state.ui.queueLive, false, '前置条件：往返期间队列还不算活');
  state.heldReplaces[0].settle();
  const got = await inFlight;
  assert.deepEqual(got, { ok: true, error: '', code: '' });
  assert.equal(state.ui.queueLive, true, 'replace 落地成功就把队列认下来');
  assert.equal(state.ui.phase, 'ready');
  assert.match(state.ui.statusText, /已播放整单（3 首）/);
  assert.deepEqual(state.toasts[state.toasts.length - 1], ['success', '已播放整单（3 首）']);
});

test('the queue-insert fallback inherits the same play guard', async () => {
  // 守卫落在 play() 内部，三个调用方一起继承 —— 注释点名了 `ai.queue.insert` 的 `!queueLive` 回落，
  // 这里把它用例化：队列没建起来时「插入」会转成整单 replace，挂起期间点清空，回包同样只回值不发声。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3, replaceHold: true });
  await state.ready();
  const inFlight = state.commands['ai.queue.insert']({ index: 1, placement: 'last' });
  assert.equal(state.calls.length, 1, '前置条件：回落已把整单 replace 发出去');
  assert.equal(state.appendCalls.length, 0, '前置条件：队列未活时不该走 append');
  assert.equal(state.heldReplaces.length, 1, '前置条件：回包停在未决态');
  state.commands['ai.reset']({});
  const toastCount = state.toasts.length;
  state.heldReplaces[0].settle();
  const got = await inFlight;
  assert.deepEqual(got, { ok: false, error: '这一轮已经作废。', code: '' });
  assert.equal(state.ui.phase, 'idle', '迟到的回包不许把已清空的页面打回 ready');
  assert.deepEqual(state.ui.rows, []);
  assert.equal(state.ui.queueLive, false, '上一轮的 replace 无权宣告队列活着');
  assert.equal(state.toasts.length, toastCount, '被作废那轮连一声都不许发');
});

test('reset forgets the live queue and an empty list writes nothing', async () => {
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await state.ready();
  await state.commands['ai.playAll']({});
  assert.equal(state.calls.length, 1, '前置条件：整单已经入过队');
  state.calls.length = 0;
  state.commands['ai.reset']({});
  const got = await state.commands['ai.queue.insert']({ index: 0, placement: 'last' });
  assert.equal(got.ok, false, '清空后没有候选可插，回落路径也必须自己挡空');
  assert.equal(state.appendCalls.length, 0);
  assert.equal(state.calls.length, 0, '一条宿主写入都不许发出去');
  assert.match(got.error, /歌单是空的/);
  // R3-2 形状钉：队列类命令（playAll/playOne/queue.insert）统一 {ok,error,code}，
  // 空列表守卫分支三键齐备 —— 删掉 entry 里的 code: '' 这条必须红。
  assert.deepEqual(got, { ok: false, error: '歌单是空的，先生成一份。', code: '' });
});

test('ai.queue.insert sends placement last through and folds the rest to next', async () => {
  // 旧 concern M13 的补牙：上一轮只断言了 'next' 方向，entry 的归一化行硬编码成 'next' 也能全绿。
  // 三个方向合起来（'last' 透传 / 缺省落 'next' / 非白名单值折 'next'）让那一行成为唯一杀手。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await state.ready();
  await state.commands['ai.playAll']({});
  state.appendCalls.length = 0;
  const last = await state.commands['ai.queue.insert']({ index: 1, placement: 'last' });
  assert.equal(last.ok, true);
  assert.equal(state.appendCalls[0].placement, 'last', '队尾插入必须以 last 落到宿主');
  const missing = await state.commands['ai.queue.insert']({ index: 0 });
  assert.equal(missing.ok, true);
  assert.equal(state.appendCalls[1].placement, 'next', '没带 placement 时落回「下一首」');
  const bogus = await state.commands['ai.queue.insert']({ index: 0, placement: 'after' });
  assert.equal(bogus.ok, true);
  assert.equal(
    state.appendCalls[2].placement,
    'next',
    "'after' 在宿主白名单里但本插件不供，非 last 一律折成 next",
  );
});

test('ui.state.queueLive tracks the host queue across the payload lifecycle', async () => {
  // 旧 concern「queueLive 零测试引用」的补牙：载荷键曾被整行删掉仍全绿。
  // 四个点名观测点：初始 false → playAll 落地 true → 宿主拒 append 回落 false → reset 后 false。
  const state = fullHost({
    settings: KEYED3,
    ai: AI3,
    kugou: beyond3,
    appendFail: 'Queue does not exist',
  });
  await activate(state.ctx);
  assert.equal(state.ui.queueLive, false, '初始：队列还没建起来');
  await state.commands['ai.generate']({ prompt: '来点粤语摇滚' });
  assert.equal(state.ui.queueLive, false, '生成只换候选，不碰队列标志');
  await state.commands['ai.playAll']({});
  assert.equal(state.ui.queueLive, true, 'replace 落地 = 宿主队列归我们');
  const got = await state.commands['ai.queue.insert']({ index: 1, placement: 'next' });
  assert.equal(got.ok, false);
  assert.equal(state.ui.queueLive, false, 'append 被宿主判死，载荷要跟着回落');
  await state.commands['ai.playAll']({});
  assert.equal(state.ui.queueLive, true, '重新整单起播 = 又活了');
  state.commands['ai.reset']({});
  assert.equal(state.ui.queueLive, false, '清屏后行内插入必须走回落');
});

test('ai.queue.insert reports the real outcome of its full-enqueue fallback', async () => {
  // 旧 concern「回落路径谎报成功」：`play(raw).then(() => ({ ok: true }))` 在 replace 也被拒时
  // 仍回成功，页面同时拿到 ok:true 与「队列写入失败」横幅。正向钉一条回落成功确实 ok:true。
  const alive = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await alive.ready();
  const okGot = await alive.commands['ai.queue.insert']({ index: 1, placement: 'next' });
  assert.equal(okGot.ok, true, '回落整单成功时要报成功');
  assert.equal(okGot.error, '');
  assert.equal(alive.calls.length, 1);
  assert.equal(alive.appendCalls.length, 0);

  const state = fullHost({
    settings: KEYED3,
    ai: AI3,
    kugou: beyond3,
    replaceFail: 'Queue id must contain 1..128 letters',
  });
  await state.ready();
  const got = await state.commands['ai.queue.insert']({ index: 1, placement: 'next' });
  assert.equal(got.ok, false, '回落的整单 replace 也被拒时不能再谎报成功');
  assert.match(got.error, /Queue id/, 'error 透传宿主原句');
  assert.match(state.ui.errorText, /队列写入失败/);
});

test('a new generation keeps appending into the live queue by design', async () => {
  // 控制方裁定：queueLive 表示「宿主侧我们那条队列还在、可 append」，不是「内容等于当前这代候选」。
  // 换单后行内「下一首」插进正在播的存活队列，比为了插一首把整单重起（打断当前播放）更贴意图 ——
  // 本条把刻意不清 queueLive 的 setList 钉成契约：动了它（清标志）这条红。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  await state.commands['ai.playAll']({});
  assert.equal(state.ui.queueLive, true);
  await state.commands['ai.generate']({ prompt: '再来一轮' });
  assert.equal(state.ui.queueLive, true, '换单不作废宿主队列：载荷口径与实现一致');
  state.appendCalls.length = 0;
  const before = state.calls.length;
  const got = await state.commands['ai.queue.insert']({ index: 0, placement: 'next' });
  assert.equal(got.ok, true);
  assert.equal(state.appendCalls.length, 1, '跨代插入走 append');
  assert.equal(state.calls.length, before, '不许为插一首整单重起');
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
  assert.deepEqual(state.ui.rows, []);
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
  assert.deepEqual(state.ui.rows, []);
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
    // 否则页面按 rowsToken 相等提前跳过重投，旧行留在屏上。
    assert.equal(state.ui.generation, g1 + 1);
    assert.equal(state.ui.count, 0);
    assert.deepEqual(state.ui.rows, []);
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
    assert.deepEqual(state.ui.rows, []);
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
              album_title: long,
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
  assert.equal(state.ui.rows[0].artistText.length, 80);
  assert.equal(state.ui.rows[0].title.length, 160);
  // 投影层的专辑同样要收口：专辑是新增列，宿主整表渲染时它和歌名一样能撑爆 setState。
  assert.equal(state.ui.rows[0].albumText.length, 120);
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
    assert.deepEqual(state.ui.rows, []);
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
