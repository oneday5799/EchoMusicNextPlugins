import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findQmllint } from './helpers/qt-toolchain.mjs';

const PAGE = new URL('../plugins/ai-picks/qml/PicksPage.qml', import.meta.url);
const SETTINGS = new URL('../plugins/ai-picks/qml/Settings.qml', import.meta.url);
const SETTINGS_DIALOG = new URL('../plugins/ai-picks/qml/SettingsDialog.qml', import.meta.url);
const ENTRY = new URL('../plugins/ai-picks/src/entry.ts', import.meta.url);
const ICON = new URL('../plugins/ai-picks/icon.svg', import.meta.url);

// 与 tests/helpers/qml-lint.mjs 的 `FATAL` 常量同一口径（那边的行号会随上游注释漂，认符号别认行号）：
// 只有这两类是宿主直接判加载失败的必炸项。
const FATAL = [/Could not find property/, /Syntax error/i, /Expected token/];

/**
 * 宿主 build/release/qml：EchoMusic.Controls 等类型声明在这里，缺了会退化成一片未知类型。
 * 解析顺序照 tests/miaomiao-tools-qml.test.mjs:56 —— 变量设了但目录不存在时**不回退**，直接视为没有。
 */
function resolveHostQml() {
  const configured = process.env.ECHO_HOST_QML || process.env.ECHO_QML_IMPORT_PATH;
  if (configured) return existsSync(configured) ? configured : null;
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const fallbacks = [
    path.join(repoRoot, '..', 'EchoMusicNext', 'build', 'release', 'qml'),
    'D:/Code/EchoMusicNext/build/release/qml',
  ];
  return fallbacks.find((dir) => existsSync(dir)) || null;
}

const qmllint = findQmllint();
const hostQmlDir = resolveHostQml();
const toolchainReady = Boolean(qmllint && hostQmlDir);

