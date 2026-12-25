import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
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
  // R57 看门狗两条：`ctx.setTimer(WATCH_ID, …, false, cb)` 对应宿主登记的 `timers`
  // （允许清单 PluginPackage.cpp:270），读 `ctx.player.loading` / `currentTrack` 对应
  // `playback.currentTrack`（:309）。宿主 `supports()` 只查全局已知表（EchoPluginContext.cpp:131-134），
  // **不**拦未声明的调用 —— 这两条守的是清单真实性：装包的人据此知道本插件会听播放器的动静。
  'timers',
  'playback.currentTrack',
  // 行内「看歌手 / 看专辑 / 看评论」走 `ctx.ui.navigation.navigate`，对应宿主登记的 `ui.navigation`
  // （允许清单 PluginPackage.cpp:234）。这条是真闸门：宿主 `EchoPluginNavigation::navigate`
  // 先 authorize("navigation")（:74-76），未声明 feature 的包在装载期就拿不到 navigation 面。
  'ui.navigation',
];

test('manifest pins the plan-bound values exactly', () => {
  assert.equal(MANIFEST.format, 'echomod');
  assert.equal(MANIFEST.schemaVersion, 1);
  assert.equal(MANIFEST.id, 'ai-picks');
  assert.equal(MANIFEST.name, 'AI 推歌');
  assert.equal(MANIFEST.version, '1.0.1');
  assert.equal(MANIFEST.description, '今天想听什么心情的歌呢？一句话描述，AI帮你推荐哦~');
  assert.equal(MANIFEST.author, 'Oneday5799');
  assert.equal(MANIFEST.license, 'MIT');
  assert.equal(MANIFEST.icon, 'icon.svg');
  assert.equal(MANIFEST.kind, 'qml-js');
  assert.equal(MANIFEST.entry, 'entry.mjs');
  assert.equal(MANIFEST.requires.hostVersion, '>=0.1.17');
  assert.equal(MANIFEST.requires.sdkVersion, '>=1.0.0 <2.0.0');
  // 1.0.1 已发布，按 AGENTS.md 的口径反过来钉「发布后清单自洽」：URL 沿用 `<id>-v<version>`
  // 命名（安装方按这个地址取包，填错就是 404）、sha256 是 64 位小写十六进制，且本地存在构建包
  // 时逐字节核对一遍 —— 包不进版本库，那条只能在本地跑通，缺包即跳过。线上那一头（附件真能
  // 下载、内容与哈希一致）由发布链路的验收与 `npm run check:published --scope third-party` 负责。
  const expectedArtifact = `https://github.com/oneday5799/EchoMusicNextPlugins/releases/download/${MANIFEST.id}-v${MANIFEST.version}/${MANIFEST.id}-${MANIFEST.version}.echomod`;
  assert.equal(
    MANIFEST.distribution.artifact,
    expectedArtifact,
    'Release URL 必须沿用 <id>-v<version> 命名',
  );
  assert.match(MANIFEST.distribution.sha256, /^[0-9a-f]{64}$/, 'sha256 必须是 64 位小写十六进制');
  const pack = new URL(`../dist/${MANIFEST.id}-${MANIFEST.version}.echomod`, import.meta.url);
  if (existsSync(pack)) {
    const digest = createHash('sha256').update(readFileSync(pack)).digest('hex');
    assert.equal(digest, MANIFEST.distribution.sha256, '清单哈希必须与实际包一致');
  }
  assert.deepEqual(MANIFEST.capabilities, ['kugouApi', 'navigation', 'unrestrictedNetwork']);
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

/**
 * 源文本闸共用的剥注释（R67 I-5）：先整段删块注释，再删以 `//` 开头的整行。
 * 本文件那两条「读 `.ts` 原文」的断言原先直接对全文跑正则，而 `.ts` 里注释密集，
 * 注释里的例句能顶包真代码 —— 假红（拿注释的字面串去比对常量）与假绿（注释恰好抄了旧常量、
 * 真常量已被改动）两个方向都成立。口径与 `tests/ai-picks-qml.test.mjs` 的 `codeOf` 一致，
 * 但**不跨文件共享**：那个文件是 QML 套件的私有工具，两份测试各自独立可跑，抄两行比建
 * `tests/helpers/` 新出口便宜（那边只放宿主桩，不放这类断言工具）。
 * 行尾注释（`foo: 1, // 说明`）照旧不剥：那行有代码，剥掉就把代码一起削了。`.ts` 里没有
 * 「代码行尾挂注释」的前提棘轮，所以残余风险是注释字面串仍可能在**行内**顶包 —— 这一点
 * 由下面两条用例各自要求「全文恰好一处命中」封住：注释里多抄一份就从 1 变 2，当场红。
 */
const codeOf = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');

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
  assert.equal(normalizeSettings(undefined).apiBase, DEFAULT_SETTINGS.apiBase);
  assert.equal(normalizeSettings('nope').model, DEFAULT_SETTINGS.model);
  // 语种开关已从设置里删除：旧存档里那个键既不回填、也不原样透传，下一次保存就随整表一起消失。
  assert.equal('filterLanguage' in normalizeSettings({ filterLanguage: false }), false);
  // 负数温度被钳到 0（不是报错），Key 必须去掉首尾空白再落盘。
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
 * 终审 S-6 棘轮：`picker.ts:28` 的 SEPARATOR 与 `:38` 的 normalizeKey 字符类是逐字重复的两份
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
      `separator sets diverge on ${label(ch)} — fix both picker.ts:28 and picker.ts:38`,
    );
  }
});

/**
 * 复审建议 2 的另一半：行为棘轮只能覆盖测试字母表里的字符，「新增一个不在表里的字符且只加进一份正则」
 * 照样全绿。所以再加一条源文本断言 —— 这两份字符类现在逐字节相同，那就让「不同」当场红，
 * 不必把实现合并成 `new RegExp` 共享字符串（控制者拒绝 S-6 原方案的理由见台账 Ruling 55）。
 * 它同时兜住「有人把字符类拆成多行」这种让棘轮失效的形态：抓不到字面串就直接报找不到。
 * R67 I-5 收紧了两处口径。① 读的是 `codeOf` 剥注释后的代码：`picker.ts` 有十几段块注释，
 * 讲解「两个字符类为什么必须一致」时随手就会抄一份 `.replace(/[…]/g, '')` 当例句，
 * 而 `source.match` 取全文第一个命中 —— 注释顶包时这条断言比对的已经是两份字面串而不是实现。
 * ② 命中数必须恰好为 1：多命中说明有人新写了一处同形状的字面串（真常量被复制走了），
 * 此时比第一处没有意义。另注一处**刻意的**不同：`:42` 的 `SEPARATOR` 带 `+`（切词要一次吃多个
 * 分隔符），`:52` 的 strip 不带（逐个删空即可），捕获组只取方括号内部所以量词差不影响本条。
 */
test('the two separator character classes in picker.ts are the same literal', async () => {
  const source = codeOf(
    await readFile(new URL('../plugins/ai-picks/src/picker.ts', import.meta.url), 'utf8'),
  );
  const separator = [...source.matchAll(/const SEPARATOR = \/(\[[^\n]*\])\+\//g)];
  const stripper = [...source.matchAll(/\.replace\(\/(\[[^\n]*\])\/g, ''\)/g)];
  assert.equal(separator.length, 1, 'SEPARATOR literal must appear exactly once in picker.ts code');
  assert.equal(
    stripper.length,
    1,
    'normalizeKey strip literal must appear exactly once in picker.ts code',
  );
  assert.equal(separator[0][1], stripper[0][1]);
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
    filterLanguage(list, '粤语').map((x) => x.hash),
    ['2'.repeat(32)],
  );
  // 空语种 = 没有收窄意图（AI 没定语种），整表放行；它不再有「用户关了开关」这一层含义。
  assert.equal(filterLanguage(list, '').length, 2);
  assert.equal(filterLanguage(list, '韩语').length, 2);
  // 宿主的 language 常是「粤语/国语」这种复合串；只按相等匹配就一条不剩，然后整批原样放行，等于没过滤。
  assert.deepEqual(
    filterLanguage(
      [
        song({ hash: '4'.repeat(32), language: '粤语/国语' }),
        song({ hash: '5'.repeat(32), language: '国语' }),
      ],
      '粤语',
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
  clampText,
  collectCandidates,
  resolvePlanCandidates,
  toCandidate,
} from '../plugins/ai-picks/src/kugou.ts';

const hex = (seed) => String(seed).padEnd(32, '0');

/** 第 4 个参数覆盖搜索行的 `id`（酷狗 MixSongID，插件把它当 songId 的来源），不是专辑号。 */
function kugouRow(seed, title, artist, rowId) {
  return {
    id: rowId || 'mix-' + seed,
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

test('toCandidate keeps the mix-song id that the host needs as songId', () => {
  // R55：搜索行的 id 就是酷狗 MixSongID（crates/echo-api/src/module/search.rs:390-400 → SongSummary.id，
  // SDK 里声明为 string，packages/sdk/index.d.ts:4224-4234），宿主拿它当「专辑音频身份」，也正是
  // 队列载荷 songId 该填的数（缺它会让宿主把自己解析出来的曲目判成另一首歌，见 queue.ts 头注）。
  const row = kugouRow('e1', '岁月如歌', '陈奕迅', '611315678');
  assert.equal(row.id, '611315678', '夹具第 4 参喂的是行 id，不是 album_id');
  assert.equal(toCandidate(row, '陈奕迅').songId, '611315678');
  // 与专辑两键同口径：trim 在这里做，长度压到 64，判型不在这层。
  assert.equal(toCandidate({ hash: 'b'.repeat(32), title: 'x', id: '  611  ' }, '').songId, '611');
  assert.equal(
    toCandidate({ hash: 'b'.repeat(32), title: 'x', id: '7'.repeat(200) }, '').songId.length,
    64,
  );
  // 缺省 / null / 数字都必须落空串，不能变成 'null' 或 '72771' 这种凭类型猜来的东西。
  assert.equal(toCandidate({ hash: 'b'.repeat(32), title: 'x' }, '').songId, '');
  assert.equal(toCandidate({ hash: 'b'.repeat(32), title: 'x', id: null }, '').songId, '');
  assert.equal(toCandidate({ hash: 'b'.repeat(32), title: 'x', id: 72771 }, '').songId, '');
  // artistSongs 那条路在 album_audio_id 为空时把 id 填成 hash（artist_audios_new.rs:300-304）。
  // 那不是歌曲号，但也不在这层丢弃：进不进队列键由 queue.ts 的十进制闸统一判。
  assert.equal(
    toCandidate({ hash: 'b'.repeat(32), title: 'x', id: 'b'.repeat(32) }, '').songId,
    'b'.repeat(32),
  );
});

test('toCandidate keeps the numeric artist ids beside the names', () => {
  // 酷狗行的 artists[] 就是 ArtistRef{id, name}（SDK KugouDto_domain_ArtistRef），宿主把同一形状
  // 交给行内歌手链接（catalogArtistLinks，PlaybackTrack.cpp:45-53）—— 有 id 才谈得上跳转。
  const row = toCandidate(
    {
      hash: 'b'.repeat(32),
      title: 'x',
      artists: [
        { name: ' Beyond ', id: ' 9527 ' },
        { name: '刘德华', id: '1566' },
      ],
    },
    '',
  );
  assert.deepEqual(
    row.artistRefs,
    [
      { name: 'Beyond', id: '9527' },
      { name: '刘德华', id: '1566' },
    ],
    '两侧空白吃掉，与 albumId / songId 那组用例同一口径（上面 :1058 起）',
  );
  assert.equal(row.artist, 'Beyond / 刘德华', '点名列必须由同一批 refs 拼出来，两处不许分叉');
  // 判型与 songId 同一条闸（queue.ts 的 isUsableSongId）：目标页自己 toULongLong，
  // 非十进制与全零都落到「歌手标识无效」（ArtistDetailContext.cpp:391-394），留着只会点出个坏页。
  const junk = (id) =>
    toCandidate({ hash: 'b'.repeat(32), title: 'x', artists: [{ name: 'X', id }] }, '').artistRefs;
  assert.deepEqual(junk('kugou:' + 'b'.repeat(32)), [{ name: 'X', id: '' }]);
  assert.deepEqual(junk('0'), [{ name: 'X', id: '' }]);
  assert.deepEqual(junk('000'), [{ name: 'X', id: '' }]);
  assert.deepEqual(junk('1'.repeat(20)), [{ name: 'X', id: '' }], '超 19 位连 quint64 都装不下');
  assert.deepEqual(junk(undefined), [{ name: 'X', id: '' }]);
  // 裸数字同样不收：宿主递给插件之前已经把 id / *_id 折成十进制串
  // （EchoPluginKugou.cpp:18-39 publicValue），收到 number 说明来源不是那条路，宁缺毋滥 ——
  // 与 songId 那组里 `id: 72771` 落空串是同一条决定（:1067）。
  assert.deepEqual(junk(9527), [{ name: 'X', id: '' }]);
  // 没名字的行丢掉（沿用今天 artists 的 filter），只剩名字的那位照样能显示、不能跳。
  assert.deepEqual(
    toCandidate(
      { hash: 'b'.repeat(32), title: 'x', artists: [{ name: '  ', id: '1' }, { name: 'X' }] },
      '',
    ).artistRefs,
    [{ name: 'X', id: '' }],
  );
  // 只有 artist 单串的老形状（部分行确实这样回）：refs 留空数组，由投影层走回落拆串。
  assert.deepEqual(
    toCandidate({ hash: 'b'.repeat(32), title: 'x', artist: 'Solo' }, '').artistRefs,
    [],
  );
  assert.deepEqual(
    toCandidate({ hash: 'b'.repeat(32), title: 'x', artists: 'Beyond' }, '').artistRefs,
    [],
  );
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
    { size: 10 },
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

test('the privilege round backfills a songId the search row did not carry', async () => {
  // R55 顺带收益：songPrivileges 的 song_id 来自 resource.album_audio_id
  // （crates/echo-api/src/module/privilege_lite.rs:236），正是宿主 stableKey 要吃的那个数。
  // 夹具故意用 kugouRow 的默认 id（'mix-e1'，非十进制）模拟 artistSongs 拿不到 album_audio_id 的行，
  // 一次本来就要发的请求顺手把可用歌曲号补回来 —— 补不上也不该坏事，见下一条。
  const { ctx } = hostKugou((method) => {
    if (method === 'songPrivileges')
      return [
        { hash: hex('e1'), language: '粤语', song_id: '611315678' },
        { hash: hex('e2'), language: '粤语', song_id: null },
        { hash: hex('e3'), language: '粤语', song_id: '888' },
      ];
    if (method === 'search')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    return {
      items: [
        kugouRow('e1', '岁月如歌', '陈奕迅'),
        kugouRow('e2', 'K歌之王', '陈奕迅'),
        kugouRow('e3', '今日事', '陈奕迅', '111'),
      ],
    };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '粤语' },
    { size: 10 },
    { privilegeChunk: 30 },
  );
  assert.equal(out.candidates.length, 3, '三条都过语种闸，才测得到「补上」与「不覆盖」');
  const byHash = {};
  for (const item of out.candidates) byHash[item.hash] = item;
  assert.equal(byHash[hex('e1')].songId, '611315678');
  // 补不到就保持原样（'mix-e2' 仍是非十进制），既不伪造也不清空。
  assert.equal(byHash[hex('e2')].songId, 'mix-e2');
  // 搜索行自带的歌曲号更权威（MixSongID 就是宿主认的专辑音频身份），不能被 privilege 的另一个数盖掉。
  assert.equal(byHash[hex('e3')].songId, '111');
});

/**
 * 分块补全的三条独立棘轮，都要「一次问一首」才暴露得出来（默认 chunk=30 时它们互相掩盖）：
 * 1. 每片只回填本片（`for (const item of slice)` 写成 `of list` 后，后一片会把前一片已补的语种抹成
 *    未知 —— 片数越多丢得越狠，最后只剩最后一片有语种，比整批失败还糟）。
 * 2. 响应行的 hash 大小写不敏感（酷狗按原样回吐我们发过去的 hash，宿主 privilege_lite 也给大写形；
 *    建 `byHash` 时不 lowercase 就一律查不到，语种与歌曲号同时补不上）。
 * 3. 「这个 id 能不能当歌曲号」在补全侧和入队侧是同一条规则：19 位上界或全零判定一旦只在
 *    `queue.ts` 生效，搜索行里那个「发不出去」的 id 就会挡住 privilege 的可用号，最终整行没有 songId。
 */
test('privilege chunks enrich only their own rows and fold the response hash case', async () => {
  const privs = {
    [hex('e1')]: { language: '粤语', song_id: '611315678' },
    [hex('e2')]: { language: '粤语', song_id: '123456' },
    [hex('e3')]: { language: '粤语', song_id: '777' },
    [hex('e4')]: { language: '国语', song_id: '999' },
  };
  const asked = [];
  const { ctx } = hostKugou((method, args) => {
    if (method === 'songPrivileges') {
      asked.push(args.resources.length);
      // 忠实桩：只答这次问到的 resources，不像夹具那样一次给全表。
      return args.resources.map((res) => {
        const key = String(res.hash).toLowerCase();
        const hit = privs[key];
        return {
          hash: key === hex('e2') ? key.toUpperCase() : res.hash,
          language: hit.language,
          song_id: hit.song_id,
        };
      });
    }
    if (method === 'search')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    return {
      items: [
        kugouRow('e1', '岁月如歌', '陈奕迅', '0'),
        kugouRow('e2', 'K歌之王', '陈奕迅'),
        kugouRow('e3', '今日事', '陈奕迅', '9'.repeat(20)),
        kugouRow('e4', '不要爱情', '陈奕迅', '111'),
      ],
    };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '粤语' },
    { size: 10 },
    { privilegeChunk: 1 },
  );
  assert.deepEqual(asked, [1, 1, 1, 1], 'privilegeChunk: 1 就该一次问一首');
  assert.equal(out.candidates.length, 3, 'e4 是国语，语种补上后必须被滤掉');
  const byHash = {};
  for (const item of out.candidates) byHash[item.hash.toLowerCase()] = item;
  for (const item of out.candidates) assert.equal(item.language, '粤语');
  assert.equal(
    byHash[hex('e1')].songId,
    '611315678',
    "搜索行的 '0' 在宿主那边就是 songId==0，不能算「已经有歌曲号」而挡住补全",
  );
  assert.equal(byHash[hex('e2')].songId, '123456', '响应行给大写 hash 也要查得到');
  assert.equal(
    byHash[hex('e3')].songId,
    '777',
    '20 位 id 发给宿主会被 toULongLong 判溢出，不能算可用而挡住补全',
  );
});

test('a failed privilege round leaves the search-row songId untouched', async () => {
  // attachLanguages 半途失败时把整张表的 language 抹回未知（kugou.ts:100-106 的 catch 分支），那是为了让语种过滤
  // 公平。songId 不参与过滤，没有「独享机会」的问题，失败时不该被一并抹掉 —— 少一个可用歌曲号
  // 就少一首能正常起播的歌。
  const { ctx } = hostKugou((method) => {
    if (method === 'songPrivileges') return { __fail: 'kugou busy', __code: 'busy' };
    if (method === 'search')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    return {
      items: [
        kugouRow('e1', '岁月如歌', '陈奕迅', '611315678'),
        kugouRow('e2', 'K歌之王', '陈奕迅'),
      ],
    };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '粤语' },
    { size: 10 },
  );
  assert.equal(out.candidates.length, 2, '语种补不上时两首都得留下');
  assert.deepEqual(
    out.candidates.map((c) => [c.hash, c.songId]).sort(),
    [
      [hex('e1'), '611315678'],
      [hex('e2'), 'mix-e2'],
    ].sort(),
  );
  for (const item of out.candidates) assert.equal(item.language, '');
});

/**
 * 终审 S-3 的意图（别为用不上的东西花网络往返）在 R57 之后收窄成「别为**语种**花往返」，
 * 而语种开关删掉之后这条前提只剩「AI 没定语种」一种：有 lang 就必然有一轮补语种。
 * 剩下那一半照旧成立——每行都自带可用 MixSongID 时，一轮 privilege 都不许多发；守卫掉了
 * 就是每次生成白等几百毫秒。
 */
test('no privilege round when every candidate already carries a usable songId', async () => {
  const { ctx, calls } = hostKugou((method, args) => {
    if (method === 'search' && args.kind === 'artist')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    if (method === 'artistSongs')
      return {
        items: [
          kugouRow('e1', '岁月如歌', '陈奕迅', '611315678'),
          kugouRow('e2', 'K歌之王', '陈奕迅', '123456'),
        ],
      };
    if (method === 'songPrivileges') return [{ hash: hex('e1'), language: '粤语' }];
    return { items: [] };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '' },
    { size: 10 },
  );
  assert.equal(calls.filter((call) => call.method === 'songPrivileges').length, 0);
  // 不发语种轮也不能顺手把候选丢了：两首都得留在列表里。
  assert.deepEqual(out.candidates.map((c) => c.hash).sort(), [hex('e1'), hex('e2')].sort());
  // 没人问过 privilege，就没有任何一路该凭空造出语种来。
  for (const item of out.candidates) assert.equal(item.language, '');
});

/**
 * R57 主用例：没跑语种轮的那一整轮，缺歌曲号的行仍然要被补一轮。
 * 这是真机 2026-12-24 那个死局的来路——`attachLanguages` 只在 `plan.lang` 非空时才发，没让 AI
 * 定语种的一整轮完全不补号，全部指望搜索行自带 MixSongID；而 `artistSongs` 的行可以把 `id`
 * 回填成 hash（宿主 crates/echo-api/src/module/artist_audios_new.rs:300-304），拿不到号的行
 * 入队就是宿主 `unmatched:<hash>` 那个永远转圈的形状（`queue.ts` 的根因注释）。
 * 语种开关删除之前还有第二条来路（开关关着、lang 非空），如今那条已经并进这一条里了。
 * 「只问缺号的行」也在这条钉住：自带可用号的 e1 不许进 resources，否则每单都多问一遍已有答案的东西。
 */
test('the songId backfill runs when no language round ran, and asks only the missing rows', async () => {
  // 补来的号必须是十进制串：非十进制过不了 `isUsableSongId`，用例就会退化成「什么都没补上」。
  // e4 故意不在表里 —— privilege 答了但没给号，那一行必须保持原样，不许被空串抹掉搜索行的值。
  const PRIV = { [hex('e2')]: '123456', [hex('e3')]: '789012' };
  const asked = [];
  const { ctx } = hostKugou((method, args) => {
    if (method === 'songPrivileges') {
      asked.push(args.resources.map((res) => res.hash).sort());
      return args.resources.map((res) => ({
        hash: res.hash,
        language: '国语',
        song_id: PRIV[String(res.hash).toLowerCase()] || null,
      }));
    }
    if (method === 'search' && args.kind === 'artist')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    if (method === 'artistSongs')
      return {
        items: [
          kugouRow('e1', '岁月如歌', '陈奕迅', '611315678'),
          kugouRow('e2', 'K歌之王', '陈奕迅', '0'),
          kugouRow('e3', '今日事', '陈奕迅'),
          kugouRow('e4', '灰色', '陈奕迅'),
        ],
      };
    return { items: [] };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '' },
    { size: 10 },
  );
  assert.equal(asked.length, 1, '缺号的三行该合成一轮问，而不是一行一次');
  assert.deepEqual(
    asked[0],
    [hex('e2'), hex('e3'), hex('e4')].sort(),
    "自带可用号的 e1（含 '0' 与非法串都算没有）不许再问",
  );
  const byHash = {};
  for (const item of out.candidates) byHash[item.hash] = item;
  assert.equal(byHash[hex('e1')].songId, '611315678', '搜索行自带的 MixSongID 更权威，不能被覆盖');
  assert.equal(byHash[hex('e2')].songId, '123456', "'0' 在宿主那边等于没有，必须被补上");
  assert.equal(byHash[hex('e3')].songId, '789012');
  assert.equal(byHash[hex('e4')].songId, 'mix-e4', 'privilege 答了没给号时保持原样，不许写空串');
  // 补号轮顺手把 language 也读回来了，但它不许写回去：语种轮讲究整表抹平，只给这几行补上语种
  // 就是让它们独享匹配机会（`filterLanguage` 见有命中就只回命中项）。
  for (const item of out.candidates) assert.equal(item.language, '');
});

/**
 * 补号轮的失败语义与语种轮**故意不同**，这条把差异钉住：
 * 语种半途失败要把整表抹回未知（否则已补上的那几片独享匹配机会，见 `kugou.ts` 的 catch 注释），
 * 歌曲号不参与筛选，失败只丢当前这一片、已补到的绝不回收——少一个可用号就少一首能起播的歌。
 */
test('a half-failed backfill keeps the ids it already got and never throws', async () => {
  const { ctx } = hostKugou((method, args) => {
    if (method === 'songPrivileges') {
      const hash = String(args.resources[0].hash);
      if (hash === hex('e3')) return { __fail: 'kugou busy', __code: 'busy' };
      return [{ hash: hash, language: '粤语', song_id: '4321' }];
    }
    if (method === 'search' && args.kind === 'artist')
      return { kind: 'artists', page: { items: [{ id: '7', name: '陈奕迅' }] } };
    if (method === 'artistSongs')
      return {
        items: [kugouRow('e2', 'K歌之王', '陈奕迅'), kugouRow('e3', '今日事', '陈奕迅')],
      };
    return { items: [] };
  });
  const out = await resolvePlanCandidates(
    ctx,
    { artists: ['陈奕迅'], songs: [], lang: '' },
    { size: 10 },
    { privilegeChunk: 1 },
  );
  assert.equal(out.candidates.length, 2, '一片失败不许把候选丢了');
  const byHash = {};
  for (const item of out.candidates) byHash[item.hash] = item;
  assert.equal(byHash[hex('e2')].songId, '4321', '先成功那一片补到的号不许被后面那片抹掉');
  // 失败那一片保持原样（'mix-e3' 非十进制），既不伪造也不清空。
  assert.equal(byHash[hex('e3')].songId, 'mix-e3');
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
    { size: 10 },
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
    { size: 10 },
    { privilegeChunk: 1 },
  );
  assert.equal(priv, 3, '语种轮 2 次 + 补号轮 1 次：e1 刚有回话不许重问，e2 那片失败过值得再问');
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
      { size: 10 },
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
      songId: '',
      durationMs: 0,
      language: '',
      artistHint: 'A',
      artistCover: '',
      // 故意不给 artistRefs 缺省值：投影层必须吃得下「没有这个键」的候选（老载荷、手工造的桩），
      // 需要带链接的用例自己传。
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
      'artistCover',
    ].sort(),
    '视图层的行多带 durationMs（排序）与 artistCover（歌手卡片墙封面），发布时由 publicRow 剥掉',
  );
  assert.equal(first.index, 0, 'index 必须是候选原序号，不是可见位置');
  assert.equal(first.resourceId, 'kugou:' + 'b'.repeat(32), 'resourceId 与页面行身份同形且小写');
  assert.equal(first.title, '海阔天空');
  assert.equal(first.artistText, 'Beyond / 刘德华');
  assert.equal(first.albumText, 'Surprise');
  assert.equal(first.durationText, '5:26');
  assert.deepEqual(
    first.artistLinks,
    [
      { name: 'Beyond', id: '' },
      { name: '刘德华', id: '' },
    ],
    '没有 refs 时走宿主同款回落拆串（PlaybackTrack.cpp:54-59：`[/,，]` 都算分隔），' +
      '每颗都必须带 id 键 —— 缺字段会让宿主 EchoArtistLinks 每次重评估抛错',
  );
  assert.equal(first.original, false);
  assert.deepEqual(first.privilegeTags, []);
  assert.equal(first.qualityLabel, '', '不显示语种标签，也不许编质量标');
});

test('projectRows carries artist ids into the chips the host renders', () => {
  const rows = projectRows([
    cand({
      artist: 'Beyond / 刘德华',
      artistRefs: [
        { name: 'Beyond', id: '9527' },
        { name: '刘德华', id: '1566' },
      ],
    }),
  ]);
  // 有 refs 就一律按 refs 走（宿主同一优先级：catalogArtistLinks 只在 refs 为空时拆串）。
  assert.deepEqual(
    rows[0].artistLinks,
    [
      { name: 'Beyond', id: '9527' },
      { name: '刘德华', id: '1566' },
    ],
    'EchoArtistLinks 的 navigable 就是 Number(id) > 0（EchoArtistLinks.qml:39-41），id 落到链接才点得动',
  );
  // 发布载荷逐颗带 id：页面吃的是 publicRow 之后的行，投影层填对了但被剥掉等于没填。
  assert.deepEqual(publicRow(rows[0]).artistLinks, rows[0].artistLinks);
});

test('projectRows bounds the chip strip and the fallback split', () => {
  // 上限 4：一行是 chip 条不是名单，且整包载荷要留给 setState 的 1 MiB 预算（见 publish 头注）。
  const many = projectRows([
    cand({
      artist: 'A / B / C / D / E / F',
      artistRefs: [1, 2, 3, 4, 5, 6].map((i) => ({ name: 'A' + i, id: String(i) })),
    }),
  ]);
  assert.deepEqual(
    many[0].artistLinks.map((link) => link.name),
    ['A1', 'A2', 'A3', 'A4'],
  );
  // 每颗各钳 80，不整串钳：整串钳法会把后面的歌手连名字一起削掉。
  const long = projectRows([
    cand({ artist: 'x'.repeat(200), artistRefs: [{ name: 'x'.repeat(200), id: '7' }] }),
  ]);
  assert.equal(long[0].artistLinks[0].name.length, 80);
  assert.equal(long[0].artistLinks[0].id, '7');
  // 回落拆串认三种分隔符，空白与空段吃掉（与宿主 :54-57 逐条同形）。
  assert.deepEqual(projectRows([cand({ artist: ' A，B / C,, D , ' })])[0].artistLinks, [
    { name: 'A', id: '' },
    { name: 'B', id: '' },
    { name: 'C', id: '' },
    { name: 'D', id: '' },
  ]);
  // 没歌手就是没链接：空数组，不是 [{name:'', id:''}] —— 宿主行按 length > 0 决定这块画不画。
  assert.deepEqual(projectRows([cand({ artist: '   ' })])[0].artistLinks, []);
  // 只有 refs 里那位有名有姓：名字空的条目丢掉，别让 chip 画出个能点的空白。
  assert.deepEqual(
    projectRows([
      cand({
        artist: 'X',
        artistRefs: [
          { name: '', id: '1' },
          { name: 'X', id: '2' },
        ],
      }),
    ])[0].artistLinks,
    [{ name: 'X', id: '2' }],
  );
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
  assert.equal(
    'artistCover' in box,
    false,
    '歌手头像是装配层内部键，加进 ROW_KEYS 就给宿主 SongRow 塞了个没人认的列',
  );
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
    cand({
      hash: '1'.repeat(32),
      artist: 'Beyond',
      artistCover: 'https://a/1.jpg',
      cover: 'https://c/1.jpg',
    }),
    cand({ hash: '2'.repeat(32), artist: 'Beyond / 黄家驹', cover: 'https://c/2.jpg' }),
    cand({ hash: '3'.repeat(32), artist: '周杰伦' }),
    cand({ hash: '4'.repeat(32), artist: '' }),
  ]);
  const got = aggregateArtists(rows);
  assert.deepEqual(
    got.map((a) => [a.title, a.extraText, a.resourceId]),
    [
      ['Beyond', '2 首', 'Beyond'],
      ['黄家驹', '1 首', '黄家驹'],
      ['周杰伦', '1 首', '周杰伦'],
    ],
  );
  // 键名逐字对齐宿主 ContentCard 的 6 个 required string 角色：缺一个都要等页面装载时才炸。
  assert.deepEqual(Object.keys(got[0]).sort(), [
    'artistText',
    'coverUrl',
    'durationText',
    'extraText',
    'resourceId',
    'title',
  ]);
  assert.equal(
    got[0].coverUrl,
    'https://a/1.jpg',
    '有头像就不许拿专辑封面顶（两者同行时头像优先）',
  );
  assert.equal(got[1].coverUrl, 'https://c/2.jpg', '点名列那批没头像，退回该行专辑封面');
  assert.equal(got[2].coverUrl, '', '两处都空就交空串给 EchoCover 占位，不许编一个链接');
  assert.equal(got[0].artistText, '', 'artist 模式副标题读 extraText，这一键留空串占位');
  assert.equal(got[0].durationText, '', '歌手卡不报时长');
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

import {
  enqueue,
  insertInto,
  isUsableSongId,
  queueTitleFor,
  queueTrackId,
  toQueueTrack,
} from '../plugins/ai-picks/src/queue.ts';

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
        // 桩照宿主一样收 '0'：全零在 parse 面合法，只是当不了身份键（PlaybackTrack.h:56-63），
        // 所以「全零整键省略」是插件侧判定，由 toQueueTrack 的用例钉，本桩不复核、也别加严。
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

/**
 * R55 —— 真机「点歌后一直转圈，封面歌词都到了」的载荷侧修法。
 * 宿主链路（D:/Code/EchoMusicNext，只读核对）：
 * - PlaybackTrack::stableKey()（services/library/PlaybackTrack.h:56-63）：本地路径为空时（在线曲目都
 *   如此）songId==0 且有 hash 是 `"unmatched:"+hash`，否则是 `id+"/"+hash`；
 * - 插件载荷不写 songId → 宿主 parse 用缺省 `"0"`（EchoPluginPlaylist.cpp:111-121）→ songId=0；
 * - PlaybackSourceRequest 拿到 privilege_lite 后把 songId 改写成真实歌曲号
 *   （services/playback/PlaybackSourceRequest.cpp:445-446），再发 privilegesReady / resolved（:464、:641）；
 * - PlaybackService 两个处理器都以 `track.stableKey() != m_track.stableKey()` 开头
 *   （services/playback/PlaybackService.cpp:279、:293）——改写就发生在被跳过的这条信号上，
 *   两边永远对不上，已解析好的 URL 不会交给播放器，m_loading 只有失败/停止路径会清 → 无限转圈。
 * 写进真实十进制 songId 让 stableKey 在改写前后同形（宿主自己曲库的行就是这么发的，它们播放正常），
 * 是不改宿主唯一走得通的方向。判型比 albumId 更严：除十进制外还排除全零，因为宿主
 * `toULongLong()` 之后 `'0'` 就是 songId==0，写它与漏键落到同一个 unmatched 分支。
 */
test('toQueueTrack sends a decimal songId so the host keeps the track it resolved', async () => {
  const track = toQueueTrack(cand({ hash: 'A'.repeat(32), songId: '611315678' }));
  assert.equal(track.songId, '611315678');
  // 键集闸：songId 与 albumId 各自独立进键（夹具默认 albumId 为空，所以这里是 8 键）。
  assert.deepEqual(Object.keys(track).sort(), [
    'album',
    'artist',
    'cover',
    'durationMs',
    'hash',
    'id',
    'songId',
    'title',
  ]);
  // 两个都有才是 9 键。
  assert.deepEqual(
    Object.keys(
      toQueueTrack(cand({ hash: 'a'.repeat(32), albumId: '72771', songId: '611' })),
    ).sort(),
    ['album', 'albumId', 'artist', 'cover', 'durationMs', 'hash', 'id', 'songId', 'title'],
  );
  assert.equal(
    Object.keys(track).some((key) => !FIELDS.includes(key)),
    false,
    'songId 也在宿主白名单里，越界的键整批拒收',
  );
  // 有可用歌曲号时 id 与 songId 同值（宿主历史合并键只认数字，见下面 queueTrackId 那条用例）；
  // 页面行身份仍是 resourceId = kugou:<hash>，两者解耦，见 view.ts 与 PicksPage.qml 的 rowKeyOf。
  assert.equal(track.id, '611315678');

  // 非十进制整键省略：'mix-1' 是夹具里 artist_audios_new 拿不到 album_audio_id 时回填的 hash 之外的
  // 垃圾形状，32 位 hash 是它回填 hash 的形状（artist_audios_new.rs:300-304），两者都不能当歌曲号发。
  for (const junk of [
    'mix-1',
    'b'.repeat(32),
    'q'.repeat(200),
    '0x1f',
    ' 12',
    '12.5',
    '1'.repeat(21),
    '-3',
    '',
  ]) {
    assert.equal(
      'songId' in toQueueTrack(cand({ hash: 'a'.repeat(32), songId: junk })),
      false,
      `非十进制的 ${JSON.stringify(junk)} 必须整键省略，写进去会让整批 replace 被宿主判 InvalidArgument`,
    );
  }
  // 合法边界：1 位、19 位、前导零但非全零的 '007' 都进键；>ULLONG_MAX 的 20 位省略（宿主判溢出即
  // InvalidArgument，整批拒收）。
  assert.equal(toQueueTrack(cand({ hash: 'a'.repeat(32), songId: '7' })).songId, '7');
  assert.equal(toQueueTrack(cand({ hash: 'a'.repeat(32), songId: '007' })).songId, '007');
  assert.equal(
    toQueueTrack(cand({ hash: 'a'.repeat(32), songId: '7'.repeat(19) })).songId,
    '7'.repeat(19),
  );
  // 全零单独排除：宿主 parse 收得下，但 toULongLong 之后就是 songId==0 —— 写它与不写同形，
  // 却会让「这一行有歌曲号」在两处判定里成立，挡住 privilege 侧真正可用的号。
  for (const zero of ['0', '00', '0000000000000']) {
    assert.equal(
      'songId' in toQueueTrack(cand({ hash: 'a'.repeat(32), songId: zero })),
      false,
      `全零的 ${JSON.stringify(zero)} 当不了歌曲号，必须整键省略`,
    );
  }
  assert.equal(
    'songId' in toQueueTrack(cand({ hash: 'a'.repeat(32), songId: '9'.repeat(20) })),
    false,
  );
  // 缺字段（老候选对象）不许变成 'undefined' 或键存在但值为空。
  assert.equal('songId' in toQueueTrack({ hash: 'a'.repeat(32), title: 'x' }), false);
  assert.equal('songId' in toQueueTrack(), false);
});

/**
 * 入队 id 取歌曲号是为了宿主「播放历史 › 最近」能合并（docs/host-bug-report.md H9）：
 * - 合并键只认数字曲目号 —— `groupKey()`（宿主 `HistoryRecentSource.cpp:11-26`，`35d285bb` 起显式收
 *   catalog 参数）先算 `catalog:<songId>`，拿不到才退 `audio:<hash>`；本机行走 hash 键、云端行走
 *   catalog 键，同一首歌就是两行。
 * - 非可用数字号还在读回时被改写 —— `normalizeHistoryEntry()`（`HistoryService.cpp:52-66`）把
 *   `kugou:<hash>` 改成 `cloud:<hash>`（判据是 `:55` 的 `songVersionId(track)`，非十进制与十进制零值
 *   同命；`:58` 还要求 hash 非空），而宿主自己曲库行的十进制 id 早早返回了。
 * 十进制 id 让 `stableKey()` 变成 `<songId>/<HASH>`，与宿主曲库行同形，两侧同键才合得起来。
 * 判据复用 isUsableSongId，不新第二把尺子；拿不到可用号时退回 1.0.0 的 kugou:<hash>，不造第三种形状。
 *
 * 宿主 `35d285bb`（#93）之后这条**不再是必需**：顶层 `song_id` 现在活得过读回
 * （`historyTrackSong()` `HistoryService.cpp:26` 透传、`toCatalog()` `PlaybackTrack.cpp:195` 输出、
 * `songVersionId()` `SongIdentity.h:8-19` 优先吃它），上游用例 `tests/qt/HistoryTest.cpp:1277-1343`
 * 用的就是不透明 `kugou:<hash>` id。本测试仍然钉住这个形状，因为 `35d285bb` 落在 0.1.17 版本号之内、
 * 插件又没有可探测的历史合并闸，旧构建上退回 hash 键就会重新成对。取舍见 `src/queue.ts` 的 `queueTrackId`。
 */
test('the queue id prefers the decimal songId so history merges with the cloud row', () => {
  const track = toQueueTrack(cand({ hash: 'A'.repeat(32), songId: '611315678' }));
  assert.equal(track.id, '611315678', '有可用歌曲号时 id 就是它');
  assert.equal(track.id, track.songId, 'id 与 songId 同值，宿主两处判定不会打架');

  // 退回形状：'7'.repeat(20) 超 19 位、'0' 全零、'mix-1'/'0x1f' 非十进制、空串缺号。
  for (const junk of ['mix-1', '0x1f', '0', '00', '', '7'.repeat(20), ' 611']) {
    const withJunk = toQueueTrack(cand({ hash: 'a'.repeat(32), songId: junk }));
    assert.equal(
      withJunk.id,
      'kugou:' + 'a'.repeat(32),
      `当不了歌曲号的 ${JSON.stringify(junk)} 必须退回 hash 键`,
    );
    assert.equal('songId' in withJunk, false, '退回 hash 键时也不许发 songId 键');
  }

  // 队列 id 与「能不能当歌曲号」必须是同一把尺子：queueTrackId 逐值跟着 isUsableSongId 走。
  for (const value of ['611', '7', '007', '7'.repeat(19)]) {
    assert.equal(queueTrackId('a'.repeat(32), value), value);
    assert.equal(isUsableSongId(value), true);
  }
  // null 不在列：调用点先过 `clip()`，非字符串一律折成空串，`queueTrackId` 收不到 null（签名同 isUsableSongId）。
  for (const value of ['', '0', 'mix-1', '7'.repeat(20), undefined]) {
    assert.equal(queueTrackId('a'.repeat(32), value), 'kugou:' + 'a'.repeat(32));
    assert.equal(isUsableSongId(value), false);
  }

  // hash 与 songId 都缺 ⇒ 'kugou:'，与 1.0.0 同形（宿主 id 闸收得下，不新增形状）。
  assert.equal(queueTrackId('', ''), 'kugou:');
  assert.equal(toQueueTrack({ title: 'x' }).id, 'kugou:');
});

test('a decimal songId survives the whole chain into the host queue', async () => {
  // 端到端（与 albumId 那条同形）：真实搜索行的 MixSongID 一路走到 replace 载荷，且在忠实桩下 ok。
  const { ctx } = hostKugou((method) => {
    if (method === 'search')
      return { kind: 'artists', page: { items: [{ id: '9527', name: 'Beyond' }] } };
    return { items: [kugouRow('b1', '海阔天空', 'Beyond', '611315678')] };
  });
  const got = await resolvePlanCandidates(
    ctx,
    { artists: ['Beyond'], songs: [], lang: '' },
    { size: 10 },
  );
  assert.equal(got.candidates.length, 1);
  assert.equal(
    got.candidates[0].songId,
    '611315678',
    'lang 为空时不发 songPrivileges 也要有歌曲号',
  );
  const state = { calls: [], appendCalls: [] };
  const result = await enqueue(
    hostPlaylist(state),
    got.candidates.map(toQueueTrack),
    'AI · Beyond',
    0,
  );
  assert.equal(result.ok, true, result.error);
  assert.equal(state.calls[0].tracks[0].songId, '611315678');
  assert.equal(
    state.calls[0].tracks[0].id,
    '611315678',
    '宿主历史按数字曲目号合并，id 留 kugou: 前缀就永远两条',
  );
});

test('the songId stays out of the ui.state row projection', () => {
  // ui.state 有 1 MiB 上限，且宿主 SongRow 只认那 13 个键（见 HOST_ROW_KEYS 注）。歌曲号属于队列载荷，
  // 不是行身份 —— 行身份是 resourceId（kugou:<hash>），页面高亮/定位/去重都按它匹配。
  const [row] = projectRows([cand({ hash: 'A'.repeat(32), songId: '611315678' })]);
  assert.equal('songId' in row, false, 'songId 漏进 ui.rows 就是白占 1 MiB 配额');
  assert.equal('songId' in publicRow(row), false);
  assert.equal(row.resourceId, 'kugou:' + 'a'.repeat(32));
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
  // 复审建议 3：S-9 把两处文案合成同一句，可这句在真实调用链上永远够不着（`entry.ts:354-357` 先拦），
  // 于是"统一"本身没有牙 —— 分叉只能靠人眼发现。直接对两份源码断言同一句字面串都在。
  // R67 M-6 把它从「两条 includes」换成双向计数：`includes` 只判「这串出现过」，所以两条假绿成立 ——
  // 把 queue.ts 那处搬进注释（原文没剥注释时照样 includes 到）、或把 entry.ts 改成同形异串（少一个
  // 句号再拼出来）都仍绿，而屏上同一件事已经出现两种说法。现在要求：剥注释后两份代码里所有含
  // 「歌单是空的」的字符串字面量**收成同一个值**，且两边各至少一处。
  const [queueSrc, entrySrc] = await Promise.all([
    readFile(new URL('../plugins/ai-picks/src/queue.ts', import.meta.url), 'utf8'),
    readFile(new URL('../plugins/ai-picks/src/entry.ts', import.meta.url), 'utf8'),
  ]);
  const collect = (source) =>
    [
      ...source.matchAll(
        /'([^']*歌单是空的[^']*)'|"([^"]*歌单是空的[^"]*)"|`([^`]*歌单是空的[^`]*)`/g,
      ),
    ].map((hit) => (hit[1] === undefined ? (hit[2] === undefined ? hit[3] : hit[2]) : hit[1]));
  const queueCopy = collect(codeOf(queueSrc));
  const entryCopy = collect(codeOf(entrySrc));
  assert.ok(queueCopy.length >= 1, 'queue.ts 的代码里已经没有这句空歌单文案（搬进注释等于没这句）');
  assert.ok(entryCopy.length >= 1, 'entry.ts 的代码里已经没有这句空歌单文案');
  assert.deepEqual(
    [...new Set(queueCopy.concat(entryCopy))],
    ['歌单是空的，先生成一份。'],
    '空歌单这句在两份源码里分叉了：同一件事会对用户说出两种话',
  );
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
/**
 * Qt 信号的桩：`connect` / `disconnect` 记账，`emit()` 由用例触发。
 * 形状对应宿主两个带 NOTIFY 的 Q_PROPERTY：`currentTrack`（`EchoPluginPlayer.h:60`）与
 * `loading`（:74）；插件把观察器挂到 `loadingChanged` / `currentTrackChanged` 上、卸载时摘下来。
 * `listeners` 暴露给用例数，因为「摘干净」这件事只有数得出来才成立，光断言「调过 disconnect」是空断言。
 */
function mkSignal(state, name) {
  const listeners = [];
  state.signals[name] = {
    listeners,
    connect: (fn) => listeners.push(fn),
    disconnect: (fn) => {
      const at = listeners.indexOf(fn);
      if (at >= 0) listeners.splice(at, 1);
    },
    emit: () => listeners.slice().forEach((fn) => fn()),
  };
  return state.signals[name];
}

/**
 * 宿主 `ctx.ui.navigation.available()` 会列出的路由名，按 `EchoPluginNavigation.cpp:12-35` 那份
 * 白名单的次序抄（24 条，含 0.1.17 上游 #94 补进来的 `song-comments`）。桩默认回整份，
 * 要演「旧宿主」的用例把 `conf.routes` 换成去掉某个名字的表 —— 缺名字是**注册**层面的事
 * （宿主 `available()` 逐条问 `router.available(name)`），不是白名单层面的事，两者对插件同形。
 */
const HOST_ROUTES = [
  'home',
  'ranking',
  'free-listen',
  'recommend-songs',
  'discover-flow',
  'personal-fm',
  'explore',
  'recognize',
  'search',
  'song-detail',
  'song-comments',
  'mv-detail',
  'artist-detail',
  'album-detail',
  'playlist-detail',
  'favorites',
  'history',
  'cloud',
  'purchased',
  'profile',
  'listen-together',
  'themes',
  'plugin-management',
  'settings',
];
/** 旧宿主：同一份表里少一个 `song-comments`，评论页只剩 `song-detail` 那条侧门。 */
const OLD_HOST_ROUTES = HOST_ROUTES.filter((name) => name !== 'song-comments');

/**
 * 演宿主 `available()` 在真机上的返回形状。C++ 侧签名是 `QStringList`
 * （`EchoPluginHost.h` 的 `Q_INVOKABLE QStringList available() const`），Qt 6 交给插件 JS 的不是
 * 原生数组而是序列对象 —— 真机 2026-12-25 实测 `Array.isArray` 为假、`constructor.name` 却是
 * `"Array"`、下标与 `indexOf` 都可读。桩只留 `length` + 下标这两样，
 * 用例才不会靠 `indexOf` 或 `Array.isArray` 蒙过去。
 *
 * 顺手对齐一处容易读错的数字：真机那次读到的 `length` 是 **23**，而桩交的
 * `HOST_ROUTES` 是宿主静态白名单的 **24** 条 —— 差的这一条在 `available()` 那一层，它逐条问
 * `router.available(name)`，运行时没注册上的名字不进名单（见 `HOST_ROUTES` 头注）。
 * 形状与本用例都跟具体缺哪条无关，用例只钉「序列读法」，不钉条目数。
 */
function hostSequence(values) {
  const seq = { length: values.length };
  values.forEach((value, i) => {
    seq[i] = value;
  });
  Object.defineProperty(seq, 'constructor', { value: Array, enumerable: false });
  return seq;
}

function fullHost(script) {
  const conf = script || {};
  // 宿主把 `currentAccountUserId()` 折成字符串给出，**未登录是 '0'**（EchoPluginKugou.cpp:115-120）。
  // 收藏那条链现在先问「这张歌单是不是我的」（UserPlaylistModel::cloudIdAt :254-263 同判据），
  // 桩必须给得出账号：默认一个已登录的号，用例用 `conf.userId` 改成未登录或换号。
  const uid = conf.userId === undefined ? '42' : String(conf.userId);
  const state = {
    calls: [],
    appendCalls: [],
    kugouCalls: [],
    readCalls: [],
    netCalls: [],
    ioWrites: [],
    // R62 起存储面有两个键（settings / picks-cache），单值 `ioKey` 只看得到最后一次读的键，
    // 装载顺序与「读没读缓存」都得靠这份按序记账的清单来钉。
    ioKeys: [],
    ioRemoves: [],
    // 三种存储操作按发出时刻混记一条流水，专门用来钉「写在删之前」这类顺序契约。
    ioLog: [],
    heldWrites: [],
    // 停在未决态的删除（清空）往返，形状与用途见 removeValue 里的 removeHold 分支。
    heldRemoves: [],
    heldAppends: [],
    heldReplaces: [],
    heldKugou: [],
    // readHold 用得上：把「读缓存」这一趟停在未决态，钉启动回填与用户点生成抢屏的那条时序。
    heldReads: [],
    timers: [],
    signals: {},
    disposeHooks: [],
    // 跳转面（T1）：每次 navigate 的入参按调用时刻深拷贝记账，用例断言的是「传了什么路由与 id」。
    navigations: [],
    // 播放器读侧（R57 看门狗）：用例直接改这几个字段再发信号，就像宿主自己变了一样。
    playerBox: Object.assign({ loading: false, hash: '', songId: '1' }, conf.player || {}),
    toasts: [],
    commands: {},
    // 命令注册的**次数**流水（`commands` 那张表只看得到最后一次）。R67 A-9 要钉的是
    // 「同一个 ctx 上重复装载不该把十条命令再注册一遍」，只有按次记账才数得出来。
    commandRegs: [],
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
        state.ioKeys.push(key);
        state.ioLog.push('read:' + key);
        if (conf.readFail) return failOp(conf.readFail);
        // readHold：只把**缓存**那一趟停在未决态（设置照常落定，否则装载走不到回填）。
        // 钉的是 R62 启动回填与用户点生成的抢屏次序：`restoreCache` 的 `run !== epoch || busy`
        // 两道让路闸只有在读盘在途时才可能被抓到（形状照 holdWrites）。settle(value) 决定这份
        // 回什么，不带参数就回 `conf.cache`。
        if (conf.readHold && key === 'picks-cache') {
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
            settle: (value) => {
              op.state = 2;
              op.result =
                value === undefined ? (conf.cache === undefined ? null : conf.cache) : value;
              listeners.slice().forEach((fn) => fn());
            },
          };
          state.heldReads.push(op);
          return op;
        }
        // 按 key 分桩值：缓存键读 `conf.cache`，其余（settings）读 `conf.settings`。
        // 默认 `conf.cache` 为空 → 返回 null，形状上就是「库里没这个键」，与宿主一致。
        if (key === 'picks-cache') return opOk(conf.cache === undefined ? null : conf.cache);
        return opOk(conf.settings);
      },
      writeValue: (key, value) => {
        state.ioWrites.push({ key, value });
        state.ioLog.push('write:' + key);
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
      removeValue: (key) => {
        // R62：「清空」要把磁盘副本一起抹掉，用例得看见这条删除落在哪个键上（以及有没有落）。
        state.ioRemoves.push(key);
        state.ioLog.push('remove:' + key);
        if (conf.removeFail) return failOp(conf.removeFail);
        // removeHold：把删除停在未决态，由用例 settle(成功?) 放行。R67 D-08 要钉的正是这条时序：
        // 「删除的回执」晚于「下一份写成」落地时，那句『重启后还会回来』就成了假话。
        if (conf.removeHold) {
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
            settle: (gone) => {
              if (gone === false) {
                op.state = 3;
                op.errorMessage = 'Busy';
                op.errorCode = 'Busy';
              } else {
                op.state = 2;
                op.result = true;
              }
              listeners.slice().forEach((fn) => fn());
            },
          };
          state.heldRemoves.push(op);
          return op;
        }
        return opOk(true);
      },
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
        // `__hold`：把这趟酷狗往返停在未决态，由用例 `settle(result)` 放行。收藏那两条闸
        // （「一次只放行一笔写」、「往返期间换代会哑掉」）只有在途往返测得出来 —— 同步落定的
        // 桩里「在途」这个状态压根不存在，测试会绿得毫无意义。形状照上面 `holdWrites`。
        if (value && value.__hold) {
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
            settle: (result) => {
              op.state = 2;
              op.result = result === undefined ? { outcomes: [] } : result;
              listeners.slice().forEach((fn) => fn());
            },
          };
          state.heldKugou.push(op);
          return op;
        }
        return opOk(value || { items: [] });
      },
      account: { userId: uid, loggedIn: uid !== '' && uid !== '0', revision: '1' },
    },
    playlist: {
      // 读回侧照抄宿主形状（`EchoPluginPlaylist.cpp:22-47`）：`snapshot` 是每次现取的属性数组、
      // `tracks(key, offset, limit)` 是同步方法且**默认 limit=100**、越界条件一律回空表。
      // 键逐字比对（`PlaybackQueueCatalog.cpp:35-41`），插件传短 id 时必须什么都读不到。
      // 用 getter 而不是建好就冻结：宿主每读一次都是新建的 QVariantList，代次与内容会随并发写入变。
      // 两面都过 `hostSequence()`：C++ 侧是 `Q_PROPERTY(QVariantList)` 与 `Q_INVOKABLE QVariantList`
      // （`EchoPluginPlaylist.h:15/:19`），不经 operation 边界，交到插件 JS 手上的是序列对象。
      // `tracksThrowAt` 用来模拟「第一片读得、第二片读不得」——宿主对同一 key 的连续分页读没有
      // 原子性承诺（`tracks` 每次现取 model），读不全时插件该停下而不是拿残缺整单重写。
      get snapshot() {
        return hostSequence(
          (conf.stored || []).map((q, i) => ({
            key: 'plugin/ai-picks/' + (q.id || 'temp'),
            title: q.title === undefined ? 'AI · 队列' + i : q.title,
            count: (q.rows || []).length,
            currentIndex: q.active ? 0 : -1,
            revision: q.revision === undefined ? String(i + 1) : q.revision,
            active: q.active === true,
          })),
        );
      },
      tracks: (key, offset, limit) => {
        const from = offset === undefined ? 0 : offset;
        const size = limit === undefined ? 100 : limit;
        state.readCalls.push({ key, offset: from, limit: size });
        if (from === conf.tracksThrowAt) throw new Error('宿主读不到这一片');
        const hit = (conf.stored || []).find((q) => 'plugin/ai-picks/' + (q.id || 'temp') === key);
        if (!hit) return hostSequence([]);
        if (from < 0 || !(size >= 1 && size <= 500)) return hostSequence([]);
        return hostSequence((hit.rows || []).slice(from, from + size));
      },
      replace: (id, title, tracks, start) => {
        // 有意的轻桩：只记录调用 + 可注失败，不跑 validateTracks —— 载荷合法性由 hostPlaylist
        // 忠实桩与 toQueueTrack 用例在队列层钉（见其头注与本文件端到端那条），这里是路由层分工，不是漏抄。
        state.calls.push({ id, title, tracks, start });
        if (conf.replaceFail) return failOp(conf.replaceFail);
        // replaceHold：把 replace 的回包停在未决态、由用例显式放行（形状照下面的 appendHold），
        // 钉的是「宿主写往返期间点了清空」这条时序。settle 默认落**成功** —— 最伤的一种正是
        // 成功回包：它会把 queueLive 抬回 true、给已回 idle 的页面重刷顶部那行。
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
      // 宿主 `ctx.ui.navigation.navigate(target)`（EchoPluginNavigation.cpp:66-108）：同步回一个
      // operation，路由白名单 / 字段越界 / 未授权都在回包里。桩按调用时刻深拷贝入参记账，
      // 用例才读得到「插件到底传了哪个路由名与哪种形状的 id」。
      navigation: {
        // `available()` 不看授权（宿主 :38-47 只过 scope.active 与路由在册），桩同形：
        // 默认列整份白名单，`conf.routes` 给表就按表回，插件据此在正门与侧门之间挑一条。
        // `conf.routesRaw` 给**值**就原样回（不 slice、不补形）—— 用来演真机那个非数组的序列对象。
        available: () =>
          conf.routesRaw !== undefined
            ? conf.routesRaw
            : conf.routes === undefined
              ? HOST_ROUTES.slice()
              : conf.routes.slice(),
        navigate: (target) => {
          state.navigations.push(JSON.parse(JSON.stringify(target ?? null)));
          if (conf.navigateFail) return failOp(conf.navigateFail, conf.navigateCode);
          return opOk(undefined);
        },
      },
      state: {},
    },
    registerCommand: (id, callback) => {
      state.commandRegs.push(id);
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
    player: {
      // 宿主这两个都是 Q_PROPERTY（`EchoPluginPlayer.h:60` 与 loading 那一族）：读一次取一次现值，
      // 所以用 getter 接 `playerBox`，用例改盒子就等于宿主变了。
      get loading() {
        return state.playerBox.loading;
      },
      get currentTrack() {
        return { hash: state.playerBox.hash, songId: state.playerBox.songId };
      },
      loadingChanged: mkSignal(state, 'loadingChanged'),
      currentTrackChanged: mkSignal(state, 'currentTrackChanged'),
    },
    onDispose: (callback) => {
      state.disposeHooks.push(callback);
      return { dispose() {} };
    },
    setTimer: (id, ms, repeat, callback) => {
      const rec = { id, ms, repeat, callback, disposed: false };
      // noTimer：宿主不给登记（返回 null），看门狗必须整个失效而不是报错。
      if (conf.noTimer) return null;
      state.timers.push(rec);
      return {
        dispose: () => {
          rec.disposed = true;
        },
      };
    },
    supports: () => true,
  };
  // noPlayerSignals：宿主上没有这两个播放信号（旧版 `EchoPluginPlayer` 只有属性没有 signal）。
  // 看门狗接不上耳朵，只能靠定时器自己收口 —— 它是 B-I2 那条独立卸载钩的反证桩。
  if (conf.noPlayerSignals) {
    delete state.ctx.player.loadingChanged;
    delete state.ctx.player.currentTrackChanged;
  }
  state.ready = async (extra) => {
    await activate(state.ctx);
    await state.commands['ai.generate']({ prompt: (extra && extra.prompt) || '来点粤语摇滚' });
    return state;
  };
  /** 让最后一条定时器到期（等价于宿主 QTimer 到点）；没有待触发的就是用例写歪了，直接抛。 */
  state.fireTimer = () => {
    const rec = state.timers[state.timers.length - 1];
    if (!rec) throw new Error('没有待触发的定时器');
    rec.callback();
    return rec;
  };
  return state;
}

/**
 * 把当前微任务队列跑空。R57 之后 `play()` 在 `await enqueue` 之前可能多一次「只问被点那行」的
 * 补号往返，挂起类用例那句「replace 已发出且未回」的前置条件不再是**同步**可见的了。
 * 一次即可：插件这条链从头到尾只有微任务——桩里的 `awaitOperation` 靠 `completed.connect` 同步回话，
 * 没有一处定时器，而 Node 保证 `setImmediate` 回调之前微任务队列已排空。
 */
const drainMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 把 `__hold` 停在未决态的酷狗往返一路放行成空结果，直到这一轮自己走完。
 * 一次 `forEach` 不够：放行会引出下一趟往返（search → artistSongs → songPrivileges），
 * 而那些同样命中 `__hold`，用例等 promise 时会卡在第二趟上。下标游标每轮重读 `length`，
 * 新登记的挂起自然被接住。
 */
async function releaseHeldKugou(state, value) {
  const box = value === undefined ? { items: [] } : value;
  for (let i = 0; i < state.heldKugou.length; i += 1) {
    state.heldKugou[i].settle(box);
    await drainMicrotasks();
  }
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
 * `''`，`filterLanguage` 见无命中就原样放行（`kugou.ts:100-106` 注释里钉过这条）。
 */
function beyond3(method, args) {
  if (method === 'search' && args.kind === 'artist') {
    return {
      kind: 'artists',
      page: { items: [{ id: '7', name: 'Beyond', avatar_url: 'https://img/beyond.jpg' }] },
    };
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
 * 候选出片前过 `composeCandidates` → `shuffle(list, Math.random)`（picker.ts:187），顺序是随机的。
 * 本簇钉的是「A 在原序号 0 / B 在 1 / C 在 2」这类位次断言（`rows[0].resourceId`、降序后的
 * `[1, 2, 0]`、`calls[0].start`），不钉住随机源就是六次里红五次。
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
    'ai.openComments',
    'ai.openDetail',
    'ai.playAll',
    'ai.playOne',
    'ai.queue.insert',
    'ai.reset',
    'ai.toggleFavorite',
    'ai.view',
  ]);
  // 这两行真正钉的是「activate 自己就 publish 过一帧，且那一帧不带密钥」；
  // phase/hasKey 的取值本身由下面的 backfill 用例负责，别在这里当第二个副本养着。
  assert.ok(state.ui && Object.keys(state.ui).length > 0, 'activate must publish an initial frame');
  assert.equal(state.ui.apiKey, undefined);
});

test('a repeat activate on the same context does not fork the controller', async () => {
  // R67 A-9：过去每次 `activate(ctx)` 都新建一份 controller。宿主今天给的是新 ctx，所以看不出问题；
  // 一旦它改成复用上下文，第二份**空**状态就会：把已铺上屏的名单刷成一帧空表（两份各自 publish
  // 同一个 ui.state）、再注册一遍命令、再连一遍播放信号、再起一条同名 `WATCH_ID` 定时器，
  // 并把收藏索引与旧队列修复的单飞各分成两份。现在按 ctx 登记，重复装载复用那一份。
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await activate(state.ctx);
  await state.commands['ai.generate']({ prompt: '来点粤语摇滚' });
  await drainMicrotasks();
  assert.equal(state.ui.count, 2, '前置：名单已经铺上屏');
  const regs = state.commandRegs.length;
  const connects = state.signals.loadingChanged.listeners.length;
  assert.ok(regs && connects, '前置：命令与信号确实注册过');
  await activate(state.ctx);
  await drainMicrotasks();
  assert.equal(state.commandRegs.length, regs, '重复装载不该把命令再注册一遍');
  assert.equal(
    state.signals.loadingChanged.listeners.length,
    connects,
    '重复装载不该把看门狗的耳朵再连一遍（两遍就是同一句卡壳提示弹两次）',
  );
  assert.equal(state.ui.count, 2, '另一份空状态不该把名单刷成一帧空表');
  // 反向对照：回收之后的再来一次是**真**重新装载，登记必须随 onDispose 摘掉、命令必须重新注册，
  // 否则宿主停用再启用插件时页面再也起不来。
  state.disposeHooks.splice(0).forEach((fn) => fn());
  assert.deepEqual(state.signals.loadingChanged.listeners, [], '前置：回收把耳朵摘干净了');
  await activate(state.ctx);
  assert.equal(state.commandRegs.length, regs * 2, '回收之后重新装载必须重新注册一遍');
  assert.equal(state.signals.loadingChanged.listeners.length, connects, '信号也要重新连上');
});

test('a registration that throws halfway leaves the context loadable again', async () => {
  // 上面那条早退闸按 ctx 登记。登记原先跑在注册段**之前**：`controller.activate()` 一旦在
  // `registerPage` / `registerCommand` 中途抛错，表里就留下一个半成品，此后同一 ctx 的每次装载
  // 都命中早退分支直接 return —— 页面永远注册不上，日志里只剩那句「重复装载」。
  const state = fullHost({ settings: KEYED });
  let attempts = 0;
  const realRegisterPage = state.ctx.ui.registerPage;
  state.ctx.ui.registerPage = (...args) => {
    attempts += 1;
    if (attempts === 1) throw new Error('宿主把页面注册拒了');
    return realRegisterPage(...args);
  };
  await assert.rejects(() => activate(state.ctx), /宿主把页面注册拒了/);
  assert.equal(attempts, 1, '前置：第一次装载死在注册段里');
  assert.equal(state.commandRegs.length, 0, '没跑完的注册段不该留下命令');
  await activate(state.ctx);
  assert.equal(attempts, 2, '第二次装载必须真的重来，而不是复用那份半成品');
  assert.ok(state.commandRegs.length, '重来之后命令要注册得上，否则插件在这台机器上就废了');
});

test('activate backfills persisted settings without publishing the key', async () => {
  const state = fullHost({ settings: KEYED });
  await activate(state.ctx);
  // 装载顺序：先设置、后缓存（R62）。顺序错了这一帧就带着默认 size/hasKey 出去，
  // 恢复出来的名单会按错的口径渲染，所以下面这个三元组是「顺序 + 两个键都读了」。
  assert.deepEqual(state.ioKeys, ['settings', 'picks-cache']);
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
  // 顶部那行自 2026-12-25 起固定成「为您推荐「提示词」N首。」：主语是用户原话，不再是 AI 挑的歌手，
  // 语种尾巴也拿掉了（副标题只有一行，歌手名与语种都退到队列标题里）。
  assert.equal(state.ui.statusText, '为您推荐「来点粤语摇滚」2首。');
  assert.equal(state.ui.loading, false);
  // 末尾那条 `userPlaylists` 是 T4 的收藏索引预读（单子一成就读「我喜欢的音乐」）。它排在生成
  // 自己的往返之后，是因为 `loadFavorites` 在成功落地的 `publish()` 之后才点火；这里不裁掉它是
  // 要钉住「预读只发一次歌单表」—— 桩里没有收藏歌单，读完就该停在 failed，不该再追一页曲目。
  assert.deepEqual(
    state.kugouCalls.map((c) => c.method),
    ['search', 'artistSongs', 'songPrivileges', 'userPlaylists'],
  );
  assert.equal(
    state.ui.favorites.every((row) => row.shown === false),
    true,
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
  // 卡片墙载荷：键名就是宿主 ContentCard 的 required 角色，头像来自同一次 artist search。
  assert.deepEqual(ui.artists, [
    {
      title: 'Beyond',
      artistText: '',
      extraText: '3 首',
      coverUrl: 'https://img/beyond.jpg',
      durationText: '',
      resourceId: 'Beyond',
    },
  ]);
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

test('the artist card carries the matched row avatar, not the first hit', async () => {
  // 卡片封面取自同一次 artist search，且必须是 `bestArtistMatch` 命中那一行的头像。
  // 写成 `items[0].avatar_url` 本条红：第一位是「Draft Beyond」—— 名字互相包含，模糊那轮会认它，
  // 但整串同名那轮先命中第 2 位，所以头像与 artistId 都必须跟着第 2 位走。
  const twoBeyonds = (method, args) => {
    if (method === 'search' && args.kind === 'artist') {
      return {
        kind: 'artists',
        page: {
          items: [
            { id: '7', name: 'Draft Beyond', avatar_url: 'https://img/wrong.jpg' },
            { id: '9', name: 'Beyond', avatar_url: 'https://img/beyond.jpg' },
          ],
        },
      };
    }
    if (method === 'artistSongs') {
      return {
        items: [
          { hash: hex32('b1'), title: 'A', artists: [{ name: 'Beyond' }], duration_ms: 100000 },
        ],
      };
    }
    return { items: [] };
  };
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: twoBeyonds });
  await state.ready();
  assert.equal(state.kugouCalls[0].args.kind, 'artist', '前置：第一次往返就是搜歌手');
  assert.equal(state.kugouCalls[1].args.artistId, '9', '取歌用的是命中那位的号');
  assert.equal(state.ui.artists[0].coverUrl, 'https://img/beyond.jpg', '画张三的头像就得放张三');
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
  assert.equal(state.ui.statusText, beforeStatus, '「为您推荐…」这行列表文案不许被抹');
  assert.equal(state.ui.errorText, bad.error, '拒绝本身要看得见');
  assert.deepEqual(state.ui.view, beforeView, '视图键一个都不许动');
  assert.equal(state.ui.rowsToken, beforeToken, '被拒的补丁不许留下半套状态');
  assert.equal(state.ui.rows.length, 3, '行还是那三行');
});

test('a view patch that works clears the complaint the view itself raised', async () => {
  // R63 把顶部那行固定成两态、又让被拒的 ai.view 占住它之后，这条抱怨在列表侧没有任何复位入口：
  // 用户把搜索框改对、再点一次排序，视图照常落地成功，横幅还挂着上一句「搜索词不合法」（复审 C-I1）。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  const bad = await state.commands['ai.view']({ query: null });
  assert.equal(state.ui.errorText, bad.error, '前置：抱怨已经挂在屏上');
  const beforeToken = state.ui.rowsToken;
  const ok = await state.commands['ai.view']({ sortField: 5, sortDirection: 2 });
  assert.equal(ok.ok, true);
  assert.equal(state.ui.errorText, '', '成功的视图补丁要抹掉视图那一层自己写的抱怨');
  assert.notEqual(state.ui.rowsToken, beforeToken, '抹错误是一次真实的载荷变化，不算空转');
  assert.equal(state.ui.phase, 'ready', '抹错误不许顺手改 phase');
});

test('a real failure is not erased by clicking a column header', async () => {
  // 上一条的判据靠 phase 撑起区分度：`fail()` 写错误时一定同时把 phase 切成 error，所以「成功分支
  // 抹错误」只会抹掉视图那一层的抱怨，生成失败这种真失败点多少次表头都还在。
  const box = { settings: KEYED3, ai: AI3, kugou: beyond3 };
  const state = fullHost(box);
  await readyWithRandom(state);
  box.netFail = 'socket closed';
  await state.commands['ai.generate']({ prompt: '换点别的听' });
  assert.equal(state.ui.phase, 'error', '前置：这是一次真失败');
  const kept = state.ui.errorText;
  assert.ok(kept);
  await state.commands['ai.view']({ sortField: 5, sortDirection: 2 });
  assert.equal(state.ui.errorText, kept, '点表头不许把生成失败抹成看不见');
  assert.equal(state.ui.phase, 'error');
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

test('a tab-only patch keeps the rows token so the views do not reseat', async () => {
  // 用户 2026-12-24 第四项：真机上歌手页 ↔ 歌曲页来回切会闪一下。闪的来源是页面那道「rowsToken
  // 变了就整表重投 + 弹回顶部」的闸（PicksPage.qml 的 syncState）被页签触发 —— 两页吃同一批投影，
  // tab 不该是 token 的分量。上一条钉「行不被滤掉」，这一条钉「行不被重投」，两个洞各管各的。
  // 把 tab 加回 token 这条红；连 sortField / query 一起删掉则撞「a query-only view patch still
  // bumps rowsToken」，两条合起来才圈住 token 该有哪些分量。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  const token = state.ui.rowsToken;
  const rows = JSON.stringify(state.ui.rows);
  const artists = JSON.stringify(state.ui.artists);
  await state.commands['ai.view']({ tab: 'artists' });
  assert.equal(state.ui.view.tab, 'artists', '前置：页签确实切过去了');
  assert.equal(state.ui.rowsToken, token, '只换页签不许换号');
  await state.commands['ai.view']({ tab: 'songs' });
  assert.equal(state.ui.rowsToken, token, '切回来还是同一个号');
  assert.equal(JSON.stringify(state.ui.rows), rows, '投影内容本身不许被页签改动');
  assert.equal(JSON.stringify(state.ui.artists), artists, '歌手卡也不许被页签重投');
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

test('a regeneration that finds nothing keeps the previous batch on screen and playable', async () => {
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
  await dirty({ prompt: '换个口味' });
  // 用户裁定「落地成功才顶掉旧列表」：这一轮没成形，屏上仍是上一批，错误文案负责把这件事说明白。
  assert.equal(state.ui.count, 2);
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /没搜到歌/);
  assert.match(state.ui.errorText, /（上一份 2 首还在）/);
  await state.commands['ai.playAll']({});
  // 留下的不是装饰：点播放就把那一批整单写进宿主，否则「留着」等于骗人。
  assert.equal(state.calls.length, 1);
  // 播的就是留下的那两首（打散会换位次，所以按集合比）。
  assert.deepEqual(
    state.calls[0].tracks.map((row) => row.id).sort(),
    ['kugou:' + hex32('a1'), 'kugou:' + hex32('a2')].sort(),
  );
  // 队列标题说的还是上一份的来历：这一轮没落地，它的计划不许贴到旧名单上。
  assert.equal(state.calls[0].title, 'AI · Beyond · 粤语');
});

test('a failed regeneration does not relabel the old rows with the plan that failed', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  state.ctx.net.request = () => failOp('Connection refused', 'Network');
  await state.commands['ai.generate']({ prompt: '换个口味' });
  assert.equal(state.ui.phase, 'error');
  assert.equal(state.ui.count, 2);
  assert.deepEqual(state.ui.rows.map((row) => row.title).sort(), ['光辉岁月', '海阔天空']);
  await state.commands['ai.playAll']({});
  // `plan` / `lastPrompt` 都留在上一轮，所以队列标题说的还是那份名单的来历。
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].title, 'AI · Beyond · 粤语');
  assert.doesNotMatch(state.calls[0].title, /换个口味/);
});

/**
 * 落盘那一步取本轮局部的候选（`entry.ts` 的 `buildCacheBox({ candidates: resolved.candidates })`），
 * 与同一行的 `plan: next` 对称。写成模块变量 `candidates` 今天同值（`setList` 到落盘之间没有 await），
 * 但那是把「重启恢复的是屏上这一份」押在一条隐式时序上：将来中间插进一次 await，一次并发的
 * 换单/回填就能把下一轮的候选存成这一轮的名单。这条用例钉的是可观察的不变量，不是实现细节。
 */
test('the copy written to disk is the same round that goes into the queue', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  const landed = state.ioWrites.filter((entry) => entry.key === CACHE_KEY);
  assert.equal(landed.length, 1, '一轮成功生成落一份盘');
  await state.commands['ai.playAll']({});
  assert.equal(state.calls.length, 1, '前置：这一轮确实整单入队了');
  assert.deepEqual(
    landed[0].value.rows.map((item) => [item.title, item.hash]),
    state.calls[0].tracks.map((item) => [item.title, item.hash]),
    '磁盘那一份与队列那一份必须逐行同批，重启恢复的才是屏上看到过的那单',
  );
});

test('the cache copy survives a failed round untouched and is not treated as cleared', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  const landed = state.ioWrites.filter((entry) => entry.key === CACHE_KEY);
  assert.equal(landed.length, 1);
  const stored = JSON.stringify(landed[0].value);
  state.ctx.net.request = () => failOp('Connection refused', 'Network');
  await state.commands['ai.generate']({ prompt: '换个口味' });
  // 失败那一轮既不许覆盖已存的那份，也不许顺手删掉它 —— 覆盖会把「重启还能播」播撒成「重启没了」。
  assert.equal(state.ioWrites.filter((entry) => entry.key === CACHE_KEY).length, 1);
  assert.equal(JSON.stringify(state.ioWrites.find((e) => e.key === CACHE_KEY).value), stored);
  assert.deepEqual(state.ioRemoves, []);
});

import {
  buildCacheBox,
  CACHE_KEY,
  clearCache,
  normalizeCache,
  readCache,
  utf8Length,
  writeCache,
} from '../plugins/ai-picks/src/cache.ts';

/** 一份「上一轮已经落好号」的名单，R62 全部回填用例的输入。 */
const CACHE_BOX = {
  v: 1,
  prompt: '来点粤语摇滚',
  plan: { artists: ['Beyond'], songs: [], lang: '粤语' },
  rows: [
    {
      hash: hex32('a1'),
      title: '海阔天空',
      artist: 'Beyond',
      artistRefs: [{ name: 'Beyond', id: '6' }],
      cover: 'https://c/1',
      album: '',
      albumId: '',
      songId: '611315678',
      durationMs: 326000,
      language: '粤语',
      artistHint: '',
      artistCover: '',
    },
    {
      hash: hex32('a2'),
      title: '光辉岁月',
      artist: 'Beyond',
      artistRefs: [],
      cover: '',
      album: '',
      albumId: '',
      songId: '611315679',
      durationMs: 296000,
      language: '粤语',
      artistHint: '',
      artistCover: '',
    },
  ],
  savedAt: 1700000000000,
};

test('a landed generation writes the cache copy and toasts how many it brought', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  const writes = state.ioWrites.filter((entry) => entry.key === CACHE_KEY);
  assert.equal(writes.length, 1);
  const box = writes[0].value;
  assert.equal(box.v, 1);
  assert.equal(box.prompt, '来点粤语摇滚');
  assert.deepEqual(box.plan, { artists: ['Beyond'], songs: [], lang: '粤语' });
  assert.equal(box.rows.length, 2);
  // 落盘顺序 = 屏上顺序，而屏上顺序过一遍打散（`Math.random`），所以这里按集合比，不钉位次。
  assert.deepEqual(box.rows.map((row) => row.hash).sort(), [hex32('a1'), hex32('a2')].sort());
  assert.equal(typeof box.savedAt, 'number');
  // 落盘的只有歌曲事实。密钥与接口地址留在 `settings` 键，绝不能跟着名单进这份明文副本。
  const dump = JSON.stringify(box);
  assert.doesNotMatch(dump, /sk-secret/);
  assert.doesNotMatch(dump, /apiKey/);
  assert.doesNotMatch(dump, /apiBase/);
  // 回执（用户 2026-12-24 明确要的那句）：这一帧之前屏上一直是上一份，不报数字用户分不清哪份是新的。
  assert.equal(
    state.toasts.some((t) => t[0] === 'success' && t[1] === '已为您新推荐 2 首歌曲'),
    true,
  );
});

test('activate restores the cached batch and one click plays it without asking anyone again', async () => {
  const state = fullHost({ settings: KEYED, cache: CACHE_BOX });
  await activate(state.ctx);
  // 回填不挂在 activate 的 promise 上（宿主对生命周期 promise 只给 5 秒，见 entry.ts 的 activate），
  // 所以用例要把微任务排空才算「装载那一瞬之后」。真机上的可见代价就是这一帧的先后。
  await drainMicrotasks();
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.count, 2);
  assert.deepEqual(state.ui.rows.map((row) => row.title).sort(), ['光辉岁月', '海阔天空']);
  // 用户 2026-12-25 裁定「完全统一成新文案」：重启恢复那份与当场生成那份逐字同形，
  // 原先那句「上次那份 N 首还在」不再写顶部，分辨两份的活交给落地回执 toast。
  assert.equal(state.ui.statusText, '为您推荐「来点粤语摇滚」2首。');
  // 回填只铺名单，不许在启动那一刻就改写宿主的临时队列（用户裁定：等点播放再写）。
  assert.equal(state.ui.queueLive, false);
  assert.equal(state.calls.length, 0);
  assert.equal(state.netCalls.length, 0, '回填不是重新生成，一轮 AI 都不该问');
  // 回填这一站也带收藏预读（与生成成功那段同一条路）：心形得有账本才敢画，否则重启后第一颗心
  // 要点下去才亮。桩回不出「我喜欢的音乐」，预读只发一次问表就停在 failed，不该追曲目页。
  assert.deepEqual(
    state.kugouCalls.map((c) => c.method),
    ['userPlaylists'],
    '装载期把收藏索引带起来，而不是一趟都不问',
  );
  await state.commands['ai.playAll']({});
  assert.equal(state.calls.length, 1);
  // 整行落盘之所以能直接播，靠的就是这颗十进制号原样进载荷（宿主 H6：缺号会丢已解析的地址）。
  assert.equal(state.calls[0].tracks[0].songId, '611315678');
  // 历史合并键吃的是 id 而不是 songId（宿主 H9），所以缓存恢复出来的行也必须带数字键 ——
  // 出口都在 `toQueueTrack`，这里钉一次，免得将来谁在恢复链路上另写一个载荷构造。
  assert.equal(state.calls[0].tracks[0].id, '611315678');
  assert.equal(state.ui.queueLive, true);
});