/** 字面锚转正则（锚点里有 `.`/`(`/`{` 这类字符，不能当模式用）。 */
function escapeRe(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 找锚点命中位置。**带词边界**：锚点以字面字符结尾时才加 —— `id: toolbar` 不许命中
 * `id: toolbarColumn`（R67 I-3 实测页面里就有这一对，无边界判定时左锚会悄悄挪到别人身上，
 * 右锚同理）。锚点以 `(`、`{`、`:` 这类非字面字符结尾时**不加**：`function sourceIndex(` 后面
 * 必然紧跟参数名，加了边界就一处也找不到。
 */
function anchorHits(source, literal) {
  const tail = /[_A-Za-z0-9]$/.test(literal) ? '(?![A-Za-z0-9_])' : '';
  const re = new RegExp(escapeRe(literal) + tail, 'g');
  const out = [];
  for (const hit of source.matchAll(re)) out.push(hit.index);
  return out;
}

/**
 * 取页面里的一段：`left` 与 `right` 都是字面锚，缺一个或顺序颠倒就是断言失效而不是悄悄放过，
 * 所以直接抛。用整体切片代替 `[\s\S]{0,N}` 的窗口正则，是为了让「把违例写法塞到块的更后面」
 * 这类变异也能被抓到（窗口正则漏得很随意）。
 * 第 5 参 `max` 是字符预算：右锚走「左锚之后的第一个命中」—— 一旦锚点漂移让右锚本来出现在左锚之前
 * （或左锚那一行被删到只剩后一处同名串），窗口会静默命中更靠后的同名锚、被撑大到圈进别的块，
 * 别的块的写法就能顶包，闸退化成恒真。预算把窗口宽度本身钉成断言：各调用点的取值 = 基线实测长度
 * + 一点余量（余量留给页面里的行内改动），实测值写在调用点注释里。**每个调用点都必须给 `max`**
 * （R67 I-3：漏了一个就等于那条的宽度承诺不存在）。
 * 左锚还要求**全文恰好一处命中**（R67 I-3）：`indexOf` 永远返回第一处，页面里合法地多出一块同名
 * 锚（工具栏拆两排、加第二个 ListView）就会让整个窗口静默挪位 —— 正向 match 读错块、反向
 * doesNotMatch 漏掉真违例，而 `max` 只在新块更大时才发现。撞上时按现有惯例**把锚点写长**
 * （带上下一行），而不是放宽这条判定。右锚只报命中数不判唯一（同一页多处同名右锚是合法形状），
 * 但把数写进错误信息，「收口收在第一处」这件事失败时可诊断。
 */
function slice(source, left, right, label, max) {
  const starts = anchorHits(source, left);
  if (starts.length !== 1) {
    throw new Error(
      `${label}: left anchor ${JSON.stringify(left)} hits ${starts.length} times (want exactly 1) ` +
        '— lengthen the anchor instead of widening the window',
    );
  }
  const start = starts[0];
  if (!max) throw new Error(`${label}: this slice has no budget, so its width is not asserted`);
  const ends = anchorHits(source, right).filter((offset) => offset > start);
  if (!ends.length) throw new Error(`${label}: closing anchor not found: ${right}`);
  const end = ends[0];
  if (end - start > max) {
    throw new Error(
      `${label}: window over budget — ${end - start} chars between anchors ${JSON.stringify(
        left,
      )} and ${JSON.stringify(right)} (budget ${max}; ${ends.length} candidate right anchors); ` +
        'the window swallowed another block',
    );
  }
  return source.slice(start, end);
}

/**
 * 剥注释后再抓结构。两步缺一不可：
 *  1. 先整段删块注释（`/*` 开、星斜杠闭，含 `/**` 文档串）。页面确实用块注释
 *     （PicksPage.qml 的 sourceIndex 与头部统计各一段），只做整行过滤的话：
 *     往页面加 `/** ListModel { } *\/` 会让 `ListModel` 的 doesNotMatch 假红；
 *     把一处 `footer: emptyFooter` 包进块注释，正向 match 会吃注释残骸假绿。
 *     开口必须是成对的 `/*` —— 少一个斜杠就不算注释，正则里那个 `/` 是字面量的一部分。
 *     未锚开口的写法（只写 `\*[s\S]*?\*\//`）在页尾出现任何块注释闭合时，会从第一个
 *     **乘法星号**起一路吃到那个 `*\/`，把中间的真代码整段削掉（R3-1 变异实测：尾部插一条
 *     块注释后源码从 628 行掉到 249 行、`delegate: SongRow {` 直接消失）。正反两例见
 *     「the comment stripper cannot eat real code」一条。
 *  2. 再删以 `//` 开头的整行注释。注释里出现「EchoViewPoolGuard」「implicitHeight」这类词
 *     是讲解为什么不能用它，不该被当成违例；反过来注释里写了对案文案也不该让断言变绿。
 * 行尾注释（`foo: 1, // 说明`）故意**不**在这里剥：那行有代码，剥掉就把代码一起削了，
 * 结构断言会全瞎。它的代价是注释里的字面串可能顶包，所以另有
 * 「page puts no trailing comment on a code line」一条前提棘轮把这种写法挡在门外。
 */
function codeOf(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

/**
 * 找出「代码行尾部挂 `//` 注释」的行号：整行注释（含 `*` 开头的块注释内行）一律放行。
 * 判定先把行内的单行引号串换成 `""` 再找 `//`，所以 `url: "https://…"` 这类字面量不再误红 ——
 * 那种误红不是「可接受的吵闹」：下一个往页面加 URL 的人会被一条与自己代码无关的闸拦住。
 * 残余风险只剩一种：注释文本里含成对引号、且引号对正好把 `//` 包住（例如 `x: 1 // 见 "a // b"`）
 * 会被放过。这种漏放的是**一条注释**而不是**一行代码**，代价只是让注释重新拿到 codeOf 那侧的
 * 顶包能力（本棘轮要求这种写法改走整行/块注释，仍然拦得住绝大多数形状），可接受。
 * 对照 codeOf（上面那个函数）：它**不**能跟着剥引号串，否则 `text: "生成歌单"` 这类字面量会被削掉、
 * 正向 match 全线失明。两处形状不同是有意的，各写各的注释。
 */
function trailingCommentLines(source) {
  const hits = [];
  source.split('\n').forEach((line, offset) => {
    const text = line.trim();
    if (!text || text.startsWith('//') || text.startsWith('/*') || text.startsWith('*')) return;
    const bare = line.replace(/"[^"]*"|'[^']*'/g, '""');
    if (bare.includes('//')) hits.push(offset + 1);
  });
  return hits;
}

/**
 * 把某一类型的**每一个**实例块取出来（R67 I-1）：`TypeName {` 命中后按大括号配对收口。
 * 用它替掉「四个 id 逐个点名」的写法 —— 后者是闭集，第五个输入位只要不叫那四个名字就完全
 * 不受约束（不给 `Layout.fillWidth` 也全绿），而用例头注写的「逐个钉」会让人以为它管得住新增。
 * 已知残余：字符串字面量里出现裸 `{`/`}` 会把配对数错（页面里没有这种串，且本函数只服务
 * 「块内含某属性」这一种判定，数错一格最多让内含判定早收或晚收，不会假绿成恒真 —— 调用点
 * 各自还钉着块数下限，空集进不来）。
 */
function blocksOf(source, typeName) {
  const open = typeName + ' {';
  const out = [];
  for (const start of anchorHits(source, open)) {
    let depth = 0;
    let i = start + open.length - 1;
    for (; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (!depth) break;
      }
    }
    out.push(source.slice(start, i + 1));
  }
  return out;
}

test('page uses the host page contract and no implicit sizing', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  assert.match(source, /^EchoPluginPage \{/m);
  // 页面自己不得**声明** implicitWidth/implicitHeight（RouteHost 的 Loader 已 anchors.fill，
  // 根上设隐式尺寸会撑出空白）。读别人的 implicitHeight 是合法且必需的：宿主
  // `pageHeader.height: detailHeader.implicitHeight` 就是这个形状（BrowserPage.qml 的 `pageHeader`，
  // SongDetailHeader.qml:63 定义了它），所以闸门只拦「行首的属性声明位」。
  // 唯一的例外是页头 listTools 槽里那颗 EchoTextField：宿主自家 ArtistDetailHeader.qml:50-72 就往
  // 槽位控件上写 implicitWidth（SongDetailHeader.qml:70-74 的 ToolSlot 按 implicitWidth/Height 定
  // 尺寸，槽内控件不给宽度就量不出来）。所以闸门从「全文禁止」收窄成「全文只准这一处、且必须落在
  // 那个窗口里」—— 把 implicitWidth 挪到页根或列表上，本条照样红。
  const slotStart = source.indexOf('listTools: Component {');
  const slotEnd = source.indexOf('additionalActions: Component {', slotStart);
  assert.ok(slotStart > 0 && slotEnd > slotStart, 'the header listTools slot anchors are gone');
  const implicitDecls = [...source.matchAll(/^[ \t]*implicit(?:Width|Height)\s*:/gm)];
  assert.equal(
    implicitDecls.length,
    1,
    `implicit sizing is declared ${implicitDecls.length} times; exactly the one slot field is allowed`,
  );
  for (const hit of implicitDecls) {
    assert.ok(
      hit.index >= slotStart && hit.index < slotEnd,
      `implicit sizing is declared outside the header listTools slot (offset ${hit.index})`,
    );
  }
  const rootHead = source.slice(
    source.indexOf('EchoPluginPage {'),
    source.indexOf('EchoPluginPage {') + 700,
  );
  assert.doesNotMatch(rootHead, /implicit(?:Width|Height)\s*:/);
  // 列表模型必须是 JS 数组：宿主 SongRow.qml:120 的 `required property var artistLinks` 在
  // ListModel 下会被读成嵌套模型（delegate 拿到的不是数组而是第二个 model），歌手那行直接空白 ——
  // 依据是 BrowserPage.qml 里 "Split model strategy" 那段注释的同一结论，与它把 songList 留成 JS 数组、只给 albumGrid 用 ListModel 的分工。
  assert.doesNotMatch(source, /ListModel\s*\{/);
  assert.match(source, /model:\s*root\.rows\b/);
  assert.doesNotMatch(source, /model:\s*songModel\b/);
  // 载荷里的派生键 `songs` 已删（Task 6 Step 4）；页面回头读 state.songs 就是读 undefined。
  assert.doesNotMatch(source, /state\.songs\b/);
  assert.doesNotMatch(source, /syncSongs/);
  // 页面配色用宿主页面态，不得混入弹窗配色
  assert.doesNotMatch(source, /Theme\.floating/);
  // F1：处理器与派生函数一律重读活动态；把 root.s 这条缓存别名塞回来就得红
  assert.match(source, /(?:var|const|let) state = root\.plugin\.ui\.state;/);
  assert.doesNotMatch(source, /(?:var|const|let) state = root\.s;/);
  assert.doesNotMatch(source, /\broot\.s\b/);
  // F2：EchoSoftButton 消费的是 accent；highlighted 是 Controls 的只读状态位，赋了没人读，qmllint 也不报
  assert.doesNotMatch(source, /highlighted:\s*true/);
  // F3：类型化 color 赋 undefined 落到 invalid QVariant，不是「解绑回默认」
  assert.doesNotMatch(source, /:\s*undefined\b/);
  // 视图改动不 bump generation（Task 4 的口径：改视图只换 rowsToken），拿它当同步闸门排序就没反应
  assert.doesNotMatch(source, /state\.generation\b/);
});

/**
 * Task 6 的主体：页面挂在宿主详情页那套组件树上，而不是自绘的 ColumnLayout。
 * 每一项都是「漏了就没有这个形态」的结构件，文本抓取即可，不需要离屏渲染。
 */
test('the page is built from the host detail-page component tree', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // 模块归属按宿主目录逐个对过（D:/Code/EchoMusicNext/modules/EchoMusic/）：
  // EchoMusic.Music 有 SongRow / SongDetailHeader / SongListGeometry / SongListHeader /
  // SongSkeletonRow / SongLocateButton；本页用到的其余宿主件全在 EchoMusic.Controls
  // （EchoPageScrollContainer / EchoPageStickyHeader / EchoPageScrollBar / EchoEnter /
  // EchoDivider / EchoDetailTabs / EchoSoftButton / EchoIconButton / EchoTextField /
  // EchoButtonContent / EchoCover / EchoIcon / EchoMenu / EchoMenuEntry /
  // EchoViewPoolGuard / EchoListPositioning），EchoPluginPage 在 EchoMusic.PluginSdk。
  // EchoScrollBar 只在 qml/SettingsDialog.qml 那层壳里用，不在本页，所以不列进这份清单。
  // EchoMusic.Shell 一个都没用到 —— 宿主自己的 EchoPluginPage.qml 才需要 Shell
  // （它的根类型与 required property RouteContext context 在那边），本页不沾，
  // 留着只会让 qmllint 报 Info: Unused import。
  for (const mod of ['EchoMusic.Music', 'EchoMusic.Controls', 'EchoMusic.PluginSdk']) {
    assert.match(
      source,
      new RegExp(`^import ${mod.replace(/\./g, '\\.')}\\s*$`, 'm'),
      `missing import ${mod}`,
    );
  }
  // 死 import 不许悄悄回来：qml-lint 只拦 Could not find property / 语法错，Unused import 无人守。
  // 真用到 Shell 的类型时，连同页面那一行一起把它请回来并改掉这条。
  assert.doesNotMatch(source, /^import EchoMusic\.Shell\s*$/m, 'EchoMusic.Shell is unused here');
  for (const type of [
    'EchoPageScrollContainer',
    'EchoPageStickyHeader',
    'SongDetailHeader',
    'SongListHeader',
    'SongRow',
    'SongSkeletonRow',
    'EchoDetailTabs',
    'SongLocateButton',
    'EchoMenu',
    'EchoMenuEntry',
    'EchoEnter',
    'EchoPageScrollBar',
  ]) {
    assert.ok(source.includes(type), `the page no longer uses ${type}`);
  }
  // 吸顶两件套：页头 + 第二条工具栏，滚动容器按这个顺序接管
  assert.match(
    source,
    /stickyHeaders:\s*\[\s*pageHeader,\s*toolbar\s*\]/,
    'the sticky header pair is not registered on the viewport',
  );
  // 滚动只交给容器接管的两个视图；页面自己不再套 ScrollView/Flickable。
  // 跨对象作用域一律 `root.` 限定：宿主 BrowserPage.qml 没有一处「裸读外层 id/属性」的
  // [unqualified]（qmllint 6.12.1 实测只剩 3 条 unknown grouped property scope anchors 噪音），
  // 真放开裸读在 qmllint 里是成片的告警，别在自研页里开这个口子。
  assert.doesNotMatch(source, /\bScrollView\s*\{|\bFlickable\s*\{/);
  assert.match(source, /scrollView:\s*root\.songsTab \? songList : artistGrid/);
  // 页头高度是宿主折叠数学的产物，页面只读不写。宿主 a1da91b2 起它是两条：
  // SongDetailHeader.qml:59 `sliverHeight: expandedHeight - (expandedHeight - 56) * progress`，
  // :63 `implicitHeight: wrapActions ? Math.max(sliverHeight, 56 + collapsed.implicitHeight) : sliverHeight`
  // —— 收起态动作行换行时 implicitHeight 会高于 sliverHeight，方向不坏、数值随宿主走。
  assert.match(source, /height:\s*detailHeader\.implicitHeight/);
});

/**
 * codeOf 的前提棘轮（R1-6）：剥法只认「整行 //」与「块注释」两种形状。代码行尾部挂 // 的那一种
 * 剥不掉（那行有代码，连注释一起删会把结构删没），留着它就能拿注释里的字面串给正向断言顶包，
 * 或让 doesNotMatch 假红。所以这种写法直接判红，要求改写成本地整行注释或块注释 —— 两者都被剥干净。
 */
test('the page puts no trailing comment on a code line', async () => {
  const raw = await readFile(PAGE, 'utf8');
  const hits = trailingCommentLines(raw);
  assert.deepEqual(
    hits,
    [],
    `PicksPage.qml line(s) ${hits.join(', ')} carry a "//" comment after code; move it onto its ` +
      'own full-line comment (or a block comment) so the stripper used by every structural gate ' +
      'keeps seeing the whole file',
  );
  // 正向自证：块注释与整行注释里的违例字面串都看不见，代码本体必须留下。
  const probe = codeOf('A {\n  /** B { } */\n  // C { }\n  D: 1\n}\n');
  assert.ok(!probe.includes('B'), 'block comment content survived codeOf');
  assert.ok(!probe.includes('C'), 'full-line comment content survived codeOf');
  assert.match(probe, /D: 1/);
  // R2-1 自证：棘轮自己也要有牙 —— 串内的 `//` 不再算行尾注释，真挂上来的那条仍然命中行号。
  assert.deepEqual(
    trailingCommentLines('A {\n  url: "https://echo.invalid/a"\n  b: 1\n}\n'),
    [],
    'a string literal carrying // still trips the trailing-comment ratchet',
  );
  assert.deepEqual(
    trailingCommentLines('A {\n  url: "https://echo.invalid/a" // 行尾说明\n}\n'),
    [2],
    'stripping string literals also blinded the ratchet to real trailing comments',
  );
  // 反向兜底：页面里现存的每段块注释，剥完都该找不到。匹配器与 codeOf 同形（开口锚定 `/*`）——
  // 未锚的 `\*…` 会把「乘法星号 … 下一个闭合」也当成一段，拿代码残骸当注释样本，断言就咬在假样本上。
  const stripped = codeOf(raw);
  for (const block of raw.match(/\/\*[\s\S]*?\*\//g) || []) {
    const sample = block
      .replace(/^\/\*+/, '')
      .trim()
      .slice(0, 24);
    if (sample.length < 8) continue;
    assert.ok(!stripped.includes(sample), `a block comment is still visible: ${sample}`);
  }
});

/**
 * R3-1：剥注释器的开口必须锚定 `/*`。未锚的写法把「任意一个星号 … 到下一个 `*\/`」当块注释，
 * QML 里到处都是乘法星号，于是页尾一出现块注释闭合就能把半页真代码削掉 —— 所有靠 codeOf 的
 * 结构断言就从「读全量源码」退化成「读被删过的样本」，还是无声的那种退化。这条用例分三层钉：
 * 合成正样本（块注释真被删、代码逐字还在）、合成反样本（没有成对闭合时一个字符都不许少）、
 * 以及对真页面的哨兵（结构锚仍在 + 体积下限）。
 */
test('the comment stripper cannot eat real code', async () => {
  // 正样本：`a * b` 的乘法星号在未锚写法下正是吞码起点，紧跟其后的块注释闭合会把它连同
  // 后续源码一起吃掉；锚定后注释照删、代码原封不动。
  const eaten = codeOf('const x = a * b\n/** ListModel { } */\n');
  assert.ok(
    !eaten.includes('ListModel'),
    'an anchored-open block comment survived codeOf — the stripper stopped working',
  );
  assert.ok(
    eaten.includes('const x = a * b'),
    'codeOf ate real code: the multiplication star was treated as a block-comment opener',
  );
  // 反样本：全文没有任何成对的 `*/`（裸星号与故意拆开的 `* /` 都不算闭合），输出必须逐行保留。
  const unclosed = 'z: a * b\nc: d * e\nw: f * / g\n';
  const kept = codeOf(unclosed);
  assert.equal(
    kept.split('\n').length,
    unclosed.split('\n').length,
    'without a paired */ the stripper must not drop a single line',
  );
  assert.ok(kept.includes('z: a * b') && kept.includes('c: d * e'), 'code lines vanished');
  // 真页面哨兵：这些片段在 PicksPage.qml 的代码本体里确实存在（写死前逐一 grep 过），
  // 未锚写法曾在「页尾含 `*/`」的版本上让 delegate 直接消失，哨兵必须当场抓到。
  // R67 I-3 顺手把「还在」升级成「还在且只有一处」：`id: toolbar` 在页面里有 2 处子串命中
  // （另一处是 `id: toolbarColumn` 的前缀），复制锚点或调整布局让同名锚多出一处时，本条先红，
  // 免得各条窗口断言在无人读过的地方静默挪位。计数走 `anchorHits`，与 `slice()` 同一把尺子。
  const raw = await readFile(PAGE, 'utf8');
  const stripped = codeOf(raw);
  for (const anchor of [
    'delegate: SongRow {',
    'id: toolbar',
    'function syncState()',
    'onActivateRequested: id => root.playRow(id)',
  ]) {
    assert.equal(
      anchorHits(stripped, anchor).length,
      1,
      `structural anchor lost or duplicated in codeOf output: ${anchor}`,
    );
  }
  // 体积下限：未锚的写法曾在页尾含 `*/` 时把源码削到只剩约 40%（实测 628 行 → 249 行），
  // 这条下限就是那类事故的兜底。按字符算的历史：基线 1bf7a0a 77.7%（21355/27484）→ 2026-12-23
  // 70.7%（21775/30796）→ 四条动作打通后复量 71.0%（25521/35924）→ R66（两颗隐藏钮补 `enabled`，
  // 见 README 局限 27）复量 **70.2%（25420/36211）** → R68（入队 id 改十进制歌曲号 + 当前行键按宿主
  // hash 反推，见 README 局限 28）复量 **70.2%（25810/36752）**。新注释空间从 534 字符掉到约 **119 字符**
  // （R66 那轮约 103）—— 涨的是代码行不是注释，但同一份余量。掉的是注释占比，不是代码被吃；下限仍留 0.7，
  // 撞到就**删等量冗余注释**而不是调低阈值（塌方在 40%，这条只为塌方而设）。
  assert.ok(
    stripped.length > raw.length * 0.7,
    `codeOf dropped ${100 - ((stripped.length / raw.length) * 100).toFixed(0)}% of the page; ` +
      'either the block-comment open is unanchored again, or new comments pushed the page past ' +
      'the floor — in that case cut redundant comments, do not lower 0.7',
  );
  // EchoViewPoolGuard 在页面里有真实实例（骨架列表包着它，:325），所以不能断言整词被剥没；
  // 但 :258 那条整行注释里也出现该词，池守卫用例的 doesNotMatch(listBlock) 只靠窗口切片躲开它。
  // 这里单独钉「整行注释那一步确实在剥」：把 :77 的 startsWith('//') 换成 endsWith('//')，本条必红。
  assert.ok(
    !stripped.includes('不得套 EchoViewPoolGuard'),
    'a full-line comment survived codeOf — the line filter stopped stripping // lines',
  );
});

/**
 * 主列表与骨架列表的分工：EchoViewPoolGuard 只能包骨架。
 * 依据 BrowserPage.qml 里 "Split model strategy" 那段注释 —— 池守卫的延迟 detach/reattach 会把恢复后的位置弹回去，
 * 真实行列表要保住滚动位置就不能有它。
 */
test('the view pool guard wraps the skeleton only, never the live rows', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // 预算取「基线实测长度 + 余量」（数都是对 codeOf 之后的源码量的，不是原始文件）：
  // songList 2406 → 2900、skeletonList 859 → 1050、artist 墙 777 → 1000（2026-12-24 歌手页换成宿主
  // ContentGrid 卡片墙后实测）、点击窗 190 → 400、row delegate 1723 → 2050。
  // 超出预算即切片窗口被后一个同名右锚接管，见 slice 的头注。
  const listBlock = slice(source, 'id: songList', 'id: skeletonList', 'song list block', 2900);
  const skeletonBlock = slice(source, 'id: skeletonList', 'id: artistGrid', 'skeleton block', 1050);
  assert.doesNotMatch(listBlock, /EchoViewPoolGuard/, 'the live song list got a pool guard back');
  assert.match(skeletonBlock, /EchoViewPoolGuard\s*\{/);
  assert.match(skeletonBlock, /targetView:\s*skeletonList/);
  assert.match(skeletonBlock, /delegate:\s*SongSkeletonRow\s*\{/);
  assert.match(skeletonBlock, /model:\s*8/);
  // 真实行走对象池 + 缓冲，骨架不参与滚动
  assert.match(listBlock, /reuseItems:\s*true/);
  assert.match(listBlock, /cacheBuffer:\s*240/);
  assert.match(listBlock, /boundsBehavior:\s*Flickable\.StopAtBounds/);
  assert.match(skeletonBlock, /interactive:\s*false/);
  // 两个列表都要给吸顶两件套让出顶部空间，否则首行藏在工具栏底下
  assert.match(listBlock, /topMargin:\s*detailHeader\.expandedHeight \+ toolbar\.height \+ 8/);
  assert.match(skeletonBlock, /topMargin:\s*detailHeader\.expandedHeight \+ toolbar\.height \+ 8/);
  const artistBlock = slice(source, 'id: artistGrid', 'id: pageHeader', 'artist card wall', 1000);
  // 三个视图的可见性互斥：歌曲页 / 思考态骨架 / 歌手卡片墙，同屏最多一个在滚。
  assert.match(listBlock, /visible: root\.songsTab && !root\.thinking/);
  assert.match(skeletonBlock, /visible: root\.thinking/);
  assert.match(artistBlock, /visible: !root\.songsTab && !root\.thinking/);
  // 歌手页 = 宿主 Music/ContentGrid.qml 那面墙（用户 2026-12-24 第三项）：artist: true 走圆头像，
  // sourceModel 吃 aggregateArtists 投好的 6 键卡片；navigationAvailable 必须给，ContentCard.qml:24
  // 只在它为真且 resourceId 非空时让卡片可点，缺了这一项整面墙就成了摆设。
  assert.match(artistBlock, /artist:\s*true/);
  assert.match(artistBlock, /navigationAvailable:\s*true/);
  assert.match(artistBlock, /sourceModel:\s*root\.artists\b/);
  assert.match(artistBlock, /pageContainer:\s*viewport/);
  assert.match(artistBlock, /topMargin:\s*detailHeader\.expandedHeight \+ toolbar\.height \+ 8/);
  // 空态页脚是共用的 Component：歌手页行为空时歌曲列表被隐藏，各自内联一份就会丢空态。
  assert.match(listBlock, /footer:\s*emptyFooter/);
  assert.match(artistBlock, /footer:\s*emptyFooter/);
  // model / delegate / ScrollBar 都由 ContentGrid 自带，页面再手写一份就会和它的骨架抢同一块地。
  assert.doesNotMatch(artistBlock, /delegate:|model:/);
  // 点歌手 = 把名字塞进搜索词并切回歌曲页签（spec §4：走已验证的 ai.view 通路，不另开命令）。
  // 这一整块此前零断言：把 tab 写成 "artists"（点了歌手停在歌手页，等于按钮没反应）套件照绿，
  // 所以按数据契约逐条钉死，切片窗口只覆盖那个信号处理体。
  const artistTap = slice(
    source,
    'onOpenRequested: id => {',
    'id: pageHeader',
    'artist open handler',
    // 实测 190 → 预算 400（见上面那批数字）
    400,
  );
  assert.match(artistTap, /tab:\s*"songs"/);
  assert.match(artistTap, /query:\s*id\b/);
  // 回填页面自持的 keyword：不回填就会出现「列表已按歌手筛过、搜索框还是空的」，
  // 且空态文案读 root.keyword 会说出错的话。
  assert.match(artistTap, /root\.keyword = id/);
  assert.doesNotMatch(artistTap, /tab:\s*"artists"/);
  assert.doesNotMatch(artistTap, /modelData/);
});

/**
 * SongRow 的 required 集合（SongRow.qml:106-121）里除 geometry 外全是基础类型，
 * `geometry` 是同模块的 QML 值类型（SongListGeometry.qml），插件自建实例后逐委托共享 ——
 * 表头与行的列宽数学必须来自同一份 geometry，否则四列对不齐。
 */
test('the row delegate satisfies the host SongRow contract', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // 右锚必须是 'id: skeletonList'，不能用 'footer:'：songList 自己的 footer 在 delegate **之前**
  // （:264），indexOf 从 delegate 往后找只会命中 artistList 的 footer，窗口一路盖到 skeletonList，
  // 把骨架委托的 geometry: listGeometry 圈进来顶包 —— 删掉真 delegate 的 geometry 套件照绿（变异实测）。
  const rowBlock = slice(
    source,
    'delegate: SongRow {',
    'id: skeletonList',
    'song row delegate',
    // 实测 1751（2026-12-24 接上跳转后）→ 预算 2050：窗口一被撑大就会圈进骨架委托的 geometry 顶包（见上一条注释）。
    2050,
  );
  assert.match(rowBlock, /geometry:\s*listGeometry/);
  assert.match(rowBlock, /^\s*required privilegeTags\s*$/m);
  assert.match(rowBlock, /^\s*required qualityLabel\s*$/m);
  assert.match(rowBlock, /^\s*required original\s*$/m);
  assert.match(rowBlock, /^\s*required artistLinks\s*$/m);
  // 心形按行取值，不是常量。宿主 SongRow.qml 自己声明了 `actionsAvailable`（:127）与 `favorite`（:128），
  // 模型里同名的角色在 delegate 里读不到（对象属性盖住视图上下文），所以装配层把判定另走
  // `ui.state.favorites` 侧带，页面按 resourceId 从 favoriteMap 取。写回常量 false 就是「不提供收藏」。
  // 两条都带行首行尾锚：没锚时往后追加 `&& row.active`、`|| 本行未判定` 之类的条件全绿（变异实测），
  // 而那正好是「把心形绑到别的状态上」最省事的改法。
  assert.match(rowBlock, /^\s*actionsAvailable:\s*root\.favoriteShown\(resourceId\)\s*$/m);
  assert.match(rowBlock, /^\s*favorite:\s*root\.favoriteOn\(resourceId\)\s*$/m);
  // 专辑列要填：表头常驻四列，藏掉单元格会让专辑表头下面是空的（BrowserPage.qml 行委托上的 `showAlbum: true`）
  assert.match(rowBlock, /showAlbum:\s*true/);
  assert.match(
    rowBlock,
    /contextTarget:\s*root\.menuSongId\.length > 0 && resourceId === root\.menuSongId/,
  );
  assert.match(rowBlock, /playbackAvailable:\s*root\.hasRows && !root\.thinking/);
  assert.match(rowBlock, /resourceActive:\s*root\.pageActive/);
  assert.match(rowBlock, /onPlayRequested:[\s\S]{0,200}?plugin\.player\.toggle\(\)/);
  // 双击/键盘激活只留 activateRequested 一条通路：宿主 SongRow.qml:161-162 的类型内部
  // onDoubleClicked 是 activateRequested 的唯一发射点，Qt 又把「类型内 handler」与「实例 handler」
  // 链式全跑，所以 delegate 里再挂一条实例 onDoubleClicked 就是 playRow 两遍（两次整队 + 两条 toast）。
  // 参考页 BrowserPage.qml 的 delegate 只有 onPlayRequested + onDoubleClicked，没有 activateRequested，
  // 同一条线在那边只发一次；本页两个都挂就成了双发。
  assert.match(rowBlock, /onActivateRequested\s*:/);
  assert.match(rowBlock, /onActivateRequested:\s*id => root\.playRow\(id\)/);
  // 计数钉（R2-2）：上面两条只证明「这条通路在」，不证明「只有这一条」。双击/键盘激活必须只有一条
  // 通路 —— 出现第二个 onActivateRequested 就意味着有人又接回了「实例 handler 之外还有一条」的形状，
  // 而宿主 SongRow.qml:161-162 的类型内部 handler 会被 Qt 与实例 handler 链式全跑，playRow 跑两遍。
  assert.equal(
    (rowBlock.match(/onActivateRequested\s*:/g) || []).length,
    1,
    'the row delegate wires activation more than once, so a double click runs playRow twice',
  );
  assert.doesNotMatch(
    rowBlock,
    /onDoubleClicked\s*:/,
    'the row delegate double-fires playRow on dblclick',
  );
  assert.match(
    rowBlock,
    /onMoreRequested:\s*\(id, sceneX, sceneY\) => root\.showSongMenu\(row, sceneX, sceneY\)/,
  );
  assert.match(rowBlock, /TapHandler\s*\{[\s\S]{0,80}?acceptedButtons:\s*Qt\.RightButton/);
  // 宿主行发出来的四条信号都得接线，没接的那条点了就是静默吞掉。评论与专辑在 2026-12-24 之前挂的
  // 是一句解释性 toast：图标照画、照点，回的是「不提供评论区」而不是页面 —— 那是当时的缺口，不是设计。
  assert.match(rowBlock, /onCommentsRequested:\s*id => root\.openComments\(id\)/);
  assert.match(rowBlock, /onFavoriteRequested:\s*id => root\.toggleFavorite\(id\)/);
  assert.match(rowBlock, /onAlbumRequested:\s*id => root\.openDetail\("album-detail", id\)/);
  assert.match(rowBlock, /onArtistRequested:\s*id => root\.openDetail\("artist-detail", id\)/);
  // R67 F7：MV 那条也钉「有接」，但要说清它钉不到什么。宿主那颗钮的可见判据在宿主手里
  // （SongRow.qml:439 `visible: Number(row.resourceId) > 0`），本插件行键是 `'kugou:<hash>'` ⇒
  // `Number()` 恒 NaN ⇒ 今天按不到，所以这条不是「功能可达」的证据，是「信号不许无人认领」的证据：
  // 宿主哪天改了可见判据、或有人把行键换成纯数字，按下去要有回声而不是空转。真放 MV 需要
  // `songMv` + `mv-detail` 一条完整链路，SDK 无 openMv 面，超出加固批范围（台账 R67 裁定）。
  assert.match(rowBlock, /onMvRequested\s*:/);
  assert.doesNotMatch(
    rowBlock,
    /toast\.info\("AI /,
    '行内信号退回占位 toast：按钮还在，功能没接（窗口已剥注释，顶包不了）',
  );
});

/**
 * 换一批投影时的滚动口径（R1-2）：Flickable 在「内容撑不满视口」时 atYEnd 与 atYBeginning 同时为真，
 * 空列表自然满足。不先看行数，首轮生成前那句 wasEnd 恒真，新投影一落地就被 positionViewAtEnd 拽到
 * 最后一行 —— 与同一段注释宣称的「换一批回到顶部」正相反。这段逻辑此前零断言。
 */
test('syncState only keeps the bottom anchor when the list actually had rows', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const syncBlock = slice(
    source,
    'function syncState()',
    'function sourceIndex(',
    'syncState body',
    // 实测 961 → 预算 1200（两处调用点同一窗口，用同一个数）
    1200,
  );
  assert.match(syncBlock, /const wasEnd = songList\.count > 0 && songList\.atYEnd;/);
  // 保留贴底的分支条件与两处定位调用一起钉住：少了 next.length > 0 就会在空列表上 positionViewAtEnd。
  assert.match(syncBlock, /if \(wasEnd && next\.length > 0\)/);
  assert.match(
    syncBlock,
    /Qt\.callLater\(function \(\) \{[\s\S]{0,80}?songList\.positionViewAtEnd\(\);/,
  );
  assert.match(syncBlock, /else\s+songList\.positionViewAtBeginning\(\);/);
  // 收藏侧带每帧重取，且必须排在 rowsToken 那道早返回之前：逐页读到的收藏表是「同一批行的新事实」，
  // token 不换，心形却要在这一步亮起来。顺序写反 = 整片空心永远不出现（运行侧锁见下一条用例）。
  const bandAt = syncBlock.indexOf('root.favoriteMap = root.toFavoriteMap(state.favorites)');
  const earlyAt = syncBlock.indexOf('if (state.rowsToken === root.rowsToken');
  assert.ok(bandAt > 0 && earlyAt > bandAt, 'favoriteMap 排在早返回之后，同 token 那帧刷不亮心形');
  // 行数闸门必须在 root.rows 被换成新批次之前取：写在后面读到的就是新列表的 atYEnd。
  const countAt = syncBlock.indexOf('const wasEnd');
  const rowsAt = syncBlock.indexOf('root.rows = next');
  assert.ok(countAt > 0 && rowsAt > countAt, 'wasEnd is read after the model is swapped');
});

/**
 * 行为锁的抽取器（口径同 tests/miaomiao-tools.test.mjs:44-88）：QML 既不编译也没有运行时，把写在页面里的
 * 决策函数搬进 Node 真跑一遍，拿到的才是「换掉实现就红」的行为锁，而不是正则文本锁。
 */

/** 从 from 起按大括号配平截出一段源码（含首尾）。 */
function braced(source, from) {
  const open = source.indexOf('{', from);
  assert.notEqual(open, -1, `从 ${from} 起找不到 "{"`);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(from, index + 1);
    }
  }
  return assert.fail('大括号未配平');
}

/** 抽出 QML 里的函数源码，顺手去掉类型标注，使其能作为合法 JS 执行。 */
function qmlFunction(source, name) {
  const match = new RegExp(`(^|\\n)\\s*function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `QML 里找不到函数 ${name}`);
  const text = braced(source, match.index + match[0].indexOf('function'));
  const brace = text.indexOf('{');
  const signature = text.slice(0, brace);
  const params = signature
    .slice(signature.indexOf('(') + 1, signature.lastIndexOf(')'))
    .split(',')
    .map((part) => part.split(':')[0].trim())
    .filter(Boolean)
    .join(', ');
  return `function ${name}(${params}) ${text.slice(brace)}`;
}

/**
 * 宿主 ui.state 里嵌套数组到 QML 后的可观察形状：QML 侧不是真数组（Array.isArray 恒 false）、
 * 下标可用、JSON.stringify 出数组 JSON。出处见 plugins/echo-remote-win/qml/Settings.qml:21-23
 * 那条真机结论；用 toJSON 而不是 Proxy 建模，因为 Proxy 会把 Array.isArray 也一起变成 true，
 * 而返回的是数组本身（返回 JSON 字符串会被 stringify 再包一层引号，桩就不是数组形状了）。
 * 逐层递归是必要的：宿主把每一层 QVariantList 都包成序列对象，只把最外层做成非数组的话，
 * 「按下标抄一层」的浅归一化能蒙过嵌套断言。
 * 残余风险：宿主序列对象并没有 toJSON，它只是让 JSON.stringify 吐出数组 JSON 的脚手架。实现若改成
 * 直接调 value.toJSON()，这两条在 Node 里照样全绿、真机仍然空列表 —— 那一层只能靠真机验收兜住。
 */
function sequenceOf(items) {
  const box = { length: items.length };
  items.forEach((item, index) => {
    box[index] = shaped(item);
  });
  box.toJSON = () => items;
  return box;
}

function shaped(value) {
  if (Array.isArray(value)) return sequenceOf(value);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = shaped(value[key]);
    return out;
  }
  return value;
}

/** 真机回归（2026-12-24）：页头说「找到 30 首」、歌曲页签 30、歌手页签 0、列表区仍是空态。 */
test('toList 把宿主序列对象归一成真数组，深到嵌套层', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const toList = new Function(qmlFunction(source, 'toList') + '\nreturn toList;')();
  const rows = [
    { resourceId: 'kugou:aaa', artistLinks: [{ name: 'Queen', id: '1' }] },
    { resourceId: 'kugou:bbb', artistLinks: [{ name: 'ABBA', id: '2' }] },
  ];
  const seq = sequenceOf(rows);
  // 测试桩自己必须先是「非数组」，否则这条锁不住任何缺陷。
  assert.equal(Array.isArray(seq), false, '桩不是序列对象形状，用例失去意义');
  assert.equal(seq[0].resourceId, 'kugou:aaa', '桩要能按下标取');
  assert.equal(
    Array.isArray(seq[0].artistLinks),
    false,
    '嵌套层也得是序列对象，否则浅归一化能蒙过去',
  );

  const copy = toList(seq);
  assert.ok(Array.isArray(copy), '序列对象没被归一成真数组 —— Repeater/ListView 会拿到空模型');
  assert.deepEqual(
    copy.map((row) => row.resourceId),
    ['kugou:aaa', 'kugou:bbb'],
  );
  // delegate 的 required artistLinks 也在嵌套层里，浅拷贝（按下标抄一层）过不了这条。
  assert.ok(Array.isArray(copy[0].artistLinks), '嵌套数组没被归一');

  const real = [{ resourceId: 'kugou:ccc' }];
  assert.equal(toList(real), real, '真数组该原样返回，别为测试桩做无谓拷贝');
  assert.deepEqual(toList('[]'), []);
  assert.deepEqual(toList('[{"a":1}]'), [{ a: 1 }]);
  assert.deepEqual(toList('{"a":1}'), [], '解析出来不是数组也要交空数组');
  assert.deepEqual(toList('not json'), []);
  for (const junk of [null, undefined, 0, '', { a: 1 }, 'x']) {
    assert.deepEqual(
      toList(junk),
      [],
      `非法输入 ${String(junk)} 要归一到 []，不能让 .length 炸页面`,
    );
  }
});

/**
 * 同一缺陷的读侧锁：syncState 里那两个 Array.isArray(state.rows) / Array.isArray(state.artists)
 * 守的就是这条路径 —— 宿主把数组键送成序列对象，Array.isArray 恒 false，rows 与 artists 被静默
 * 换成空数组，而 totals / statusText 这类普通对象与标量照旧到达，于是「页头有数、列表空态」。
 */
test('syncState 收到序列对象状态时要真的填出 30 行', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const factory = new Function(
    'root',
    'songList',
    'Qt',
    qmlFunction(source, 'syncState') + '\nreturn syncState;',
  );
  const root = {
    rows: [],
    artists: [],
    totals: null,
    view: null,
    thinking: false,
    canGenerate: false,
    hasError: false,
    rowsToken: '',
    favoriteMap: {},
    plugin: null,
    toList: new Function(qmlFunction(source, 'toList') + '\nreturn toList;')(),
  };
  // toFavoriteMap 的函数体里写的是 root.toList，抽取版必须拿到同一个 root 桩才能跑起来。
  root.toFavoriteMap = new Function(
    'root',
    qmlFunction(source, 'toFavoriteMap') + '\nreturn toFavoriteMap;',
  )(root);
  const moves = [];
  const songList = {
    count: 0,
    atYEnd: false,
    positionViewAtBeginning: () => moves.push('begin'),
    positionViewAtEnd: () => moves.push('end'),
  };
  const syncState = factory(root, songList, { callLater: (fn) => fn() });

  const rows = Array.from({ length: 30 }, (_, index) => ({
    resourceId: 'kugou:' + index,
    artistLinks: [{ name: 'Queen' + index }],
  }));
  const artists = Array.from({ length: 5 }, (_, index) => ({
    title: 'Artist' + index,
    artistText: '',
    extraText: index + 1 + ' 首',
    coverUrl: '',
    durationText: '',
    resourceId: 'Artist' + index,
  }));
  root.plugin = {
    ui: {
      state: {
        loading: false,
        hasKey: true,
        errorText: '',
        // 这份桩里的 statusText 只是把载荷补全：`syncState()` 不拷它（只拷 loading/hasKey/
        // errorText 折成的 hasError/totals/view/favorites/rows…，见 PicksPage.qml:88-117），
        // 顶部那一行是绑定现读 `plugin.ui.state`，它的判序闸在「the header subtitle …」那条里。
        statusText: '为您推荐「Queen」30首。',
        totals: { shown: 30, total: 30 },
        view: { tab: 'songs' },
        rowsToken: '7|songs|score|desc|',
        rows: sequenceOf(rows),
        artists: sequenceOf(artists),
      },
    },
  };

  syncState();
  assert.ok(Array.isArray(root.rows), 'rows 仍是序列对象/空值，列表模型拿不到行');
  assert.equal(root.rows.length, 30, '宿主给了 30 行，页面却读成空 —— 就是那条空态');
  assert.equal(root.artists.length, 5, 'artists 同一条 Array.isArray 陷阱，歌手页签会永远显示 0');
  assert.ok(Array.isArray(root.rows[29].artistLinks));
  // 下面两条是防过界闸，不是缺陷锁（改前的 Array.isArray 版本同样绿）：toList 只该管数组键，
  // 不该顺手把普通对象也 JSON 往返一遍；首批投影一律回到顶部。
  assert.deepEqual(root.totals, { shown: 30, total: 30 }, '普通对象键该照常到达');
  assert.deepEqual(moves, ['begin'], '首批投影回到顶部');

  // 同 token 再刷一次（生成过程中的 statusText/loading 发布就是这种）：提前返回生效，
  // 两个模型引用都不动 —— 否则滚动位置每次 stateChange 被抖掉、歌手列表还白重投一份。
  const first = root.rows;
  const firstArtists = root.artists;
  syncState();
  assert.equal(root.rows, first, 'rowsToken 没换就不该重投模型');
  assert.equal(root.artists, firstArtists, 'rowsToken 没换就不该重投歌手模型');
  assert.deepEqual(root.favoriteMap, {}, '载荷没带侧带时折成空映射，不该抛');

  // 收藏侧带是「同一批行的新事实」：token 不换也要重取，否则逐页读到的心形永远亮不起来。
  // 这段同时钉住上面那条顺序锁的运行后果 —— 把 `root.favoriteMap = ...` 挪到早返回之后，本条必红。
  root.plugin.ui.state.favorites = sequenceOf(
    Array.from({ length: 30 }, (_, index) => ({
      id: 'kugou:' + index,
      on: index === 7,
      shown: true,
    })),
  );
  syncState();
  assert.equal(root.rows, first, '侧带刷新不该顺带重投模型（滚动位置还在）');
  assert.equal(Object.keys(root.favoriteMap).length, 30, '同 token 那帧没吃到侧带');
  assert.deepEqual(root.favoriteMap['kugou:7'], { on: true, shown: true });
  assert.deepEqual(root.favoriteMap['kugou:8'], { on: false, shown: true });

  // 换一批投影：新 token 要吃到新行，并且仍是真数组；歌手模型跟着重取（同一批投影的嵌套数组）。
  root.plugin.ui.state = {
    ...root.plugin.ui.state,
    rowsToken: '7|songs|score|desc|queen',
    rows: sequenceOf(rows.slice(0, 3)),
  };
  songList.count = 30;
  syncState();
  assert.equal(root.rows.length, 3, '筛选后的投影没进来');
  assert.ok(Array.isArray(root.rows));
  assert.notEqual(root.artists, firstArtists, '换批次后歌手模型仍挂着旧引用');
  assert.ok(Array.isArray(root.artists));
});

/**
 * 侧带 → 映射 → 行上判据，整条链在 Node 里真跑一遍（口径同上 toList / syncState 两条）。
 * 这条锁住的是「宁可点不动」那一侧的实现：把 `hit.shown === true` 写成 `hit.shown`、或把缺行当成
 * 未收藏，页面都会交出方向可能反的心形（宿主那颗只有 enabled 闸，见 delegate 上的头注），
 * 而 qmllint 与文本断言都看不见。
 */
test('toFavoriteMap 折出映射，favoriteShown / favoriteOn 只认判定过的行', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const root = { toList: new Function(qmlFunction(source, 'toList') + '\nreturn toList;')() };
  // 数组那两趟包成宿主序列对象（口径同 syncState 那条），非法值按原样喂进去 —— 真宿主给脏值时
  // 不会先被包成对象，包一层就是在测桩不是测页面。
  const band = (items) =>
    new Function('root', qmlFunction(source, 'toFavoriteMap') + '\nreturn toFavoriteMap;')(root)(
      Array.isArray(items) ? sequenceOf(items) : items,
    );
  assert.deepEqual(
    band([
      { id: 'kugou:a', on: true, shown: true },
      { id: 'kugou:b', on: false, shown: true },
    ]),
    { 'kugou:a': { on: true, shown: true }, 'kugou:b': { on: false, shown: true } },
  );
  // 没有 id 的行没身份可查，留进映射就是一颗挂在空键上的心形；非布尔真值一律折成 false。
  // 样本必须带合法 id：只在空 id 那一步就被丢掉的脏值压根走不到 `hit.on === true`，把判定写成
  // `!!hit.on`（'yes' 与 1 都算真）照样全绿。deepStrictEqual 而非 deepEqual —— 原样透传 'yes'
  // 也过不了松比较之外的这一关。
  assert.deepStrictEqual(
    band([
      { on: true, shown: true },
      null,
      { id: '', on: 'yes', shown: 1 },
      { id: 'kugou:c', on: 'yes', shown: 1 },
    ]),
    { 'kugou:c': { on: false, shown: false } },
    '空 id 与畸形项都丢掉；带合法 id 的非布尔真值折成 false，不算判定过',
  );
  for (const junk of [null, undefined, '', 'not json', {}, 0]) {
    assert.deepEqual(band(junk), {}, `非法侧带 ${String(junk)} 要折成空映射，不许炸页面`);
  }
  const reads = ['favoriteShown', 'favoriteOn'].map((name) =>
    new Function('root', qmlFunction(source, name) + '\nreturn ' + name + ';')(root),
  );
  const [shown, on] = reads;
  root.favoriteMap = {
    judged: { on: true, shown: true },
    off: { on: false, shown: true },
    unjudged: { on: true, shown: false },
    absent: undefined,
  };
  assert.equal(shown('judged'), true);
  assert.equal(on('judged'), true);
  assert.equal(shown('off'), true, '判定过、没收藏的行要留出心形位');
  assert.equal(on('off'), false, '已判定未收藏却画成亮心 = 方向反了');
  assert.equal(shown('unjudged'), false, '装配层说没判定时，行上连位置都不留');
  assert.equal(shown('absent'), false, '这一行根本不在侧带里');
  assert.equal(shown(''), false);
  // 两道闸各读各的键：favoriteOn 不重复判 shown —— 心形本来就不画时那个值没有意义（见函数头注），
  // 把它写成第二道门，行上 `favorite` 就同时依赖两个条件，侧带里 on 的真实值再也读不出来。
  assert.equal(on('unjudged'), true, 'favoriteOn 只认 on 这一个键');
  assert.equal(on('absent'), false);
  // 整链一遍（不是手写映射）：装配层说「没判定」的那一行，折进映射再读出来仍是不点。
  // 中间任一环节把缺行当未收藏、或把 shown 这个键丢掉，这条就断。
  root.favoriteMap = band([{ id: 'kugou:e', on: true, shown: false }]);
  assert.equal(shown('kugou:e'), false, '侧带说没判定 → 行上点不动');
  assert.equal(
    on('kugou:e'),
    true,
    'favoriteOn 照实报 on，页面不替装配层改结论（宿主据此画灰心还是实心）',
  );
});

/**
 * 心形那颗的命令入口：与 playRow / openComments 同一条换算路，且换不到位次时页面自己先说人话。
 * 「越界不发命令」在装配层也有一道闸，但那一闸回的是「歌单是空的」——用户点的是明明有的一行，
 * 听到这句就是错话，所以这一层的分支得钉住。
 */
test('toggleFavorite sends the generated index and refuses to send a lost row', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const sent = [];
  const spoken = [];
  const root = {
    rows: [
      { resourceId: 'kugou:a', index: 0 },
      { resourceId: 'kugou:b', index: 2 },
    ],
    run: (name, args) => sent.push([name, args]),
  };
  const bound = new Function(
    'root',
    'plugin',
    qmlFunction(source, 'sourceIndex') +
      '\n' +
      qmlFunction(source, 'toggleFavorite') +
      '\nreturn { sourceIndex: sourceIndex, toggleFavorite: toggleFavorite };',
  )(root, { toast: { info: (text) => spoken.push(text) } });
  root.sourceIndex = bound.sourceIndex;
  bound.toggleFavorite('kugou:b');
  assert.deepEqual(
    sent,
    [['ai.toggleFavorite', { index: 2 }]],
    '发的是行上写死的生成位次，不是可视下标 1（筛过之后两者不等）',
  );
  bound.toggleFavorite('kugou:gone');
  assert.equal(sent.length, 1, '换不到位次就不该发命令');
  assert.deepEqual(spoken, ['这一行不在当前歌单里。'], '这一分支必须自己出声，静默等于按钮坏了');
  // 第一行（生成位次 0）必须照样发得出去：`at < 0` 写成 `at <= 0` 是最顺手的一处笔误，真机表现是
  // 「刚生成的第一首收藏不了」。playRow / queueRow / openComments 走的是同一个 sourceIndex，
  // 这一条钉住的是那个闸本身，不是 toggleFavorite 这一个入口。
  sent.length = 0;
  bound.toggleFavorite('kugou:a');
  assert.deepEqual(sent, [['ai.toggleFavorite', { index: 0 }]], '位次 0 是合法行，不是没找到');
});

/**
 * 页面确实做了「剥掉命名空间」这一步：本用例钉的是**形状**，不是宿主行为。
 * 按宿主 `a1da91b2` 核过：`EchoPluginPlaylist.cpp:122` 判的是 `track.hash.isEmpty()`，
 * `plugin:<插件ID>:` 前缀只在那个空 hash 分支里加（:139-142，仓库里 `grep -rn '"plugin:"' modules/`
 * 只此一处）。候选出片前过 `picker.ts` 的 `isKugouHash`（函数在 `:44`，pattern `HASH` 在 `:40`），所以
 * 入队行的 hash 恒为 32 位十六进制、走不到那条分支。R68 之后入队 id 改成十进制歌曲号（`queue.ts` 的
 * `queueTrackId`，为的是宿主历史合并键，见 `docs/host-bug-report.md` H9），行身份仍是 `kugou:<hash>`，
 * 所以当前行键改由宿主曲目的 **hash** 反推（`rowKeyOf`），`stripNamespace` 只在空 hash 时兜底：
 * 拿 track.id 比较的话，数字 id 与页面上的 hash 键永远对不上，高亮、定位、点当前行暂停全断。
 */
test('the current-row highlight strips the host queue namespace', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  assert.match(source, /replace\(\/\^plugin:\[\^:\]\+:\/,\s*""\)/);
  assert.doesNotMatch(source, /active:\s*resourceId === .*\.track\.id/);
  assert.doesNotMatch(
    source,
    /readonly property string currentTrackId: stripNamespace\(/,
    '当前行键不许再吃 track.id —— 入队 id 现在是歌曲号，与行身份不同形',
  );
  assert.match(source, /readonly property string currentTrackId: rowKeyOf\(/);
  // 键由 hash 反推，与 view.ts:168 的 resourceId 同形；缺 hash 才退回剥壳的 id。
  assert.match(source, /function rowKeyOf\(track\)/);
  assert.match(source, /return "kugou:" \+ hash;/);
  assert.match(source, /return stripNamespace\(typeof track\.id === "string" \? track\.id : ""\);/);
  assert.match(
    source,
    /active:\s*resourceId\.length > 0 && resourceId === root\.currentTrackId/,
    'the row highlight no longer compares a stripped id',
  );
  // 定位走的是同一个当前行键，另起一套比较就会两条路一条对一条错
  assert.match(source, /root\.rows\[i\]\.resourceId === root\.currentTrackId/);
  assert.match(
    source,
    /EchoListPositioning\.positionIfNeeded\(songList, i, ListView\.Center, viewport\)/,
  );
});

/**
 * 上一条只钉「字面串还在」，钉不住函数体里的优先级：把 `rowKeyOf` 改成「先取 `track.id`」，
 * 五条正则全中、行为全断（R68 交叉审查 F1 实测如此）。这条真跑函数，hash 优先与小写归一一起钉。
 * 不钳 64 是有意的：`rowKeyOf` 吃的是宿主当前曲目的 hash，宿主入队时就按 `^[a-fA-F0-9]{32}$` 收过
 * （`EchoPluginPlaylist.cpp:56`），钳不钳都是 32 位；行身份那侧（view.ts:168）钳是为了防外部检索结果。
 */
test('rowKeyOf keys the current row off the host track hash, not its id', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const rowKeyOf = new Function(
    'root',
    qmlFunction(source, 'stripNamespace') +
      '\n' +
      qmlFunction(source, 'rowKeyOf') +
      '\nreturn rowKeyOf;',
  )({});
  // 入队 id 现在是十进制歌曲号，宿主当前曲目也长成这个形状 —— 按 id 比就一行也点不亮。
  assert.equal(
    rowKeyOf({ hash: 'b'.repeat(32), id: '611315678' }),
    'kugou:' + 'b'.repeat(32),
    '有 hash 时 id 一律不参与',
  );
  assert.equal(
    rowKeyOf({ hash: 'AB', id: '9' }),
    'kugou:ab',
    '大写 hash 要归一，与行上的 hash 同尺',
  );
  assert.equal(rowKeyOf({ hash: '  a  ', id: '9' }), 'kugou:a', '两侧空白也要吃掉');
  // 只有拿不到 hash 才退回剥壳的 id（宿主只给空 hash 的曲目加 plugin:<插件ID>: 那层壳）。
  assert.equal(rowKeyOf({ hash: '', id: 'plugin:ai-picks:9' }), '9');
  assert.equal(rowKeyOf({ id: '9' }), '9', '连 hash 键都没有时同样走剥壳兜底');
  for (const junk of [null, undefined, {}, { hash: 32 }, { id: 9 }]) {
    assert.equal(rowKeyOf(junk), '', `畸形当前曲目（${String(junk)}）不许抛，也不许编出一个假键`);
  }
});

/**
 * 回传给命令的序号一律是「生成时的位次」，来自 sourceIndex() 查表。
 * 两处坑：本插件的行模型自带 `index` 字段，delegate 作用域里裸 index 到底是模型字段还是
 * ListView 可视下标，Qt 无稳定承诺；筛过之后两者不等，裸用就会播错歌。
 * 参考实现里的 `root.playAt(index)`（BrowserPage.qml 歌曲行委托的点击回调）与 `songMenu.rowIndex`
 *（BrowserPage.qml 的 `songMenu` 上那条属性，以及它「立即播放」项的 `onTriggered: root.playAt(songMenu.rowIndex)`）
 * 都建立在其模型没有 index 字段的前提上，不能照搬。
 */
test('row commands send the generated index, never the delegate index', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  assert.doesNotMatch(source, /index:\s*index\b/);
  assert.doesNotMatch(source, /playAt\(/);
  assert.doesNotMatch(source, /rowIndex/);
  assert.match(source, /function sourceIndex\(resourceId\)/);
  assert.match(source, /Number\(root\.rows\[i\]\.index\)/);
  assert.match(source, /root\.playRow\(id\)/);
  assert.match(source, /onTriggered: root\.playRow\(songMenu\.songId\)/);
  assert.match(source, /root\.run\("ai\.playOne", \{ index: at \}\)/);
  assert.match(source, /root\.run\("ai\.queue\.insert", \{ index: at, placement: placement \}\)/);
  // 评论同一条换算路：命令认的是生成时的位次，把行上的 resourceId 直接发过去就是让装配层去查一个
  // 它从不认识的键（那页拿不到行，只会回「这一行不在当前歌单里」）。
  assert.match(source, /root\.run\("ai\.openComments", \{ index: at \}\)/);
  assert.doesNotMatch(source, /ai\.openComments", \{ resourceId/);
  assert.match(source, /onTriggered: root\.queueRow\(songMenu\.songId, "next"\)/);
  assert.match(source, /onTriggered: root\.queueRow\(songMenu\.songId, "last"\)/);
  // 队列键的形状归装配层（queue.ts 的 QUEUE_ID / queueKeyFor），页面自己拼键就是绕过那套守卫
  assert.doesNotMatch(source, /queueKey|QUEUE_ID|playlist\./);
  // placement 只允许 'next' / 'last'，装配层把别的值归一到 'next'，页面不该再造第三种
  assert.doesNotMatch(source, /placement:\s*"(?!next|last")/);
});

/**
 * 2026-12-24 打通的四条行内动作里，跳转这条只有页面这侧能测歪：命令层的白名单与 id 闸都有逻辑用例
 * 钉着，但「页面把什么名字、什么 id 发过去」不在那儿。三条各自的风险：
 * ① 路由名写错（'artist' / 'album'）—— 宿主一律 InvalidArgument，用户看到的是「打不开宿主页面」；
 * ② 菜单那颗的 enabled 只看「字符串非空」—— 非数字 id 会点亮一项，点了只得到一句拒绝；
 * ③ showSongMenu 忘抄 id —— 那两项永远灰着，而 qmllint 对「少写一个合法属性」零信号。
 */
test('the page routes row navigation onto the commands the assembly exposes', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // 实测 599 → 预算 700
  const helpers = slice(
    source,
    'function openComments(',
    'function locateCurrent()',
    'navigation helpers',
    700,
  );
  assert.match(helpers, /root\.run\("ai\.openComments", \{ index: at \}\)/);
  assert.match(helpers, /root\.run\("ai\.openDetail", \{ name: route, resourceId: id \}\)/);
  // openDetail 本身不带路由名（它只是个搬运工），所以白名单这一钉要扫全部调用点：整页出现过的
  // 名字必须恰好是 detail.ts DETAIL_ROUTES 那两条，多一条就是宿主白名单外的 InvalidArgument。
  const routed = [...source.matchAll(/openDetail\(\s*"([^"]+)"/g)].map((hit) => hit[1]);
  assert.deepEqual(routed.sort(), [
    'album-detail',
    'album-detail',
    'artist-detail',
    'artist-detail',
  ]);
  // 歌手那颗按宿主 navigable 的数值判据挑，不是 length > 0：非数字 id 要点亮就得配一句拒绝。
  // 实测 230 → 预算 320
  const nav = slice(
    source,
    'function firstArtistId(',
    'function locateCurrent()',
    'first artist picker',
    320,
  );
  assert.match(nav, /Number\(id\) > 0/);
  assert.doesNotMatch(nav, /id\.length > 0/);
  // 实测 361 → 预算 460
  const capture = slice(
    source,
    'function showSongMenu(',
    'function toFavoriteMap(',
    // 右锚原本是 sendQuery（715 实测 / 460 预算）；页面在 showSongMenu 之后新增了收藏侧带的几个
    // 函数，一路吞到 sendQuery 才 1380。改贴下一个函数名为右锚，窗口只盖住这一个函数体。
    'menu id capture',
    460,
  );
  assert.match(capture, /songMenu\.songId = id/);
  assert.match(capture, /songMenu\.artistId = firstArtistId\(row\.artistLinks\)/);
  assert.match(capture, /songMenu\.albumId = String\(row\.albumId \|\| ""\)/);
  // 那颗心形的当前状态也要在这一刻抄进菜单：菜单挂在页面作用域读不到 delegate，
  // 不抄就分不清该写「收藏到…」还是「取消收藏」（行上那颗是绑定，菜单这一条是弹出时的快照）。
  assert.match(capture, /songMenu\.favorite = row\.favorite === true/);
  const menu = slice(source, 'id: songMenu', 'onClosed: root.menuSongId', 'song menu block', 1320);
  assert.match(menu, /property string artistId: ""/);
  assert.match(menu, /property string albumId: ""/);
  assert.match(menu, /property bool favorite: false/);
  assert.match(
    menu,
    /text: songMenu\.favorite \? "取消收藏" : "收藏到「我喜欢的音乐」"/,
    '菜单标题要跟着这一行的状态改口，写死一句就是在骗用户',
  );
  assert.match(
    menu,
    /text: songMenu\.favorite[\s\S]{0,80}?onTriggered: root\.toggleFavorite\(songMenu\.songId\)/,
  );
  assert.match(
    menu,
    /text: "查看评论"[\s\S]{0,80}?onTriggered: root\.openComments\(songMenu\.songId\)/,
  );
  assert.match(
    menu,
    /enabled: songMenu\.artistId\.length > 0[\s\S]{0,80}?root\.openDetail\("artist-detail", songMenu\.artistId\)/,
  );
  assert.match(
    menu,
    /enabled: Number\(songMenu\.albumId\) > 0[\s\S]{0,80}?root\.openDetail\("album-detail", songMenu\.albumId\)/,
    '专辑闸与装配层 isUsableSongId 同形：`length > 0` 会让 "0" 与脏串点亮一条注定被拒的项',
  );
  // 「查看评论」与「收藏」两条不许加 `enabled:` 置灰 —— 文档口径是「行上那颗灰心点不动、菜单条目照常
  // 可点并由装配层出声」。这条钉的是形状而不是行为：把置灰挪进菜单，页面就悄悄少了一个入口，
  // 而 qmllint 与其余断言都不会红。
  assert.match(menu, /text: "查看评论"\s*\n\s*onTriggered: root\.openComments\(songMenu\.songId\)/);
  assert.match(
    menu,
    /text: songMenu\.favorite \? "取消收藏" : "收藏到「我喜欢的音乐」"\s*\n\s*onTriggered: root\.toggleFavorite\(songMenu\.songId\)/,
  );
  // 页面不许自己摸宿主路由：跳转只走命令，白名单/授权/世代都在装配层。
  assert.doesNotMatch(source, /navigation\.navigate|\.navigate\(/);
});

/**
 * 终审 B-1：思考态的逃生门只在 QML 这一层，装配层拦不住「把清空一起禁用」的回归。
 * 一轮最长 45 s，其间输入框与「生成」都已置灰，若「清空」也跟着灰掉，README 承诺的
 * 「想提前恢复只能点清空」就是一句假话，整页被锁死。
 * Task 6 之后清空按钮搬进 `SongDetailHeader` 的 additionalActions（展开态）与
 * collapsedActions（折叠态）两个 RowLayout，`text: "清空"` 到 `onClicked` 之间隔着
 * RowLayout 的容器行，所以窗口从 460 放宽到 700。
 * 折叠态那颗是这次重写最可能丢的：只补展开态就能过掉旧断言，折叠后（滚动过页头）却没有逃生门。
 */
test('the page keeps the reset escape hatch clickable in both header states', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const expanded = slice(
    source,
    'additionalActions: Component {',
    'collapsedActions: Component {',
    'expanded hatch',
    // 实测 607 → 预算 750（基线 575d993 时是 460 → 600；宿主 0.1.17 适配给这颗 EchoSoftButton
    // 补了一行 display 退让，窗口按同一余量比例抬高。窗口里的断言一条没动。）
    750,
  );
  const collapsed = slice(
    source,
    'collapsedActions: Component {',
    'onPlayRequested: root.run("ai.playAll", {})',
    'collapsed hatch',
    // 实测 521 → 预算 600
    600,
  );
  assert.match(expanded, /EchoSoftButton\s*\{[\s\S]{0,700}?text: "清空"/);
  assert.match(collapsed, /EchoIconButton\s*\{[\s\S]{0,700}?tooltipText: "清空"/);
  // glyph 只认 modules/EchoMusic/Controls/icons/*.svg 里存在的名字：trash 有，eraser/close 没有。
  // 宿主对不存在的 glyph 不报错，只画一片空白，所以只能在这里钉住。
  assert.match(collapsed, /glyph:\s*"trash"/);
  for (const hatch of [expanded, collapsed]) {
    // 三个放行条件按序钉死：思考态（逃生门）、有行可清、以及复审建议 1 补的「有错误要关」。
    // 失败一轮后列表是空的（`entry.ts` generate 发请求前就 setList([])），少了第三条就只能等下一次生成覆盖错误横幅。
    assert.match(
      hatch,
      /enabled:\s*root\.thinking \|\| root\.rows\.length > 0 \|\| root\.hasError/,
    );
    // 反向兜底：把 thinking 重新当成禁用条件（`!root.thinking &&`）就得红。
    assert.doesNotMatch(hatch, /!\s*root\.thinking/);
    // 第四项放行条件单独钉：`rows` 是**筛后**可见行，筛成 0 条时前三项全假，门就会整个关死。
    // 两颗各钉各的——只删一颗的 `|| root.keyword !== ""` 时，另一颗仍过、这一颗红。
    assert.match(
      hatch,
      /enabled:[^\n]*\|\|\s*root\.keyword !== ""/,
      'a filtered-to-zero list keeps the hatch clickable',
    );
    assert.match(hatch, /onClicked: root\.clearPicks\(\)/);
  }
  // 两颗「清空」共用一颗 clearPicks：先把搜索框复位，再发 ai.reset。少这一步，清空后框里还留着词、
  // 列表却是「无筛选」的结果 —— 模型侧 reset 把 view 整个换回 DEFAULT_VIEW（含 view.query），
  // 页面里的 root.keyword 不从 state 回填，只有这里能对齐。页头输入框里那句说法是另一回事，它必须留着当草稿。
  const clearBlock = slice(
    source,
    'function clearPicks()',
    'function openSettings()',
    'clearPicks body',
    // 实测 96 → 预算 240（右锚原本停在 songCountLabel，openSettings 插到中间会把它吞进窗口，
    // 所以改成贴着下一个函数名；宽度与换锚前同量级，预算按原样留着）
    240,
  );
  assert.match(clearBlock, /root\.keyword = "";\s*root\.run\("ai\.reset", \{\}\);/);
  assert.doesNotMatch(clearBlock, /promptField/);
  // 头部动作区只放「清空」一颗：设置入口在页脚那颗「去设置」上（点它开包内弹层），
  // 宿主页头那侧本来就有自己的设置按钮，这里再放一颗就是两个入口做同一件事。
  assert.doesNotMatch(expanded, /设置/);
  assert.doesNotMatch(collapsed, /settings/);
  // 第三条不能是死条件：hasError 必须在 syncState 里从活的 state 取，且排在 rowsToken 的提前返回之前。
  const syncBlock = slice(
    source,
    'function syncState()',
    'function sourceIndex(',
    'syncState body',
    // 与上面那条用例同一窗口、同一预算（实测 962）
    1200,
  );
  assert.match(syncBlock, /root\.hasError = Boolean\(state\.errorText\)/);
  // 先确认闸门行还在：它一旦被改名，indexOf 返回 -1 会让下面的排序断言报出一条文不对题的错。
  const gateAt = syncBlock.indexOf('state.rowsToken === root.rowsToken');
  assert.ok(gateAt > 0, 'syncState no longer gates the row refresh on state.rowsToken');
  assert.ok(
    syncBlock.indexOf('root.hasError') < gateAt,
    'hasError is refreshed after the rowsToken early-return, so a failed round can be dismissed only by regenerating',
  );
});

/**
 * 宿主 0.1.17 交叉审查后补的三条退让钉：菜单夹取、折叠态无障碍名、窄窗展开态收图标。
 * 三条都是「删了就没人拦」的形状——qmllint 只认得出「给不存在的属性赋值」（missing-property），
 * 对「漏写一个合法属性」零信号（实测：删掉 clampToWindow 行的副本 exit 0、双流全空），
 * 真机出屏与读屏静音又只能在清单里验收，所以这里各钉一条静态断言。
 */
test('the header slots and the context menu carry their host-0.1.17 concessions', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // ① 右键菜单：宿主 EchoMenu.qml:37 的 clampToWindow 默认 false，不显式给 true 就会画到窗口外。
  // 实测 448 → 预算 650（基线 7a256c1 + 本轮改动，量的是 codeOf 之后的源码）→ 2026-12-24 菜单加了
  // 三条跳转项，实测 999 → 预算 1080 → 同一天收藏项进场，实测 1206 → 预算 1320。右锚是 onClosed 那行，
  // 撑过头就会圈进行委托以外的下一块。
  const menu = slice(source, 'id: songMenu', 'onClosed: root.menuSongId', 'song menu block', 1320);
  assert.match(menu, /clampToWindow:\s*true/);
  // ② 折叠态那颗：宿主 EchoIconButton.qml:70 是 `Accessible.name: text`，缺 text 就是空无障碍名。
  // 这条不会被 tooltipText 顶包：`tooltipText` 尾巴上是大写 T 的 `Text:`，正则区分大小写，
  // 于是命中的只可能是真 `text:` 那一行（实测过，见变异记录）。
  // 实测 521 → 预算 700
  const collapsed = slice(
    source,
    'collapsedActions:',
    'onPlayRequested',
    'collapsed concession',
    700,
  );
  assert.match(collapsed, /text:\s*"清空"/);
  assert.match(collapsed, /tooltipText:\s*"清空"/);
  // ③ 展开态那颗的窄窗退让。三元两侧顺序钉死：写反成
  // `? AbstractButton.TextBesideIcon : AbstractButton.IconOnly` 必须红 —— 那是「窄窗才显示文字」，
  // 正好是要修的毛病本身。宿主 SongDetailHeader.qml:321/:332 用的是同一形状。
  // 实测 607 → 预算 800
  const expanded = slice(
    source,
    'additionalActions:',
    'collapsedActions:',
    'expanded concession',
    800,
  );
  assert.match(
    expanded,
    /display:\s*detailHeader\.compactExpandedActions\s*\?\s*AbstractButton\.IconOnly\s*:\s*AbstractButton\.TextBesideIcon/,
  );
});

/**
 * 空态与头部统计：四条文案各有触发条件；「去设置」直开包内设置弹层（`ui.showDialog`），
 * 不再是一句只指路的 toast。页头统计只剩「N 首歌曲」一枚。
 */
test('the footer carries the four empty states and the header carries the totals', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // 实测 3151 → 预算 3700（「去设置」改成直开弹层后那行 toast 文案退场，2026-12-23 生成区搬走后
  // 从 3189 再缩到 3151；量的是 codeOf 之后的源码）
  const footer = slice(source, 'id: listFooter', 'footer: emptyFooter', 'list footer', 3700);
  assert.match(footer, /readonly property bool empty: !root\.thinking && root\.rows\.length === 0/);
  assert.match(footer, /还没有 API Key，去「设置 → 插件 → AI 推歌」填一个。/);
  assert.match(footer, /没有匹配「/);
  assert.match(footer, /说一句想听什么，比如「加班时提神的美式老摇滚」。/);
  assert.match(footer, /text: "去设置"/);
  // 「去设置」直开包内设置弹层：正向钉调用点，反向钉旧的指路 toast 不许悄悄回来
  // （旧文案回来 = 点完只剩一句话、设置页还得自己找，正是用户报的那件事）。
  assert.match(footer, /onClicked: root\.openSettings\(\)/);
  assert.doesNotMatch(footer, /toast\.info\("在「设置/);
  assert.match(footer, /text: "重新生成"/);
  // 可见判据必须并进 enabled：`visible: false` 不交出 activeFocus，而 Controls 的 Button 默认
  // `activeFocusOnPress`，隐身那两颗仍会被空格激活（页脚因此会偷偷再开一层弹层 / 再发一轮生成）。
  // 这条从前的写法只钉 `!root.thinking && root.canGenerate`，把 `root.hasError` 摘掉也照样绿。
  assert.match(footer, /enabled: root\.hasError && !root\.thinking && root\.canGenerate/);
  // 「重新生成」走 root.generate()：草稿在页面属性上，页脚读不到页头 listTools 里的 promptField
  //（文件头 pragma ComponentBehavior: Bound）。旧写法 `prompt: promptField.text` 现在是跨块取值。
  assert.match(footer, /onClicked: root\.generate\(\)/);
  // 失败一轮后列表是空的，重打说法成本高：这条重试入口必须在筛出空表时也让位给错误文案。
  // 比的是两条 `if` 分支本身的位置 —— 早先写成裸 indexOf('root.hasError')，会被上面
  // `name: root.hasError ? …` 那行图标抢先命中，断言就变成恒真的假闸。
  const errorAt = footer.indexOf('if (root.hasError)');
  const filterAt = footer.indexOf('if (root.totals && root.totals.filtering');
  assert.ok(errorAt > 0 && filterAt > 0, 'the footer lost the error or the filtered-empty branch');
  assert.ok(errorAt < filterAt, 'the filtered-empty branch shadows the error text');
  // 搜索文案读页面自持的 keyword：view.query 可能是 300 ms 前的旧值，用它就会出现「筛完却说没筛」
  assert.match(footer, /root\.keyword/);
  const header = slice(
    source,
    'SongDetailHeader {',
    // 2026-12-23 生成区搬进页头后右锚从 `additionalActions: Component {` 前移到
    // `listTools: Component {`：本用例断言的属性（typeLabel/heading/cover/secondaryDetails/统计）
    // 全在这一段里，生成区那一块由下面的 'header listTools slot' 窗口单独负责。窗口不扩容，
    // 「顶包门」就不因为一次搬运被撑开（右锚若留在 additionalActions，窗口从 2255 涨到 3781）。
    'listTools: Component {',
    'detail header',
    // 实测 2255 → 2282（R53 封面解耦只加了 objectName 与换了 source 绑定）→ 预算 2800
    2800,
  );
  assert.match(header, /typeLabel: "AI"/);
  assert.match(header, /heading: "AI 推歌"/);
  assert.match(header, /playable: root\.hasRows && !root\.thinking/);
  assert.match(header, /showBatchAction: false/);
  assert.match(header, /loading:\s*root\.thinking/);
  assert.match(header, /resourceActive: root\.pageActive/);
  assert.match(header, /coverComponent: Component \{/);
  assert.match(header, /placeholderGlyph: "sparkles"/);
  // R53：页头封面与列表解耦，恒为 `createThemedIconCoverUrl` 铸出的主题色封面。绑的是页面属性，
  // objectName 供真机对账；反向钉拦住「改回首行图」——首行图会让封面随筛选/排序换图，宿主这类
  // 页头的封面是集合身份而不是缩略图。铸封面那条通路的守卫形态由下一条用例单独钉。
  assert.match(header, /source: root\.headerCoverUrl/);
  assert.match(header, /objectName: "aiPicksHeaderCover"/);
  assert.doesNotMatch(
    header,
    /source:[^\n]*rows\[0\]/,
    '页头封面又 coupled 回首行：筛选/排序会连封面一起换掉',
  );
  // 统计标签走 secondaryDetailsComponent 的 Flow，Flow 子项必须自己给出宽高才量得出行
  assert.match(header, /objectName: "aiPicksMetadata"/);
  assert.match(header, /objectName: "aiPicksSongCount"/);
  // 页头只剩「N 首歌曲」一枚是 2026-12-23 用户定的观感：多标签那颗 `EchoTextTagRow` 连同
  // 它的 objectName 一起退场，留着这条反向钉是为了「顺手加回一枚标签」必须显式改这里。
  assert.doesNotMatch(source, /objectName: "aiPicksMetadataField"/);
  assert.match(header, /width: Math\.min\(parent\.width, implicitWidth \+ 4\)/);
  // 同一个观感下的另一半：filter 是为「空串就不渲染」服务的，标签只剩一枚且永远有文本，
  // Repeater 与它一起退场 —— 2026-12-23 用户定的口径，加回 Repeater 就得改这条。
  assert.doesNotMatch(source, /\.filter\(value => value\.length > 0\)/);
  // 歌曲数那一枚在页面根部算好（totals 缺失即退回 rows.length），头部只负责摆；两头都要钉住
  // 才抓得住「把 totals 的键名写错」和「头部忘了渲染」两类回归。
  assert.match(header, /text: root\.songCountLabel/);
  assert.match(
    source,
    /readonly property string songCountLabel: \(root\.totals \? Number\(root\.totals\.total\) : root\.rows\.length\) \+ " 首歌曲"/,
  );
  // 页头不再报歌手数与总时长（2026-12-23 用户定的观感）：两个标签属性与那两串文案都不许回到
  // 页面里。模型载荷仍下发 artistCount / durationText —— 留着只是因为删它要连动 `view.ts` 的键表
  // 与逻辑套件里那组 deepEqual 断言，换来的只是载荷少两个没人读的字段，与观感无关。
  // （此前这句写的是「宿主界面检查器要原样导出 ui.state」，2026-12-25 逐字核宿主后作废：
  // 那个检查器列的是界面贡献项的 key/owner/label，见宿主 `PluginUiInspectorModel.cpp:98-104`。）
  assert.doesNotMatch(source, /artistCountLabel|durationLabel|位歌手|总时长/);
});

/**
 * 页头副标题自 2026-12-25 起固定两态（用户定）：装配层写了那一行就报「为您推荐「提示词」N首。」，
 * 没写就落问候语，错误与忙态照样占住同一行。这里只能源码级钉（页面是内联绑定，没有可抽取的函数），
 * 判序因此要看 **return 语句的先后**，不是条件里两个字段名谁先出现 —— 2026-12-25 复审 D-C1 实测：
 * 按「首次出现次序」判，把这段写成「errorText 里再套一层 statusText 优先」的嵌套反转照样绿。
 */
test('the header subtitle is the fixed line with the greeting as its only fallback', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // 实测 368 → 预算 500（量的是 codeOf 之后的源码，页面注释不进这个数）
  const sub = slice(source, 'subtitle: {', 'playable: root.hasRows', 'header subtitle', 500);
  assert.match(sub, /const state = root\.plugin\.ui\.state;/);
  assert.doesNotMatch(sub, /root\.s\b/, '副标题改读页面自己拷的镜像：换单之外的一帧刷不出来');
  // 错误优先于列表文案，且这条优先级是「谁占住顶部那行」的唯一排序，两处判序而不是两条独立断言。
  const errRet = sub.indexOf('return String(state.errorText)');
  const statusRet = sub.indexOf('return String(state.statusText)');
  assert.ok(
    errRet >= 0 && statusRet > errRet,
    '错误必须先落地：嵌套改写把 statusText 塞进错误分支也算反转',
  );
  assert.match(sub, /return String\(state\.statusText\);/);
  // 问候语是唯一的第三种说法，逐字钉（改了字面就等于改了用户定的那句）。
  assert.match(sub, /return "今天想听什么类型的歌曲呢？AI帮你推荐哦~";/);
  // 页面不许自己拼第四种：旧的两句提示语（空态那句留在页脚、播放回执那句已删）都不该回到这一行。
  assert.doesNotMatch(sub, /说一句想听什么|想从中间某首开始|找到 /);
});

/**
 * R53：主题色封面只在装载时铸一次，形态必须是「if (plugin.cover) 守卫 + try/catch + 失败落空串」。
 * 少任何一件都不是防御：宿主动作域失效时该 API 返回空串，被挪走或改名时是 TypeError —— 本页任何
 * 未捕获异常都让整页装载失败（宿主把 QML 加载告警直接判失败，症状就是空白页）。空串落回
 * `placeholderGlyph: "sparkles"`，是可见的降级而不是坏页。
 */
test('the header cover is minted behind a guard and a try/catch', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // 实测 298 → 预算 400（量的是 codeOf 之后的源码，页面注释不进这个数）
  const block = slice(source, 'Component.onCompleted: {', 'Connections {', 'onCompleted body', 400);
  assert.match(block, /if \(plugin\.cover\) \{/);
  // 赋值必须是 try 的**第一条**语句：把它提到 try 之外（哪怕原地留一个空 try 壳）等于没有守卫，
  // 而裸调正是这条用例存在的理由——R53 复审变异 i1 实测旧的两条分钉拦不住那种挪法。
  assert.match(
    block,
    /try \{\s*\n\s*root\.headerCoverUrl = plugin\.cover\.createThemedIconCoverUrl\(\{ icon: "sparkles" \}\);/,
  );
  assert.match(block, /catch \(error\) \{\s*\n\s*root\.headerCoverUrl = "";/);
  // syncState 仍要在同一次装载里跑：把它挪去别处等于首屏拿不到状态。
  assert.match(block, /syncState\(\);/);
  // 反向钉「无守卫裸调」：删掉 try/catch 后赋值行会紧贴 `}` 与 syncState()，本条当场红。
  assert.doesNotMatch(
    block,
    /createThemedIconCoverUrl\([^)]*\)\s*;?\s*\n\s*(syncState\(\)|\}\s*\n\s*syncState\(\))/,
    'unguarded mint call is back: one exception here fails the whole page load',
  );
});

/**
 * 「去设置」这条通路的两端：页面侧发起 ui.showDialog 并兜住失败，壳侧补上宿主正文区欠的滚动
 * 与正文自报的纵向隐式高。钉的是「少一半就看不见设置页」的形状：showDialog 的选项写错宿主直接
 * 判失败（state 3），壳里少了 Flickable 就把设置页截断（docs/sdk.md:191「正文自备自然高度和必要
 * 滚动」），少了 implicitHeight 宿主根本不知道该给弹层多高（EchoAsyncContent.qml:27 → EchoDialog.qml:204）。
 */
test('the settings entry opens the in-package dialog shell instead of a toast', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const dialogSource = codeOf(await readFile(SETTINGS_DIALOG, 'utf8'));
  // 发起端走窗口，不用整页正则 —— 本文件上面 slice() 的头注说得很清楚：整页正则会重新打开
  // 「别处出现同名串就能顶包」的门。窗口从函数名贴到下一段属性声明，正好包住 showDialog 的选项。
  const openBlock = slice(
    source,
    'function openSettings() {',
    'readonly property string songCountLabel',
    'openSettings body',
    // 实测 550 → 预算 600（2026-12-23 补 `qml/` 前缀、`handler();` 补判与 state 早退后复量）
    600,
  );
  // 三个选项各有独立的失败形状：component 解析不到包内路径 → 宿主直接判失败，弹层永远起不来；
  // width 缺省落回 400（EchoPluginUi.cpp:65）会把设置页挤窄；title 缺省是插件名（:89），
  // 少了它窗口就叫「AI 推歌」，和侧栏页签分不出彼此。
  assert.match(openBlock, /plugin\.ui\.showDialog\(\{/);
  // 2026-12-23 修正：这条原写作 /component:\\s\*"SettingsDialog\\.qml"/ —— 它钉的正是**坏掉的那个值**。
  // 宿主的 component 相对**包根**解析，本插件的正文在 qml/ 下，裸文件名解析成空串（真机「点了没反应」）。
  // 这里退一步只钉「送的是某个以 SettingsDialog.qml 结尾的字面量」，把「相对包根且磁盘上真实存在」
  // 整条交给下一条用例：同一个洞钉两处，删掉 `qml/` 会同时红两条，不利于按条定位。
  assert.match(openBlock, /component:\s*"[^"]*SettingsDialog\.qml"/);
  assert.match(openBlock, /width:\s*640/);
  assert.match(openBlock, /title:\s*"AI 推歌设置"/);
  // 空返回闸门。宿主今天每条路都返回新建的 op（EchoPluginContext.cpp:135-139 从不返回 null），
  // 所以它是纯防御、与 local-music BrowserPage.qml:153-154 同形；但少了它，一旦宿主某条路改判空，
  // handler 里第一句 `operation.state` 就是 TypeError。删掉那两行本条必红（2026-12-23 探针验证）。
  assert.match(openBlock, /if \(!operation\)\s*\n\s*return;/);
  // 反向钉：`height` 与 `loading*` 这两个选项各自要额外的 feature 声明（host-contract.json:283-284），
  // 本页没声明就没资格用。实测宿主 `EchoPluginUi::showDialog` 自己不查 features（该文件里没有
  // `features` 字样，`ui.dialogs` 只登记在 PluginPackage.cpp:345 的允许清单里），所以现在写进去
  // 不会立刻炸；但这条路一旦铺开，将来宿主补上门禁就是真机上多一个 state 3 的哑弹。
  assert.doesNotMatch(openBlock, /(^|[\s{])height\s*:/);
  assert.doesNotMatch(openBlock, /(^|[\s{])loading[A-Za-z]*\s*:/);
  // 失败兜底：宿主在选项键非法、包内路径或尺寸不合法、已开满 8 个弹层时第 9 次请求都是 state 3 +
  // errorMessage（EchoPluginUi.cpp:41 / :76 / :83-84）。不接住就等于点了没回声 —— 与 local-music 同口径。
  // 失败判定口径只有宿主 State::Failed = 3，且整段只判一次（都在 handler 里）。基线原本钉字面
  // `state === 3`，2026-12-23 把 handler 改成早退式 `state !== 3` 后那串字面就成了假闸，这里改成
  // 数口径：出现第二次行内判定 = 有人把兜底又抄了一遍。字面形状由下面那条 regex 独占。
  assert.equal(
    (openBlock.match(/operation\.state\s*[!=]==?\s*3/g) || []).length,
    1,
    'the state-3 failure caliber must be judged exactly once in openSettings',
  );
  assert.match(
    openBlock,
    /plugin\.toast\.danger\(operation\.errorMessage \|\| "无法打开插件设置"\)/,
  );
  // completed 每轮只发一次（宿主 EchoPluginOperation::finish 有 finished() 早退 :32-33），所以这句
  // disconnect 不改变可见行为；它只在**失败**那支解绑。成功那次连接会留到 operation 自身析构 ——
  // op 挂在插件上下文上（EchoPluginContext.cpp:137 `new EchoPluginOperation(this, &m_engine)`），
  // 弹层关掉并不删它（EchoPluginDialog 析构删的是正文项 m_owner，见 :23 与 :62 setParent），
  // 于是每开一次设置就多一个不会再触发的惰性闭包。local-music（BrowserPage.qml:155-159）是无条件
  // 解绑，本页为了异步回声必须先按 state 早退，这是它付的代价；有界（一次成功=一个闭包、
  // completed 不再发），故 2026-12-23 复审记为 nit 而非缺陷，改与不改都要动下面那条 state 钉。
  // 这条钉的是写法形状：后人当冗余删掉就得在这里被拦住。
  assert.match(openBlock, /operation\.completed\.disconnect\(handler\)/);
  assert.match(openBlock, /operation\.completed\.connect\(handler\)/);
  // 但 disconnect 不许是 handler 的第一句（2026-12-23 复审时发现的自伤）：下面那次补判发生在弹层
  // 还在 Running 的时候，先摘连接就把「正文构造失败」那条异步回声掐死了（宿主
  // EchoPluginDialog.cpp:137 → m_opening->fail → completed）。所以 handler 必须先按 state 早退。
  // 把这两行删掉（=改回「进来先 disconnect」）本条必红。
  assert.match(
    openBlock,
    /const handler = function \(\) \{\s*if \(operation\.state !== 3\)\s*return;\s*operation\.completed\.disconnect\(handler\);/,
    'handler disconnects before judging the state, which silences the async ComponentError echo',
  );
  // 2026-12-23 真机回报「点『去设置』没反应」的第二半：宿主的失败是**同步**落地的 ——
  // EchoPluginUi.cpp:68-78 在 showDialog 返回之前就 `op->fail(...)` 并 `return op`，而
  // EchoPluginOperation.cpp:30-41 的 `finish()` 里 `emit changed(); emit completed();` 已经跑完。
  // 本函数是「先拿返回值、后 connect」，这一枪永远接不到（`EchoPluginOperation.h:55-58` 的
  // `finished()` 不是 Q_INVOKABLE，QML 侧也读不到，只能按 state 判）。所以 connect 之后必须立刻
  // 按同一口径再补判一次 —— 只连信号等于没兜。删掉 `handler();` 这一行本条必红。
  assert.match(
    openBlock,
    /operation\.completed\.connect\(handler\);\s*handler\(\);/,
    'a synchronously failed dialog operation is never echoed, because connect happens after the shot was fired',
  );
  // 补判不许写成「把失败处理再抄一遍」：整段里 toast.danger 只能出现一次，否则真机同步失败会连弹
  // 两遍。一次性来自宿主：terminal 之后 finish() 有 finished() 早退，completed 不会发第二次。
  assert.equal(
    (openBlock.match(/toast\.danger\(/g) || []).length,
    1,
    'the synchronous backstop duplicates the danger toast instead of reusing the one handler',
  );
  // 壳侧两个 required 属性是宿主契约（PluginDialogOptions 注释「required properties: plugin, dialog」）：
  // 漏任一个宿主构造正文就失败，页面侧只剩一句 toast，根因看不出来。
  assert.match(dialogSource, /objectName:\s*"aiPicksSettingsDialog"/);
  assert.match(dialogSource, /required property EchoPluginContext plugin/);
  assert.match(dialogSource, /required property EchoPluginDialog dialog/);
  // 滚动必须由壳提供（正文本身是按「registerSettings 面板自带滚动」写的裸 ColumnLayout）：
  // 少了 Flickable 或把 contentHeight 写死成常量，弹层里的高设置页就被截断且拖不动。
  assert.match(dialogSource, /Flickable\s*\{/);
  assert.match(dialogSource, /contentHeight:\s*body\.implicitHeight/);
  assert.match(dialogSource, /ScrollBar\.vertical:\s*EchoScrollBar/);
  assert.match(dialogSource, /interactive:\s*body\.implicitHeight > height/);
  // 壳必须把 plugin 递给正文：漏了就是 Settings.qml 的 required property 拿不到值，正文整块空白。
  assert.match(dialogSource, /Settings\s*\{/);
  assert.match(dialogSource, /plugin:\s*dialogRoot\.plugin/);
  // 正文自报的隐式高是宿主唯一的纵向真值：`EchoAsyncContent.qml:27` 取正文 item 的
  // `implicitHeight` 当自己的隐式高，`EchoDialog.qml:204` 再拿它算 `Layout.preferredHeight`。
  // 这行被删掉就没人补，弹层变成「打得开、看不见内容」——而它是本轮最容易犯的形状，所以必须钉。
  // 控制方与复审各测一次：手删 `implicitHeight: Math.min(…)` 后配对套件 177/177 全绿、qmllint 也
  // exit 0，此前这一整条线是零覆盖。
  assert.match(
    dialogSource,
    /implicitHeight:\s*Math\.min\(body\.implicitHeight,\s*maxBodyHeight\)/,
  );
  // 上界的两个出口都钉住：有窗口时跟随窗口高并留 160 边距，取不到窗口时退回 680；下界 320 保证
  // 小窗不把正文压扁。写成常量或把下界挪掉都会让上面那条 implicitHeight 绑定跟着失真。
  assert.match(
    dialogSource,
    /readonly property real maxBodyHeight: Window\.window \? Math\.max\(320, Window\.window\.height - 160\) : 680/,
  );
  // 保存通路只在 Settings.qml：壳自己发命令就绕过设置页那套输入校验（README「配置」一节的口径），
  // 会出现「弹层里改了、命令层没走校验」的第二真值来源。
  assert.doesNotMatch(dialogSource, /executeCommand\(|root\.run\(/);
});

/**
 * 「去设置」那条 `component` 必须按宿主 `PluginPackage::resolve` 的口径**在包根下真实存在**。
 * 宿主 services/plugins/PluginPackage.cpp:421-430：空串、`QDir::isAbsolutePath`、含 `\\` 一律直接
 * 返回空串；`QDir::cleanPath` 后 `..`/`../` 开头也拒；剩下取
 * `QFileInfo(QDir(root).filePath(clean)).canonicalFilePath()`，**必须 isFile() 且落在包根之下**才回。
 * 也就是说 `component` 是**相对包根**的路径，不是相对调用页 —— 本插件的包里没有根级
 * `SettingsDialog.qml`（`unzip -l dist/ai-picks-1.0.0.echomod` 只有 `qml/SettingsDialog.qml`），
 * 裸文件名解析成空串 → EchoPluginUi.cpp:59 拿到空 path → :68-78 `op->fail("InvalidArgument",
 * "Invalid package component or dialog dimensions")` → 同步 state 3。2026-12-23 真机回报
 * 「点『去设置』没有反应」就是这条：路径少 `qml/` 前缀 → resolve 返回空 → 同步 state 3，
 * 而页面当时只连信号不补判（补判那条钉在上一条用例里），于是连一句 toast 都没有。
 * 对照 `local-music`：它把 `SettingsDialog.qml` 放在**包根**，同款代码在它那儿是通的 ——
 * 这条差异就是它没坏而本插件坏了的原因。
 * 为什么不能再靠一条子串正则：既有断言 `/component:\s*"SettingsDialog\.qml"/` 对「加了 `qml/`
 * 前缀」与「没加」两种写法都绿（前者含后者作子串），分不清。所以这里把字面量**抓出来**，
 * 再照宿主的判定顺序逐条跑一遍，最后落到磁盘上验存在。
 */
test('the settings dialog component resolves against the package root', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const openBlock = slice(
    source,
    'function openSettings() {',
    'readonly property string songCountLabel',
    'openSettings body',
    // 与上一条用例同一窗口、同一预算（实测 550）
    600,
  );
  const hit = openBlock.match(/component:\s*"([^"]*)"/);
  assert.ok(hit, 'openSettings no longer passes a quoted string literal as `component:`');
  const component = hit[1];
  assert.ok(
    component.length > 0,
    '宿主 resolve 的第一条判据就是 relative.isEmpty()，空串直接返回空',
  );
  // 下面四条按宿主源码的顺序拒绝：绝对路径（POSIX `/`、Windows 盘符与 UNC 都由 QDir::isAbsolutePath
  // 覆盖，这里按形状拦前三种）、反斜杠、跳出包根。写脏任何一条真机都是 state 3。
  assert.ok(!component.startsWith('/'), `an absolute path is rejected by the host: ${component}`);
  assert.ok(!component.startsWith('\\'), `a backslash lead is rejected by the host: ${component}`);
  assert.ok(!/^[A-Za-z]:/.test(component), `a drive-qualified path is rejected: ${component}`);
  assert.ok(
    !component.includes('\\'),
    `宿主 resolve 见 contains('\\\\') 直接返回空串: ${component}`,
  );
  const clean = component.replace(/^\.\//, '');
  // 只拦「cleanPath 之后仍以 `..` 打头」这一种，与宿主 :425-427 一字不差。中间的 `..` 合法：
  // `qml/../qml/SettingsDialog.qml` 经 QDir::cleanPath 变成 `qml/SettingsDialog.qml`，宿主照样解析得到
  // （本轮拿它做过变异反例，配对套件确实全绿 —— 那是正确行为，不是漏钉，别顺手改成 includes('..')）。
  assert.ok(
    !clean.startsWith('../') && clean !== '..',
    `escaping the package root is rejected by the host: ${component}`,
  );
  // 最后这条才是抓得住 2026-12-23 那轮事故的那条：包根之下真的有这个文件。
  const target = fileURLToPath(new URL(`../plugins/ai-picks/${clean}`, import.meta.url));
  assert.ok(
    existsSync(target),
    `宿主 resolve("${component}") 会返回空串 → showDialog 同步 state 3 → 点了没反应；` +
      `包根下没有这个文件：${target}`,
  );
  assert.ok(statSync(target).isFile(), `resolve 还要求 QFileInfo::isFile()：${target}`);
  // 顺手钉住包根下那份**根级**同名文件仍然不存在：本插件的正文在 qml/ 下，
  // 「把文件挪到包根去迁就裸文件名」同样能过上面几条，但那会改掉包内布局，得显式过这里。
  assert.ok(
    !existsSync(fileURLToPath(new URL('../plugins/ai-picks/SettingsDialog.qml', import.meta.url))),
    'a root-level SettingsDialog.qml reappeared, so the bare filename would resolve again',
  );
  // 上面几条看的是源码树，宿主 resolve 的是**包根**，两者等价还差一步：路径的顶级段必须在
  // `plugin.config.json` 的 `assets` 里。打包器只收声明过的资产
  // （packages/tools/packages.mjs:363 `for (const asset of config.assets) await copy(...)`），
  // 所以把正文挪进源码树另一个角落（另建一个 `ui/` 之类）照样能过 existsSync，却静默进不了包，
  // 真机表现与 2026-12-23 那次一模一样：resolve 空串 → 同步 state 3 → 点了没反应。
  const packConfig = JSON.parse(
    await readFile(
      fileURLToPath(new URL('../plugins/ai-picks/plugin.config.json', import.meta.url)),
      'utf8',
    ),
  );
  const assetRoots = packConfig.assets.map((asset) => String(asset).replace(/\/+$/, ''));
  const topSegment = clean.split('/')[0];
  assert.ok(
    assetRoots.includes(topSegment),
    `component 的顶级段 "${topSegment}" 不在 plugin.config.json 的 assets ${JSON.stringify(
      assetRoots,
    )} 里 —— 源码树有这个文件也不会被打进包: ${component}`,
  );
});

/**
 * 生成入口（提示词框 +「生成歌单」）挂在页头动作行的 `listTools` 槽 —— 用户 2026-12-23 的第三项要求：
 * 「把输入框移到页头右边的空白区域内，不要放在下面」，形态定为**单行框、滚动折叠后仍可输入**。
 * 位置口径要说准：宿主动作行（:312-349）左推、末尾一块 fillWidth 空白，所以本槽落在「播放 → 清空」
 * 之后、空白之前，贴的是那排按钮的右端；右锚只发生在折叠行（:353-386）。
 * 宿主可用面逐行核过 modules/EchoMusic/Music/SongDetailHeader.qml（0.1.17 基线，只读）：
 *  - :36 `property Component listTools`；消费点 :64-68 那个 Loader 按 `pinnedActions` 在
 *    pinnedSlot / expandedSlot 之间换 parent —— 展开态落在动作行 :312-349 的 expandedSlot
 *    （行序 [播放][批量][additionalActions][expandedSlot][filler]），滚过页头（:58 的
 *    `pinnedActions: progress >= .72`）后重挂到折叠行 :353-386 的右锚 + 垂直居中，
 *    挤不下时 :62 的 wrapActions 会把页头抬高一行。
 *  - ToolSlot :70-74 按 `tools.implicitWidth/implicitHeight` 定尺寸，所以槽内根必须是能自报
 *    隐式尺寸的 RowLayout。范式照宿主自家两页：ArtistDetailHeader.qml:50-72、FavoritesPage.qml:83-100。
 *  - 折叠行 56 高（:59 sliverHeight 收到底），EchoControlSize.qml:13-15 的 Standard 是 36 —— 放得下。
 * 关键前提：**必须用 EchoTextField，不许裸 TextField**（宿主 Controls/EchoTextField.qml:63-70 挂
 * EchoInputBackground、:24 `color: colors.text`、:36-38 placeholder 走 colors.secondaryText）。
 * 本页 import 的是 QtQuick.Controls.Basic，裸控件不画背景 —— 上一轮真机「看不见输入的地方」的同款坑。
 */
test('the generate entry lives in the header listTools slot', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const tools = slice(
    source,
    'listTools: Component {',
    'additionalActions: Component {',
    'header listTools slot',
    // 实测 1526 → 预算 1750（约 15% 余量；再宽就会把 additionalActions 那颗按钮组圈进来顶包）
    1750,
  );
  // 槽位挂在页头类型上，不是工具栏里。右锚原先是 `onPlayRequested:`（页面里两处命中，本窗口实测
  // 4942 且没有预算 —— R67 I-3：不给 `max` 就等于这条的宽度承诺不存在）。换成 `additionalActions:`
  // 收口：它是同一个页头对象上的下一个槽位，实测 3814，窗口窄了 1100 多字符，圈进别块的空间更小。
  const headerBlock = slice(
    source,
    'SongDetailHeader {',
    'additionalActions: Component {',
    'detail header',
    // 实测 3814 → 预算 4200（约 10% 余量；再宽就会把 additionalActions 那颗按钮组圈进来顶包）
    4200,
  );
  assert.ok(
    headerBlock.indexOf('listTools: Component {') > 0,
    'listTools is not declared on the SongDetailHeader',
  );
  // 根是 RowLayout，间距随宿主 actionSpacing 走（:44 在 tightActions 或 width<380 时落到 4）
  assert.match(
    tools,
    /^listTools: Component \{\s*RowLayout \{\s*spacing: detailHeader\.actionSpacing/,
  );
  // 单行框：正向钉宿主封装件，反向钉裸控件与多行件
  assert.match(tools, /EchoTextField\s*\{/);
  assert.doesNotMatch(tools, /(?<!Echo)TextField\s*\{/);
  assert.doesNotMatch(tools, /(?<!Echo)TextArea\s*\{/);
  // 用户第三项要求的形态是「滚动折叠后仍可输入」，README 也照这个承诺写。槽位里出现任何 `visible:`
  // 都可能把入口整块藏掉（最典型的就是照抄宿主 additionalActions 那块 `visible: !pinnedActions`，
  // 一写就等于滚过页头后再也打不了字）；宿主 ToolSlot 还会在 implicitWidth 归零时自己隐藏整块
  //（SongDetailHeader.qml:71），所以这一排不许被绑成零宽。注释里没有 `visible:` 打头的行，
  // 且本窗口取自 codeOf()，看到的只有真代码。
  assert.doesNotMatch(tools, /^\s*visible:/m);
  // 输入框本体的子窗口：`enabled` 必须钉在**框**上，不能靠按钮那行 `!root.thinking && root.canGenerate`
  // 的前缀命中 —— 整窗匹配时删掉框自己的 enabled 套件照样全绿（上一轮复审实测），那就是假钉。
  const field = slice(tools, 'EchoTextField {', 'EchoSoftButton {', 'prompt field', 900);
  assert.match(field, /enabled: !root\.thinking\s*$/m);
  assert.match(tools, /id: promptField/);
  assert.match(tools, /objectName: "aiPicksPromptField"/);
  assert.match(tools, /placeholderText: "比如：通勤路上提神的英文老歌"/);
  // 草稿归页面自持，且只能由这一处写、由 generate() 读 —— 与搜索框 keyword 同一口径。
  assert.match(tools, /text: root\.promptDraft/);
  assert.match(tools, /onTextEdited: root\.promptDraft = text/);
  assert.match(tools, /onAccepted: root\.generate\(\)/);
  // 宽度分档（输入框在那一排右端能占多少，按页头宽度收）：150/220/320。折叠态那一档取 160，
  // 与下面工具栏搜索框的 preferredWidth 同值（用户 2026-12-24 第五项），两排右缘才对得齐。
  assert.match(
    tools,
    /implicitWidth: detailHeader\.pinnedActions\s*\?\s*160\s*:\s*detailHeader\.width < 640 \? 150 : detailHeader\.width < 900 \? 220 : 320/,
  );
  assert.match(source, /Layout\.preferredWidth:\s*160/);
  // 溢出预算只许取自已锚定的祖先与内在内容，不得读同层被排布子项的尺寸
  //（宿主 SongDetailHeader.qml:219-221 那段注释的口径，它禁的是 width 与 visibility 两类）。
  // 逐条扫尺寸读取，只放行 detailHeader：`\.width\b` 单条会漏掉 `promptField.implicitWidth`
  // 这种同层写法，所以把 implicitWidth 一起圈进来。
  for (const hit of tools.matchAll(/([A-Za-z_][\w.]*)\.(?:implicit)?[wW]idth\b/g)) {
    assert.equal(hit[1], 'detailHeader', `the slot reads a non-ancestor width: ${hit[0]}`);
  }
  // 「生成歌单」那颗：文案/禁用/图标/无障碍名四条都在，退让形状照宿主 :320-321 与 FavoritesPage:94。
  assert.match(tools, /objectName: "aiPicksGenerateButton"/);
  assert.match(tools, /text: root\.thinking \? "生成中…" : "生成歌单"/);
  assert.match(tools, /accent: true/);
  assert.match(tools, /glyph: "sparkles"/);
  assert.match(tools, /enabled: !root\.thinking && root\.canGenerate/);
  assert.match(tools, /onClicked: root\.generate\(\)/);
  assert.match(
    tools,
    /display:\s*detailHeader\.pinnedActions \|\| detailHeader\.compactExpandedActions\s*\?\s*AbstractButton\.IconOnly\s*:\s*AbstractButton\.TextBesideIcon/,
  );
  // 图标态那颗的宽度 = glyph 槽 16 + 左右内边距（右距镜像左距），默认档 12 出 40、比「定位」的 36
  // 宽 4 px，所以图标态单独收 10（用户 2026-12-24 第五项）；窄窗 tightActions 仍照宿主收一寸。
  assert.match(
    tools,
    /leftPadding:\s*detailHeader\.tightActions\s*\?\s*5\s*:\s*display === AbstractButton\.IconOnly\s*\?\s*10\s*:\s*EchoControlSize\.buttonPaddingFor\(size\)/,
  );
  // 页面上的另外两半：草稿属性 + 那个把两处的点击都收拢到一页的函数。
  assert.match(source, /property string promptDraft: ""/);
  assert.match(
    source,
    /function generate\(\) \{\s*root\.run\("ai\.generate", \{ prompt: root\.promptDraft \}\);/,
  );
  // 页脚那颗「重新生成」也走同一条函数：内联 Component 的 id 跨不出去（ComponentBehavior: Bound），
  // 留着 `promptField.text` 就是拿到 undefined 再拼成 "undefined" 发给模型。
  const footer = slice(source, 'id: listFooter', 'footer: emptyFooter', 'list footer', 3700);
  assert.doesNotMatch(footer, /promptField/, 'the footer reaches into the header slot for a value');
  assert.match(footer, /onClicked: root\.generate\(\)/);
});

/**
 * 工具栏两行：页签 + 搜索 + 定位、排序表头。生成入口 2026-12-23 从这里的**第一行**搬进页头动作行的
 * `listTools` 槽（见上一条用例），所以本用例同时钉「该在的在」与「搬走的没留下残渣」。
 * 第二条吸顶工具栏靠 stickyTop 骑在页头下沿，flowPosition 用展开高
 *（BrowserPage.qml 的 `toolbar` 上那两行 `flowPosition: detailHeader.expandedHeight`、`stickyTop: pageHeader.height`）。
 */
test('the second sticky header carries tabs, search and the sort row', async () => {
  const source = codeOf(await readFile(PAGE, 'utf8'));
  // 实测 3469 → 预算 4000（生成区 2026-12-23 从工具栏搬进页头 listTools 后复量，那一行连同
  // promptRowHeight 一起退场，窗口从 4671 缩到这里）；R53 定位钮常驻 + 让位公式进了这一段，复量
  // 3874，预算没抬。量的是 codeOf 之后的源码，注释不进这个数，工具栏仍是本页最大的一块
  const toolbar = slice(source, 'id: toolbar', 'EchoMenu {', 'toolbar block', 4000);
  assert.match(source, /stickyTop:\s*pageHeader\.height/);
  assert.match(source, /flowPosition:\s*detailHeader\.expandedHeight/);
  // 发丝线落在页签行下沿。生成区 2026-12-23 搬进页头之后，本页工具栏的第一行就是页签行，
  // 与宿主同形（BrowserPage.qml 的 `toolbar` 里那条 `EchoDivider` 写 `y: tabsRow.height - 1`），
  // `tabsRow.y` 恒为 0（ColumnLayout spacing 0 + 首行）。式子仍带上那一项是有意的：它今天无害，
  // 而谁再往上面插一行，线不会像原来那样画进行内部。写错成整条挪走或缺 `- 1`，本条红。
  assert.match(toolbar, /EchoDivider\s*\{[\s\S]{0,400}?y:\s*tabsRow\.y \+ tabsRow\.height - 1/);
  assert.doesNotMatch(toolbar, /y:\s*tabsRow\.height - 1\s*\n\s*height:/);
  assert.match(toolbar, /lineColor:\s*Theme\.subtleBorder/);
  assert.match(toolbar, /objectName: "aiPicksToolbarRow"/);
  assert.match(toolbar, /id: tabsRow/);
  // 工具栏的高度只剩两行（页签 56 + 有行时的排序表头 44）：生成区那 66 px 连同常量一起退场，
  // 三个列表的 topMargin 都跟着 toolbar.height 走，少改一处就是首行被吸顶条压住或空出一截。
  assert.match(
    toolbar,
    /height:\s*root\.tabsRowHeight\s*\+\s*\(root\.songHeaderShown \? root\.sortRowHeight : 0\)/,
  );
  assert.doesNotMatch(
    source,
    /promptRowHeight/,
    'the 66 px prompt row is back in the toolbar math',
  );
  assert.doesNotMatch(source, /objectName: "aiPicksPromptRow"/);
  // 生成入口整块搬走之后，页面上不许留下任何一处「从别的块读那个输入框」的写法：
  // promptField 的 id 只在页头 listTools 那块内可见（文件头 pragma ComponentBehavior: Bound），
  // 页脚引用它拿到的是 undefined，「重新生成」就变成送 "undefined" 出去。
  assert.doesNotMatch(source, /promptField\.text/, 'another block still reads the header field');
  // 反向钉按整页（不只工具栏）：本页任何位置再冒出裸 Basic 输入控件都是同一类缺陷 ——
  // QtQuick.Controls.Basic 的 TextArea 背景是 `visible: contrastPreference === Qt.HighContrast`
  // （Basic/TextArea.qml:32-33），普通主题下整层不画，配色还走窗口 palette 而非 Theme.colors，
  // 真机上就是「看不见能打字的地方」。`Echo` 前缀要排除掉（宿主封装件已在本页多处使用）。
  // 旧断言写 /TextArea\s*\{/ 抓不住这件事：`EchoTextArea {` 里也含 "TextArea {"，改前改后都绿。
  assert.doesNotMatch(source, /(?<!Echo)(TextArea|TextField)\s*\{/);
  // EchoTextArea 一并退场：本轮形态是**单行框**（用户 2026-12-23 定的「单行框、滚动折叠后仍可输入」），
  // Standard 的 36 px 才塞得进 56 px 的折叠条，多行框会把页头动作行顶高。
  assert.doesNotMatch(
    source,
    /EchoTextArea/,
    'the multi-line field came back into the header slot',
  );
  assert.match(toolbar, /EchoDetailTabs\s*\{/);
  assert.match(toolbar, /labels: \["歌曲", "歌手"\]/);
  // 页签计数的两个分量都得钉住：歌曲那格读的是**筛选后**条数 totals.shown（view.ts:252 的
  // `shown: visible.length`），不是生成总数 totals.total —— 筛过之后两者是不同的数，README 按筛选后写。
  // 只钉 onPicked 那条 ai.view 时，把 shown 换成 total 整套件照绿，所以这里加正向钉 + 反钉。
  assert.match(
    toolbar,
    /counts:\s*\[\s*root\.totals \? Number\(root\.totals\.shown\) : 0,\s*root\.artists\.length\s*\]/,
  );
  assert.doesNotMatch(
    toolbar,
    /counts:[^\n]*totals\.total/,
    'the songs tab count drifted from the filtered total (totals.shown) to the generated total',
  );
  assert.match(
    toolbar,
    /onPicked: index => root\.run\("ai\.view", \{ tab: index === 1 \? "artists" : "songs" \}\)/,
  );
  // 窄窗短文案按宿主那条自判定（ArtistDetailPage.qml:281 的 `|| width < 120`；本页没有 compactToolbar
  // 概念，只留宽度那一半）。整串钉住即可：改词或短文案没接上都会红，无需再钉裸字串。
  assert.match(toolbar, /placeholderText: width < 120 \? "搜索" : "搜索歌名、歌手或专辑"/);
  assert.match(toolbar, /clearable: true/);
  assert.match(toolbar, /text: root\.keyword/);
  assert.match(toolbar, /searchDebounce\.restart\(\)/);
  assert.match(
    toolbar,
    /onAccepted: \{[\s\S]{0,120}?searchDebounce\.stop\(\);[\s\S]{0,120}?root\.sendQuery\(text\);/,
  );
  assert.match(
    toolbar,
    /onCleared: \{[\s\S]{0,120}?searchDebounce\.stop\(\);[\s\S]{0,120}?root\.sendQuery\(""\);/,
  );
  // F-5 三步顺序钉：stop() → 复位 root.keyword → sendQuery("")。今天框清空后 keyword 也归零
  // 纯靠宿主清除钮的副作用（Controls/EchoTextField.qml:53-59：先 clear()，`control.text !==
  // previousText` 才补发一次 textEdited()，之后才 cleared()）；那个条件一旦收紧，空态文案就会
  // 引用一个筛掉 0 条的词、列表却是全量。删掉 `root.keyword = "";` 这条必须红。
  assert.match(
    toolbar,
    /onCleared: \{[\s\S]{0,80}?searchDebounce\.stop\(\);[\s\S]{0,80}?root\.keyword = "";[\s\S]{0,80}?root\.sendQuery\(""\);/,
    'onCleared stops the debounce, clears keyword, then pushes the empty query',
  );
  // R53 定位钮的分工（用户裁定「常驻 + 置灰」）：可见性只按页签，「没得定位」用 enabled 表达。
  // 两段各钉一处：SearchSongToolbar.qml:111 走置灰、ArtistDetailPage.qml:289 只按页签，
  // 本页取并集。反向钉拦住旧形态「没歌就整颗消失」——那是用户报的那件事。
  assert.match(
    toolbar,
    /SongLocateButton\s*\{[\s\S]{0,240}?visible: root\.songsTab\s*\n\s*enabled: root\.hasRows && root\.currentTrackId\.length > 0/,
  );
  assert.doesNotMatch(
    toolbar,
    /visible: root\.songsTab && root\.hasRows/,
    '定位钮退回「没歌就消失」：常驻是 R53 用户定的形态',
  );
  assert.match(toolbar, /onClicked: root\.locateCurrent\(\)/);
  // R54 起框宽改成常量提示（改因见页面那段注释：R53 的让位公式让子项回读父布局与兄弟几何，
  // 宿主真机日志为此报「RowLayout: Detected recursive rearrange」）。让位成立的前提仍是**页签条可被压**：
  // 宿主 ArtistDetailPage.qml:259-261 给了 fillWidth / preferredWidth 0 / minimumWidth 0，本页只需
  // detailTabs 的 minimumWidth 0（上面那枚 fillWidth 撑块已在吃多余空间），缺它则窄窗溢出时先被挤
  // 出去的是行尾的定位钮。按钮那 36 px 只是把宿主组件自带的 implicitWidth: 36 写成显式契约。
  assert.match(toolbar, /id: detailTabs\s*\n\s*Layout\.minimumWidth: 0/);
  assert.match(toolbar, /id: locateButton/);
  assert.match(toolbar, /objectName: "aiPicksLocateButton"/);
  assert.match(toolbar, /Layout\.minimumWidth: 36/);
  assert.match(toolbar, /Layout\.preferredWidth: 160\n\s*Layout\.minimumWidth: 80/);
  // 常量提示这一形也钉住：让位公式换个写法（三元、Math.min(parent.width …)）从正面漏进来时，
  // 上面那条读几何的反向钉抓不到「不读兄弟、只读父项」的新变体，这条按「值不是数字」拦。
  assert.doesNotMatch(
    toolbar,
    /Layout\.preferredWidth:\s*[A-Za-z(]/,
    '工具栏里又出现表达式写的 preferredWidth',
  );
  // 反向钉「又开始读在途几何」：这是 R53 的写法，正向钉换了形也拦不住它回来。
  assert.doesNotMatch(
    toolbar,
    /tabsRow\.width|tabsRow\.spacing|detailTabs\.implicitWidth|locateButton\.implicitWidth/,
    '搜索框宽度重新回读父布局与兄弟几何 —— Qt Quick Layouts 会自激重排（真机告警）',
  );
  // 撑块删掉布局照样合法（只是搜索框贴到页签右边），但 README「功能」第 2 条靠它解释搜索框落点，
  // 所以按「Item → EchoTextField」的相邻形态钉住 —— R53 复审变异 c4/j1 实测旧用例集整个漏掉这块。
  assert.match(toolbar, /Item \{\s*\n\s*Layout\.fillWidth: true\s*\n\s*\}\s*\n\s*EchoTextField \{/);
  // 两条反向钉的真实分工：合并 visible、把框顶回定宽这类回归**正向钉先红**，轮不到它们发言；它们兜的是
  // 旧串以别的形态溜回同一段（复审变异 k1/k2 实测只有反向钉红）。别因为「反正会红」就删掉。
  assert.match(toolbar, /SongListHeader\s*\{/);
  assert.match(toolbar, /sortField: root\.view \? root\.view\.sortField : 1/);
  // 同列再点才翻向，换列一律回落升序（BrowserPage.qml 的 changeSort）
  assert.match(
    toolbar,
    /sortDirection: root\.view && root\.view\.sortField === field && root\.view\.sortDirection === 1 \? 2 : 1/,
  );
});

test('settings page never reads or writes the key through ui.state', async () => {
  const source = await readFile(SETTINGS, 'utf8');
  assert.match(source, /required property EchoPluginContext plugin/);
  // 已存的 key 不回显；trim 后非空才带上 apiKey —— 纯空格同样视为没输入（task-10-fix1）
  assert.match(source, /if \(keyField\.text\.trim\(\)\.length > 0\)/);
  assert.doesNotMatch(source, /keyField\.text = settings/);
  // 复审点名的真凶写法：seed 里的局部 state、以及 settingsRoot.s 这条缓存别名，一律拦住
  assert.doesNotMatch(source, /\b(?:s|state)\.apiKey\b/);
  // 上一条只拦点号取法（R66 第 4 路 I-4）：`state["apiKey"]`、`const { apiKey } = state`、
  // `Object.assign({}, state).apiKey` 行为一模一样却全放过。改成「整页只许出现一次这个词，
  // 且必须是写侧那一笔」——形状堵不完，把面收干。
  const keyHits = source.match(/\bapiKey\b/g) || [];
  assert.equal(
    keyHits.length,
    1,
    `设置页出现 ${keyHits.length} 处 apiKey 引用：唯一的写侧出口之外一律不许碰 key`,
  );
  assert.match(source, /args\.apiKey = keyField\.text;/);
  // F1 同型：seed() 读活动态
  assert.match(source, /var state = settingsRoot\.plugin\.ui\.state;/);
  assert.doesNotMatch(source, /var state = settingsRoot\.s;/);
  // F5：save() 是异步结算，不同步读返回值；没有成功路径就不许留「已保存」这条死支
  assert.doesNotMatch(source, /savedText/);
  assert.doesNotMatch(source, /highlighted:\s*true/);
  assert.doesNotMatch(source, /:\s*undefined\b/);
});

/**
 * R64（用户真机截图）：宿主把本页装进 `PluginSettingsDialog` —— 弹窗 `preferredWidth: 640`
 * （`PluginSettingsDialog.qml:16`）、`flushBody: true`（:19），`EchoDialog` 那侧 `padding: 24` 且
 * `rightPadding: 0`（`EchoDialog.qml:96/:97`），正文 Loader 再减 24（`PluginSettingsDialog.qml:49`）
 * → 可用约 592；窄宿主窗口时还要按 `EchoDialog.qml:73` 的 `placementItem.width / uiScale - 32` 再收。
 * Loader 显式设了 `width`，按 Qt 的
 * Loader 定尺规则（"the loaded item will be resized to the size of the Loader"）本页就是那个宽度。
 * 早先两处 `Layout.maximumWidth: 460` 于是白留了右侧 132px 空白。这条钉的是「别再往回加宽度上限」，
 * 不钉具体数值 —— 宿主哪天改了 preferredWidth，吃满仍然是对的。
 */
test('settings page fills the host dialog and speaks the floating palette', async () => {
  const source = codeOf(await readFile(SETTINGS, 'utf8'));
  assert.doesNotMatch(
    source,
    /Layout\.maximumWidth\s*:/,
    '设置页又给正文加了宽度上限，宿主弹窗右侧会重新空出一片',
  );
  assert.doesNotMatch(
    source,
    /Layout\.preferredWidth:\s*\d{3,}/,
    '设置页把某个字段钉成 ≥100 的定宽 —— 短控件该占住自己那一列，由列宽决定',
  );
  // 四个输入位「吃满整列 + 弹窗配色」：原先是一条 `id: X` / `Layout.fillWidth` / `colors` 三行
  // **逐行相邻**的正则白名单（闭集 + 邻接锁），R67 I-1 换成按类型扫每一个块。
  // ① 闭集：将来加第五个输入位（温度、语种、并发数 —— README「配置」一节明说温度只欠一个设置项），
  //    只要它不叫那四个 id，就不受本条约束，右侧重新空出来而没人拦。
  // ② 邻接锁：往 `baseField` 上插一行真属性（比如 `placeholderText` 换成绑定）就当场红，
  //    而宽度与配色一个字没变 —— 这条闸要的是「块里有」，不是「写在第 2、3 行」。
  // 反向的 id 名单保留，但只当**下限**用：它防的是「把 id 改名让扫描变成空集」这种绕过。
  const fields = blocksOf(source, 'EchoTextField');
  assert.ok(fields.length >= 4, '设置页扫不到输入位了：类型名或块结构被改，本条已退化成恒真');
  for (const block of fields) {
    assert.match(block, /Layout\.fillWidth:\s*true/, '有一个输入位不吃满自己那一列了');
    assert.match(block, /colors:\s*Theme\.floating\b/, '有一个输入位的配色退回页面态');
  }
  const knownIds = ['baseField', 'modelField', 'keyField', 'countField'];
  for (const id of knownIds) {
    assert.ok(
      fields.some((block) => new RegExp(`id:\\s*${id}\\b`).test(block)),
      `${id} 不再是 EchoTextField 的实例，或有人改了类型名`,
    );
  }
  // 按钮走同一把尺，但只钉配色：这颗是右对齐的定宽芯片，`Layout.fillWidth` 会把页脚那行挤变形。
  const buttons = blocksOf(source, 'EchoSoftButton');
  assert.ok(buttons.length >= 1, '设置页扫不到按钮块了');
  for (const block of buttons) {
    assert.match(block, /colors:\s*Theme\.floating\b/, '有一个按钮的配色退回页面态');
  }
  // 根上的钉（R67 I-1 第 2 洞）：上面四条断言的都是「控件吃满自己那一列」，没有任何一条断言根
  // 真的拿到宿主 Loader 那个宽度 —— 今天成立是因为宿主 Loader 显式设了 width 且 Qt 会把载入项
  // 拉到自身尺寸，那是宿主的决定。宿主哪天给 Loader 补 `Layout.maximumWidth` 或改用
  // `anchors.centerIn`，本页仍全绿而右侧重新空出来。所以这里反向钉住：根（到第一个子对象为止）
  // 一条尺寸都不能写，宽度只能来自外部给的约束。
  const rootOpen = anchorHits(source, 'ColumnLayout {');
  assert.equal(
    rootOpen[0],
    source.indexOf('{') - 'ColumnLayout '.length,
    '根不再是文件第一个对象，根窗口锚点要跟着改',
  );
  const rootHead = source.slice(rootOpen[0], source.indexOf('Connections {', rootOpen[0]));
  assert.ok(rootHead.length > 40, '根窗口是空的，本条已退化成恒真');
  for (const shape of [
    /^\s*width\s*:/m,
    /^\s*height\s*:/m,
    /^\s*implicit(?:Width|Height)\s*:/m,
    /Layout\.(?:preferredWidth|maximumWidth|minimumWidth)\s*:/,
    /^\s*anchors\.(?:fill|centerIn|horizontalCenter)\s*:/m,
  ]) {
    assert.doesNotMatch(
      rootHead,
      shape,
      '设置页根上写了尺寸/锚 —— 根宽度必须完全来自宿主 Loader，自己定尺就会重新留白',
    );
  }
  // 这个弹窗的底是 Theme.floating.elevated，而裸 Text 的默认色是纯黑 —— 深色主题下混进页面态
  // token（或干脆不给色）都会让标签与介绍句糊在底上。
  assert.doesNotMatch(source, /Theme\.colors\./, '设置页混用了页面配色 token');
  assert.match(source, /color: Theme\.floatingSecondaryText/);
  assert.match(source, /Theme\.floating\.dangerText/);
  // 页脚顺序：提示文案在前、「保存设置」在后 —— 右侧那段由按钮占住，读起来才像一条页脚
  const hint = source.indexOf('留空 API Key 即不修改已存密钥');
  const button = source.indexOf('EchoSoftButton {');
  assert.ok(hint > 0 && button > hint, '「保存设置」又回到行首，页脚右侧重新空出来');
});

/**
 * 包内图标只在两处渲染：宿主 `PluginCard.qml:219-229`（44×44，遮罩 `Theme.cardRadius`，且图 ready 时
 * 卡片自己那块底板转透明）与 `PluginShareResolvePage.qml:173-186`（56×56，遮罩 `Theme.controlRadius`）。
 * 两处都由宿主决定最终圆角，所以插件侧的底板必须满幅 —— 留透明边就是在深色主题下露出一圈卡片底。
 * 形态按用户 2026-12-25 的裁定：音符放大、星星缩小放进符头那个圈里、外加一层圆角矩形白底。
 */
test('package icon is a full-bleed plate with the star inside the note head', async () => {
  const svg = await readFile(ICON, 'utf8');
  const box = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
  assert.ok(box, 'icon.svg 缺 viewBox');
  const size = Number(box[1]);
  assert.equal(box[2], box[1], '图标视口必须是正方形（宿主按方形格子摆它）');
  // 属性名允许连字符：`stroke-width` 用 `\w+` 会被从中间切开，把 4.6 读成 `width`。
  const attrs = (tag) =>
    Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((hit) => [hit[1], hit[2]]));

  const plate = svg.match(/<rect\b[^>]*>/);
  assert.ok(plate, '图标没有底板矩形：图 ready 时宿主卡片不画自己的底');
  const plateAttrs = attrs(plate[0]);
  assert.equal(Number(plateAttrs.width), size, '底板没铺满画布宽度，边缘会透出卡片底色');
  assert.equal(Number(plateAttrs.height), size, '底板没铺满画布高度，边缘会透出卡片底色');
  assert.ok(Number(plateAttrs.rx) > 0, '底板没有圆角，成不了圆角矩形');
  assert.match(plateAttrs.fill, /^#(ffffff|FFFFFF)$/u, '底板不是白色');

  const head = svg.match(/<circle\b[^>]*>/);
  assert.ok(head, '图标没有符头圆');
  const headAttrs = attrs(head[0]);
  const cx = Number(headAttrs.cx);
  const cy = Number(headAttrs.cy);
  const radius = Number(headAttrs.r);
  const stroke = Number(headAttrs['stroke-width']);
  assert.ok((radius + stroke / 2) * 2 >= size * 0.35, '符头没放大：整颗音符仍只占画布小半');

  // 实心填充、不带描边的唯一那条 path 就是星星（符杆与符尾都是描边线）
  const solid = [...svg.matchAll(/<path\b[^>]*>/g)]
    .map((hit) => attrs(hit[0]))
    .filter((a) => a.d && !a.stroke && a.fill !== 'none');
  assert.equal(solid.length, 1, `星星应当是唯一一条实心 path，实测 ${solid.length} 条`);
  const nums = solid[0].d.match(/-?\d+(?:\.\d+)?/g).map(Number);
  assert.ok(nums.length >= 6 && nums.length % 2 === 0, '星星 path 必须是成对的绝对坐标顶点');
  const offsets = [];
  for (let i = 0; i < nums.length; i += 2) {
    offsets.push(Math.hypot(nums[i] - cx, nums[i + 1] - cy));
  }
  const reach = Math.max(...offsets);
  assert.ok(reach <= radius - stroke / 2, '星星顶到符头环上了，没落在圈里');
  assert.ok(reach <= radius * 0.6, '星星没缩小，仍然占满符头');
  const avgX = nums.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0) / (nums.length / 2);
  const avgY = nums.filter((_, i) => i % 2 === 1).reduce((a, b) => a + b, 0) / (nums.length / 2);
  assert.ok(
    Math.abs(avgX - cx) <= size * 0.03 && Math.abs(avgY - cy) <= size * 0.03,
    '星星偏心：它应当坐在符头那个圈的中心，而不是挨在边上',
  );

  // 墨色必须是蓝紫渐变（用户点名），白底板除外不许再有裸 hex。
  const grad = svg.match(/<linearGradient\b[^>]*>([\s\S]*?)<\/linearGradient>/);
  assert.ok(grad, '音符墨色退回单色了：这个图标的识别特征是蓝紫渐变');
  assert.match(
    grad[0],
    /gradientUnits="userSpaceOnUse"/u,
    '渐变退回 objectBoundingBox：符杆 M39 41V12 包围盒零宽，渐变会退化成单色',
  );
  const gid = (grad[0].match(/\bid="([^"]+)"/u) || [])[1];
  assert.ok(gid, '渐变没有 id，四段墨色挂不上去');
  // 色标按 offset 排序取两端，不按文档顺序：只把三个 stop 的 offset 对调，渲染就变成「符头紫、
  // 符尾蓝」，而 DOM 顺序与色值一字未动（R66 第 4 路 C-2 点名的假绿形状）。
  const ramps = [...grad[1].matchAll(/<stop\b[^>]*>/g)]
    .map((hit) => {
      const a = attrs(hit[0]);
      return { at: Number(a.offset), color: a['stop-color'] };
    })
    .sort((a, b) => a.at - b.at);
  assert.ok(ramps.length >= 3, `渐变至少三个色标，实测 ${ramps.length}`);
  assert.equal(ramps[0].at, 0, '最小 offset 不是 0：渐变起段落一个纯色');
  assert.equal(ramps[ramps.length - 1].at, 1, '最大 offset 不是 1：渐变尾段落一个纯色');
  for (let i = 1; i < ramps.length; i += 1) {
    assert.ok(ramps[i].at > ramps[i - 1].at, '色标 offset 不是严格升序：渐变会出现回头段');
  }
  const hue = (hex) => {
    assert.match(hex, /^#[0-9a-f]{6}$/u, '渐变色标必须是六位小写 hex');
    const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max === min) return -1;
    const d = max - min;
    const raw = max === r ? (g - b) / d : max === g ? 2 + (b - r) / d : 4 + (r - g) / d;
    return (((raw * 60) % 360) + 360) % 360;
  };

  // 向量要真的能被画出来：零长度在 Qt 的 SVG handler 下不报错、直接落一个纯色；端点出了
  // viewBox 也只剩中间那一段色。两种都是「用例报绿、图标退回单色」的形状。
  const gradAttrs = attrs(grad[0]);
  const from = [Number(gradAttrs.x1), Number(gradAttrs.y1)];
  const to = [Number(gradAttrs.x2), Number(gradAttrs.y2)];
  assert.ok(
    from.every(Number.isFinite) && to.every(Number.isFinite),
    '渐变端点缺坐标：userSpaceOnUse 下取不到可用的默认值',
  );
  assert.ok(from[0] !== to[0] || from[1] !== to[1], '渐变向量退化成一个点：整颗音符落一个纯色');
  for (const n of [...from, ...to]) {
    assert.ok(n >= 0 && n <= size, `渐变端点 ${n} 出了 viewBox：那一头的色在画面上取不到`);
  }
  // 把「蓝→紫」钉到几何位置上：离符头圆心近的那一头必须是蓝 —— 与真机验收那句「符头偏蓝」同判据。
  const headSideIsStart =
    Math.hypot(from[0] - cx, from[1] - cy) <= Math.hypot(to[0] - cx, to[1] - cy);
  const headHue = hue(headSideIsStart ? ramps[0].color : ramps[ramps.length - 1].color);
  const tailHue = hue(headSideIsStart ? ramps[ramps.length - 1].color : ramps[0].color);
  assert.ok(headHue >= 190 && headHue <= 250, `渐变靠符头那一头不是蓝：色相 ${headHue.toFixed(0)}`);
  assert.ok(tailHue >= 255 && tailHue <= 300, `渐变靠符尾那一头不是紫：色相 ${tailHue.toFixed(0)}`);

  const glyphs = [head[0], ...[...svg.matchAll(/<path\b[^>]*>/g)].map((hit) => hit[0])];
  assert.equal(glyphs.length, 4, '音符应当由符头 + 符杆 + 符尾 + 星星四段墨色组成');
  for (const glyph of glyphs) {
    assert.ok(glyph.includes(`url(#${gid})`), `有一段墨色没挂渐变：${glyph.slice(0, 48)}`);
    assert.doesNotMatch(glyph, /#[0-9a-f]{6}/u, '有一段墨色还写着裸 hex，会盖掉渐变');
  }
});

/**
 * N6 缺口：QML 里的命令名此前全靠人肉和 entry.ts 的注册表对齐。
 * 只做文本抓取（不 import TS 模块），要求调用点是注册表的子集，且覆盖面不掉链子。
 * Task 6 起页面还会发 ai.view（页签/排序/搜索）与 ai.queue.insert（行内插入），
 * 两者都是新通路，漏注册就会得到一句静默的 unknown command。
 */
test('every qml command name is registered in entry.ts COMMANDS', async () => {
  const entry = await readFile(ENTRY, 'utf8');
  const declared = entry.match(/const COMMANDS = \[([^\]]*)\]/);
  assert.ok(declared, 'entry.ts must keep a literal `const COMMANDS = [...]` registry');
  const registered = [...declared[1].matchAll(/['"]([^'"]+)['"]/g)].map((hit) => hit[1]);
  assert.ok(registered.length >= 4, 'unexpected COMMANDS shape: ' + registered.join(', '));

  const used = new Map();
  const perFile = new Map();
  for (const file of [PAGE, SETTINGS, SETTINGS_DIALOG]) {
    const where = path.basename(fileURLToPath(file));
    const source = await readFile(file, 'utf8');
    const names = new Set();
    for (const hit of source.matchAll(/\b(?:run|executeCommand)\(\s*['"]([^'"]+)['"]/g)) {
      names.add(hit[1]);
      used.set(hit[1], where);
    }
    perFile.set(where, names);
  }
  for (const [name, where] of used) {
    assert.ok(registered.includes(name), `${name} is called from ${where} but not registered`);
  }
  // 覆盖面按文件逐个钉死：删掉或变量化任一字面调用点都得红，不靠全局「至少四个」兜底
  const expected = {
    'PicksPage.qml': [
      'ai.generate',
      'ai.reset',
      'ai.playOne',
      'ai.playAll',
      'ai.view',
      'ai.queue.insert',
    ],
    'Settings.qml': ['ai.config.save'],
  };
  for (const [where, names] of Object.entries(expected)) {
    const missing = names.filter((name) => !perFile.get(where)?.has(name));
    assert.deepEqual(missing, [], `${where} lost call sites for: ${missing.join(', ')}`);
  }
});

test('qmllint accepts the three page QML files', { skip: !toolchainReady }, async () => {
  for (const file of [PAGE, SETTINGS, SETTINGS_DIALOG]) {
    const run = spawnSync(qmllint, ['-I', hostQmlDir, fileURLToPath(file)], { encoding: 'utf8' });
    const noise = String(run.stdout || '') + String(run.stderr || '');
    // 告警不拦（delegate 里的 unqualified model、未用到的 import 都是噪音，宿主不在意）；
    // 退出码在不同 Qt 版本上对「有告警」的口径不一致，所以先按文本判必炸项，再要求 0。
    assert.deepEqual(
      FATAL.filter((re) => re.test(noise)),
      [],
      String(file) + '\n' + noise,
    );
    assert.equal(run.status, 0, String(file) + '\n' + noise);
  }
});

/**
 * R66 第 3 路 F2：`visible: false` 不交出 activeFocus，而 Controls 的 Button 默认
 * `activeFocusOnPress`（宿主 EchoActionButton.qml:7 就是 `Button`，EchoSoftButton 从它继承）——
 * 一颗「刚被点过、随后被隐藏」的按钮仍会被空格激活。页脚两颗此前的 enabled 与可见判据脱钩，
 * 于是无 key 时点了「去设置」、存好 key 后敲空格会再弹一层设置弹层。这条把「隐藏即禁用」钉成
 * 全页面规则：凡带 `visible` 绑定的按钮块，必须同时带 `enabled`，且可见判据要么并进 enabled，
 * 要么由它调用的函数自己在开头挡（下方那道 locateCurrent 的闸就是第二种）。
 */
test('every button the page hides is also disabled while hidden', async () => {
  // 写法约定，不是行为测试：`visible: false` 不交出 activeFocus，而 Button 默认 activeFocusOnPress，
  // 所以「点过之后才隐身」的那颗仍吃空格（完整推演见 README 局限 27）。要钉的是别把这条配对写丢：
  // 凡带 visible 绑定的按钮声明，必须同块带 enabled，或把判据放进具名处理器开头的可见性守卫。
  const source = codeOf(await readFile(PAGE, 'utf8'));
  const opener = /^[ \t]*([A-Z][A-Za-z0-9]*Button)\s*\{/gm;
  const hidden = [];
  for (let hit = opener.exec(source); hit; hit = opener.exec(source)) {
    let depth = 0;
    let i = hit.index + hit[0].length - 1;
    for (; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const body = source.slice(hit.index, i + 1);
    const vis = body.match(/\bvisible:\s*([^\n]*)/);
    if (vis) hidden.push({ name: hit[1], visible: vis[1].trim(), body });
  }
  // 覆盖面本身也要钉死：抓取规则一旦与页面写法脱钩（改名、换行、挪进别的类型），
  // 循环空转就是全绿，而这条闸的全部内容都在循环里。
  assert.ok(
    hidden.length >= 3,
    `只抓到 ${hidden.length} 颗带 visible 的按钮，抓取规则或页面写法变了`,
  );
  for (const item of hidden) {
    const en = item.body.match(/\benabled:\s*([^\n]*)/);
    assert.ok(
      en,
      `${item.name} 有 visible 绑定却没有 enabled —— 隐身时它仍持焦、仍吃空格：${item.visible}`,
    );
    const clauses = item.visible
      .split(/&&|\|\|/)
      .map((clause) => clause.trim())
      .filter(Boolean);
    const carried = clauses.filter((clause) => en[1].includes(clause));
    if (carried.length !== clauses.length) {
      // 判据没并进 enabled 的那一颗，必须能在自己的处理器开头找到同一道闸，否则就是漏防。
      const handler = item.body.match(/onClicked:\s*root\.(\w+)\(\)/);
      assert.ok(
        handler,
        `${item.name} 既不把可见判据「${clauses.join('/')}」并进 enabled，也不是走带守卫的具名函数`,
      );
      const fn = new RegExp(`function ${handler[1]}\\(\\)\\s*\\{([\\s\\S]*?)\\n    \\}`).exec(
        source,
      );
      assert.ok(fn, `找不到 ${handler[1]} 的函数体，无法核对那道可见性守卫`);
      assert.match(
        fn[1].slice(0, 200),
        /if \(!songList\.visible/,
        `${handler[1]}() 开头没有可见性守卫，隐藏的按钮能真的跑起来`,
      );
    }
  }
});