test('the restored batch keeps its own来历 in the queue title instead of the prompt box', async () => {
  // 用户裁定「不回填输入框」：磁盘副本里那句提示词只用来报来历，不进输入框。
  const state = fullHost({ settings: KEYED, cache: CACHE_BOX });
  await activate(state.ctx);
  await drainMicrotasks();
  assert.equal(state.ui.prompt, undefined);
  // 2026-12-25 起顶部那行固定报用户原话（「为您推荐「…」N首。」），AI 挑的歌手退到队列标题里 ——
  // 于是这一对断言正好把「来历分两处」钉住：副标题带提示词、不带语种尾巴，标题带歌手与语种。
  assert.equal(state.ui.statusText, '为您推荐「来点粤语摇滚」2首。');
  await state.commands['ai.playAll']({});
  assert.equal(state.calls[0].title, 'AI · Beyond · 粤语');
});

test('a cache that lost its prompt falls back to the plan artist, not an empty bracket', async () => {
  // 磁盘副本允许 prompt 为空（asText 把缺键归零成空串），顶部那行不许因此拼出「为您推荐「」2首。」。
  const state = fullHost({
    settings: KEYED,
    cache: { ...CACHE_BOX, prompt: '', plan: { artists: ['Beyond'], songs: [], lang: '' } },
  });
  await activate(state.ctx);
  await drainMicrotasks();
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.statusText, '为您推荐「Beyond」2首。');
});

test('a cache with neither prompt nor artist drops the quotes instead of faking a subject', async () => {
  // 两条退路同时走空：宁可少个定语（「为您推荐 2首。」），也不能留一对空括号。
  const state = fullHost({
    settings: KEYED,
    cache: { ...CACHE_BOX, prompt: '', plan: { artists: [], songs: [], lang: '' } },
  });
  await activate(state.ctx);
  await drainMicrotasks();
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.statusText.indexOf('「」'), -1);
  assert.equal(state.ui.statusText, '为您推荐 2首。');
});

test('a malformed cache reads as no cache at all, never as an empty playlist', async () => {
  const malformed = [
    null,
    undefined,
    'a string',
    42,
    { rows: 'not an array' },
    { ...CACHE_BOX, v: 2 }, // 载荷版本对不上：宁可当没有，也不按旧口径硬读
    { ...CACHE_BOX, rows: [{ hash: 'zzzz', title: '脏行' }] }, // 唯一一行 hash 不合格 → 清洗后归零
    { ...CACHE_BOX, rows: [] },
  ];
  for (const cache of malformed) {
    const state = fullHost({ settings: KEYED, cache });
    await activate(state.ctx);
    // 让脱手的回填跑完再断言：不排空的话「还停在 idle」可能只是回填没轮到，证明不了它确实拒了。
    await drainMicrotasks();
    assert.equal(normalizeCache(cache), null, 'normalizeCache 判无缓存：' + JSON.stringify(cache));
    assert.equal(state.ui.phase, 'idle', '界面要停在未生成态：' + JSON.stringify(cache));
    assert.equal(state.ui.count, 0);
    assert.deepEqual(state.ui.rows, []);
  }
  // 计划坏了不在此列：行是硬事实、计划只是文案来历，坏计划退化成「无计划」而不该连累那两首歌。
  const lame = normalizeCache({ ...CACHE_BOX, plan: 'not a plan' });
  assert.deepEqual(lame.plan, { artists: [], songs: [], lang: '' });
  assert.equal(lame.rows.length, 2);
});

test('the restored rows go through the same gates as a live generation', () => {
  const rows = Array.from({ length: 150 }, (unused, i) => ({
    hash: String(i + 1).padEnd(32, '0'),
    title: '歌' + i,
    artist: '某人',
    artistRefs: [{ name: '歌手', id: i === 0 ? 'not-decimal' : '6' }],
    cover: 'x'.repeat(20000),
    albumId: i === 0 ? 'oops' : '',
    songId: i === 0 ? '0x1f' : '611315678',
    durationMs: i === 0 ? -5 : 1000,
    language: '粤'.repeat(400),
  }));
  const box = normalizeCache({ ...CACHE_BOX, rows: rows });
  // 行数、封面串、负时长都按运行时的同一套上限重建 —— 缓存不许成为第二条绕过闸的路。
  assert.equal(box.rows.length, 100);
  assert.equal(box.rows[0].cover.length, 4096);
  assert.equal(
    box.rows[0].artistRefs[0].id,
    '',
    '非十进制歌手号一律抹成空串（与 toCandidate:80 同闸）',
  );
  assert.equal(box.rows[0].durationMs, 0);
  assert.equal(box.rows[0].language.length, 64);
  // 歌曲号与专辑号是「原文收下」的那两个：判型在出口层，与刚搜到的一行同形状（见 cache.ts 头注）。
  assert.equal(box.rows[0].songId, '0x1f');
  assert.equal(box.rows[0].albumId, 'oops');
  // 于是脏号到载荷那一层才被丢掉 —— 宿主 parse 对 albumId / songId 判不到十进制会整批拒收。
  const payload = toQueueTrack(box.rows[0]);
  assert.equal('songId' in payload, false, '十六进制写法进不了宿主队列');
  assert.equal('albumId' in payload, false);
  assert.equal(toQueueTrack(box.rows[1]).songId, '611315678', '能用的号原样带过去');
  assert.deepEqual(
    normalizeCache({ ...CACHE_BOX, plan: { artists: ['a'], songs: [], lang: '' } }).plan,
    {
      artists: ['a'],
      songs: [],
      lang: '',
    },
  );
  // 计划本身的三个上限也借同一批常量（`MAX_ARTISTS` / `MAX_SONGS` / lang 64）：缓存读回来的计划
  // 若比 `parsePlan` 当场能产出的更宽，「恢复出来的这一份」就成了界面上不可能出现的状态。
  const wide = normalizeCache({
    ...CACHE_BOX,
    plan: {
      artists: Array.from({ length: 30 }, (unused, i) => '歌手' + i),
      songs: Array.from({ length: 30 }, (unused, i) => ({ title: '歌' + i, artist: '某人' })),
      lang: '粤'.repeat(80),
    },
  });
  assert.equal(wide.plan.artists.length, 12);
  assert.equal(wide.plan.songs.length, 10);
  assert.equal(wide.plan.lang.length, 64);
});

test('a restored batch is still capped by the current size setting', async () => {
  // 磁盘那份可能是上一次用更大的「每次推荐 N 首」跑出来的。原样铺回去会让用户以为设置没生效：
  // 接着点生成只拿得到 size 首，前后对不上（复审 B-M7）。磁盘那份不动，调大设置后下次仍拿得回全份。
  const third = { ...CACHE_BOX.rows[0], hash: hex32('a3'), songId: '611315680' };
  const state = fullHost({
    settings: KEYED,
    cache: { ...CACHE_BOX, rows: CACHE_BOX.rows.concat([third]) },
  });
  await activate(state.ctx);
  await drainMicrotasks();
  assert.equal(state.ui.count, 2, 'KEYED 的 size 是 2，磁盘那 3 首只铺 2 首');
  assert.equal(
    state.ui.statusText,
    '为您推荐「来点粤语摇滚」2首。',
    '顶部那行的份数与实际铺上屏的一致',
  );
  assert.deepEqual(state.ioWrites, [], '回填不改磁盘');
  assert.deepEqual(state.ioRemoves, [], '回填更不该顺手删掉那份完整的');
});

test('restoreCache yields to a generation that is already in flight', async () => {
  // 三道让路闸里 `busy` 这一道只有在「本轮生成先起、回填后到」那种次序下才看得出：那时 epoch 已经
  // 等于 run、屏上也还没有名单，另外两道都是绿的（复审 B-I1）。不挡就会把
  // 「AI 正在理解要求并搜歌…」刷成一份压根没落地的 ready。
  const state = fullHost({
    settings: KEYED,
    cache: CACHE_BOX,
    ai: AI3,
    kugou: () => ({ __hold: true }),
  });
  const controller = createController(state.ctx);
  controller.activate();
  // 走 `applySettings` 而不是模块级 activate：后者会自己发起一次回填，把这一条要测的次序盖掉。
  // 设置没到位时 generate 停在「还没有 API Key」，压根到不了在途那一格。
  controller.applySettings(KEYED);
  const pending = controller.handle('ai.generate', { prompt: '来点粤语摇滚' });
  await drainMicrotasks();
  assert.ok(state.heldKugou.length, '前置：这一轮确实卡在酷狗往返上');
  assert.equal(state.ui.count, 0, '前置：屏上没名单，回填只剩 busy 一道闸');
  assert.equal(await controller.restoreCache(), false, '生成在途时回填必须让路');
  assert.equal(state.ui.count, 0, '让路就不许把缓存那份铺上屏');
  assert.equal(state.ui.phase, 'thinking', '让路也不该把忙态改成别的态');
  assert.equal(state.ui.statusText, 'AI 正在理解要求并搜歌…', '顶栏还是那轮生成自己的说法');
  await releaseHeldKugou(state);
  await pending;
});

test('a cache read still in flight when the user hits generate never swaps the screen', async () => {
  // R62 的启动回填在 activate 里是脱手的（不挂在装载 promise 上），读盘在途时用户完全可能已经点了
  // 生成。回填取号在 await 之前，那一轮生成把 epoch 抬走之后 `run !== epoch` 就挡得住（复审 D-I1
  // 的 epoch 半边，此前零覆盖：删掉那道守卫全套测试一声不响）。这一条走「生成先落地」。
  const state = fullHost({
    settings: KEYED,
    cache: CACHE_BOX,
    ai: AI3,
    kugou: beyondKugou,
    readHold: true,
  });
  await activate(state.ctx);
  assert.equal(state.heldReads.length, 1, '前置：缓存那一趟还停在未决态');
  const pending = state.commands['ai.generate']({ prompt: '换点别的听' });
  await drainMicrotasks();
  state.heldReads[0].settle(CACHE_BOX);
  await pending;
  assert.equal(state.ui.count, 2);
  assert.equal(state.ui.statusText, '为您推荐「换点别的听」2首。', '顶栏说的是新生成这一轮');
  // 行本身分辨不出是哪一轮（缓存那份就是同一批歌），落盘那份才是确定的证据。
  assert.deepEqual(
    state.ioWrites.filter((w) => w.key === CACHE_KEY).map((w) => w.value.prompt),
    ['换点别的听'],
    '落盘的副本也属于新生成这一轮',
  );
  assert.deepEqual(state.ioRemoves, [], '让路的回填不许改磁盘');
});

test('a cache read released mid-generation stays out of the way', async () => {
  // 另一半次序：读回包落在生成**还在途**的窗口里。症状最重 —— 转圈转到一半被一份旧名单顶掉，
  // 用户明明点的是新生成。这里只挂起补语种那一趟，好让这一轮还能干净地跑到 ready。
  const state = fullHost({
    settings: KEYED,
    cache: CACHE_BOX,
    ai: AI3,
    kugou: (method, args) =>
      method === 'songPrivileges' ? { __hold: true } : beyondKugou(method, args),
    readHold: true,
  });
  await activate(state.ctx);
  const pending = state.commands['ai.generate']({ prompt: '换点别的听' });
  await drainMicrotasks();
  assert.ok(state.heldKugou.length, '前置：这一轮卡在补语种那一趟上');
  assert.equal(state.heldReads.length, 1, '前置：缓存那一趟还在途');
  state.heldReads[0].settle(CACHE_BOX);
  await drainMicrotasks();
  assert.equal(state.ui.phase, 'thinking', '迟到的磁盘副本不许把忙态刷成 ready');
  assert.equal(state.ui.count, 0, '迟到的副本也不许把行铺上屏');
  assert.equal(state.ui.statusText, 'AI 正在理解要求并搜歌…');
  await releaseHeldKugou(state, []); // 补语种回空表：语种问不出来不影响这一单成立
  await pending;
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.count, 2);
});

test('a cache read released after a purge never repopulates the cleared page', async () => {
  // 这一条钉的是**取号时机**，不是守卫本身：把 `const run = epoch` 挪到 await 之后（变异 E16 实测）
  // 全套其余用例一声不响 —— 因为取到的号永远是「读回来那一刻」的号，守卫恒等放行。
  // 为什么只有清空这一半能打中：生成那一半即便取号挪后也还有 `busy` 与 `candidates.length` 两道副闸
  // 兜住（见上一条），而清空把 busy 归 false、把行归零，唯一还挡着它的就是 epoch。
  // 症状是用户最不该看见的那种：刚点过「清空」，被自己抹掉的那份名单又自己爬回屏上。
  const state = fullHost({
    settings: KEYED,
    cache: CACHE_BOX,
    ai: AI3,
    kugou: beyondKugou,
    readHold: true,
  });
  await activate(state.ctx);
  assert.equal(state.heldReads.length, 1, '前置：缓存那一趟还停在未决态');
  await state.commands['ai.reset']({});
  await drainMicrotasks();
  assert.equal(state.ui.phase, 'idle', '前置：清空已把页面复位');
  state.heldReads[0].settle(CACHE_BOX);
  await drainMicrotasks();
  assert.equal(state.ui.phase, 'idle', '换代之后迟到的磁盘副本不许把页面顶回 ready');
  assert.equal(state.ui.count, 0, '也不许把行铺回刚被清空的那一屏');
  assert.equal(state.ui.statusText, '', '那一行更不许借回填写上「为您推荐…」');
});

test('a purge the host refuses with Busy is announced instead of swallowed', async () => {
  // 备份快照期宿主在入队**之前**就同步判 Busy（`EchoPluginIo.cpp:116-117`），串行队列只管顺序、
  // 管不了这次删除有没有发生。不清屏是对的，但不出声就是一次没被告知的删除失败（复审 A-C-1）。
  const state = fullHost({ settings: KEYED, ai: AI3, kugou: beyondKugou, removeFail: 'Busy' });
  await state.ready();
  await state.commands['ai.reset']({});
  await drainMicrotasks();
  assert.equal(state.ui.count, 0, '界面照旧清空：失败补一声，不把清空改成不生效');
  assert.deepEqual(state.ioRemoves, [CACHE_KEY]);
  assert.deepEqual(
    state.toasts.filter((t) => t[0] === 'warning').map((t) => t[1]),
    ['磁盘上那份名单没删掉，重启后还会回来，稍后再点一次清空。'],
  );
});

test('a purge whose reply lands after a newer copy does not cry wolf', async () => {
  // R67 D-08：备份快照期那次删除停在未决态时，用户完全可以又生成出一份并写成盘 —— 磁盘上此刻是
  // 新那份，旧名单既没留下也不会「重启后回来」，迟到的警告说的是一件不会发生的事。
  // 误报的失败与静默的失败一样伤信任，所以这句要看「这期间有没有写成过」。
  const box = {
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
    removeHold: true,
  };
  const state = fullHost(box);
  await state.ready();
  await state.commands['ai.reset']({});
  assert.equal(state.heldRemoves.length, 1, '前置：那次删除还停在未决态');
  await state.commands['ai.generate']({ prompt: '换点别的听' });
  await drainMicrotasks();
  assert.equal(
    state.ioWrites.filter((entry) => entry.key === CACHE_KEY).length,
    2,
    '前置：清空之后又写成了一份',
  );
  const noise = state.toasts.filter((t) => t[0] === 'warning').length;
  state.heldRemoves[0].settle(false);
  await drainMicrotasks();
  assert.equal(
    state.toasts.filter((t) => t[0] === 'warning').length,
    noise,
    '磁盘上已是新那份，不该再说「重启后还会回来」',
  );
  // 反向对照（同一夹具）：期间一份都没写成时，那句警告照旧得出声 —— 这条闸不是「干脆别说」。
  const plain = fullHost(box);
  await plain.ready();
  await plain.commands['ai.reset']({});
  plain.heldRemoves[0].settle(false);
  await drainMicrotasks();
  assert.equal(
    plain.toasts.filter((t) => t[0] === 'warning' && /没删掉/.test(t[1])).length,
    1,
    '没有更新的副本落地时，删除失败仍然必须告知',
  );
});

test('a cache write the host refuses is announced without wrecking the successful round', async () => {
  // 与上一条同一条判据的另一端：这一份没存下，用户此刻看不见，重启才发现是空的。
  const state = fullHost({ settings: KEYED, ai: AI3, kugou: beyondKugou, writeFail: 'Busy' });
  await state.ready();
  await drainMicrotasks();
  assert.equal(state.ui.phase, 'ready', '一次写不成不该把成功的一轮改成失败');
  assert.equal(state.ui.errorText, '');
  assert.ok(
    state.toasts.some((t) => t[0] === 'warning' && t[1].indexOf('这一份没存进磁盘') >= 0),
    '存没存上这件事必须出声',
  );
});

test('the clear button takes the disk copy with it', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  });
  await state.ready();
  await state.commands['ai.reset']({});
  assert.equal(state.ui.count, 0);
  assert.deepEqual(state.ioRemoves, [CACHE_KEY]);
  // 写在前、删在后：宿主按发出顺序落定，所以清完不会被迟到的那一轮复活。
  const order = state.ioLog.filter(
    (line) => /^(write|remove):/.test(line) && line.endsWith(CACHE_KEY),
  );
  assert.deepEqual(order, ['write:' + CACHE_KEY, 'remove:' + CACHE_KEY]);
});

test('a refused storage write costs the restart, not this generation', async () => {
  // 宿主在备份快照期对一切存储操作回 `Busy`（EchoPluginIo.cpp:116-117）。
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
    writeFail: 'Busy',
  });
  await state.ready();
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.count, 2);
  assert.equal(state.ui.errorText, '');
  assert.equal(
    state.toasts.some((t) => t[0] === 'success' && t[1] === '已为您新推荐 2 首歌曲'),
    true,
  );
});

test('a failed cache read leaves the boot path alone', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"]}'),
    readFail: 'IO',
  });
  await activate(state.ctx);
  // 读设置与读缓存走的是同一个 `readValue`，全挂的时候页面照常装载成未生成态，不弹错误横幅。
  assert.equal(state.ui.phase, 'idle');
  assert.equal(state.ui.hasKey, false);
});

test('restoreCache refuses to swap out a list that is already on screen', async () => {
  const state = fullHost({ settings: KEYED, cache: CACHE_BOX });
  const controller = createController(state.ctx);
  controller.activate();
  assert.equal(await controller.restoreCache(), true);
  const first = state.ui.generation;
  assert.equal(state.ui.count, 2);
  assert.equal(await controller.restoreCache(), false, '屏上已有名单时回填必须让路');
  assert.equal(state.ui.generation, first, '让路就不许换 token，否则页面白重投一次模型');
});

test('the utf8 ruler counts what the host measures', () => {
  assert.equal(utf8Length(''), 0);
  assert.equal(utf8Length('abc'), 3);
  assert.equal(utf8Length('café'), 5, '拉丁扩展按 2 字节计');
  assert.equal(utf8Length('粤语'), 6, '中文按 3 字节算，按字符算会把体积低估到三分之一');
  assert.equal(utf8Length('😀'), 4, '代理对是一个字符四个字节');
  assert.equal(utf8Length('\ud800'), 4, '孤立代理顶格按 4 计 —— 预算只许高估不许低估');
});

test('the utf8 ruler errs on the host side of the line', async () => {
  // R67 D-12：`utf8Length` 是手写计数，宿主量的是 `{"value": <内层>}` 紧凑序列化之后的字节
  // （`EchoPluginIo.cpp:126-129`）。方向只许一边偏：我们估多了只是提前裁一行，估少了才会让宿主
  // 先判 `InvalidArgument`，而那次失败在界面上只有 `cacheWarn` 一句，看不出是尺寸问题。
  const samples = [
    '',
    'a',
    '粤语摇滚',
    'café',
    '😀'.repeat(9),
    '\u0000\u0001\u200b\u200b',
    'quote " backslash \\ newline \n tab \t',
    '\ud800',
    '\udc00',
    '混合 😀 文本 \u0000 与 \ud800 残缺',
  ];
  for (const text of samples) {
    const line = JSON.stringify({ t: text });
    assert.equal(
      utf8Length(line),
      Buffer.byteLength(line, 'utf8'),
      '合法串（含控制字符与转义）必须与 Node 的字节数逐字节相等：' + JSON.stringify(text),
    );
  }
  // 唯一故意偏差那一支（见 `utf8Length` 头注）：孤立**高**代理我们顶格记 4，Node 转码成 3 字节的替换
  // 字符。方向只许是这样 —— 而且这条差只在残缺码位被原样送出去时才存在：`JSON.stringify` 自 ES2019
  // 起把它转义成 `\udXXX` 六个 ASCII 字符，那时两把尺又逐字节相等（上面那圈就钉住了这个）。
  // 第三例是 R67 D-12 抓到的那支：`utf8Length` 原先无条件吃掉代理位后的那一个单元，孤立高代理后面
  // 接一个三字节汉字就记 4、宿主是 6 —— 唯一的「低估」形状，改完它必须仍然只许往大里记。
  for (const text of [
    '\ud800',
    '混合 😀 文本 \u0000 与 \ud800 残缺',
    '\ud800粤语\udfff',
    '\ud83d',
    'a\ud800b',
  ]) {
    assert.ok(
      utf8Length(text) >= Buffer.byteLength(text, 'utf8'),
      '含孤立代理时只许往大里记（相等也只发生在 ASCII 邻位）：' + JSON.stringify(text),
    );
  }
  assert.ok(
    utf8Length('\ud800粤') > Buffer.byteLength('\ud800粤', 'utf8'),
    '孤立高代理后接汉字必须多记 —— 少记那一格就是宿主先判 InvalidArgument 那一格',
  );
  // 外层包装那一截：宿主量的比这里多一层 `{"value": …}`，用例把它算出来，别让人以为两把尺等价。
  const box = buildCacheBox({
    prompt: '来点粤语摇滚 😀',
    plan: { artists: ['Beyond'], songs: [], lang: '粤语' },
    candidates: [pick(), pick({ hash: hex32('a2'), title: '光辉岁月 \ud800' })],
    savedAt: 1700000000000,
  });
  const inner = utf8Length(JSON.stringify(box));
  const outer = Buffer.byteLength(JSON.stringify({ value: box }), 'utf8');
  assert.ok(outer > inner, '宿主量的那一份一定比内层大（多的是包装，不是同一个数）');
  assert.ok(outer - inner < 64, '包装差只有十几个字节，被预算余量整个吸收');
  // 预算与宿主上界的关系写死在用例里：谁把 `CACHE_BYTES` 抬到贴近 1 MiB，这里先红。
  const src = await readFile(new URL('../plugins/ai-picks/src/cache.ts', import.meta.url), 'utf8');
  const budget = Number(/const CACHE_BYTES = (\d+) \* 1024/.exec(src)[1]);
  assert.ok(
    budget + 64 * 1024 < 1024 * 1024,
    '抬预算前先确认余量还吸收得起 Qt 的转义宽度差 —— 宿主是「>1 MiB 直接拒」',
  );
  assert.match(
    src,
    /Qt 的 JSON writer[\s\S]{0,220}逐字比对/,
    '「两把尺不是同一把」这句话必须留在 `CACHE_BYTES` 旁边，删掉它就等于把这条已知偏差藏了',
  );
});

test('the storage helpers swallow every failure the host can hand back', async () => {
  // 三条路各自吞错（读→当没缓存、写→下次再写、删→重启后可能复活），装载与生成都不许被
  // 一次 `Busy` 或 IO 抖动带下水。这里钉函数自己的契约，不靠 entry.ts 外层那圈 catch。
  const state = fullHost({ settings: KEYED, readFail: 'IO', writeFail: 'Busy', removeFail: 'IO' });
  assert.equal(await readCache(state.ctx), null);
  await writeCache(state.ctx, { v: 1, rows: [] });
  await clearCache(state.ctx);
  assert.equal(
    state.ioWrites.filter((entry) => entry.key === CACHE_KEY).length,
    1,
    '写过一次才算吞错',
  );
  assert.deepEqual(state.ioRemoves, [CACHE_KEY]);
  // `buildCacheBox` 判「没东西可存」时交回 null，那一次写根本不该发出去 ——
  // 否则失败的一轮会把磁盘上的好名单覆盖成空表。
  const quiet = fullHost({ settings: KEYED });
  await writeCache(quiet.ctx, null);
  assert.deepEqual(quiet.ioWrites, []);
});

test('an oversized cache box loses tail rows instead of giving up the whole list', () => {
  const rows = Array.from({ length: 100 }, (unused, i) => ({
    hash: String(i + 1).padEnd(32, '0'),
    title: '中文歌名'.repeat(4),
    artist: 'Beyond',
    artistRefs: [],
    cover: 'x'.repeat(20000),
    artistCover: 'y'.repeat(20000),
    albumId: '',
    songId: String(600000000 + i),
    durationMs: 200000,
    language: '粤语',
  }));
  const seen = [];
  const original = console.warn;
  console.warn = (...args) => seen.push(args.join(' '));
  let box;
  try {
    box = buildCacheBox({ prompt: '来点粤语摇滚', plan: CACHE_BOX.plan, candidates: rows });
  } finally {
    console.warn = original;
  }
  const kept = box.rows;
  assert.equal(
    seen.filter((line) => line.indexOf('缓存超出预算') !== -1).length,
    1,
    '悄悄少两首比少两首更糟：日志里必须有一句说得清丢了几行',
  );
  assert.ok(kept.length < 100, '这份载荷必须真的超预算，否则这条用例什么都没钉');
  assert.ok(kept.length > 1, '超预算是裁到能用，不是整包放弃');
  assert.equal(
    kept[0].hash,
    String(1).padEnd(32, '0'),
    '丢的是尾行：尾行是打散后的低位序，最不该占预算',
  );
  // 768 KiB 是 cache.ts 里 CACHE_BYTES 的口径（宿主对序列化值 > 1 MiB 直接 InvalidArgument）。
  assert.ok(utf8Length(JSON.stringify(box)) <= 768 * 1024);
});

test('a cache box with nothing usable left in it is not written at all', () => {
  assert.equal(buildCacheBox({ prompt: '', plan: CACHE_BOX.plan, candidates: [] }), null);
  assert.equal(
    buildCacheBox({
      prompt: '',
      plan: CACHE_BOX.plan,
      candidates: [{ hash: 'zzzz', title: '脏行' }],
    }),
    null,
  );
});

test('one row cannot outgrow the budget because artist refs are clamped by count', () => {
  // 归一化里只有 `artistRefs` 按「条数」钳（cache.ts 的 STORE_ARTISTS），其余维度按串长钳。
  // 少了这一刀，一个畸形行就能自己决定体积（每项名字 512 + 号 64），尾丢循环退到 1 行仍超预算
  // → 整包不写。复审 D-I2 实测过：那条守卫当时短路成永不 return null 也全绿（零覆盖）。
  // 现在按构造走不到那一步，所以钉的是「钳住之后这份能落盘、且落在预算内」—— 它同时是
  // README 局限 4 那句「一份都装不下就不写」的边界证明：合法与手工改形的输入都撑不到那一步。
  const bloated = {
    ...CACHE_BOX.rows[0],
    artistRefs: Array.from({ length: 20000 }, (unused, i) => ({
      name: '歌手'.repeat(10) + i,
      id: '',
    })),
  };
  const box = buildCacheBox({
    prompt: '来点粤语摇滚',
    plan: CACHE_BOX.plan,
    candidates: [bloated],
  });
  assert.ok(box, '被钳住的畸形行装得下，不该整包放弃');
  assert.equal(
    box.rows[0].artistRefs.length,
    16,
    '一行最多留 16 位歌手（保留头部，与芯片取前几颗同向）',
  );
  assert.equal(
    box.rows[0].artistRefs[0].name,
    '歌手'.repeat(10) + 0,
    '钳的是尾巴不是头：第一位歌手必须还是原来那位',
  );
  assert.ok(utf8Length(JSON.stringify(box)) <= 768 * 1024, '钳完必须真的在预算内');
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
    state.kugouCalls.filter((c) => c.method === 'search').map((c) => c.args.kind),
    ['song'],
    '只点名歌曲的计划不许再去问歌手',
  );
  // R57 之后多一次 songPrivileges：点名搜索那行给的是 `id: 's1'`（非十进制，当不了歌曲号），
  // 而 `lang` 是空串 → 语种轮整个不发，补号轮是唯一还能把歌曲号救回来的路。
  // 末尾的 `userPlaylists` 是 T4 的收藏预读：桩里没有「我喜欢的音乐」那一行，预读读完第一页歌单
  // 就该停在 failed，不该再追一页曲目。
  assert.deepEqual(
    state.kugouCalls.map((c) => c.method),
    ['search', 'songPrivileges', 'userPlaylists'],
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
    state.toasts.filter((t) => /已播放整单/.test(t[1])).length,
    0,
    '起播成功不再弹 toast（用户 2026-12-24 第二项）：宿主起播自己会报，插件重复飘一条',
  );
  // 用户 2026-12-25 裁定「不再写顶部，由宿主报」：起播回执既不弹 toast 也不覆盖副标题 ——
  // 这一行从生成那一刻起只说「屏上这一份是什么」，播到哪儿是宿主的活。
  assert.equal(
    state.ui.statusText,
    '为您推荐「来点粤语摇滚」2首。',
    '起播不许改写顶部那行（原先那句「已播放整单」已退役）',
  );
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
  // 副标题不因「从中间某首开始」而改写（用户 2026-12-25 把顶部固定成两态）。原先这里是
  // 唯一写「从「X」开始播」的地方，删掉写入后那次 publish 仍保留 —— 靠 queueLive 证明这一帧确实发了。
  assert.equal(state.ui.queueLive, true, '起播那一帧还得发，行内插下一首要读它');
  assert.equal(state.ui.statusText, '为您推荐「来点粤语摇滚」2首。');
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
  // 清掉生成回执那条（R62）：下面数的是「插入成功有没有再吭一声」，与生成本身无关。
  state.toasts.length = 0;
  const got = await state.commands['ai.queue.insert']({ index: 2, placement: 'next' });
  assert.equal(got.ok, true);
  assert.equal(state.appendCalls.length, 1);
  // 宿主 modelForKey 是逐字相等（PlaybackQueueCatalog.cpp:35-41），append 收的是**全键**，
  // 短 id 在真机上每次都吃 Queue does not exist —— 这里钉住请求端的形状（R4-1）。
  assert.equal(state.appendCalls[0].key, 'plugin/ai-picks/temp');
  assert.equal(state.appendCalls[0].placement, 'next');
  assert.equal(state.appendCalls[0].tracks.length, 1);
  assert.equal(state.appendCalls[0].tracks[0].id, 'kugou:' + hex32('b3'), 'index 2 是 C 那首');
  // R2 F4 + 用户 2026-12-24 第二项：宿主回成功只代表「接受命令」（append :426-433 静默跳行、
  // :434-441 非活动队列落队首），既不敢承诺位次也不敢承诺数量，那就一声不吭 —— 写回任何
  // 成功 toast（旧文案「已加入本插件队列：C」）这条红。
  assert.equal(state.toasts.filter((t) => t[0] === 'success').length, 0);
  assert.equal(state.ui.phase, 'ready', '行内插入成功不许动 phase');
});

test('ai.queue.insert tells placements apart in the request and stays silent on success', async () => {
  // 两条 placement 的请求端仍有区别（next/last 各落各的），回执端一律不发声：宿主成功只代表接受
  // 命令，位次与数量都不敢承诺（上一条钉「不许写成功 toast」，这一条钉另一条 placement 也别漏发）。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3 });
  await readyWithRandom(state);
  await state.commands['ai.playAll']({});
  state.toasts.length = 0;
  const got = await state.commands['ai.queue.insert']({ index: 1, placement: 'last' });
  assert.equal(got.ok, true);
  assert.equal(state.appendCalls[0].placement, 'last');
  assert.deepEqual(state.toasts, [], '插入成功一声不吭');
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
  // 往返期间时，迟到的成功回包既不许抬 queueLive、不许往顶部那行落字、不许补 toast。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3, replaceHold: true });
  await state.ready();
  const inFlight = state.commands['ai.playAll']({});
  await drainMicrotasks();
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
  assert.equal(state.ui.statusText, '', '被作废那一轮不许往已清空的页面写顶部那行');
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
  await drainMicrotasks();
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
  // queueLive 抬起、顶部那行一字不动（成功既不弹 toast 也不改写副标题），命令回 { ok: true, error: '', code: '' }。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3, replaceHold: true });
  await state.ready();
  const line = state.ui.statusText;
  assert.match(line, /3首。$/, '前置条件：ready 那一步已经把这一份的行写上了');
  // 生成回执（R62）先清掉：这条钉的是「播放落地」那一跳不许发声，与生成无关。
  state.toasts.length = 0;
  const inFlight = state.commands['ai.playAll']({});
  await drainMicrotasks();
  assert.equal(state.heldReplaces.length, 1, '前置条件：回包停在未决态');
  assert.equal(state.ui.queueLive, false, '前置条件：往返期间队列还不算活');
  state.heldReplaces[0].settle();
  const got = await inFlight;
  assert.deepEqual(got, { ok: true, error: '', code: '' });
  assert.equal(state.ui.queueLive, true, 'replace 落地成功就把队列认下来');
  assert.equal(state.ui.phase, 'ready');
  assert.equal(state.ui.statusText, line, '播放落地不再改写顶部那行（用户 2026-12-25 固定成两态）');
  assert.deepEqual(state.toasts, [], '正常一轮也只写状态行，成功不弹 toast');
});

test('the queue-insert fallback inherits the same play guard', async () => {
  // 守卫落在 play() 内部，三个调用方一起继承 —— 注释点名了 `ai.queue.insert` 的 `!queueLive` 回落，
  // 这里把它用例化：队列没建起来时「插入」会转成整单 replace，挂起期间点清空，回包同样只回值不发声。
  const state = fullHost({ settings: KEYED3, ai: AI3, kugou: beyond3, replaceHold: true });
  await state.ready();
  const inFlight = state.commands['ai.queue.insert']({ index: 1, placement: 'last' });
  await drainMicrotasks();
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

test('a round that yields songs bumps the generation, and so does the clear button', async () => {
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
  // 没落地就不算换单（R62）：号不 bump、行也不动 —— 旧形态这两条恰好相反，改回来靠这条钉住。
  assert.equal(state.ui.generation, twice);
  assert.equal(state.ui.count, 2);
  assert.deepEqual(state.ui.rows.map((row) => row.title).sort(), ['光辉岁月', '海阔天空']);
  // 「清空」才是换单的另一半：它必须 bump，否则页面按 rowsToken 相等跳过重投，旧行留在屏上。
  await state.commands['ai.reset']({});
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
  'the landing publish carries a new generation and the round keeps the old rows until then',
  { timeout: 5000 },
  async () => {
    const state = fullHost({ settings: KEYED, ai: aiResponse(PLAN_BEYOND), kugou: beyondKugou });
    await state.ready();
    const g1 = state.ui.generation;
    assert.equal(state.ui.count, 2);
    const hang = hangingNet(state, [aiResponse(PLAN_BEYOND)]);
    const second = state.commands['ai.generate']({ prompt: '再来一次' });
    // R62 之后请求在途不再是「先清屏」：那一代的数据还在屏上，`generation` 自然也不许动 ——
    // 动了页面就按新 rowsToken 重投一张空表，把「上一份还在」变成肉眼可见的丢失。
    assert.equal(state.ui.generation, g1);
    assert.equal(state.ui.count, 2);
    hang.release();
    await second;
    // 真正换单的那一次 publish 必须带着新号，否则页面按 rowsToken 相等提前跳过重投。
    assert.equal(state.ui.generation, g1 + 1);
    assert.equal(state.ui.count, 2);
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

test('the busy line shown while a round is in flight is the one the README promises', async () => {
  // R63 裁定 1：生成中顶部那行保留忙态语，不提前刷成「为您推荐…」（旧份数会误导）。
  // 复审 D-I3 实测：把 `statusText = BUSY_TEXT` 那行改成空串，此前 275 条全绿 —— 该文案零钉。
  const state = fullHost({ settings: KEYED, ai: AI3, kugou: () => ({ __hold: true }) });
  await activate(state.ctx);
  const pending = state.commands['ai.generate']({ prompt: '来点粤语摇滚' });
  await drainMicrotasks();
  assert.equal(state.ui.phase, 'thinking');
  assert.equal(state.ui.statusText, 'AI 正在理解要求并搜歌…');
  assert.equal(state.ui.count, 0);
  await releaseHeldKugou(state);
  await pending;
});

test('an AI-side failure still tells the user the old batch is on screen', async () => {
  // 「（上一份 N 首还在）」这条尾巴此前只手工加在「没搜到歌」那两支上，AI 网络错与 45 秒超时那一支
  // 漏了（复审 B-C1 / D-I4），而 fail() 还把顶部那行清成空串，页面就掉回固定问候语（复审 B-I3）。
  const box = { settings: KEYED, ai: AI3, kugou: beyondKugou };
  const state = fullHost(box);
  await state.ready();
  const before = state.ui.statusText;
  box.netFail = 'socket closed';
  await state.commands['ai.generate']({ prompt: '换点别的听' });
  assert.equal(state.ui.phase, 'error');
  assert.match(state.ui.errorText, /上一份 2 首还在/, '最高频的那类失败也得说旧名单还在');
  assert.equal(state.ui.statusText, before, '顶部那行说的还是屏上这一份，不是问候语');
  assert.equal(state.ui.count, 2, '旧名单没被一次失败的请求顶掉（R62 裁定①）');
});

test('a failure under an active search speaks with the rows on screen', async () => {
  // R67 A-13：尾巴原先只数内存里那份（`candidates.length`），带搜索词时屏上可能是 0 行 ——
  // 「上一份 2 首还在」旁边空无一物，正是这句话本来想防的「以为整页空了」。
  // 现在两件事都说：份数留着（它没撒谎，清掉搜索词就在），同时报屏上真正看得见的行数。
  // 判据与载荷里的 `totals.shown` 同源（都走投影层 `applyView`），不是在装配层另写一套匹配。
  const box = {
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":"粤语"}'),
    kugou: beyondKugou,
  };
  const state = fullHost(box);
  await state.ready();
  assert.equal(state.ui.totals.shown, 2, '前置：还没筛，屏上两行');
  await state.commands['ai.view']({ query: '查无此词' });
  assert.equal(state.ui.totals.shown, 0, '前置：搜索词把两行都筛掉了');
  box.netFail = 'socket closed';
  await state.commands['ai.generate']({ prompt: '换点别的听' });
  assert.match(state.ui.errorText, /上一份 2 首还在/, '份数仍然要说，那是清掉搜索词之后的事实');
  assert.match(state.ui.errorText, /都被这个搜索词筛掉了/, '但得先解释屏上为什么一行都没有');
  // 部分命中那一支：报的是看得见的行数，不是「全在」。
  await state.commands['ai.view']({ query: '光辉' });
  assert.equal(state.ui.totals.shown, 1, '前置：这一词只剩一行可见');
  await state.commands['ai.config.save']({ model: '' });
  assert.match(
    state.ui.errorText,
    /屏上只有 1 行/,
    '半筛状态要说清可见那一行，别让人以为两首都在屏上',
  );
  assert.doesNotMatch(state.ui.errorText, /都被这个搜索词筛掉了/);
  // 反向对照：无筛选时文案与旧版逐字相同（同 `an AI-side failure still tells…` 那条），
  // 这条尾巴不是「凡是失败就多两句」。
  await state.commands['ai.view']({ query: '' });
  await state.commands['ai.config.save']({ model: '' });
  assert.equal(state.ui.errorText.indexOf('（上一份 2 首还在）') >= 0, true, '没筛就不该多嘴');
});

test('the clipped subject never splits an emoji in half', async () => {
  // 16 字那把尺子按码点量：按 UTF-16 码元 `slice(0, 16)` 会从代理对中间劈开，副标题末尾留一个
  // 孤立高代理，QML 渲染成豆腐块或吞掉后一个字（复审 B-M1）。
  const state = fullHost({ settings: KEYED, ai: AI3, kugou: beyondKugou });
  await state.ready({ prompt: 'a'.repeat(15) + '😀' + 'b' });
  assert.equal(
    state.ui.statusText,
    '为您推荐「' + 'a'.repeat(15) + '😀」2首。',
    '第 16 个码点整个留下，尾巴那个 b 裁掉',
  );
  const loneHighSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])/;
  assert.equal(loneHighSurrogate.test(state.ui.statusText), false, '载荷里不许有孤立代理');
});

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
  // 逐字钉而不是 `indexOf('「」') === -1`：这条路的 prompt 恒非空，`picksSubject` 拿得到主语，
  // 空括号检查在这里永远为真（2026-12-25 复审 D-C2 实测：把 `picksLine` 改成永远带引号也不红）。
  // 真正钉住「无主语不带引号」的是缓存侧那两条（`:4077` 一带），这里钉的是「只点名歌时主语用原话」。
  assert.equal(state.ui.statusText, '为您推荐「放一下海阔天空」1首。');
});

test('a song-only plan that finds nothing never renders an empty bracket pair either', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":[],"songs":[{"title":"查无此歌","artist":"Beyond"}],"lang":""}'),
    kugou: () => ({ items: [] }),
  });
  await state.ready({ prompt: '放一下查无此歌' });
  assert.equal(state.ui.phase, 'error');
  // 当前不可达的回归护栏（复审 D-M1）：`planHead` 在 artists 为空时退到 prompt 片段（entry.ts:186-190），
  // 而这里的 prompt 非空，所以「失败文案里冒出空括号」这条路走不到。留着是因为它守的是**另一个**构造器
  // （planHead 而非 picksLine）：将来谁给失败文案加带引号的片段，这条就会活过来。别把它当成 picksLine 的闸。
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

test('the status line clips a long ask so the header stays one line', async () => {
  // 副标题的主语就是用户那句原话（2026-12-25 固定），裁到 16 字这条尺子从旧的「prompt 退路」
  // 变成了正文口径。断正反两面：前 16 字必须在，第 17 字不许漏出来。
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

test('the failure line names at most three artists from the plan', async () => {
  // 2026-12-25 副标题固定成「为您推荐「提示词」N首。」之后，`planHead` 只剩失败文案这一个读者 ——
  // 点三位歌手这条上限跟着挪到 errorText 上（原先它钉在 statusText，因为那句成功文案以 planHead 开头）。
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond","达明一派","林忆莲","陈百强"],"lang":""}'),
    kugou: () => ({ items: [] }),
  });
  await state.ready({ prompt: '老歌' });
  assert.equal(state.ui.phase, 'error', '前置条件：一位歌手都没搜到，才会走点名那句失败文案');
  assert.match(state.ui.errorText, /Beyond \/ 达明一派 \/ 林忆莲/);
  assert.equal(state.ui.errorText.indexOf('陈百强'), -1);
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
  // 复审建议 1：提交即负责要覆盖到表单字段，别让归一化把温度换成默认值。
  assert.match(rawInputProblem({ size: 1.5 }), /数量/);
  assert.match(rawInputProblem({ temperature: '0.5' }), /温度/);
  assert.match(rawInputProblem({ temperature: null }), /温度/);
  assert.match(rawInputProblem({ temperature: Number('abc') }), /温度/);
  // 语种开关这一项已从设置里删除：没有任何读取方，所以送什么都不算「填坏」，只是被归一化丢掉。
  // 留着这两条是为了钉住「别为它补一条校验」——那条会把已删的概念重新请回守卫里。
  assert.equal(rawInputProblem({ filterLanguage: 'false' }), '');
  assert.equal(rawInputProblem({ filterLanguage: null }), '');
  // 缺键 = 没提交，交给默认值兜底；非对象入参不许抛。
  assert.equal(rawInputProblem({}), '');
  assert.equal(rawInputProblem({ size: 1 }), '');
  assert.equal(rawInputProblem({ size: 100 }), '');
  assert.equal(rawInputProblem({ temperature: 0 }), '');
  assert.equal(rawInputProblem({ temperature: 9 }), '');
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

/* ============================ R57 Task 9：队列读回与旧载荷修复 ============================ */

import {
  findStoredQueue,
  planQueueRepair,
  readQueueRows,
  retainQueue,
} from '../plugins/ai-picks/src/queue.ts';

const KEY = 'plugin/ai-picks/temp';

/**
 * 宿主读侧的忠实桩：`snapshot` 是 Q_PROPERTY 数组，`tracks(key, offset=0, limit=100)` 是同步方法。
 * 三处宿主语义必须照抄，否则插件侧的写法在测试里活、在真机上死：
 * - 默认 limit 是 100（`EchoPluginPlaylist.h:22`），不显式传就最多只能读回 100 行；
 * - `offset<0 || limit<1 || limit>500` 一律回空表（`.cpp:41-42`），传错等于读不到队列；
 * - 键逐字比对（`PlaybackQueueCatalog.cpp:35-41`），短 id `'temp'` 什么都读不到。
 *
 * 第四处是 2026-12-25 补的：**返回值一律过 `hostSequence()`**。这两面在 C++ 侧是
 * `Q_PROPERTY(QVariantList snapshot)`（`EchoPluginPlaylist.h:15`）与
 * `Q_INVOKABLE QVariantList tracks(...)`（`:19`），都不经 operation 边界，宿主交给插件 JS 的是
 * 序列对象（`Array.isArray` 恒假、只有 `length` + 下标一定可用），不是 `ctx.io.*` 那种原生数组 ——
 * 桩原先交真数组，等于把「按数组语法读宿主返回值」这一类写法全部放过。口径见
 * `docs/host-bug-report.md` H1 的更正段与 `.superpowers/reviews/2026-12-25-full-audit/90-adjudication.md` §0。
 */
function readHost(rows, opts) {
  const box = opts || {};
  const calls = [];
  const active = box.active === undefined ? false : box.active;
  const ctx = {
    id: 'ai-picks',
    playlist: {
      snapshot: box.noSnapshot
        ? hostSequence([])
        : hostSequence(
            rows.length || box.active
              ? [
                  {
                    key: KEY,
                    title: box.title || 'AI · Beyond',
                    count: rows.length,
                    currentIndex: active ? 0 : -1,
                    revision: '7',
                    active: active,
                  },
                ]
              : [],
          ),
      tracks: (key, offset, limit) => {
        const from = offset === undefined ? 0 : offset;
        const size = limit === undefined ? 100 : limit;
        calls.push({ key, offset: from, limit: size });
        if (key !== KEY) return hostSequence([]);
        if (from < 0 || !(size >= 1 && size <= 500)) return hostSequence([]);
        return hostSequence(rows.slice(from, from + size));
      },
      replace: (id, title, tracks, start) => {
        calls.push({ replace: { id, title, tracks, start } });
        if (!box.replaceFail) return opOk(undefined);
        return failOp(
          box.replaceFail.message || box.replaceFail,
          box.replaceFail.code || 'InvalidArgument',
        );
      },
    },
  };
  return { ctx, calls };
}

const row = (seed, extra) =>
  Object.assign(
    {
      id: 'kugou:' + hex32(seed),
      hash: hex32(seed),
      title: '一首' + seed,
      artist: 'Beyond',
      album: '专辑',
      albumId: '0',
      songId: '0',
      cover: 'https://c/1',
      durationMs: 240000,
      sourceId: '',
      data: {},
    },
    extra || {},
  );

test('findStoredQueue matches the full queue key and reports what retain needs', () => {
  const { ctx } = readHost([row('a1')], { active: true });
  const got = findStoredQueue(ctx);
  assert.equal(got.exists, true);
  assert.equal(got.active, true, '活动队列的 retain 会先 clear()，这条标志是那道闸的唯一依据');
  assert.equal(got.title, 'AI · Beyond', '重建必须沿用宿主里的标题，不能拿本轮计划另起一个');
  assert.equal(got.key, KEY);
  assert.equal(got.revision, '7', '写前要拿代次串比对，读不回它那条闸就是空转');
  assert.equal(findStoredQueue(readHost([], {}).ctx).exists, false, '没建过队列时不许往下走');
});

test('readQueueRows asks for the host maximum instead of the 100-row default', () => {
  const rows = [];
  for (let i = 0; i < 620; i += 1) rows.push(row('a' + i));
  const { ctx, calls } = readHost(rows);
  const got = readQueueRows(ctx, KEY);
  assert.equal(got.length, 620, '默认 limit 100 会把队列读成残缺，修复就会少写回 520 行');
  assert.deepEqual(
    calls.map((c) => [c.offset, c.limit]),
    [
      [0, 500],
      [500, 500],
    ],
    '每片都按宿主上界 500 问；第二片只回了 120 行，读到短片即停',
  );
});

/** QuickJS 里「忘了收敛分页」不是稍后报错，是整页冻死：桩永远回满一片也必须停。 */
test('readQueueRows stops even when the host keeps answering with a full page', () => {
  const page = [];
  for (let i = 0; i < 500; i += 1) page.push(row('f' + i));
  const calls = [];
  const ctx = {
    id: 'ai-picks',
    playlist: {
      snapshot: [],
      tracks: (key, offset, limit) => (calls.push(offset), hostSequence(page.slice(0, limit))),
    },
  };
  const got = readQueueRows(ctx, KEY);
  assert.equal(got, null, '读满上界还没读到短片 = 没读全，交出去就是拿残缺名单整单重写');
  assert.ok(calls.length <= 20, '分页次数失控：' + calls.length);
});

test('readQueueRows reads nothing for a key the host does not know', () => {
  const { ctx } = readHost([row('a1')]);
  assert.deepEqual(readQueueRows(ctx, 'temp'), []);
});

/**
 * `tracks` 在 C++ 侧是 `Q_INVOKABLE QVariantList tracks(...)`（`EchoPluginPlaylist.h:19`），
 * 与 `snapshot`（`:15` 的 `Q_PROPERTY(QVariantList)`）同族 —— 都不走 operation 边界，因此宿主
 * 交给插件 JS 的是序列对象而不是原生数组（`docs/host-bug-report.md` H1 更正段；真机同形读数见
 * README 局限 24 末）。读法必须与同文件 `findStoredQueue` 对 `snapshot` 的读法**同形**：只认
 * `length` + 下标这两样序列对象一定有的东西，不押注 `for...of` 能不能用（那是未证的形状推论）。
 * 桩刻意用 `hostSequence()`：连 `Symbol.iterator` 都没有，靠遍历语法读就红。
 */
test('readQueueRows reads a host page that only answers length plus indexes', () => {
  const ctx = {
    id: 'ai-picks',
    playlist: { snapshot: [], tracks: () => hostSequence([row('a1'), row('a2'), row('a3')]) },
  };
  const got = readQueueRows(ctx, KEY);
  assert.deepEqual(
    got.map((item) => item.title),
    ['一首a1', '一首a2', '一首a3'],
    '序列形状的一片必须读得满，读成残缺等于把这三行当成整条队列',
  );
});

/**
 * 半途读失败**不是**「读到底了」。修复是整单重写（`planQueueRepair` 把读回来的行原样重投），
 * 把残缺列表交出去就等于替用户删掉没读回来的那些行 —— 那比不修更伤，`readQueueRows` 的头注
 * 自己就是这么写的。所以这一支回 `null`：宁可这次不修。
 */
test('readQueueRows gives up the whole read when a later page throws', () => {
  const first = [];
  for (let i = 0; i < 500; i += 1) first.push(row('q' + i));
  const ctx = {
    id: 'ai-picks',
    playlist: {
      snapshot: [],
      tracks: (key, offset) => {
        if (offset === 0) return first;
        throw new Error('宿主读不到这一片');
      },
    },
  };
  assert.equal(
    readQueueRows(ctx, KEY),
    null,
    '半途抛错要报「没读全」，不许把前 500 行当全部交出去',
  );
});

/** `snapshot` 不是可数的序列时一行都不该读：拿非数字的 `length` 去比下标是在猜宿主形状。 */
test('findStoredQueue refuses a host snapshot it cannot measure', () => {
  const lying = {
    id: 'ai-picks',
    playlist: {
      snapshot: {
        length: '2',
        0: { key: 'plugin/other/temp' },
        1: { key: KEY, title: '猜出来的', count: 1, revision: '9', active: false },
      },
      tracks: () => [],
    },
  };
  assert.equal(findStoredQueue(lying).exists, false, 'length 不是数字就当没有这条队列');
  assert.equal(findStoredQueue({ id: 'ai-picks', playlist: {} }).exists, false);
});

/**
 * 读不全就连网络都不发：`repair` 的闸门按代价从小到大排（本地认队列 → 本地读回 → 一次网络 →
 * 一次写），半途抛错落在第二道，此时旧载荷修复整件事应当原地停下，`replace` 一次都不许发。
 */
test('the load-time repair stops before the network when the queue read comes back short', async () => {
  // 520 行 = 第一片正好读满（`READ_PAGE` 500），第二片读不到 —— 只有读满一片才会走到第二页。
  const rows = [];
  for (let i = 0; i < 520; i += 1) rows.push(row('t' + i, i === 1 ? {} : { songId: '611315678' }));
  const state = fullHost({
    settings: KEYED,
    stored: [{ title: 'AI · 老单子', rows: rows }],
    tracksThrowAt: 500,
  });
  const controller = createController(state.ctx);
  controller.activate();
  const got = await controller.repairStoredQueue();
  assert.equal(got.skipped, 'read-failed', '读回半途失败要留下自己的分支名，不能混进 empty/clean');
  assert.equal(got.checked, 0, '一份不敢用的读回结果不该报成「读到了几行」');
  assert.equal(state.kugouCalls.length, 0, '连补号的网络请求都不该发');
  assert.equal(state.calls.length, 0, '更不许整单重投——那会把没读回来的 20 行删掉');
});

test('planQueueRepair fills only the rows that had no usable songId', () => {
  const ids = {};
  ids[hex32('a1')] = '123456';
  ids[hex32('a3')] = '0';
  const got = planQueueRepair([row('a1'), row('a2', { songId: '611315678' }), row('a3')], ids);
  assert.equal(got.blocked, '');
  assert.equal(got.fixed, 1, '只有 a1 真的被补上');
  assert.equal(got.unresolved, 1, "a3 问到了 '0'，等于没问到");
  assert.equal(got.tracks[0].songId, '123456');
  assert.equal(got.tracks[1].songId, '611315678', '已有的号不许被读回值或查询值改动');
  assert.equal(
    'songId' in got.tracks[2],
    false,
    '补不到就整键省略 —— 写 0 与不写在宿主侧等价，省略更诚实',
  );
  // 宿主对带 hash 的行不读 sourceId（parse 的 sourceId 分支只在 hash 为空时才进），
  // 且本插件从不写 data；重投载荷因此必须回到 toQueueTrack 那 9 键形状。
  assert.deepEqual(Object.keys(got.tracks[0]).sort(), [
    'album',
    'artist',
    'cover',
    'durationMs',
    'hash',
    'id',
    'songId',
    'title',
  ]);
});

/** 一行重投不出去整批就会整批拒收（宿主对 parse 错误返回 `tracks[N].field …` 并丢掉整个 replace）。 */
test('planQueueRepair blocks the whole rewrite when a row cannot be re-sent', () => {
  const bad = [
    row('a1', { hash: 'nothex' }),
    row('a2', { hash: '' }),
    row('a3', { id: '' }),
    row('a4', { id: 'bad id with spaces' }),
  ];
  for (const rows of bad.map((one) => [row('a0'), one])) {
    const got = planQueueRepair(rows, { [hex32('a0')]: '1' });
    assert.notEqual(got.blocked, '', '非法行必须挡住整单：' + JSON.stringify(rows[1].hash));
    assert.deepEqual(got.tracks, [], '被挡时不许交出半套载荷');
  }
});

test('retainQueue rewrites the stored queue without starting playback', async () => {
  const { ctx, calls } = readHost([]);
  const got = await retainQueue(ctx, 'AI · Beyond', [row('a1', { songId: '9' })]);
  assert.equal(got.ok, true);
  const write = calls.find((c) => c.replace);
  assert.equal(write.replace.id, 'temp', 'replace 收短 id，全键是 append / tracks 那一族的规矩');
  assert.equal(write.replace.start, -1, '-1 才是 retain；>=0 会直接起播，打断用户正在听的那一首');
  assert.equal(write.replace.title, 'AI · Beyond');
});

test('retainQueue surfaces a host rejection as the shared write contract', async () => {
  const { ctx } = readHost([], {
    replaceFail: 'InvalidArgument: tracks[0].hash must contain 32 characters',
  });
  const got = await retainQueue(ctx, 't', [row('a1')]);
  assert.equal(got.ok, false);
  assert.equal(got.code, 'InvalidArgument');
  assert.match(got.error, /tracks\[0\]\.hash/);
});

/**
 * 装载期修复。三件事按「代价从小到大」排：认队列（本地同步）→ 读回（本地同步）→ 问号（一次网络）→
 * 重投（一次写）。所以「不该修的三种情形」必须连网络都发不出去，尤其活动队列那一条：
 * 宿主 retain 对活动队列会先 `model->clear()`（打断正在听的那一首），代价不是重写几行那么简单。
 */
const storedRows = [
  row('a1', { songId: '611315678' }),
  row('a2'), // 升级前的死局形状：宿主读回 songId '0'
];

test('the load-time repair rewrites a stale queue with real songIds, without starting playback', async () => {
  const state = fullHost({
    settings: KEYED,
    stored: [{ title: 'AI · 老单子', rows: storedRows }],
    kugou: (method, args) => {
      if (method === 'songPrivileges')
        return args.resources.map((res) => ({ hash: res.hash, song_id: '777001' }));
      return { items: [] };
    },
  });
  const controller = createController(state.ctx);
  controller.activate();
  const got = await controller.repairStoredQueue();
  assert.equal(got.checked, 2);
  assert.equal(got.fixed, 1, "只有 '0' 那行被补");
  assert.equal(got.unresolved, 0);
  assert.equal(got.skipped, '');
  assert.equal(state.calls.length, 1, '一轮就够，不许反复重投');
  assert.equal(state.calls[0].start, -1, '装载期修复不许起播');
  assert.equal(state.calls[0].title, 'AI · 老单子', '标题沿用宿主队列里的，不是本轮计划另造的');
  assert.deepEqual(
    state.calls[0].tracks.map((t) => t.songId),
    ['611315678', '777001'],
  );
  // 键一律原样透传（`toSendableRow` 只做形状校验，不参与 `queueTrackId` 那把尺子）：
  // 补上号的那行仍是 `kugou:<hash>`。README 局限 28 的「旧队列只补号不改键、之后播出照旧成对」
  // 就靠这条成立 —— 哪天顺手在这里换了键，那句文档必须跟着改。
  assert.deepEqual(
    state.calls[0].tracks.map((t) => t.id),
    ['kugou:' + hex32('a1'), 'kugou:' + hex32('a2')],
    '修复重投只补号，不许改行键',
  );
  // 静默维护：修复不写界面、不弹 toast —— 用户没要求任何反馈，此刻页面可能还是空页。
  assert.equal(state.ui.rows.length, 0, '修好的行不该被当成新名单刷进页面');
  assert.equal(state.toasts.length, 0);
});

test('the repair never touches the active queue — retain would stop the song in progress', async () => {
  const state = fullHost({
    settings: KEYED,
    stored: [{ title: 'AI · 正在听', rows: storedRows, active: true }],
    kugou: (method) => (method === 'songPrivileges' ? [{ hash: hex32('a2'), song_id: '1' }] : []),
  });
  const controller = createController(state.ctx);
  controller.activate();
  const got = await controller.repairStoredQueue();
  assert.equal(got.skipped, 'active');
  assert.equal(state.calls.length, 0, '一次写都不许发');
  assert.equal(state.kugouCalls.length, 0, '更不该为它花一次网络往返');
});

test('the repair skips a queue that is absent, empty or already clean', async () => {
  const absent = fullHost({ settings: KEYED });
  const c1 = createController(absent.ctx);
  c1.activate();
  assert.equal((await c1.repairStoredQueue()).skipped, 'absent');
  assert.equal(absent.kugouCalls.length, 0);
  assert.equal(absent.calls.length, 0);

  const clean = fullHost({
    settings: KEYED,
    stored: [{ rows: [row('a1', { songId: '1' }), row('a2', { songId: '2' })] }],
  });
  const c2 = createController(clean.ctx);
  c2.activate();
  const got = await c2.repairStoredQueue();
  assert.equal(got.skipped, 'clean');
  assert.equal(got.checked, 2);
  assert.equal(clean.kugouCalls.length, 0, '全都带号时不该问');
  assert.equal(clean.calls.length, 0, '不该写');
});

test('the repair gives up instead of rewriting when a query cannot resolve any id', async () => {
  const state = fullHost({
    settings: KEYED,
    stored: [{ rows: [row('a2')] }],
    kugou: () => {
      return { __fail: 'kugou busy' };
    },
  });
  const controller = createController(state.ctx);
  controller.activate();
  const got = await controller.repairStoredQueue();
  assert.equal(got.skipped, 'unresolved');
  assert.equal(got.fixed, 0);
  assert.equal(state.calls.length, 0, '一行都补不到就不重投 —— 重写队列必须有净收益');
});

test('the repair stands down when the queue was rewritten while it was asking', async () => {
  const box = [{ title: 'AI · 老单子', rows: storedRows, revision: '1' }];
  const state = fullHost({
    settings: KEYED,
    stored: box,
    kugou: (method, args) => {
      if (method === 'songPrivileges') {
        // 问号的网络往返期间用户点了新的一单：宿主整条换掉 temp 队列、代次前进。
        box[0] = { title: 'AI · 新单子', rows: [row('zz', { songId: '999' })], revision: '2' };
        return args.resources.map((res) => ({ hash: res.hash, song_id: '777001' }));
      }
      return { items: [] };
    },
  });
  const controller = createController(state.ctx);
  controller.activate();
  const got = await controller.repairStoredQueue();
  assert.equal(got.skipped, 'changed');
  assert.equal(got.fixed, 0, '没落地就不算修好，别报一个用不上的数字');
  assert.equal(state.calls.length, 0, '旧名单绝不能盖掉刚点的新单——那比不修严重得多');
});

test('the repair reports a host rejection without claiming rows were fixed', async () => {
  const state = fullHost({
    settings: KEYED,
    stored: [{ rows: storedRows }],
    kugou: (method, args) =>
      method === 'songPrivileges'
        ? args.resources.map((res) => ({ hash: res.hash, song_id: '777001' }))
        : { items: [] },
    replaceFail: 'InvalidArgument: tracks count exceeds limit',
  });
  const controller = createController(state.ctx);
  controller.activate();
  const got = await controller.repairStoredQueue();
  assert.equal(got.skipped, '', '确实试过一次重投，不是「没写」');
  assert.equal(state.calls.length, 1);
  assert.equal(got.fixed, 0, '被拒就等于一行没改，不许报一个没发生的数字');
  assert.match(got.error, /exceeds limit/, '宿主原话要留给排障的人看');
});

test('two repair asks at once share one run instead of rewriting the queue twice', async () => {
  const state = fullHost({
    settings: KEYED,
    stored: [{ rows: storedRows }],
    kugou: (method, args) =>
      method === 'songPrivileges'
        ? args.resources.map((res) => ({ hash: res.hash, song_id: '777001' }))
        : { items: [] },
  });
  const controller = createController(state.ctx);
  controller.activate();
  const first = controller.repairStoredQueue();
  const second = controller.repairStoredQueue();
  assert.equal(first, second, '在途时第二次调用拿同一次结论，不许另起一轮');
  await first;
  assert.equal(state.calls.length, 1, '同一份载荷重投两遍 = 宿主队列代次白翻一次');
  assert.equal(
    state.kugouCalls.filter((c) => c.method === 'songPrivileges').length,
    1,
    '更不该把同一批 hash 问两遍',
  );
});

test('the repair gives up when a stored row cannot be re-sent, rather than dropping it', async () => {
  const state = fullHost({
    settings: KEYED,
    // 非法 hash 的行：宿主 parse 会整批拒收，插件也不该偷偷删掉用户队列里的一行。
    stored: [{ rows: [row('a2'), row('bad', { hash: 'nothex' })] }],
    kugou: (method, args) =>
      method === 'songPrivileges'
        ? args.resources.map((res) => ({ hash: res.hash, song_id: '5' }))
        : [],
  });
  const controller = createController(state.ctx);
  controller.activate();
  const got = await controller.repairStoredQueue();
  assert.match(got.skipped, /blocked/);
  assert.equal(state.calls.length, 0);
});

test('activate kicks the stored-queue repair without waiting for it', async () => {
  const state = fullHost({ settings: KEYED, stored: [{ rows: storedRows }] });
  await activate(state.ctx);
  assert.deepEqual(
    state.readCalls.map((c) => c.key),
    ['plugin/ai-picks/temp'],
    '装载时必须真的看过一次自家队列（读回是本地同步调用，不靠 await 也能观察到）',
  );
});

/** 点歌那一刻才补号：升级前生成、且生成那一轮 privilege 失败的单子，点它还能救。 */
test('clicking a row without a songId backfills it right before the queue write', async () => {
  let priv = 0;
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":""}'),
    kugou: (method, args) => {
      if (method === 'search' && args.kind === 'artist')
        return { kind: 'artists', page: { items: [{ id: '7', name: 'Beyond' }] } };
      if (method === 'artistSongs')
        return {
          items: [kugouRow('a1', '海阔天空', 'Beyond'), kugouRow('a2', '光辉岁月', 'Beyond')],
        };
      if (method === 'songPrivileges') {
        priv += 1;
        // 生成那一轮整个服务没答（真机上就是酷狗没启动），点播这一轮才活过来。
        if (priv === 1) return { __fail: 'kugou busy' };
        return args.resources.map((res) => ({ hash: res.hash, song_id: '654321' }));
      }
      return { items: [] };
    },
  });
  await state.ready();
  const before = state.kugouCalls.filter((c) => c.method === 'songPrivileges').length;
  assert.equal(before, 1, '生成轮的补号问了一次并失败');
  await state.commands['ai.playOne']({ index: 1 });
  const write = state.calls[0];
  assert.equal(write.tracks[1].songId, '654321', '点的那行必须在写入前拿到号');
  assert.equal(write.tracks[0].songId, undefined, '没点的行不在这一刻补，别把一次点击变成整单重查');
  assert.equal(
    state.kugouCalls.filter((c) => c.method === 'songPrivileges').length,
    2,
    '只多问一次，且只问被点那行',
  );
});

test('a click still plays when the lazy backfill cannot find an id', async () => {
  const state = fullHost({
    settings: KEYED,
    ai: aiResponse('{"artists":["Beyond"],"lang":""}'),
    kugou: (method, args) => {
      if (method === 'search' && args.kind === 'artist')
        return { kind: 'artists', page: { items: [{ id: '7', name: 'Beyond' }] } };
      if (method === 'artistSongs') return { items: [kugouRow('a1', '海阔天空', 'Beyond')] };
      return [];
    },
  });
  await state.ready();
  const got = await state.commands['ai.playAll']({});
  assert.deepEqual(got, { ok: true, error: '', code: '' });
  assert.equal(state.calls.length, 1, '补不到号也要照常入队：漏一行只是那一行可能转圈');
  assert.equal('songId' in state.calls[0].tracks[0], false);
});

/* ==================== R57 第三件：点了却一直转圈的兜底一句实话 ==================== */

import {
  STUCK_TEXT,
  WATCH_ID,
  createStuckWatchdog,
  shouldWatch,
} from '../plugins/ai-picks/src/player.ts';

/**
 * 一张「两行都补不到歌曲号」的单子：`beyondKugou` 的 songPrivileges 只答语种、不给 `song_id`，
 * 于是生成轮与点播轮的补号都拿不到可用号 —— 正是真机上那条死局的入口条件。
 */
const stuckHost = (over) =>
  fullHost(
    Object.assign(
      {
        settings: KEYED,
        ai: aiResponse('{"artists":["Beyond"],"lang":""}'),
        kugou: beyondKugou,
      },
      over,
    ),
  );

test('a click that stays stuck for the whole window says it once and only once', async () => {
  const state = stuckHost();
  await state.ready();
  await state.commands['ai.playOne']({ index: 1 });
  assert.equal(state.timers.length, 1, '缺号的行点下去就该挂一条等待');
  assert.equal(state.timers[0].id, WATCH_ID);
  assert.equal(state.timers[0].ms, 15000, '阈值刻意取大：误报一次故障比漏报更糟');
  assert.equal(state.timers[0].repeat, false, '重复定时器会每隔十几秒刷一次 toast');
  // 到点仍停在同一行、仍缺号、仍在加载：这才是证据。hash 从写入载荷里取，因为打散器
  // (`picker.ts:161` 的 random) 决定行序，「第 2 行是谁」每次跑都可能不同。
  const clicked = state.calls[0].tracks[1].hash;
  state.playerBox = { loading: true, hash: clicked, songId: '0' };
  state.fireTimer();
  const stuck = state.toasts.filter((t) => t[0] === 'danger');
  assert.deepEqual(stuck, [['danger', STUCK_TEXT]]);
  // 措辞本身也要钉住，因为它比「有没有出声」更容易在改动里悄悄跑偏：
  // 只说确知的事（这一行缺号、停在加载），只承诺验过的退路（重新生成）。
  assert.match(stuck[0][1], /没带上可用歌曲号/, '别把根因说成用户能操作的东西');
  assert.match(stuck[0][1], /重新生成/, '要给一条一定兑现得了的退路');
  assert.doesNotMatch(stuck[0][1], /音质/, '没在真机上验过的退路不许写进提示');
  state.fireTimer();
  assert.equal(
    state.toasts.filter((t) => t[1] === STUCK_TEXT).length,
    1,
    '同一行只说一次：再说一遍是刷打断，用户已经知道这首歌不响了',
  );
});

test('a row that recovers inside the window is disarmed, not toasted', async () => {
  const state = stuckHost();
  await state.ready();
  await state.commands['ai.playOne']({ index: 1 });
  const clicked = state.calls[0].tracks[1].hash;
  state.playerBox = { loading: true, hash: clicked, songId: '0' };
  state.signals.loadingChanged.emit();
  assert.equal(state.timers[0].disposed, false, '前置条件：还在加载，仍盯着这一行');
  state.playerBox = { loading: false, hash: clicked, songId: '777001' };
  state.signals.loadingChanged.emit();
  assert.equal(state.timers[0].disposed, true, '起来就收工，不许留一条待触发的等待');
  state.fireTimer();
  assert.equal(state.toasts.filter((t) => t[0] === 'danger').length, 0);
});

test('two clicks on the same missing-id row ask Kugou once, then ask again next time', async () => {
  // R67 D-09：`play` 没有单飞闸，两条惰性补号路（点播 / 开评论区）也各发各的，于是连点同一行
  // 会按点击次数重复往返 —— 白跑的那几趟正顶在用户等的毫秒上。现在复用「在途」那一趟。
  // 刻意只复用在途的，不做会话级负缓存：本插件最常见的翻身路径正是「生成那轮酷狗没启动 →
  // 用户随后启动酷狗 → 再点播放」，把「问过且没有」记成永久答案会让那一行永远只会转圈。
  let hold = false;
  const state = stuckHost({
    kugou: (method, args) =>
      hold && method === 'songPrivileges' ? { __hold: true } : beyondKugou(method, args),
  });
  await state.ready();
  hold = true;
  const row = state.ui.rows[0];
  const hash = row.resourceId.slice('kugou:'.length);
  const asked = () => state.kugouCalls.filter((entry) => entry.method === 'songPrivileges').length;
  const before = asked();
  const first = state.commands['ai.playOne']({ index: row.index });
  await drainMicrotasks();
  assert.equal(state.heldKugou.length, 1, '前置：第一次点击的那趟补号停在未决态');
  const heldAt = state.heldKugou.length;
  const second = state.commands['ai.playOne']({ index: row.index });
  await drainMicrotasks();
  assert.equal(state.heldKugou.length, heldAt, '同一行第二次点击不许再起一趟往返');
  assert.equal(asked(), before + 1, '两次点击合起来只问酷狗一趟');
  // 空答案：这一行补不到号（真机上就是酷狗没启动）。两个调用方都要拿到「没号」这个结果。
  state.heldKugou[0].settle([]);
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.ok, true, '补不到号也照常入队，这是既有语义');
  assert.equal(two.ok, true);
  const trackOf = (call) => call.tracks.find((track) => track.hash === hash);
  assert.equal(trackOf(state.calls[0]).songId, undefined, '没补到号就不该凭空写一个');
  assert.equal(trackOf(state.calls[1]).songId, undefined);
  assert.equal(state.calls.length, 2, '去重的是补号往返，不是入队本身（两次点击各自起播）');
  // 反向对照（这条闸的牙）：号补不到之后，下一次点击必须重新问一遍。
  const third = state.commands['ai.playOne']({ index: row.index });
  await drainMicrotasks();
  assert.equal(state.heldKugou.length, 2, '没有负缓存：第三次点击是一趟新往返');
  assert.equal(asked(), before + 2);
  // 翻身路径走到底：这一趟问到了号（用户启动酷狗之后的那次点击），载荷就得带上它。
  state.heldKugou[1].settle([{ hash: hash, song_id: '32042818' }]);
  const three = await third;
  assert.equal(three.ok, true);
  assert.equal(trackOf(state.calls[2]).songId, '32042818', '迟到的那一趟补到的号要写进这次入队');
});

test('a row that carried a songId arms nothing even if the host reads back zero', async () => {
  const state = stuckHost({
    kugou: (method, args) => {
      if (method === 'search' && args.kind === 'artist')
        return { kind: 'artists', page: { items: [{ id: '7', name: 'Beyond' }] } };
      if (method === 'artistSongs')
        return {
          items: [
            kugouRow('a1', '海阔天空', 'Beyond', '12345678'),
            kugouRow('a2', '光辉岁月', 'Beyond', '87654321'),
          ],
        };
      return [];
    },
  });
  await state.ready();
  await state.commands['ai.playOne']({ index: 0 });
  assert.equal(
    state.timers.length,
    0,
    '带号的行卡住不是本插件欠的号，慢网络与别的歌都不该由我们下判断',
  );
});

test('a refused timer registration degrades to silence instead of an error', async () => {
  const state = stuckHost({ noTimer: true });
  await state.ready();
  const got = await state.commands['ai.playOne']({ index: 1 });
  assert.deepEqual(got, { ok: true, error: '', code: '' }, '看门狗失效不许牵连点播本身');
  assert.equal(state.timers.length, 0);
  assert.equal(state.toasts.filter((t) => t[0] === 'danger').length, 0);
});

test('disposal takes the watchdog ears and its pending wait with it', async () => {
  const state = stuckHost();
  await state.ready();
  await state.commands['ai.playOne']({ index: 1 });
  assert.equal(state.signals.loadingChanged.listeners.length, 1);
  assert.equal(state.signals.currentTrackChanged.listeners.length, 1);
  // 两条钩子各管一摊：断信号耳朵（只在宿主真有该信号时挂）与收表（disposed + watchdog.stop）。
  // 收表那条不许再依附信号分支，否则旧宿主上卸载后就只剩一条孤儿定时器。
  assert.equal(state.disposeHooks.length, 2, '前置条件：断连与收表各一条，谁也不许顶替谁');
  state.disposeHooks.forEach((fn) => fn());
  assert.deepEqual(state.signals.loadingChanged.listeners, []);
  assert.deepEqual(state.signals.currentTrackChanged.listeners, []);
  assert.equal(state.timers[0].disposed, true, '卸载后回调不许留在待触发队列里');
  state.playerBox = { loading: true, hash: state.calls[0].tracks[1].hash, songId: '0' };
  state.fireTimer();
  assert.equal(state.toasts.filter((t) => t[0] === 'danger').length, 0);
});

test('dispose revokes the pending wait even on a host without the player signals', async () => {
  const state = stuckHost({ noPlayerSignals: true });
  await state.ready();
  await state.commands['ai.playOne']({ index: 1 });
  assert.equal(state.timers.length, 1, '前置条件：这一枪确实挂上了待触发的等待');
  assert.equal(state.disposeHooks.length, 1, '没有信号可断，钩子就只剩收表那一条 —— 它必须还在');
  state.disposeHooks.forEach((fn) => fn());
  assert.equal(
    state.timers[0].disposed,
    true,
    '宿主没有那两个信号时，卸载仍须撤掉定时器，否则它会在插件死后自己响',
  );
  state.playerBox = { loading: true, hash: state.calls[0].tracks[1].hash, songId: '0' };
  state.fireTimer();
  assert.equal(state.toasts.filter((t) => t[0] === 'danger').length, 0, '撤掉的等待不该还能出声');
});

test('shouldWatch points only at rows we sent without a usable songId', () => {
  assert.equal(shouldWatch({ hash: 'A2', songId: '0' }), 'a2');
  assert.equal(shouldWatch({ hash: 'A2', songId: '' }), 'a2');
  assert.equal(shouldWatch({ hash: 'A2', songId: '12345678' }), '', '补到号就不该盯');
  assert.equal(shouldWatch(undefined), '');
});

test('the watchdog keeps quiet when the loading track actually has a songId', () => {
  const spoken = [];
  let fire = null;
  const wd = createStuckWatchdog({
    loading: () => true,
    current: () => ({ hash: hex('a2'), songId: '777001' }),
    setTimer: (delayMs, callback) => {
      fire = callback;
      return { dispose() {} };
    },
    speak: (text) => spoken.push(text),
  });
  wd.watch(hex('a2'));
  fire();
  assert.deepEqual(spoken, [], '这一行有号，卡住就不是我们造成的');
  assert.equal(wd.pending(), '', '判清之后连盯也撤了');
});

test('switching to another row drops the watch instead of toasting about the old one', () => {
  const spoken = [];
  let fire = null;
  const box = { loading: true, hash: hex('a2'), songId: '0' };
  const wd = createStuckWatchdog({
    loading: () => box.loading,
    current: () => ({ hash: box.hash, songId: box.songId }),
    setTimer: (delayMs, callback) => {
      fire = callback;
      return { dispose() {} };
    },
    speak: (text) => spoken.push(text),
  });
  wd.watch(hex('a2'));
  box.hash = hex('b7');
  wd.observe();
  assert.equal(wd.pending(), '');
  fire();
  assert.deepEqual(spoken, [], '盯的对象已经不在这一刻了，说它是撒谎');
});

test('a second click retakes the watch instead of leaving a stale wait behind', async () => {
  const state = stuckHost();
  await state.ready();
  await state.commands['ai.playOne']({ index: 0 });
  await state.commands['ai.playOne']({ index: 1 });
  assert.equal(state.timers.length, 2, '每次点击都登记一条新的（同一个 id 顶掉上一条）');
  assert.equal(state.timers[0].disposed, true, '旧那条必须作废，否则两行会在同一刻叠出两条 toast');
  const first = state.calls[0].tracks[0].hash;
  state.playerBox = { loading: true, hash: first, songId: '0' };
  // 真宿主不会跑已 dispose 的注册；这里偏要跑一次，钉住「到点仍认得自己盯的是谁」——
  // 少了那条守卫，一条被顶掉的旧等待就能在用户改点第二行后替第一行喊卡住。
  // 顺序不能倒：`fireTimer()` 走的是正常收工路径，会把 `watching` 清空，把这条探针洗平。
  state.timers[0].callback();
  state.fireTimer();
  assert.equal(
    state.toasts.filter((t) => t[0] === 'danger').length,
    0,
    '已经改盯第二行了，别再为被放弃的那一行发声',
  );
});

test('the wait re-checks its evidence at fire time, not at click time', () => {
  const rig = (box) => {
    const spoken = [];
    let fire = null;
    const wd = createStuckWatchdog({
      loading: () => box.loading,
      current: () => ({ hash: box.hash, songId: box.songId }),
      setTimer: (delayMs, callback) => {
        fire = callback;
        return { dispose() {} };
      },
      speak: (text) => spoken.push(text),
    });
    wd.watch(hex('a2'));
    return { box, spoken, fire };
  };
  // 两条都不发 `loadingChanged`（宿主压根没觉得变过），只有到点取证能看见事实已经不同。
  const switched = rig({ loading: true, hash: hex('a2'), songId: '0' });
  switched.box.hash = hex('b7');
  switched.fire();
  assert.deepEqual(switched.spoken, [], '已经在播别的行了，说它卡在加载是撒谎');

  const played = rig({ loading: true, hash: hex('a2'), songId: '0' });
  played.box.loading = false;
  played.fire();
  assert.deepEqual(played.spoken, [], '已经不在加载了，就不叫「一直停在加载」');
});

// ── T1：跳转与评论页（ai.openDetail / ai.openComments）───────────────────────────
// 路由名与载荷形状的权威来源是宿主自己那两条：ShellController.cpp:294-297（歌手/专辑）与
// :494-530（歌曲页 query）。插件侧的白名单与校验见 EchoPluginNavigation.cpp:12-35、:66-91。

/**
 * 一份「生成好三行」的宿主，专给 T1 用：0 是全字段行、1 只有歌名与歌手、2 出生时没数字歌曲号
 * （artistSongs 把 id 回填成 hash 那种，artist_audios_new.rs:300-304）。行序按 fixture 原样 ——
 * `composeCandidates` 的洗牌要钉住 Math.random 才成立，口径同 `readyWithRandom`。
 */
async function readyHost(extra) {
  const conf = Object.assign({ privilege: undefined }, extra || {});
  // 收藏三面桩的默认盒子。`lists` 为空 = 问不出「我喜欢的音乐」，预读停在 failed、心形一律不画，
  // 这正是那些不关心收藏的用例的既有行为；`trackPages` 按页号取（缺页给空表）；`addOutcomes`
  // 是酷狗加歌回包里的 outcomes 数组。三者都用 `=== undefined` 判缺省，空数组是真值要认。
  const lists = conf.lists === undefined ? [] : conf.lists;
  const trackPages = conf.trackPages === undefined ? [] : conf.trackPages;
  const addOutcomes =
    conf.addOutcomes === undefined ? [{ resource_code: 1, file_id: '77001' }] : conf.addOutcomes;
  const rows = [
    {
      id: '72771',
      hash: hex32('a1'),
      title: '海阔天空',
      artists: [{ name: 'Beyond', id: '9527' }],
      album_title: '惊喜',
      album_id: '5566',
      duration_ms: 326000,
      cover_url: 'https://c/1',
    },
    {
      id: '8899',
      hash: hex32('a2'),
      title: '真的爱你',
      artists: [{ name: 'Beyond' }],
      duration_ms: 290000,
    },
    {
      id: hex32('a3'),
      hash: hex32('a3'),
      title: '光辉岁月',
      artists: [{ name: 'Beyond' }],
      duration_ms: 280000,
    },
  ];
  // 第 3 行的号「第一次问不给、再问才给」，模拟真机上 privilege 漏一片。判据不能是「单行问才答」：
  // 生成后的 `backfillSongIds` 只问缺号那几行（kugou.ts:210-215），本例恰好只有第 3 行缺号，
  // 那一问本身就是单行问，开评论时压根不再发问 —— 2026-12-24 写这版桩时就是这样一路绿的。
  const once = new Set();
  const privileges = [
    { hash: hex32('a1'), language: '', song_id: '72771' },
    { hash: hex32('a2'), language: '', song_id: '8899' },
    { hash: hex32('a3'), language: '', song_id: '12345' },
  ];
  const state = fullHost(
    Object.assign({}, conf, {
      settings: KEYED3,
      ai: AI3,
      kugou: (method, args) => {
        if (method === 'search' && args.kind === 'artist') {
          return {
            kind: 'artists',
            page: { items: [{ id: '9527', name: 'Beyond', avatar_url: 'https://a/9527' }] },
          };
        }
        if (method === 'artistSongs') return { items: rows };
        if (method === 'songPrivileges') {
          if (conf.privilege === null) return [];
          // holdPrivilege：把补号那趟停在未决态。这些旗都在**调用时**读 `conf`（就是用例传进来那个
          // 对象），所以用例可以先让生成轮的补号跑完，ready 之后再举旗去卡点播/开评论那一趟往返。
          if (conf.holdPrivilege) return { __hold: true };
          return (args.resources || []).map((res) => {
            const key = String((res && res.hash) || '').toLowerCase();
            const fresh = !once.has(key);
            once.add(key);
            const hit = privileges.find((row) => row.hash === key);
            if (!hit) return { hash: key, language: '', song_id: '' };
            return fresh && key === hex32('a3') ? { hash: key, language: '', song_id: '' } : hit;
          });
        }
        // T4/T5 的收藏三面。缺省「一页歌单里没有收藏表」—— 于是预读停在 failed、心形一律不画，
        // 那批不关心收藏的用例保持原样；要铺收藏的用例传 `lists` / `trackPages` / `addOutcomes`。
        if (method === 'userPlaylists') return { page: { total: lists.length, items: lists } };
        if (method === 'cloudPlaylistTracks') {
          if (conf.failTracks) return { __fail: String(conf.failTracks) };
          const page = trackPages[Number(args.page) - 1];
          return page === undefined ? { page: { total: 0, items: [] } } : page;
        }
        if (method === 'addPlaylistTracks') {
          // `holdAdd`：加歌那趟停在未决态。「在途又点一颗心被拒」与「往返期间清空」这两条闸
          // 只有在途才测得到，同步落定的桩会让它们假绿。
          if (conf.holdAdd) return { __hold: true };
          // failAdd：宿主**连单都不接**（InvalidArgument / Unavailable）—— 与「接了但回包逐项拒」
          // 是两条路，后者走 addOutcomes 的 resource_code。前一条在旧桩里压根发不出来。
          if (conf.failAdd) return { __fail: String(conf.failAdd) };
          return { outcomes: addOutcomes };
        }
        if (method === 'removePlaylistTracks') {
          // failRemove：撤销那笔写一直成功的话，「请求没落地也报已取消收藏」就测不出来。
          if (conf.failRemove) return { __fail: String(conf.failRemove) };
          return { outcomes: [] };
        }
        return { items: [] };
      },
    }),
  );
  const real = Math.random;
  Math.random = () => 0.9;
  try {
    await activate(state.ctx);
    await state.commands['ai.generate']({ prompt: '来点粤语摇滚' });
  } finally {
    Math.random = real;
  }
  assert.equal(state.ui.count, 3, '桩没铺对，下面的位次断言全是空的');
  // 等 T4 的收藏预读落地再把这个宿主交出去。桩回不出「我喜欢的音乐」，预读只有 `userPlaylists`
  // 一次往返、一页就停，但读完仍会补一帧 publish —— 不排干它，「这条命令不许重投载荷」那类
  // 前后比对会被这帧无关的刷新打成红。fixture 该是静的。
  await new Promise((resolve) => setTimeout(resolve, 0));
  // 生成回执那条 success toast（R62）属于「ready 这一跳」，不属于交出去的这个静宿主：
  // 下面成片的「这条命令不许发声」比对要的是静默基线，留着它每条都得改成 filter。
  state.toasts.length = 0;
  // 桩是在**每次调用时**读 `conf` 的，而这些旗要卡在 ready 之后那一趟往返上。`conf` 是本函数自己
  // `Object.assign` 新建的对象（不是用例传进来的 `extra`），所以把它挂在 state 上递出去 —— 直接改
  // `extra` 不生效（第一版就是这么写完发现 failAdd 举不起来旗的）。
  state.conf = conf;
  return state;
}

test('ai.openDetail opens the artist page with the bare numeric id', async () => {
  const state = fullHost({});
  await activate(state.ctx);
  const result = await state.commands['ai.openDetail']({
    name: 'artist-detail',
    resourceId: '9527',
  });
  assert.deepEqual(
    state.navigations,
    [{ name: 'artist-detail', resourceId: '9527' }],
    '必须是裸数字串：目标页自己 toULongLong（ArtistDetailContext.cpp:391），带前缀就是「歌手标识无效」',
  );
  assert.deepEqual(result, { ok: true, error: '' });
  assert.deepEqual(
    state.toasts,
    [],
    '跳转成功不弹 toast（与播放成功同一条口径，用户 2026-12-24 第二项）',
  );
});

test('ai.openDetail opens the album page the same way', async () => {
  const state = fullHost({});
  await activate(state.ctx);
  await state.commands['ai.openDetail']({ name: 'album-detail', resourceId: '5566' });
  assert.deepEqual(state.navigations, [{ name: 'album-detail', resourceId: '5566' }]);
});

test('ai.openDetail refuses any route it has no business opening', async () => {
  for (const name of [
    'song-detail',
    // 评论页现在既在白名单里也在 SDK 的 `HostRoute` 里，但它归 `ai.openComments` 那条命令开
    // （要带歌曲号与那一整包预填字段），不经过这条通用跳转口。
    'song-comments',
    'mv-detail',
    'playlist-detail',
    'search',
    'artist',
    '',
    undefined,
    42,
    'main/settings',
  ]) {
    const state = fullHost({});
    await activate(state.ctx);
    const result = await state.commands['ai.openDetail']({ name, resourceId: '9527' });
    assert.equal(
      result.ok,
      false,
      '只放歌手页与专辑页：白名单外的名字宿主一律 InvalidArgument（EchoPluginNavigation.cpp:12-35）',
    );
    assert.deepEqual(state.navigations, [], '被拒的一律不许摸到宿主');
    assert.equal(state.toasts.length, 1, '拒绝要发声：页面不读返回值，静默等于菜单坏了');
  }
});

test('ai.openDetail refuses ids the target page cannot read', async () => {
  // 十进制、非零、≤19 位：沿用 queue.ts 的 isUsableSongId 那条形状闸（宿主三处目标页都是
  // toULongLong 判零），差别只在这是歌手号/专辑号。前导零不在拒绝名单里，且是有意的：
  // '007' 宿主 parse 得 7，与入队侧同一条闸（本文件 :2595 钉过 songId '007' 进键），
  // 这里收紧只会造出「行内点得动、队列里算有效、跳转却说无效」的第三种口径。
  for (const resourceId of [
    '',
    '0',
    '000',
    'kugou:' + 'b'.repeat(32),
    'b'.repeat(32),
    '1'.repeat(20),
    '9527abc',
    undefined,
    null,
    9527,
    {},
  ]) {
    const state = fullHost({});
    await activate(state.ctx);
    const result = await state.commands['ai.openDetail']({ name: 'artist-detail', resourceId });
    assert.equal(result.ok, false);
    assert.deepEqual(state.navigations, [], `${String(resourceId)} 当不了歌手号`);
  }
  const state = fullHost({});
  await activate(state.ctx);
  const kept = await state.commands['ai.openDetail']({
    name: 'artist-detail',
    resourceId: ' 007 ',
  });
  assert.deepEqual(kept, { ok: true, error: '' }, '两侧空白吃掉后照样是有效号');
  assert.deepEqual(state.navigations, [{ name: 'artist-detail', resourceId: '007' }]);
});

test('ai.openDetail reports a host rejection without inventing a success', async () => {
  const state = fullHost({ navigateFail: 'Plugin is not allowed to open host pages' });
  await activate(state.ctx);
  const result = await state.commands['ai.openDetail']({
    name: 'album-detail',
    resourceId: '5566',
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /not allowed/);
  assert.equal(state.navigations.length, 1, '这条测的是「被宿主拒了」，所以宿主必须真被摸到');
  assert.equal(state.toasts.length, 1, '失败要落一条 toast，页面读不到命令返回值');
});

test('ai.openComments routes the row through the host comments page', async () => {
  const state = await readyHost();
  const result = await state.commands['ai.openComments']({ index: 0 });
  assert.deepEqual(result, { ok: true, error: '' });
  assert.equal(state.navigations.length, 1);
  const target = state.navigations[0];
  assert.equal(
    target.name,
    'song-comments',
    '宿主 0.1.17 把 song-comments 放进了白名单（上游 #94），available() 列得出就该走正门',
  );
  assert.deepEqual(
    Object.keys(target).sort(),
    ['name', 'query', 'resourceId'],
    'navigate 的入参只有四个键（EchoPluginNavigation.cpp:69-74），少传 replace 就别带',
  );
  assert.equal(
    target.resourceId,
    '72771',
    'resourceId 是歌曲号，与壳层同形（ShellController.cpp:524）',
  );
  assert.deepEqual(
    target.query,
    {
      type: 'music',
      hash: hex32('a1'),
      mixSongId: '72771',
      albumId: '5566',
      album: '惊喜',
      title: '海阔天空',
      artist: 'Beyond',
      artistId: '9527',
      cover: 'https://c/1',
    },
    '键名与取值逐条对齐 openSongPage（:498-519）；正门要 type=music —— 路由名点亮 commentTab、' +
      'type 点亮 music，两个都为真才有评论筛选条与头部动作（SongDetailPage.qml:14-15、:51-52）',
  );
  assert.deepEqual(state.toasts, [], '成功不弹 toast');
});

test('ai.openComments falls back to the song-detail side door on an old host', async () => {
  // 正门是按 `available()` 现问的，不是按宿主版本猜的：旧宿主那张表里没有 `song-comments`
  // （`EchoPluginNavigation.cpp:12-35` 白名单），硬发就是 `InvalidArgument / "Unknown host route"`，
  // 而且这道闸在授权弹窗之前（:51-53），用户看到的是「点了没反应」。侧门仍然开得出评论区，
  // 代价是那页少一整块外围 —— 所以它是兜底而不是并列方案（见 README 局限 24 与 H7）。
  const state = await readyHost({ routes: OLD_HOST_ROUTES });
  const result = await state.commands['ai.openComments']({ index: 0 });
  assert.deepEqual(result, { ok: true, error: '' });
  const target = state.navigations[0];
  assert.equal(target.name, 'song-detail', '问不到正门就退回侧门');
  assert.deepEqual(target.query, {
    type: 'song',
    hash: hex32('a1'),
    mixSongId: '72771',
    albumId: '5566',
    album: '惊喜',
    title: '海阔天空',
    artist: 'Beyond',
    artistId: '9527',
    cover: 'https://c/1',
  });
  // 两扇门只差路由名与 type：其余载荷同形，正门不该顺手少发几个键。
  const modern = await readyHost();
  await modern.commands['ai.openComments']({ index: 0 });
  assert.deepEqual(
    Object.keys(modern.navigations[0].query).sort(),
    Object.keys(target.query).sort(),
    '同一行在两扇门上带同样的键，只有值不同',
  );
});

test('ai.openComments reads available() as a host sequence, not a JS array', async () => {
  // 真机 2026-12-25：宿主回的是 QStringList 经 Qt 6 交来的序列对象，`Array.isArray` 判假。
  // 早先那版闸写成 `Array.isArray(routes) && routes.indexOf(...)`，在**每台**真机上恒假 ——
  // 正门永远走不到，全部退回侧门，而单测里桩回的是真数组，一条都抓不到。
  const seq = hostSequence(HOST_ROUTES);
  assert.equal(Array.isArray(seq), false, '桩本身必须不是真数组，否则这条用例演不出真机形状');
  const state = await readyHost({ routesRaw: seq });
  await state.commands['ai.openComments']({ index: 0 });
  assert.equal(
    state.navigations[0].name,
    'song-comments',
    '只有 length 与下标的序列对象，也要读得出 song-comments',
  );
  // 旧宿主的同形状表里没有那个名字，仍然退侧门 —— 闸换的是读法，不是判据。
  const old = await readyHost({ routesRaw: hostSequence(OLD_HOST_ROUTES) });
  await old.commands['ai.openComments']({ index: 0 });
  assert.equal(old.navigations[0].name, 'song-detail', '序列对象里问不到正门就退侧门');
  // 空表与「压根没回东西」都不能把跳转丢了：闸退化成侧门，用户至少还看得到评论区。
  const none = await readyHost({ routesRaw: hostSequence([]) });
  await none.commands['ai.openComments']({ index: 0 });
  assert.equal(none.navigations[0].name, 'song-detail', '空表按问不到处理');
  const empty = await readyHost({ routesRaw: null });
  const result = await empty.commands['ai.openComments']({ index: 0 });
  assert.deepEqual(result, { ok: true, error: '' }, '空值不抛，命令照样回成功');
  assert.equal(empty.navigations[0].name, 'song-detail', '问不到就当旧宿主，别把跳转丢了');
});

test('ai.openComments leaves out the facts the row does not have', async () => {
  const state = await readyHost();
  await state.commands['ai.openComments']({ index: 1 });
  assert.deepEqual(state.navigations[0].query, {
    type: 'music',
    hash: hex32('a2'),
    mixSongId: '8899',
    title: '真的爱你',
    artist: 'Beyond',
  });
});

test('ai.openComments backfills a missing song id before asking to open', async () => {
  // artistSongs 那一路的行可能压根没有数字歌曲号（id 被回填成 hash）。没有号，宿主评论页
  // 只能拿 "0" 去问（SongDetailContext.cpp:598-602），开出来是个空壳 —— 所以先补一次再说。
  const state = await readyHost();
  state.kugouCalls.length = 0;
  await state.commands['ai.openComments']({ index: 2 });
  const asked = state.kugouCalls.map((call) => call.method);
  assert.deepEqual(
    asked,
    ['songPrivileges'],
    '只问被点这一行：一次点击不该变成整单重查（与点播那条惰性补号同一条原则）',
  );
  assert.equal(state.navigations[0].resourceId, '12345', '补到的号要用上');
});

test('ai.openComments says so when a row cannot be given a song id', async () => {
  const state = await readyHost({ privilege: null });
  const result = await state.commands['ai.openComments']({ index: 2 });
  assert.equal(result.ok, false);
  assert.match(result.error, /歌曲号/);
  assert.deepEqual(state.navigations, [], '没号就别开：开出来是空的评论页，比不开更误导');
  assert.equal(state.toasts.length, 1);
});

test('row navigation commands guard the list the same way playback does', async () => {
  const empty = fullHost({});
  await activate(empty.ctx);
  for (const args of [{}, { index: 99 }, { index: 'x' }]) {
    const result = await empty.commands['ai.openComments'](args);
    assert.equal(result.ok, false);
    assert.deepEqual(empty.navigations, []);
  }
  // 空列表先判：三行都没有，「不在当前歌单里」是假话。与 ai.playOne / ai.queue.insert 的
  // 守卫顺序同形（entry.ts:420-427 对照 :576-587），所以这里三种入参都只会得到那一句。
  assert.deepEqual(
    empty.toasts.map((entry) => entry[1]),
    ['歌单是空的，先生成一份。', '歌单是空的，先生成一份。', '歌单是空的，先生成一份。'],
    '同一个状态在三条命令里必须说同一句话（与 ai.playOne / ai.queue.insert 同形）',
  );
  const filled = await readyHost();
  for (const args of [{}, { index: 99 }, { index: 'x' }, { index: -1 }]) {
    filled.kugouCalls.length = 0;
    filled.toasts.length = 0;
    const result = await filled.commands['ai.openComments'](args);
    assert.equal(result.ok, false, JSON.stringify(args) + ' 不该跳出任何页');
    assert.deepEqual(filled.navigations, [], '越界位次连宿主都不该摸到');
    assert.deepEqual(
      filled.toasts.map((entry) => entry[1]),
      ['这一行不在当前歌单里。'],
      '有列表时越界要说越界，非数字位次折成 -1 也走同一句（与 ai.playOne 的 NaN 分支同形）',
    );
    assert.deepEqual(
      filled.kugouCalls,
      [],
      '越界的位次连一次补号往返都不该花 —— 守卫必须排在 await 之前',
    );
  }
});

test('navigation commands publish no state frame', async () => {
  const state = await readyHost();
  const before = state.ui;
  await state.commands['ai.openDetail']({ name: 'artist-detail', resourceId: '9527' });
  await state.commands['ai.openComments']({ index: 0 });
  assert.equal(state.ui, before, '跳转既不排队也不改视图，就不该重投整包载荷');
});

test('the ready payload carries the artist ids the row chips need', async () => {
  // 端到端一条：DTO → toCandidate → projectRows → publicRow → ui.state。中间任何一层把 id 掉了，
  // 页面拿到的就还是那颗点不动的 chip，而单测两层各自都可能是绿的。
  const state = await readyHost();
  assert.deepEqual(state.ui.rows[0].artistLinks, [{ name: 'Beyond', id: '9527' }]);
  assert.deepEqual(
    state.ui.rows[1].artistLinks,
    [{ name: 'Beyond', id: '' }],
    '没 id 的歌手照样发这颗 chip：宿主读的是 .id 字段本身，缺键会抛（空串则只是不可点）',
  );
  assert.deepEqual(
    Object.keys(state.ui.rows[0]).sort(),
    [...HOST_ROW_KEYS].sort(),
    '加了链接字段不许把 artistRefs 本身漏进载荷',
  );
});
// ── T2/T3 补充：评论态载荷的纯函数闸 ────────────────────────────────────────
// 上面几条走的是整条命令，测的是「行有这个号就带上」。这一条测的是另一半：行里的号是脏的
// （`album_id` 可能是 MixSongID 那种带字母的串，`artists[].id` 同理）时必须**不带上**，
// 因为宿主评论页拿这些值只做显示与二次跳转，脏值传过去就是点不动的链接（数字闸在
// ShellController.cpp:512-517，「Author and album IDs come from metadata, never from name guesses」
// 那句注释在 SongDetailContext.cpp:656）。命令层的 fixture 全给的是
// 干净号，这一层不单独钉就没人拦 —— 变异探针 D4 就是这么漏过去的（见 dist/r61-mutate.mjs）。

import { canOpenComments, songCommentsTarget } from '../plugins/ai-picks/src/detail.ts';

test('songCommentsTarget drops ids that are not decimal instead of passing them through', () => {
  const dirty = songCommentsTarget(
    {
      songId: '72771',
      hash: hex32('a1'),
      albumId: 'kugou:' + 'b'.repeat(32),
      album: '惊喜',
      title: '海阔天空',
      artist: 'Beyond',
      artistRefs: [{ name: 'Beyond', id: '9527abc' }],
      cover: 'https://c/1',
    },
    false,
  );
  assert.equal(dirty.name, 'song-detail', '问不到正门（旧宿主）时退侧门，靠 type 落评论态');
  assert.equal(dirty.resourceId, '72771', 'resourceId 是歌曲号，与壳层同形（:524）');
  assert.deepEqual(
    dirty.query,
    {
      type: 'song',
      hash: hex32('a1'),
      mixSongId: '72771',
      album: '惊喜',
      title: '海阔天空',
      artist: 'Beyond',
      cover: 'https://c/1',
    },
    '脏专辑号与脏歌手号都不许进 query：留下就是开出一页点不动的链接',
  );
  const clean = songCommentsTarget(
    {
      songId: '72771',
      hash: hex32('a1'),
      albumId: '5566',
      artistRefs: [{ name: 'Beyond', id: '9527' }],
    },
    false,
  );
  assert.deepEqual(
    [clean.query.albumId, clean.query.artistId],
    ['5566', '9527'],
    '判过型的号要带上，评论页因此立刻有专辑/歌手可跳',
  );
  // navigate 的 query 每值 ≤4096（EchoPluginNavigation.cpp:66-91），越界是**整条**被拒，
  // 表现成「点了没反应」，所以钳长度而不是原样发。
  const long = songCommentsTarget(
    { songId: '72771', cover: 'x'.repeat(5000), title: 'y'.repeat(5000) },
    false,
  );
  assert.equal(long.query.cover.length, 4096, '封面按宿主上限截断');
  assert.equal(long.query.title.length, 4096);
  assert.deepEqual(
    Object.keys(songCommentsTarget({ songId: '72771' }, false)).sort(),
    ['name', 'query', 'resourceId'],
    '没有的字段就不进键：空串与缺键在宿主 hydrate 里同判（SongDetailContext.cpp:126-136）',
  );
});

test('the two comment doors differ only by route name and type', () => {
  // 正门与侧门是**同一条载荷**换了两个值：上游 #94 之后宿主两页都吃那九个键（`ShellController.cpp:498-519`
  // 与 docs/host-access.md），差别只在 `commentTab` 由路由名点亮、`music` 由 type 点亮
  // （`SongDetailPage.qml:14-15`）。把这条钉住，是为了以后给某一扇门补键时不会只补一半。
  const item = {
    songId: '72771',
    hash: hex32('a1'),
    albumId: '5566',
    album: '惊喜',
    title: '海阔天空',
    artist: 'Beyond',
    artistRefs: [{ name: 'Beyond', id: '9527' }],
    cover: 'https://c/1',
  };
  const full = songCommentsTarget(item, true);
  const side = songCommentsTarget(item, false);
  assert.equal(full.name, 'song-comments', '正门：路由名点亮 commentTab');
  assert.equal(
    full.query.type,
    'music',
    '正门的 type 必须是 music，否则 music 变假、外围那块又没了',
  );
  assert.equal(side.name, 'song-detail');
  assert.equal(side.query.type, 'song');
  assert.equal(full.resourceId, side.resourceId);
  const rest = (q) =>
    Object.keys(q)
      .filter((key) => key !== 'type')
      .sort()
      .map((key) => key + '=' + q[key])
      .join('&');
  assert.equal(rest(full.query), rest(side.query), '除 type 外两扇门发的是同一份载荷');
});

test('no text exit splits a surrogate pair at its own budget', async () => {
  // R67 D-10：这五把尺子以前各切各的 UTF-16 码元（`queue.ts` clip / `view.ts` cut 与那把 hash /
  // `kugou.ts` clampText / `detail.ts` clip / `entry.ts` 的 16 字主语），表情或生僻扩展汉字正好
  // 压在上界时会留下孤立高位代理：界面末尾一个豆腐块，`detail.ts` 那条还会把残缺码位原样送进宿主
  // 路由，收藏那条路送进用户真实收藏夹。现在都吃 `text.ts` 那一把码点尺。
  // 逐出口钉两件事：结尾不是孤立高代理；BMP 串的截断结果与旧尺子逐字相同（口径只多了「不许劈半」）。
  const orphan = /[\uD800-\uDBFF]$/;
  const astralTitle = queueTitleFor(
    { artists: ['a'.repeat(30) + '😀'.repeat(6)], songs: [], lang: '' },
    '',
  );
  assert.equal(Array.from(astralTitle).length, 40, '队列标题仍然只留 40 个字符');
  assert.ok(!orphan.test(astralTitle), '队列标题不许以孤立高位代理收尾');
  assert.equal(astralTitle, 'AI · ' + 'a'.repeat(30) + '😀'.repeat(5));
  // 旧尺子在同样输入下的输出（当场算一遍做对照，不是抄来的断言）：劈开的就是最后那颗表情。
  assert.ok(orphan.test(('AI · ' + 'a'.repeat(30) + '😀'.repeat(6)).slice(0, 40)));
  const row = projectRows([cand({ title: 'b'.repeat(159) + '😀😀' })])[0];
  assert.equal(Array.from(row.title).length, 160, '行内标题仍按 160 个字符收');
  assert.ok(!orphan.test(row.title), '行内标题不许以孤立高位代理收尾');
  assert.equal(clampText('x'.repeat(20) + '😀', 21), 'x'.repeat(20) + '😀');
  assert.ok(orphan.test(('x'.repeat(20) + '😀').slice(0, 21)), '对照：旧尺子在这一刀上会劈开');
  const target = songCommentsTarget({ songId: '72771', title: 'd'.repeat(4095) + '😀😀' }, false);
  assert.ok(!orphan.test(target.query.title), '发给宿主路由的 title 不许带残缺码位');
  assert.equal(Array.from(target.query.title).length, 4096, '宿主那把 4096 的上界没挪');
  // 反向对照：纯 BMP（ASCII 与汉字，码元数等于码点数）时结果与旧尺子逐字相同 —— 这条闸没换算法。
  assert.equal(projectRows([cand({ title: '中'.repeat(200) })])[0].title, '中'.repeat(160));
  assert.equal(clampText('啊'.repeat(70), 64), '啊'.repeat(64));
  assert.equal(
    queueTitleFor({ artists: ['国'.repeat(50)], songs: [], lang: '' }, ''),
    'AI · ' + '国'.repeat(35),
  );
  // 本来就残缺的串我们不替它修（那是另一件事），只保证不再由裁剪**造**出残缺。
  assert.equal(clampText('x'.repeat(20) + '\uD83D', 21), 'x'.repeat(20) + '\uD83D');
  // 源头闸：五处出口现在必须真的走同一把尺，谁退回各自的 `slice(0, max)` 就在这里失败。
  const rulers = ['queue.ts', 'view.ts', 'kugou.ts', 'detail.ts', 'entry.ts'];
  const srcs = await Promise.all(
    rulers.map((name) =>
      readFile(new URL('../plugins/ai-picks/src/' + name, import.meta.url), 'utf8'),
    ),
  );
  srcs.forEach((text, i) => {
    assert.match(text, /clipPoints/, rulers[i] + ' 没接上共用的码点尺');
    assert.doesNotMatch(text, /\.slice\(0, max\)/, rulers[i] + ' 还在按 UTF-16 码元切');
  });
});

test('canOpenComments refuses the ids the comments page turns into 0', () => {
  for (const songId of ['', '0', '000', hex32('a3'), '1'.repeat(20), undefined, null]) {
    assert.equal(
      canOpenComments({ songId }),
      false,
      `${String(songId)} 到了评论页会被 toULongLong 折成 0，开出来是一页空评论（比不开更误导）`,
    );
  }
  // 前导零有效、两侧空白无效：`clip` 不 trim，而行上的 songId 早在 `kugou.ts` 的 `clampText`
  // 里 trim 过，所以这里不必再宽一道（与入队侧同一条闸，收紧只会多出第三种口径）。
  assert.equal(canOpenComments({ songId: '007' }), true, '前导零宿主 parse 得 7，不算脏号');
  assert.equal(canOpenComments({ songId: ' 007 ' }), false, '带空白的是没钳过的形状，宁可不开');
  assert.equal(canOpenComments(null), false);
});

test('the comments exit is the one place a hash reaches the host in its source case', () => {
  // 钉住一条可复现的形状分叉（2026-12-25 追「侧门评论区内容与宿主不同」时挖出的第二条，
  // docs/host-bug-report.md 的 H7 小节末记着取证）。上游 H7 解释的是页面**少一整块外围**，
  // 解释不了评论条目本身；这一条是插件自己的账，改哪层未定 —— 所以这条断言钉现状、不判对错。
  const UPPER = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
  // 酷狗回包是大写十六进制（宿主库里那一行 `track_key = kugou:<hash>/<HASH>` 的第二段就是它）。
  const fresh = toCandidate(
    { hash: UPPER, id: '611315678', title: '海阔天空', artist: 'Beyond', duration_ms: 326000 },
    '',
  );
  assert.equal(fresh.hash, UPPER, '源头不折叠：kugou.ts:66 的 clampText 只 trim 截断，不动大小写');
  // 落盘与读回都过 `normalizeCandidate`（cache.ts:123 强制小写），而且**写入侧**就折了 ——
  // 分叉不是「磁盘改了它」，是缓存这一层从不保留原形。
  const box = buildCacheBox({
    prompt: '',
    plan: { artists: [], songs: [], lang: '' },
    candidates: [fresh],
    savedAt: 1700000000000,
  });
  const restored = normalizeCache(box).rows[0];
  assert.equal(restored.hash, UPPER.toLowerCase(), '重启回填的那一行是小写形状');
  // 另两条出口各自折过小写（queue.ts:158、view.ts:165），所以与回填行同形，分叉不外溢到播放与高亮。
  assert.equal(toQueueTrack(fresh).hash, restored.hash, '入队载荷已经统一成小写');
  assert.equal(projectRows([fresh])[0].resourceId, 'kugou:' + restored.hash, '行键同理');
  // 只有评论载荷原样转发（detail.ts:92 的 `put(query, 'hash', clip(item.hash, 64))`），
  // 宿主那头也不折叠：SongDetailContext.cpp:128 直接取 query，SocialClient.cpp:76-77 原样发请求。
  assert.equal(songCommentsTarget(fresh, true).query.hash, UPPER);
  assert.equal(songCommentsTarget(restored, true).query.hash, restored.hash);
  assert.notEqual(
    songCommentsTarget(fresh, true).query.hash,
    songCommentsTarget(restored, true).query.hash,
    '已知分叉：同一首歌，页面刚生成与重启回填后送出两个 hash 形状。' +
      '这条哪天变成相等就是修好了，届时把它换成「四处出口同形」的不变量断言',
  );
});

// ── T4/T5：收藏（写「我喜欢的音乐」云歌单）────────────────────────────────
// 三面往返的权威形状：`userPlaylists`（找表）→ `cloudPlaylistTracks`（读表）→
// `addPlaylistTracks` / `removePlaylistTracks`（写表），判据对得上
// PlaybackLibraryActions.cpp:341-376、:605-616 与 UserPlaylistModel::likedRow :158-178。

import {
  canFavorite,
  createFavoriteIndex,
  favoriteFileId,
  favoriteKeys,
  favoriteOn,
  favoriteRead,
  favoriteShown,
  likedPlaylistId,
  loadFavorites,
  markFavorite,
  mergeTrackPage,
  trackInput,
} from '../plugins/ai-picks/src/favorite.ts';

/** 收藏侧的一条候选。默认取值把三面硬闸全过：32 位十六进制 hash、十进制非零歌曲号、非空歌名。 */
const pick = (over) =>
  Object.assign(
    {
      hash: hex32('a1'),
      title: '海阔天空',
      artist: 'Beyond',
      album: '惊喜',
      albumId: '5566',
      songId: '72771',
      cover: '',
      artistRefs: [],
      durationMs: 326000,
    },
    over || {},
  );

/**
 * 「我喜欢的音乐」那一行（`userPlaylists` 的行形状）。三条归属字段是宿主 `cloudIdAt`（:254-263）
 * 的硬判据：`kind:'owned'`、`source_code:1`、`creator_id` 等于当前账号（`fullHost` 默认 `'42'`）。
 * 用例要测「不是我的那张」时逐条覆盖它们，别指望缺省。
 */
const likedList = (over) =>
  Object.assign(
    {
      cloud_list_id: '1001',
      title: '我喜欢的音乐',
      default_kind: 2,
      kind: 'owned',
      source_code: 1,
      creator_id: '42',
    },
    over || {},
  );

/** 收藏表里的一行（`cloudPlaylistTracks`：`file_id` 在外层，`song.id` 就是 mixsongid）。 */
const likedTrack = (hash, fileId) => ({
  file_id: fileId === undefined ? '9001' : fileId,
  sort_index: 1,
  song: { id: '', hash: hash },
});

/** 互不相同的合法 hash：整页桩要用它造出几千行而不塌成一个键。 */
const hashAt = (n) => n.toString(16).padStart(32, '0');
const pageOf = (count, base) =>
  Array.from({ length: count }, (_, i) => likedTrack(hashAt(base + i), String(7000 + base + i)));

test('likedPlaylistId walks the host ladder and only trusts rows with a cloud id', () => {
  assert.equal(likedPlaylistId([], '42'), '');
  assert.equal(
    likedPlaylistId(
      [
        likedList({ cloud_list_id: '2', default_kind: 0 }),
        likedList({ cloud_list_id: '1', title: '随手收藏' }),
      ],
      '42',
    ),
    '1',
    '第一级认的是提供方显式标的默认收藏，优先级高于任何按名字的猜测',
  );
  assert.equal(
    likedPlaylistId(
      [
        likedList({ cloud_list_id: '3', title: '喜欢的英文', default_kind: 0 }),
        likedList({ cloud_list_id: '4', title: '我喜欢的音乐', default_kind: 0 }),
      ],
      '42',
    ),
    '4',
    '没有 kind==2 才按名字，且精确等于赢过包含',
  );
  assert.equal(
    likedPlaylistId(
      [
        likedList({ cloud_list_id: '5', title: '收藏的歌', default_kind: 0 }),
        likedList({ cloud_list_id: '6', title: '随手喜欢', default_kind: 0 }),
      ],
      '42',
    ),
    '6',
    '第三级只要标题含「喜欢」，与宿主同一条宽松判据',
  );
  assert.equal(
    likedPlaylistId(
      [
        likedList({ cloud_list_id: '7', title: '通勤', default_kind: 0 }),
        likedList({ cloud_list_id: '8', title: '稍后再听', default_kind: 1 }),
      ],
      '42',
    ),
    '8',
    '名字都不沾才退到 default_kind==1',
  );
  assert.equal(
    likedPlaylistId([likedList({ cloud_list_id: '9', title: '默认收藏', default_kind: 0 })], '42'),
    '9',
    '最后一级才是「默认收藏」这个标题',
  );
  // 每一级都只认带可用云歌单号的行：没有号就写不进去（宿主 cloudIdAt 同判）。
  assert.equal(
    likedPlaylistId([likedList({ cloud_list_id: '0' }), likedList({ cloud_list_id: '' })], '42'),
    '',
  );
  assert.equal(
    likedPlaylistId([likedList({ cloud_list_id: '1e9' })], '42'),
    '',
    '脏歌单号不许发给宿主的 number 闸',
  );
  assert.equal(
    likedPlaylistId(null, '42'),
    '',
    '非数组入参折成空表而不是抛：调用方是「让不让点心形」，不是「会不会崩」',
  );
  assert.equal(
    likedPlaylistId([likedList()], ''),
    '',
    '没有账号号（未登录）时一张都不认：宿主 `creatorId != currentAccountUserId()` 在同处判死',
  );
  assert.equal(
    likedPlaylistId([likedList()], '0'),
    '',
    '宿主未登录给的是字符串 "0"（EchoPluginKugou.cpp:117-118），它不等于任何 creator_id',
  );
});

test('likedPlaylistId only trusts playlists the host itself would accept', () => {
  // 三条归属判据逐字来自宿主 `UserPlaylistModel::cloudIdAt`（:254-263）：`kind=='owned'`、
  // `sourceCode==1`、`creatorId==当前账号`。少任一条宿主自己都不认这张表，我们若照旧按名字
  // 命中，就是把收藏写进**陌生人的**歌单 —— 别人的分享列表里叫「我喜欢的音乐」的多了去了。
  const mine = likedList({ cloud_list_id: '9' });
  assert.equal(likedPlaylistId([mine], '42'), '9', '基线：三条都齐就认');
  assert.equal(likedPlaylistId([likedList({ kind: 'collected' })], '42'), '', '收藏来的不是自己的');
  assert.equal(
    likedPlaylistId([likedList({ kind: 'unknown' })], '42'),
    '',
    '宿主认不出的 kind 一律不赌',
  );
  assert.equal(likedPlaylistId([likedList({ kind: undefined })], '42'), '', '缺 kind 也不放宽');
  assert.equal(
    likedPlaylistId([likedList({ source_code: 2 })], '42'),
    '',
    'source_code 非 1 不是同一套收藏',
  );
  assert.equal(
    likedPlaylistId([likedList({ source_code: null })], '42'),
    '',
    '缺 source_code 同判',
  );
  assert.equal(likedPlaylistId([likedList({ creator_id: '43' })], '42'), '', '别人的号建的表不写');
  assert.equal(likedPlaylistId([likedList({ creator_id: null })], '42'), '', '读不出归属就不动手');
  // 排序不被归属判据破坏：脏的那张即使叫得再像也要让位给属于我的那张。
  assert.equal(
    likedPlaylistId(
      [likedList({ cloud_list_id: '11', kind: 'collected' }), likedList({ cloud_list_id: '12' })],
      '42',
    ),
    '12',
    '第一张是别人的同名收藏表：宁可跳过去认领第二张，也不写别人的',
  );
  assert.equal(
    likedPlaylistId([mine], ' 42 '),
    '9',
    '账号号两端留白不影响比对（宿主给的是 QString::number，我们只 trim 自己这份）',
  );
});

test('the favourite gate is ours, not the host INT64 ceiling', () => {
  // R67 D-04：`isUsableSongId` 证的是宿主**队列**那把 `toULongLong`（上界 ULLONG_MAX），
  // 而收藏侧借它筛要发给酷狗业务接口的号，那里宿主走 `Arguments::number`
  // （`EchoPluginBusiness_p.h:45-58`）—— 除「≤19 位纯数字」外还多一条 `n > INT64_MAX` 才判死。
  // 于是 19 位且大于 INT64 的号过得了我们、过不了宿主。这条分叉是**已知且刻意保留**的：
  // 把它折进闸里会把那句「收藏没写成：InvalidArgument」换成「这首歌没有可用的歌曲号」，
  // 那是改可见结果。本用例钉住现状，免得将来有人以为 `canFavorite` 是宿主等价闸，
  // 顺手把宿主失败那条分支（`entry.ts` 的 flipFavorite 回执）当成不可达代码删掉。
  const huge = '9999999999999999999'; // 19 位，大于 INT64_MAX = 9223372036854775807
  assert.equal(isUsableSongId(huge), true, '前置：插件闸只看位数与十进制');
  assert.equal(canFavorite(pick({ songId: huge })), '', '已知边界：这把闸不替宿主判 INT64');
  // 队列侧等价的那一半也钉住：20 位是那边真会拒的形状，两侧同口径省略。
  assert.equal(isUsableSongId(huge + '9'), false, '20 位一律判死，两侧同口径');
  assert.equal(canFavorite(pick({ songId: huge + '9' })), '这首歌没有可用的歌曲号，收藏不了。');
});

test('canFavorite refuses exactly the three things the host cannot write', () => {
  assert.equal(canFavorite(pick()), '');
  assert.match(canFavorite(pick({ hash: 'zz' })), /音频指纹/);
  assert.match(canFavorite(pick({ songId: '0' })), /歌曲号/);
  assert.match(
    canFavorite(pick({ songId: hex32('a1') })),
    /歌曲号/,
    'artistSongs 回填成 hash 的那个 id 不是歌曲号（artist_audios_new.rs:300-304）',
  );
  assert.match(canFavorite(pick({ title: '   ' })), /歌名/);
  // `cloudlist::text` 的 `is_ascii_control()` 连 `\0` 一起挡（cloudlist.rs:27-31），而 `trim()` 不剥它：
  // 一条带 NUL 的歌名会让**整批** `addPlaylistTracks` 被 InvalidArgument 判死，所以在这里就拒。
  assert.match(
    canFavorite(pick({ title: '海\u0000阔天空' })),
    /歌名/,
    'NUL 不是空白，是宿主直接拒收的字符',
  );
  assert.equal(
    canFavorite(pick({ albumId: '' })),
    '',
    '专辑号缺失不拦：trackInput 会发 0，收藏侧 0 只是「不知道哪张专辑」',
  );
});

test('trackInput sends the four required keys, all of them host-readable', () => {
  assert.deepEqual(trackInput(pick({ hash: hex32('a1').toUpperCase() })), {
    title: '海阔天空',
    hash: hex32('a1'),
    albumId: '5566',
    songId: '72771',
  });
  // hash 一律小写：候选层的 hash 可能带大写，而收藏索引与酷狗比对用的都是小写十六进制。
  assert.equal(
    trackInput(pick({ albumId: 'abc' })).albumId,
    '0',
    '脏专辑号折成 0：原样递过去会被宿主 number 闸判 InvalidArgument，整笔写就被拒',
  );
  assert.deepEqual(
    Object.keys(trackInput(pick())).sort(),
    ['albumId', 'hash', 'songId', 'title'],
    '多一个键都不行：宿主 EchoPluginBusinessArguments 对读不到的入参直接判死',
  );
});

test('the liked index keys by hash and by song id, and keeps file ids in all three states', () => {
  const index = createFavoriteIndex();
  assert.deepEqual(favoriteKeys(pick({ songId: '' })), ['hash:' + hex32('a1')]);
  assert.deepEqual(
    favoriteKeys(pick()).sort(),
    ['hash:' + hex32('a1'), 'mx:72771'],
    '前缀与宿主 FavoriteSongIndex::keys 同形（:399-411），排障时两边能对同一份键',
  );
  const merged = mergeTrackPage(index, {
    revision: 'r7',
    page: {
      total: 3,
      items: [
        likedTrack(hex32('a1'), '9001'),
        { file_id: '0', song: { id: '72771', hash: hex32('a2') } },
        { file_id: '9003', song: { id: '', hash: 'not-a-hash' } },
      ],
    },
  });
  assert.deepEqual(
    merged,
    {
      filled: 3,
      total: 3,
      keys: ['hash:' + hex32('a1'), 'hash:' + hex32('a2'), 'mx:72771'],
    },
    'filled 是本页行数，keys 是本页真正落下的键 —— 整表重读收尾要靠它挑出「这页没见过」的旧落账，' +
      '所以脏 hash 那行既不计键也不许漏进键表',
  );
  assert.equal(favoriteOn(index, pick({ songId: '' })), true);
  assert.equal(favoriteFileId(index, pick({ songId: '' })), '9001');
  assert.equal(
    favoriteOn(index, pick({ hash: hex32('a2'), songId: '72771' })),
    true,
    '收藏行的 song.id 就是候选的 songId：mixsongid 同一个号',
  );
  assert.equal(
    favoriteFileId(index, pick({ hash: hex32('a2'), songId: '72771' })),
    '',
    '命中但没有文件号 = 撤不了，调用方必须能分辨这一格',
  );
  assert.equal(
    favoriteOn(index, pick({ hash: 'not-a-hash', songId: '' })),
    false,
    '脏 hash 的行不并进来（32 位十六进制之外的都不是同一首歌）',
  );
});

test('a heart only appears when that row has actually been judged', () => {
  const index = createFavoriteIndex();
  const item = pick();
  assert.equal(favoriteShown(index, item), false, '什么都没读：不画');
  assert.equal(favoriteRead(index), false, '表还没在读、也没读过 —— 这一行什么都说不出口');
  index.status = 'ready';
  index.complete = true;
  assert.equal(
    favoriteShown(index, item),
    true,
    '读到底了，没收藏也要画空心（空心才是这句判断的形状）',
  );
  assert.equal(favoriteOn(index, item), false);
  index.complete = false;
  assert.equal(
    favoriteShown(index, item),
    false,
    '没读到底时不敢断言「没收藏」：半截表里的未命中既可能在前页也可能在后页',
  );
  markFavorite(index, item, '9001');
  assert.equal(favoriteShown(index, item), true, '命中那一侧不需要读到底也敢画');
  assert.equal(favoriteOn(index, item), true);
  const loading = createFavoriteIndex();
  loading.loading = Promise.resolve();
  markFavorite(loading, item, '9001');
  assert.equal(
    favoriteShown(loading, item),
    true,
    '在途也算「读到过」：几千首的收藏表要逐页亮起心形，不能等整表读完',
  );
  assert.equal(
    favoriteShown(index, pick({ songId: '0' })),
    true,
    '补不到歌曲号的行加不了歌，但它就是那一首已收藏的歌 —— 撤销只要文件号（add_playlist_tracks ' +
      '与 remove 的入参面不同），画灰心不给撤等于把歌锁在收藏夹里',
  );
  assert.equal(
    favoriteShown(index, pick({ hash: hex32('ff'), songId: '0' })),
    false,
    '没命中又补不到歌曲号才是真的画不了：加要三闸、撤要落账，一条都不占',
  );
});

test('loadFavorites reads the liked list to the bottom and stops where the host stops', async () => {
  const host = fullHost({
    kugou: (method, args) => {
      if (method === 'userPlaylists') return { page: { total: 1, items: [likedList()] } };
      if (Number(args.page) === 1) {
        return { revision: 'r7', page: { total: 4, items: pageOf(2, 0) } };
      }
      return { revision: 'r7', page: { total: 4, items: pageOf(2, 2) } };
    },
  });
  const index = createFavoriteIndex();
  const frames = [];
  await loadFavorites(host.ctx, index, () => frames.push(Object.keys(index.files).length));
  assert.equal(index.listId, '1001');
  assert.equal(index.status, 'ready');
  assert.equal(index.complete, true);
  assert.deepEqual(frames, [2, 4], '每落一页回一次：心形逐页亮起来');
  assert.deepEqual(
    host.kugouCalls.map((call) => [call.method, call.args]),
    [
      ['userPlaylists', { page: 1, pageSize: 200 }],
      ['cloudPlaylistTracks', { id: '1001', page: 1, pageSize: 300 }],
      ['cloudPlaylistTracks', { id: '1001', page: 2, pageSize: 300 }],
    ],
    'pageSize 逐字对齐两道硬闸（user_playlist.rs:234 的 1..=200、playlist_track_all_new.rs:226 的 1..=300），且 total 一到就收手',
  );
});

test('a 50-page scan marks itself unread-to-the-bottom instead of guessing', async () => {
  const host = fullHost({
    kugou: (method) => {
      if (method === 'userPlaylists') return { page: { items: [likedList()] } };
      return { page: { items: pageOf(300, (host.kugouCalls.length - 2) * 300) } };
    },
  });
  const index = createFavoriteIndex();
  await loadFavorites(host.ctx, index);
  assert.equal(
    host.kugouCalls.filter((call) => call.method === 'cloudPlaylistTracks').length,
    50,
    '整页即「可能还有」，问到上限为止 —— 与宿主 FavoriteSongIndex 的 50 页同判（:598）',
  );
  assert.equal(index.status, 'ready');
  assert.equal(index.complete, false);
  assert.equal(
    favoriteOn(index, pick({ hash: hashAt(0), songId: '5' })),
    true,
    '第 1 页读到的命中照样算数',
  );
  assert.equal(favoriteShown(index, pick({ hash: hashAt(0), songId: '5' })), true);
  assert.equal(
    favoriteShown(index, pick({ hash: hashAt(20000), songId: '5' })),
    false,
    '没读到底的行不许断言「没收藏」：上限之外那首歌可能就在收藏夹里',
  );
});

test('a revision change mid-scan keeps the hits and drops the rest of the snapshot', async () => {
  const host = fullHost({
    kugou: (method, args) => {
      if (method === 'userPlaylists') return { page: { items: [likedList()] } };
      const page = Number(args.page);
      return {
        revision: page === 1 ? 'r1' : 'r2',
        page: { items: pageOf(300, (page - 1) * 300) },
      };
    },
  });
  const index = createFavoriteIndex();
  await loadFavorites(host.ctx, index);
  assert.equal(
    host.kugouCalls.filter((call) => call.method === 'cloudPlaylistTracks').length,
    2,
    '两页都是整页，翻页本不会停 —— 打断它的是 revision 变了',
  );
  assert.equal(index.status, 'ready');
  assert.equal(
    index.complete,
    false,
    '半截表不再自洽，别拿它断言「没收藏」（FavoriteSongIndex.cpp:580-585）',
  );
  assert.equal(favoriteOn(index, pick({ hash: hashAt(1), songId: '5' })), true, '已读到的命中保留');
  assert.equal(
    favoriteOn(index, pick({ hash: hashAt(300), songId: '5' })),
    false,
    '变号那一页不并进来',
  );
});

test('two reads opened at once share one scan', async () => {
  const host = fullHost({
    kugou: (method) => {
      if (method === 'userPlaylists') return { page: { items: [likedList()] } };
      return { page: { total: 0, items: [] } };
    },
  });
  const index = createFavoriteIndex();
  await Promise.all([loadFavorites(host.ctx, index), loadFavorites(host.ctx, index)]);
  assert.deepEqual(
    host.kugouCalls.map((call) => call.method),
    ['userPlaylists', 'cloudPlaylistTracks'],
    '打开页面、点开每一行、并发点击都共用一次整表扫描，不该变成 N 次',
  );
});

test('a failed liked-list read hides every heart and never throws', async () => {
  const host = fullHost({ kugou: () => ({ __fail: 'kugou is not running' }) });
  const index = createFavoriteIndex();
  await loadFavorites(host.ctx, index);
  assert.equal(index.status, 'failed');
  assert.match(index.error, /收藏状态没读到/);
  assert.equal(index.loading, null, '失败也要把单飞闸打开，下一次点击才补得动这次读');
  assert.equal(favoriteShown(index, pick()), false);
});

test('no liked list in the account is "don\'t draw", not "not liked"', async () => {
  const host = fullHost({
    kugou: () => ({ page: { items: [{ cloud_list_id: '20', title: '通勤' }] } }),
  });
  const index = createFavoriteIndex();
  await loadFavorites(host.ctx, index);
  assert.equal(index.status, 'failed');
  assert.match(index.error, /我喜欢的音乐/);
  assert.deepEqual(
    host.kugouCalls.map((call) => call.method),
    ['userPlaylists'],
    '问不出歌单号就不该去读曲目',
  );
});

test('the favorites band judges every row of the list', async () => {
  const state = await readyHost({
    lists: [likedList()],
    trackPages: [{ revision: 'r1', page: { total: 1, items: [likedTrack(hex32('a2'), '9002')] } }],
  });
  assert.deepEqual(
    state.ui.favorites,
    [
      { id: 'kugou:' + hex32('a1'), on: false, shown: true },
      { id: 'kugou:' + hex32('a2'), on: true, shown: true },
      { id: 'kugou:' + hex32('a3'), on: false, shown: false },
    ],
    '读到底之后：命中的亮、没命中的画空心、补不到歌曲号的第三行连心形都不画（fixture 的既定形状，见 readyHost 的 once）。心形走侧带而不占 rows 的 13 列，键是 resourceId',
  );
});

test('the liked-list preload runs after the list is on screen and once per session', async () => {
  const state = await readyHost({ lists: [likedList()] });
  assert.deepEqual(
    state.kugouCalls.map((call) => call.method),
    ['search', 'artistSongs', 'songPrivileges', 'userPlaylists', 'cloudPlaylistTracks'],
    '预读排在补号之后：先出列表再扫收藏表，用户不该为了看歌单等几千行读完',
  );
  state.kugouCalls.length = 0;
  await state.commands['ai.generate']({ prompt: '同一句再来一轮' });
  assert.deepEqual(
    state.kugouCalls.filter(
      (call) => call.method === 'userPlaylists' || call.method === 'cloudPlaylistTracks',
    ),
    [],
    '收藏是账号级事实，换一批候选只需重投影，不该再扫一遍表',
  );
});

test('ai.toggleFavorite writes the liked row and takes it back out', async () => {
  const state = await readyHost({ lists: [likedList()] });
  state.kugouCalls.length = 0;
  state.toasts.length = 0;
  assert.deepEqual(
    state.ui.favorites.map((row) => row.shown),
    [true, true, false],
  );
  const added = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.deepEqual(added, { ok: true, error: '', favorite: true });
  assert.deepEqual(
    state.kugouCalls.map((call) => [call.method, call.args]),
    [
      [
        'addPlaylistTracks',
        {
          id: '1001',
          tracks: [{ title: '海阔天空', hash: hex32('a1'), albumId: '5566', songId: '72771' }],
        },
      ],
    ],
    '索引已就绪时点一颗心只花一笔写，四键逐字对齐宿主 parsePlaylistTrackInput',
  );
  assert.deepEqual(state.toasts, [['success', '已加入收藏']]);
  assert.deepEqual(state.ui.favorites[0], { id: 'kugou:' + hex32('a1'), on: true, shown: true });
  state.toasts.length = 0;
  const removed = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.deepEqual(removed, { ok: true, error: '', favorite: false });
  assert.deepEqual(
    state.kugouCalls[1],
    { method: 'removePlaylistTracks', args: { id: '1001', files: ['77001'] } },
    '撤销发的是加歌回包给的云歌单文件号，不是歌曲号（宿主 removePlaylistTracks 收的是 files）',
  );
  assert.deepEqual(state.toasts, [['success', '已取消收藏']]);
  assert.deepEqual(state.ui.favorites[0], { id: 'kugou:' + hex32('a1'), on: false, shown: true });
});

test('every kugou business call carries exactly the keys the host reads', async () => {
  // R67 D-05：宿主 `Arguments::done()`（`EchoPluginBusiness_p.h:149-155`）对**任何没被读过的入参键**
  // 置 valid=false —— 多发一键与少发一键都是整笔 InvalidArgument，而且「多了一个键」在 tsc 里是
  // 合法对象字面量、在按值断言的用例里也常常看不见。这里把七条出参的**键集合**逐个钉成闭集：
  // 改调用点（加键、改名、换分页参数）必然先在这里红，逼改动去对一次宿主源码而不是靠运气。
  const state = await readyHost({ lists: [likedList()] });
  await state.commands['ai.toggleFavorite']({ index: 0 });
  await state.commands['ai.toggleFavorite']({ index: 0 });
  const shapes = {};
  for (const call of state.kugouCalls) {
    const keys = Object.keys(call.args).sort().join(',');
    if (shapes[call.method] && shapes[call.method] !== keys)
      assert.fail(
        call.method + ' 在同一次装载里发出了两种键集合：' + shapes[call.method] + ' / ' + keys,
      );
    shapes[call.method] = keys;
  }
  assert.deepEqual(
    shapes,
    {
      search: 'keyword,kind,page,pageSize',
      artistSongs: 'artistId,page,pageSize,sort',
      songPrivileges: 'resources',
      userPlaylists: 'page,pageSize',
      cloudPlaylistTracks: 'id,page,pageSize',
      addPlaylistTracks: 'id,tracks',
      removePlaylistTracks: 'files,id',
    },
    '少一种方法 = 那条路断了，多一个键 = 宿主整笔判死，两种都要在这里失败',
  );
  // 嵌进去的那两层同样有必填形状：`resources[]` 只带 hash，`tracks[]` 是宿主四键一字不差。
  const priv = state.kugouCalls.find((call) => call.method === 'songPrivileges');
  assert.ok(priv.args.resources.length > 0, '前置：这一轮确实问过 privilege');
  for (const entry of priv.args.resources)
    assert.deepEqual(Object.keys(entry), ['hash'], 'privilege 的每一项只发 hash');
  const add = state.kugouCalls.find((call) => call.method === 'addPlaylistTracks');
  assert.deepEqual(Object.keys(add.args.tracks[0]).sort(), ['albumId', 'hash', 'songId', 'title']);
});

test('a duplicate add is a success that explains itself, not a failure', async () => {
  const state = await readyHost({
    lists: [likedList()],
    addOutcomes: [{ resource_code: 206, file_id: 0 }],
  });
  state.toasts.length = 0;
  const result = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(result.ok, true, '206 是「本就在收藏夹里」，报失败就是把事实说反');
  assert.equal(result.favorite, true);
  assert.deepEqual(state.toasts, [['info', '这首歌已经在收藏夹里了。']]);
  assert.equal(state.ui.favorites[0].on, true);
  assert.equal(
    state.kugouCalls.filter((call) => call.method === 'removePlaylistTracks').length,
    0,
    'fileid=0 不是文件号，不能拿它发一笔注定被 cloudlist::id 判死的撤销',
  );
});

test('a rejected song code is reported verbatim and leaves the heart alone', async () => {
  const state = await readyHost({
    lists: [likedList()],
    addOutcomes: [{ resource_code: 501, file_id: 0 }],
  });
  state.toasts.length = 0;
  const result = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.deepEqual(result, { ok: false, error: '收藏失败（歌曲错误码 501）。', favorite: false });
  assert.deepEqual(state.toasts, [['danger', '收藏失败（歌曲错误码 501）。']]);
  assert.equal(
    state.ui.favorites[0].on,
    false,
    '被拒的写不许在本地落账：心形亮着而库里没有，比不亮更难发现',
  );
});

test('undoing a hit without a file id reloads the list first, then removes', async () => {
  const pages = [];
  const state = await readyHost({
    lists: [likedList()],
    trackPages: pages,
    addOutcomes: [{ resource_code: 206, file_id: 0 }],
  });
  await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(state.ui.favorites[0].on, true, '206 之后：在收藏夹里，但没有文件号');
  state.kugouCalls.length = 0;
  pages.push({ revision: 'r2', page: { total: 1, items: [likedTrack(hex32('a1'), '9123')] } });
  const removed = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.deepEqual(removed, { ok: true, error: '', favorite: false });
  assert.deepEqual(
    state.kugouCalls.map((call) => call.method),
    ['cloudPlaylistTracks', 'removePlaylistTracks'],
    '缺文件号先补读一遍（宿主 toggleFavoriteTrack :356-361 的 ensureLoaded(true) 同一条绕路）；歌单号已经知道就不再问 userPlaylists',
  );
  assert.deepEqual(
    state.kugouCalls[1].args,
    { id: '1001', files: ['9123'] },
    '补到号之后撤的是真文件号，不是本地猜的',
  );
});

test('when a reload still cannot undo it the command says so instead of pretending', async () => {
  const gone = [];
  const first = await readyHost({
    lists: [likedList()],
    trackPages: gone,
    addOutcomes: [{ resource_code: 206, file_id: 0 }],
  });
  await first.commands['ai.toggleFavorite']({ index: 0 });
  first.toasts.length = 0;
  gone.push({ revision: 'r2', page: { total: 0, items: [] } });
  const removed = await first.commands['ai.toggleFavorite']({ index: 0 });
  assert.deepEqual(
    removed,
    { ok: true, error: '这首歌已经不在收藏夹里了。', favorite: false },
    '重读之后它不在了 = 已经取消过，是成功不是失败',
  );
  assert.deepEqual(first.toasts, [['info', '这首歌已经不在收藏夹里了。']]);
  assert.deepEqual(first.ui.favorites[0], { id: 'kugou:' + hex32('a1'), on: false, shown: true });

  const stuck = [];
  const second = await readyHost({
    lists: [likedList()],
    trackPages: stuck,
    addOutcomes: [{ resource_code: 206, file_id: 0 }],
  });
  await second.commands['ai.toggleFavorite']({ index: 0 });
  second.toasts.length = 0;
  stuck.push({ revision: 'r2', page: { total: 1, items: [likedTrack(hex32('a1'), '0')] } });
  const result = await second.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(result.ok, false);
  assert.match(result.error, /没有文件号/);
  assert.equal(result.favorite, true, '撤不掉就还是已收藏，别把心形说成已经取消');
  assert.equal(
    second.kugouCalls.filter((call) => call.method === 'removePlaylistTracks').length,
    0,
    '拿不到号就不发注定无效的撤销',
  );
});

/**
 * 加歌**成功**却拿回 `file_id: 0`（重复添加那一族形状在 `resource_code:1` 下也会出现）。这个 0 要是
 * 被当成「可撤销的号」存进索引，下一笔撤销就注定被 `cloudlist::id` 判死（cloudlist.rs:20-26）——
 * 用户听到的是「取消不了」，而真相是「这条记录压根没有号，得重读」。所以写进去之前也过同一道闸，
 * 走的是上面那条「强制重读再判」的路。变异探针 F7（`usableId` 换成 `asId`）就钉在这条上。
 */
test('a successful add with file_id 0 is stored as no-file-id, never as a removal target', async () => {
  const pages = [];
  const state = await readyHost({
    lists: [likedList()],
    trackPages: pages,
    addOutcomes: [{ resource_code: 1, file_id: '0' }],
  });
  const added = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.deepEqual(added, { ok: true, error: '', favorite: true }, '写入本身是成功的，别报成失败');
  pages.push({ revision: 'r1', page: { total: 1, items: [likedTrack(hex32('a1'), '0')] } });
  state.kugouCalls.length = 0;
  state.toasts.length = 0;
  const again = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(again.ok, false);
  assert.match(again.error, /没有文件号/);
  assert.equal(again.favorite, true, '撤不掉就还是已收藏，不许把心形说成已经取消');
  assert.deepEqual(
    state.kugouCalls.map((call) => call.method),
    ['cloudPlaylistTracks'],
    '要的是「重读一遍再判」，不是把 0 当文件号发给宿主',
  );
  assert.deepEqual(state.toasts, [['danger', again.error]]);
});

test('an account without a liked list keeps the hearts off and says why on click', async () => {
  const state = await readyHost();
  assert.deepEqual(
    state.ui.favorites.map((row) => row.shown),
    [false, false, false],
    '没登录、没有收藏表都不画心形：猜错的方向是「已收藏」却显示成空心',
  );
  state.toasts.length = 0;
  state.kugouCalls.length = 0;
  const result = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(result.ok, false);
  assert.match(result.error, /我喜欢的音乐/);
  assert.deepEqual(state.toasts, [['danger', result.error]]);
  assert.deepEqual(
    state.kugouCalls.map((call) => call.method),
    ['userPlaylists'],
    '停在 failed 不是终态：点击会补问一次，用户在宿主里刷新歌单之后这里就通了',
  );
});

test('a row that can never be favorited never shows a heart and never reaches the host', async () => {
  const state = await readyHost({ lists: [likedList()] });
  assert.deepEqual(
    state.ui.favorites.map((row) => row.shown),
    [true, true, false],
    '第 3 行出生时没数字歌曲号、补号那一问又不给（readyHost 的 once），没号的行画不出心形',
  );
  state.kugouCalls.length = 0;
  state.toasts.length = 0;
  const result = await state.commands['ai.toggleFavorite']({ index: 2 });
  assert.equal(result.ok, false);
  assert.match(result.error, /歌曲号/);
  assert.deepEqual(state.kugouCalls, [], '硬闸排在所有往返之前，连补读都不触发');
  assert.deepEqual(state.toasts, [['danger', result.error]]);
});

test('ai.toggleFavorite guards the index exactly like the other row commands', async () => {
  const empty = fullHost({});
  await activate(empty.ctx);
  for (const args of [{}, { index: 0 }, { index: 'x' }]) {
    const result = await empty.commands['ai.toggleFavorite'](args);
    assert.equal(result.ok, false, JSON.stringify(args));
  }
  assert.deepEqual(
    empty.toasts.map((entry) => entry[1]),
    ['歌单是空的，先生成一份。', '歌单是空的，先生成一份。', '歌单是空的，先生成一份。'],
    '同一个状态在三条命令里必须说同一句话（与 ai.playOne / ai.openComments 同形）',
  );
  assert.deepEqual(empty.kugouCalls, [], '空列表连一次收藏往返都不该花');
  const filled = await readyHost({ lists: [likedList()] });
  for (const args of [{}, { index: 99 }, { index: 'x' }, { index: -1 }]) {
    filled.kugouCalls.length = 0;
    filled.toasts.length = 0;
    const result = await filled.commands['ai.toggleFavorite'](args);
    assert.equal(result.ok, false, JSON.stringify(args) + ' 不该被当成第 0 行');
    assert.deepEqual(filled.kugouCalls, [], '越界位次一次往返都不该花');
    assert.deepEqual(
      filled.toasts.map((entry) => entry[1]),
      ['这一行不在当前歌单里。'],
    );
  }
});

test('one favorite at a time: a second click while the write is in flight is refused', async () => {
  const state = await readyHost({ lists: [likedList()], holdAdd: true });
  state.toasts.length = 0;
  const pending = state.commands['ai.toggleFavorite']({ index: 0 });
  const second = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.deepEqual(
    second,
    { ok: false, error: '上一次收藏还没落地，等它一下。', favorite: false },
    'add / remove 交叉之后，回包就不对应任何一颗心了',
  );
  assert.equal(
    state.kugouCalls.filter((call) => call.method === 'addPlaylistTracks').length,
    1,
    '连点不许排出一串写',
  );
  assert.equal(state.ui.favorites[0].on, false, '在途那笔还没落账，心形不该先亮');
  state.heldKugou[0].settle({ outcomes: [{ resource_code: 1, file_id: '9100' }] });
  assert.deepEqual(await pending, { ok: true, error: '', favorite: true });
  assert.deepEqual(state.ui.favorites[0], { id: 'kugou:' + hex32('a1'), on: true, shown: true });
  const third = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(third.favorite, false, '放行之后写闸要重新打开，否则一颗心一辈子只点得动一次');
});

test('a favorite that lands after the list was cleared keeps quiet', async () => {
  const state = await readyHost({ lists: [likedList()], holdAdd: true });
  const pending = state.commands['ai.toggleFavorite']({ index: 0 });
  state.commands['ai.reset']({});
  state.toasts.length = 0;
  state.heldKugou[0].settle({ outcomes: [{ resource_code: 1, file_id: '9100' }] });
  assert.deepEqual(await pending, { ok: false, error: '这一轮已经作废。' });
  assert.deepEqual(
    state.toasts,
    [],
    '用户已经看不见那一行了，此时报「已加入收藏」就是在说一件看不见的事',
  );
  assert.deepEqual(state.ui.favorites, [], '清空之后的载荷不该还挂着上一批行的标记');
  await state.commands['ai.generate']({ prompt: '同一句再来一轮' });
  assert.equal(
    state.ui.favorites.filter((row) => row.on).length,
    1,
    '作废的是这一轮的回声，不是那笔写：收藏是账号级事实，重新生成时它该亮着',
  );
});

/* ==================== R61 交叉审查后的补牙（第二轮） ==================== */

test('a write the host refuses to even run comes back as a danger toast, not a rejected promise', async () => {
  // 分两条路：`addOutcomes` 的 resource_code 是「接了单、逐项拒」；这一条是宿主连单都不接
  // （InvalidArgument / Unavailable），`awaitOperation` 直接抛。旧实现全程无 catch，
  // 这个 rejection 会一路抛回 QML —— 用户面对静默，页面也不重投影。
  const state = await readyHost({ lists: [likedList()] });
  state.conf.failAdd = '业务通道不可用';
  state.toasts.length = 0;
  const result = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.favorite, false, '没写成的收藏不许反过来报状态');
  assert.match(result.error, /收藏没写成：业务通道不可用/);
  assert.deepEqual(
    state.toasts.map((entry) => entry[1]),
    ['收藏没写成：业务通道不可用'],
    '这一条必须有声：命令回执页面不弹，静默就等于按钮坏了',
  );
  assert.equal(state.ui.favorites[0].on, false, '被拒的写不许在本地落账');
  state.conf.failAdd = undefined;
  const retry = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(retry.ok, true, '抛出去那一趟必须把写闸放开，否则一颗心一辈子只点得动一次');
});

test('a refused undo keeps the heart lit instead of pretending it worked', async () => {
  const state = await readyHost({ lists: [likedList()] });
  await state.commands['ai.toggleFavorite']({ index: 0 });
  state.conf.failRemove = '账号掉线';
  state.toasts.length = 0;
  const result = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.favorite, true, '撤销没落地，这一行就还在收藏夹里');
  assert.equal(
    state.ui.favorites[0].on,
    true,
    '请求没落地就先把心熄灭，是拿一次失败改写了用户的事实',
  );
  assert.deepEqual(
    state.toasts.map((entry) => entry[1]),
    ['收藏没写成：账号掉线'],
  );
});

test('a reload that cannot answer during an undo says so instead of flipping the verdict', async () => {
  // 撤销「命中却没文件号」那一格要先重读整表。旧实现读完不看脸色：重读失败（`files` 已空、
  // `status='failed'`）时它照样回 ok:true +「已经不在收藏夹里了」—— 一次网络抖动把取消收藏
  // 翻成了重新收藏。
  const state = await readyHost({
    lists: [likedList()],
    addOutcomes: [{ resource_code: 206, file_id: 0 }],
  });
  await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(state.ui.favorites[0].on, true, '206 之后：在收藏夹里，但没有文件号');
  state.conf.failTracks = '接口超时';
  const result = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.favorite, true, '问不到就不许改口');
  assert.match(result.error, /收藏状态没读到/);
  assert.equal(state.ui.favorites[0].on, true, '读失败那一趟不许把落账一起清掉');
});

test('the host total outranks a full page when deciding whether to keep paging', async () => {
  // 判停顺序与宿主 `acceptCachedPage`（FavoriteSongIndex.cpp:599）一致：`total` 说话优先，
  // 「本页满了」只是没有 total 时的回落。这条桩是 total 说「就 3 首」而回包塞满 300 行 ——
  // 顺序写反（先看整页）就会一路翻到 50 页上限，然后把一页都没有的页当成读到底。
  const host = fullHost({
    kugou: (method) => {
      if (method === 'userPlaylists') return { page: { items: [likedList()] } };
      return { revision: 'r7', page: { total: 3, items: pageOf(300, 0) } };
    },
  });
  const index = createFavoriteIndex();
  await loadFavorites(host.ctx, index);
  assert.equal(
    host.kugouCalls.filter((call) => call.method === 'cloudPlaylistTracks').length,
    1,
    'total 到了就该收手，300 行的整页不算「还有下一页」',
  );
  assert.equal(index.complete, true);
  assert.equal(index.status, 'ready');
});

test('a second scan never blanks the hearts it already lit', async () => {
  // 旧实现一进门就 `files = {}` 并落下 `complete`：强制重读那几十页往返里整片心形一起熄灭。
  // 现在读期间只并不改、收尾才裁 —— 但收尾必须照旧裁（`dist/r61-mutate.mjs` 的 F10 钉的就是
  // 「重读结束时旧落账要被回包覆盖」），所以在途帧与收尾帧要一起断。
  const host = fullHost({
    kugou: (method) => {
      if (method === 'userPlaylists') return { page: { items: [likedList()] } };
      return { __hold: true };
    },
  });
  const index = createFavoriteIndex();
  index.status = 'ready';
  index.complete = true;
  markFavorite(index, pick(), '9001');
  const second = loadFavorites(host.ctx, index);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(index.listId, '1001', '前置条件：这一趟已经解出表、停在第一页往返上');
  assert.equal(favoriteOn(index, pick()), true, '第二趟在途时旧账不许先抹掉');
  assert.equal(favoriteShown(index, pick()), true, '投影必须单调：点亮过的心不能在往返里塌一片');
  assert.equal(index.complete, true, '半截表说不出口，也不许把上一趟「读到底」的结论抹掉');
  host.heldKugou[host.heldKugou.length - 1].settle({
    revision: 'r7',
    page: { total: 0, items: [] },
  });
  await second;
  assert.equal(favoriteOn(index, pick()), false, '读到底的回包说它不在库里，这时才裁');
  assert.equal(index.complete, true);
});

test('numeric host payloads still drive the favorites chain', async () => {
  // 宿主把 `id`/`*_id`/`*_ids` 的整数折成串递给插件（EchoPluginKugou.cpp:34-38），但 `revision`
  // 不在这三个键名里 —— Rust 侧它是 `Option<u64>`（playlist_track_all_new.rs:87），到插件手上就是
  // JS number。`asId` 的 number 支是唯一的接头：删掉它整表换代判定永久失效（:392 两边都空），
  // 245 条用例一条都不红。
  const host = fullHost({
    kugou: (method, args) => {
      if (method === 'userPlaylists')
        return { page: { items: [likedList({ cloud_list_id: 1001 })] } };
      const page = Number(args.page);
      return page === 1
        ? { revision: 7, page: { total: 2, items: [likedTrack(hex32('a1'), 9100)] } }
        : { revision: 8, page: { total: 2, items: [likedTrack(hex32('a2'), 9101)] } };
    },
  });
  const index = createFavoriteIndex();
  await loadFavorites(host.ctx, index);
  assert.equal(index.listId, '1001', '数字云单号也接得住（宿主会串化，这里是不赌形状）');
  assert.equal(index.complete, false, '第 2 页 revision 从 7 变 8：快照不再自洽，不许说读到底');
  assert.equal(favoriteFileId(index, pick({ hash: hex32('a1'), songId: '72771' })), '9100');
  assert.equal(
    favoriteOn(index, pick({ hash: hex32('a2'), songId: '8899' })),
    false,
    '换代那一页整页作废（break 在并表之前，与宿主同判），第 2 页的 a2 落不进来',
  );
});

test('an undo built from numeric host ids still sends strings', async () => {
  const state = await readyHost({
    lists: [likedList({ cloud_list_id: 1001 })],
    trackPages: [{ revision: 7, page: { total: 1, items: [likedTrack(hex32('a1'), 9100)] } }],
  });
  const result = await state.commands['ai.toggleFavorite']({ index: 0 });
  assert.deepEqual(result, { ok: true, error: '', favorite: false });
  assert.deepEqual(
    state.kugouCalls
      .filter((call) => call.method === 'removePlaylistTracks')
      .map((call) => call.args),
    [{ id: '1001', files: ['9100'] }],
    '数字表号与数字文件号都得串化后再发：宿主 parse 侧收的是 cloudlist::id 认得的十进制串',
  );
});

test('an account switch re-resolves the liked list instead of writing into the old one', async () => {
  // 换号是收藏这条链上唯一「静默写错地方」的入口：`ctx.kugou.account` 是每次现取的值
  // （EchoPluginKugou.cpp:115-120），宿主自己那侧靠 `sessionRevision` 兜（UserPlaylistModel.cpp:255），
  // 我们读不到它，只能在解表号时按账号自证。
  const state = await readyHost({ lists: [likedList()], userId: '42' });
  assert.equal(state.ctx.kugou.account.userId, '42');
  const other = fullHost({
    kugou: (method) =>
      method === 'userPlaylists' ? { page: { items: [likedList({ creator_id: '77' })] } } : {},
    userId: '77',
  });
  const index = createFavoriteIndex();
  await loadFavorites(other.ctx, index);
  assert.equal(index.listId, '1001', '换号后按新账号重新解表');
  assert.equal(index.status, 'ready');
  // 宿主在退出登录时把 userId 直接给成 "0"（EchoPluginKugou.cpp:115-120），而 `loggedIn` 不是同一处
  // 算出来的 —— 老宿主或只报号不报旗标的形态都可能「旗标说在线、号却是 0」。这张表不属于任何人，
  // 解出号来就是往陌生人的「我喜欢的音乐」里写。`accountUserId` 那三条判死缺一条都会漏。
  for (const account of [
    { userId: '0', loggedIn: false },
    { userId: '0', loggedIn: true },
    { userId: 0 },
    { userId: '' },
  ]) {
    const loggedOut = createFavoriteIndex();
    await loadFavorites(
      Object.assign({}, other.ctx, {
        kugou: Object.assign({}, other.ctx.kugou, { account: account }),
      }),
      loggedOut,
    );
    assert.equal(
      loggedOut.status,
      'failed',
      '账号号是 0 / 空时不许猜任何一张表：' + JSON.stringify(account),
    );
    assert.match(loggedOut.error, /没登录/);
  }
});

test('openComments refuses to jump when the list changed while it was fetching the id', async () => {
  // 这条守卫挡的不是脏状态而是跳错页：补号往返期间用户清空或换单，手上这个 candidate 已经不
  // 在屏幕上了，照旧 navigate 就是把宿主路由开到一页看不见评论的页面上。
  const state = await readyHost({ lists: [] });
  state.conf.holdPrivilege = true;
  state.navigations.length = 0;
  const pending = state.commands['ai.openComments']({ index: 2 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  state.commands['ai.reset']({});
  const held = state.heldKugou[state.heldKugou.length - 1];
  assert.ok(held, '前置条件：补号那趟确实停在未决态');
  held.settle([{ hash: hex32('a3'), language: '粤语', song_id: '12345' }]);
  assert.deepEqual(
    await pending,
    { ok: false, error: '这一轮已经作废。' },
    '作废的一轮不许再报成功',
  );
  assert.deepEqual(
    state.navigations,
    [],
    '清空之后的迟到回包不许把宿主路由跳走（用户此刻看的是空页）',
  );
});

test('a play whose late id lands after the list was reset never sends a holed queue', async () => {
  // `play()` 的注释承诺「换单那一枪由 epoch 闸兜住」，写回与整队都在闸之前就是空话：那一趟会把
  // 带着洞的数组整批发给宿主，新表当场被上一批候选覆盖。
  const state = await readyHost({ lists: [] });
  state.conf.holdPrivilege = true;
  const pending = state.commands['ai.playOne']({ index: 2 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  state.commands['ai.reset']({});
  state.calls.length = 0;
  const held = state.heldKugou[state.heldKugou.length - 1];
  assert.ok(held, '前置条件：补号那趟确实停在未决态');
  held.settle([{ hash: hex32('a3'), language: '粤语', song_id: '12345' }]);
  assert.deepEqual(await pending, { ok: false, error: '这一轮已经作废。', code: '' });
  assert.equal(state.calls.length, 0, '作废的一轮一次整队都不许发');
  assert.deepEqual(state.ui.rows, [], '清空之后的载荷也不该被迟到回包重新填满');
  assert.equal(state.ui.count, 0);
});

test('an undo does not have to pass the gates that adding needs', async () => {
  // 加歌要 32 位十六进制 hash + 可用十进制歌曲号 + 非空歌名（`playlist_tracks_add.rs:103` 那三条），
  // 撤销发的却是 `files`（云歌单文件号），候选本身够不够格与它无关。两条闸一旦合写一处，
  // 真机表现就是「红心亮着、点下去回一句『这首歌没有可用的歌曲号』，歌永远撤不掉」。
  const state = await readyHost({
    lists: [likedList()],
    trackPages: [{ revision: 'r1', page: { total: 1, items: [likedTrack(hex32('a3'), '9300')] } }],
  });
  assert.deepEqual(
    state.ui.favorites[2],
    { id: 'kugou:' + hex32('a3'), on: true, shown: true },
    '补不到歌曲号的行，账上有文件号就该点亮且点得动',
  );
  state.kugouCalls.length = 0;
  const result = await state.commands['ai.toggleFavorite']({ index: 2 });
  assert.deepEqual(result, { ok: true, error: '', favorite: false });
  assert.deepEqual(
    state.kugouCalls.map((call) => [call.method, call.args]),
    [['removePlaylistTracks', { id: '1001', files: ['9300'] }]],
    '撤销只花一笔 remove，不该先撞加歌闸再回一句拒绝',
  );
});

test('a write that lands mid-scan survives the closing prune', async () => {
  // 收尾那一刀（:409-411）裁的是「本轮回包没出现的键」。若扫描途中插进一笔本地写，那行往往
  // 还没被酷狗回进表里，旧快照把它当「不在库里」裁掉 → 刚 toast 完「已加入收藏」的红心自己熄灭。
  // 判据是 `index.localSeq` 没动过；改成不看（F10c）这条必须红。
  const host = fullHost({
    kugou: (method) => {
      if (method === 'userPlaylists') return { page: { items: [likedList()] } };
      return { __hold: true };
    },
  });
  const index = createFavoriteIndex();
  index.status = 'ready';
  const scan = loadFavorites(host.ctx, index);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(index.listId, '1001', '前置条件：这一趟已经解出表、停在第一页往返上');
  markFavorite(index, pick({ hash: hex32('a9'), songId: '60001' }), '9500');
  host.heldKugou[host.heldKugou.length - 1].settle({
    revision: 'r1',
    page: { total: 1, items: [likedTrack(hex32('a1'), '9100')] },
  });
  await scan;
  assert.equal(index.complete, true, '这一趟本身是读到底了');
  assert.equal(
    favoriteFileId(index, pick({ hash: hex32('a9'), songId: '60001' })),
    '9500',
    '扫描期间落账的那颗心不能被扫描前的旧快照抹灭',
  );
  assert.equal(
    favoriteOn(index, pick({ hash: hex32('a2'), songId: '60002' })),
    false,
    '没写过的空键照旧要裁 —— 这条闸不是「干脆别裁」的挡箭牌',
  );
});

test('a write landing after disposal leaves the page alone', async () => {
  // 回收之后 `publish` 与 `say` 第一句都该回：宿主那侧页面可能已经拆了，整包 setState 只会白跑一趟
  // 1 MiB 预算，甚至把载荷推给一个正在销毁的 QML 根；那句「已加入收藏」更是对一件看不见的事发声。
  const state = await readyHost({ lists: [likedList()], holdAdd: true });
  const pending = state.commands['ai.toggleFavorite']({ index: 0 });
  const frame = state.ui;
  const noise = state.toasts.length;
  state.disposeHooks.forEach((fn) => fn());
  state.heldKugou[0].settle({ outcomes: [{ resource_code: 1, file_id: '9100' }] });
  await pending;
  assert.equal(state.ui, frame, '插件已经回收，回包之后不该再发一整包 setState');
  assert.equal(state.toasts.length, noise, '回收之后的回包连一声都不许发');
});

test('a generation landing after disposal neither paints nor speaks', async () => {
  // R67 A-2：`disposed` 原先只挡 `publish` 与 `cacheWarn`，六处排在 await 之后的 `ctx.toast.*`
  // 只有 epoch 守卫 —— 而回收钩子里没有 bump epoch（onDispose 只做两件事）。
  // 这一条走最高频的那一支：AI 预算内停用/卸载插件，在途生成随后成功落地。
  // 只挂起补语种那一趟，好让这一轮仍然能干净地跑到 ready（同 `a cache read released mid-generation`）。
  const state = fullHost({
    settings: KEYED,
    ai: AI3,
    kugou: (method, args) =>
      method === 'songPrivileges' ? { __hold: true } : beyondKugou(method, args),
  });
  const controller = createController(state.ctx);
  controller.activate();
  controller.applySettings(KEYED);
  const pending = controller.handle('ai.generate', { prompt: '来点粤语摇滚' });
  await drainMicrotasks();
  assert.ok(state.heldKugou.length, '前置：这一轮卡在补语种那一趟上');
  const noise = state.toasts.length;
  const frame = state.ui;
  state.disposeHooks.forEach((fn) => fn());
  await releaseHeldKugou(state, []);
  await pending;
  assert.equal(state.toasts.length, noise, '回收之后落地的生成不许弹那句成功回执');
  assert.equal(state.ui, frame, '回收之后落地的生成也不许重发整包状态');
});

test('a heart lit by a page that arrived mid-scan is clickable before the scan ends', async () => {
  // 收藏表几千首时是逐页读回来的（最多 50 页）。若「读到过」只认 `status === 'ready'`，
  // 整趟往返里所有行都是灰心，读完才一次性点亮 —— 用户第一分钟点每一颗都点不动。
  // `favoriteRead` 的 `index.loading !== null` 那一支就是为这一刻写的（favorite.ts:177）。
  const host = fullHost({
    kugou: (method) => {
      if (method === 'userPlaylists') return { page: { items: [likedList()] } };
      return { __hold: true };
    },
  });
  const index = createFavoriteIndex();
  const scan = loadFavorites(host.ctx, index);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const hit = pick({ hash: hex32('a1'), songId: '72771' });
  host.heldKugou[host.heldKugou.length - 1].settle({
    revision: 'r1',
    page: { total: 2, items: [likedTrack(hex32('a1'), '9100')] },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.notEqual(index.status, 'ready', '前置条件：这一趟还在途（第 2 页仍挂在未决往返上）');
  assert.equal(index.loading !== null, true, '前置条件：索引自己承认「有一趟在读」');
  assert.equal(favoriteRead(index), true, '在途也算读到 —— 命中的行此刻就能举手');
  assert.equal(favoriteOn(index, hit), true, '第一页并进来的命中立刻算数');
  assert.equal(favoriteShown(index, hit), true, '侧带此刻就该把这颗心交给页面点亮');
  host.heldKugou[host.heldKugou.length - 1].settle({
    revision: 'r1',
    page: { total: 2, items: [] },
  });
  await scan;
  assert.equal(index.status, 'ready');
});
