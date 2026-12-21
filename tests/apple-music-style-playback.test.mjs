import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  climaxTicks,
  favoriteState,
  liveStatus,
  lyricPreviewText,
  navigationId,
  sameArtistRefs,
} from '../plugins/apple-music-style/qml/playback-status.mjs';

// 从 index 之前最近的对象字面量起点起，按花括号配平截出整块 QML 对象
function balancedBlock(source, index) {
  const open = source.lastIndexOf('{', index);
  let depth = 0;
  for (let i = open; i < source.length; ++i) {
    if (source[i] === '{') ++depth;
    else if (source[i] === '}' && --depth === 0) return source.slice(open, i + 1);
  }
  return '';
}

// 文案键对照宿主 PlaybackLibraryActions::favoriteText 的判定顺序
test('收藏状态：缺字段按「可用、已知、空闲」处理', () => {
  assert.deepEqual(favoriteState(undefined), {
    available: true,
    known: true,
    loading: false,
    busy: false,
    enabled: true,
    kind: 'add',
  });
  assert.equal(favoriteState({ favorite: true }).kind, 'remove');
  // favoriteKnown=false 是「尚未得知」：照常透出，不改判为未收藏/禁用
  const unknown = favoriteState({ favoriteKnown: false });
  assert.equal(unknown.known, false);
  assert.equal(unknown.enabled, true);
});

test('收藏状态：不支持 → 读取中 → 保存中 → 出错 的优先级同宿主', () => {
  const unavailable = favoriteState({ favoriteAvailable: false });
  assert.equal(unavailable.kind, 'unavailable');
  assert.equal(unavailable.enabled, false);
  // 不支持优先于读取中（宿主 favoriteText 先判 favoriteAvailable）
  assert.equal(
    favoriteState({ favoriteAvailable: false, favoriteLoading: true }).kind,
    'unavailable',
  );

  const loading = favoriteState({ favoriteLoading: true, favoriteBusy: false });
  assert.equal(loading.kind, 'loading');
  assert.equal(loading.loading, true);
  assert.equal(loading.busy, true);
  assert.equal(loading.enabled, false);

  const saving = favoriteState({ favoriteBusy: true });
  assert.equal(saving.kind, 'saving');
  assert.equal(saving.loading, false);
  assert.equal(saving.busy, true);
  assert.equal(saving.enabled, false);
});

test('收藏状态：出错文案只对插件来源曲目生效（宿主 custom() = 无 hash 且有 sourceId）', () => {
  const pluginTrack = { track: { sourceId: 'tingfm-radio/station/1' }, favoriteError: '网络错误' };
  assert.equal(favoriteState(pluginTrack).kind, 'error');
  // 出错不禁用：宿主 favoriteEnabled 不看 favoriteError（显式操作可重试）
  assert.equal(favoriteState(pluginTrack).enabled, true);
  // 有 hash（曲库曲目）或无 sourceId：不是自定义曲目，不取 favoriteError
  assert.equal(
    favoriteState({ ...pluginTrack, track: { sourceId: 'p/1', hash: 'abc' } }).kind,
    'add',
  );
  assert.equal(favoriteState({ favoriteError: '网络错误' }).kind, 'add');
});

test('直播状态：异常 > 缓冲 > 正常，时钟子映射缺省时回退顶层同名字段', () => {
  assert.equal(liveStatus(null), 'normal');
  assert.equal(liveStatus({}), 'normal');
  assert.equal(liveStatus({ clock: { busyReason: 'seek' } }), 'normal');
  assert.equal(liveStatus({ clock: { displayState: 'error' } }), 'error');
  assert.equal(liveStatus({ displayState: 'error' }), 'error');
  assert.equal(liveStatus({ loading: true }), 'buffering');
  assert.equal(liveStatus({ clock: { busyReason: 'buffering' } }), 'buffering');
  assert.equal(liveStatus({ busyReason: 'buffering' }), 'buffering');
  assert.equal(liveStatus({ clock: { displayState: 'error' }, loading: true }), 'error');
});

test('歌词预览：取「起始时间 ≤ 目标时间」的最后一行，之前/无歌词为空', () => {
  const lines = [
    { startTime: 1000, text: '一', translation: 'one', romanization: 'yi' },
    { startTime: 5000, text: '二', translation: 'two', romanization: 'er' },
  ];
  assert.equal(lyricPreviewText(null, 3000, true, true), '');
  assert.equal(lyricPreviewText([], 3000, true, true), '');
  assert.equal(lyricPreviewText(lines, Number.NaN, true, true), '');
  assert.equal(lyricPreviewText(lines, 999, true, true), '');
  assert.equal(lyricPreviewText(lines, 1000, false, false), '一');
  assert.equal(lyricPreviewText(lines, 3000, false, false), '一');
  assert.equal(lyricPreviewText(lines, 6000, false, false), '二');
});

test('歌词预览：正文 → 音译 → 翻译按开关拼接，空白段跳过', () => {
  const lines = [
    {
      startTime: 0,
      text: 'hello',
      translation: '你好',
      romanization: '  ',
    },
  ];
  assert.equal(lyricPreviewText(lines, 10, false, false), 'hello');
  assert.equal(lyricPreviewText(lines, 10, true, false), 'hello\n你好');
  // 音译空白：开关打开也不留空行
  assert.equal(lyricPreviewText(lines, 10, false, true), 'hello');
  assert.equal(lyricPreviewText(lines, 10, true, true), 'hello\n你好');
  const ruby = [{ startTime: 0, text: '', translation: '', romanization: 'kana' }];
  assert.equal(lyricPreviewText(ruby, 10, true, true), 'kana');
});

test('高潮刻度：起点必出一枚，有跨度时止点再出一枚，比例钳到 [0, 1]', () => {
  assert.deepEqual(climaxTicks(undefined), []);
  assert.deepEqual(climaxTicks('nope'), []);
  assert.deepEqual(climaxTicks([]), []);
  assert.deepEqual(
    climaxTicks([
      { start: 0.3, end: 0.5 },
      { start: 0.7, end: 0.7 },
    ]),
    [0.3, 0.5, 0.7],
  );
  assert.deepEqual(climaxTicks([{ start: -0.2, end: 1.4 }]), [0, 1]);
  assert.deepEqual(climaxTicks([{ start: '0.25', end: '0.5' }]), [0.25, 0.5]);
});

test('高潮刻度：坏值行丢弃，止点坏值或倒挂按点处理', () => {
  assert.deepEqual(climaxTicks([{ start: Number.NaN, end: 0.5 }, null, { end: 0.5 }]), []);
  assert.deepEqual(climaxTicks([{ start: 0.4, end: Number.NaN }]), [0.4]);
  assert.deepEqual(climaxTicks([{ start: 0.4, end: 0.2 }]), [0.4]);
});

test('歌手引用判等：id 与 name 逐位比，不可读长度的按空表', () => {
  assert.equal(sameArtistRefs([], []), true);
  assert.equal(sameArtistRefs(undefined, []), true);
  assert.equal(sameArtistRefs([null], [{}]), true);
  // 宿主侧 id 是数字，SDK 到插件是字符串，同一位歌手必须判为相同
  assert.equal(sameArtistRefs([{ id: 123, name: 'A' }], [{ id: '123', name: 'A' }]), true);
  assert.equal(sameArtistRefs([{ id: '1', name: 'A' }], [{ id: '1', name: 'B' }]), false);
  assert.equal(sameArtistRefs([{ id: '1', name: 'A' }], [{ id: '2', name: 'A' }]), false);
  assert.equal(sameArtistRefs([{ id: '1', name: 'A' }], []), false);
  assert.equal(sameArtistRefs([], [{ id: '1', name: 'A' }]), false);
});

test('歌手引用判等：宿主给的是 QVariantList 的 V4 包装（非数组，只有 length 与下标）', () => {
  // 真机探针 2026-12-20：type=object isArray=false len=8。只认 Array.isArray 会把
  // 它读成空表 ⇒ 永远判「相同」⇒ artistRefs 恒空 ⇒ 皮肤退回纯文本。
  const wrap = (rows) => ({ length: rows.length, ...Object.assign({}, rows) });
  const likeA = wrap([
    { id: 1, name: 'A' },
    { id: 2, name: 'B' },
  ]);
  const likeB = wrap([
    { id: '1', name: 'A' },
    { id: '2', name: 'B' },
  ]);
  assert.equal(Array.isArray(likeA), false, '用例本身须是非数组');
  assert.equal(sameArtistRefs([], likeA), false);
  assert.equal(sameArtistRefs(likeA, likeB), true);
  assert.equal(sameArtistRefs(likeA, wrap([{ id: 1, name: 'A' }])), false);
  // null / 无 track：按空表，两侧都空判相同（不会误换新引用）
  assert.equal(sameArtistRefs(likeA, null), false);
  assert.equal(sameArtistRefs([], null), true);
  assert.equal(sameArtistRefs('nope', []), true);
});

test('导航 id 规整：非正数与不可解析值一律读作「不可跳转」（对照宿主 positiveNavigationId）', () => {
  // 宿主快照把 track.albumId 无条件 QString::number(quint64)（EchoPluginPlayer.cpp
  // 的 track 映射），无专辑的曲目就是 "0"；宿主自己的路由用 positiveNavigationId
  // 把 0 与不可解析值都当作没有 id，插件侧必须同口径，否则标题会亮成可点链接
  assert.equal(navigationId('0'), '');
  assert.equal(navigationId(0), '');
  assert.equal(navigationId(''), '');
  assert.equal(navigationId('   '), '');
  assert.equal(navigationId(undefined), '');
  assert.equal(navigationId(null), '');
  assert.equal(navigationId('-1'), '');
  assert.equal(navigationId('1e3'), '');
  assert.equal(navigationId('abc'), '');
  assert.equal(navigationId('12345'), '12345');
  assert.equal(navigationId(12345), '12345');
  assert.equal(navigationId(' 007 '), '7');
  // 超出宿主 toULongLong 范围：宿主判非法给 0，这里同样不发 id
  assert.equal(navigationId('99999999999999999999'), '');
});

test('派生状态模块保持 QML V4 可解析的 ES2016 语法（无 ?./??）', async () => {
  const source = await readFile(
    fileURLToPath(new URL('../plugins/apple-music-style/qml/playback-status.mjs', import.meta.url)),
    'utf8',
  );
  assert.ok(!/\?\.|\?\?/.test(source), 'playback-status.mjs 不得使用 ES2020 语法');
  assert.ok(!/from ['"]node:/.test(source), '产物不得依赖 Node 内置模块');
});

test('+N 溢出菜单：交给宿主 EchoArtistLinks 的 artists 必须是内容稳定的引用', async () => {
  // 宿主 EchoArtistLinks.qml 在 onArtistsChanged 里 overflowOwner.close()；
  // player.snapshot 每次读取都是宿主现造的新映射（clock tick 即 snapshotChanged），
  // 直接绑 snapshot.track.artistLinks 会让弹窗在播放时按 tick 被关掉。
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const skin = await readFile(pluginRoot + 'qml/Skin.qml', 'utf8');
  assert.ok(
    !/artists:\s*root\.player\.snapshot/.test(skin),
    'EchoArtistLinks.artists 不得直接绑 snapshot 现造的新数组',
  );
  const block = balancedBlock(skin, skin.indexOf('id: artistLinks'));
  assert.ok(block.length > 0, '未找到 EchoArtistLinks 实例');
  assert.match(block, /artists:\s*root\.artistRefs\b/, 'artists 须绑到稳定缓存');
  assert.match(block, /visible:\s*root\.artistRefs\.length\s*>\s*0\b/, '可见性须与同一份缓存一致');
  assert.ok(
    skin.includes('if (!PlaybackStatus.sameArtistRefs(root.artistRefs, next))'),
    '缓存须先按内容判等，再决定是否换新引用',
  );
  // 同步只能写在信号处理器里：属性绑定内改别的属性会被宿主判为 Binding loop，
  // 整份皮肤降级（2026-12-20 真机日志 Skin.qml:138）
  assert.ok(!/readonly property var artistRefs:\s*\{/.test(skin), 'artistRefs 不得是绑定块');
  assert.match(skin, /function syncArtistRefs\(\): void\s*\{/, '同步须是可调用函数');
  assert.ok(
    skin.includes(
      'function onSnapshotChanged(): void {\n            root.syncArtistRefs();\n        }',
    ),
    '须在 player.snapshotChanged 上同步',
  );
  const done = balancedBlock(skin, skin.indexOf('root.findPageMotion();'));
  assert.ok(done.includes('root.syncArtistRefs();'), '首次装载须播种 artistRefs');
});

test('播放区接线对照宿主 PlaybackProgress / EchoSlider / PlaybackLiveStatus', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const skin = await readFile(pluginRoot + 'qml/Skin.qml', 'utf8');
  const flow = await readFile(pluginRoot + 'qml/LyricFlow.qml', 'utf8');
  // 派生状态只经 playback-status.mjs 推导（纯数据，上面单测）
  assert.ok(skin.includes('import "playback-status.mjs" as PlaybackStatus'));
  assert.ok(flow.includes('import "playback-status.mjs" as PlaybackStatus'));

  // 收藏按钮：读写进行中/不支持收藏一律禁用（对照宿主 favoriteEnabled）
  assert.ok(
    skin.includes(
      'readonly property var favorite: PlaybackStatus.favoriteState(root.player.snapshot)',
    ),
  );
  assert.ok(skin.includes('label: root.favoriteLabel'));
  assert.ok(
    skin.includes('enabled: root.page.active && root.player.hasTrack && root.favorite.enabled'),
    '收藏按钮须随收藏状态禁用',
  );

  // 高潮刻度：读 SDK player.climax，画在已播填充之下
  assert.ok(skin.includes('readonly property var climaxModel: root.player.climax'));
  assert.ok(skin.includes('PlaybackStatus.climaxTicks(rows)'));
  const ticks = skin.indexOf('model: root.climaxTicks');
  assert.ok(ticks > 0 && ticks < skin.indexOf('id: fill'), '高潮刻度须在已播填充之下');

  // 悬停预览：目标时间 + 歌词片段，锚点沿轨道跟随
  assert.ok(skin.includes('lyrics.previewTextAt(Math.round(previewMs))'));
  assert.ok(skin.includes('anchorPosition: previewFraction'));
  assert.ok(skin.includes('root.player.snapshot.seekable !== false'), '不可定位的源不提供拖动');
  assert.ok(
    flow.includes('signal lyricsChanged()') && flow.includes('function previewTextAt('),
    'LyricFlow 须暴露 previewTextAt 并在行集合更新时通知',
  );
  // EchoToolTip 是 QtObject（没有可承载子对象的默认属性）：监听歌词的
  // Connections 须作兄弟项，嵌在提示内会让整份皮肤加载失败
  const seekTip = balancedBlock(skin, skin.indexOf('id: seekTip'));
  assert.ok(seekTip.startsWith('{') && seekTip.includes('dismissOnPress: false'));
  assert.ok(seekTip.includes('delay: 0'));
  assert.ok(!seekTip.includes('Connections {'), 'Connections 不得嵌在 EchoToolTip 内');

  // 直播流：时间轴/时间行让位给 LIVE 徽标（状态色/脉冲对照宿主）
  assert.ok(skin.includes('readonly property bool liveStream: root.player.snapshot.live === true'));
  assert.ok(skin.includes('component AmLiveStatus: Item'));
  assert.ok(skin.includes('PlaybackStatus.liveStatus(root.player.snapshot)'));
  assert.ok(
    skin.split('visible: !root.liveStream').length >= 4,
    '直播流须隐藏轨道、拖动区与时间行',
  );
  for (const color of ['#ef4444', '#eab308', '#22c55e'])
    assert.ok(skin.includes(`"${color}"`), `LIVE 徽标缺少状态色 ${color}`);
  assert.ok(skin.includes('Theme.spacedFont(12, Theme.semiboldWeight, 0.6)'));
  assert.ok(
    skin.includes('live.idle ? 0.45 : 1') && skin.includes('live.idle ? 0.35 :'),
    '暂停时 LIVE 与状态点压暗（同宿主）',
  );
  assert.ok(
    /running: live\.visible && !live\.idle && live\.status !== "error" && root\.motion/.test(skin),
    '脉冲须随宿主「减少动效」停演，异常态常亮',
  );
});

test('专辑链接：宿主快照的无专辑曲目 albumId 是 "0"，必须判为不可跳转', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const skin = await readFile(pluginRoot + 'qml/Skin.qml', 'utf8');
  // 宿主 QString::number(quint64) 的 "0" 长度为 1，按「非空即可点」会亮成死链接
  assert.ok(!/albumId\.length\s*>\s*0/.test(skin), '不得用 albumId 字符串长度判可跳转');
  assert.ok(
    skin.includes(
      'readonly property string albumNavId: PlaybackStatus.navigationId(root.player.snapshot.track.albumId)',
    ),
    '须有一处规整后的 albumNavId 供可用性与跳转共用',
  );
  const area = balancedBlock(skin, skin.indexOf('id: albumArea'));
  assert.ok(area.length > 0, '未找到 albumArea');
  assert.match(area, /enabled:\s*root\.albumNavId\.length\s*>\s*0\b/);
  assert.match(
    area,
    /openDetail\("album-detail",\s*root\.albumNavId\)/,
    '跳转须用同一份规整后的 id，不得二次读原始 albumId',
  );
});

// 宿主 0.1.16 删掉 player.eventOccurred 后，seek 透传标记改由事件订阅驱动。
// 只删处理器不补订阅 = seek 后首拍不再直通（进度会先被限流再追回），故一并锁住。
test('seek 透传改走 player.on 事件订阅，并在组件销毁时释放租约', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const flow = await readFile(pluginRoot + 'qml/LyricFlow.qml', 'utf8');
  assert.ok(!/onEventOccurred/.test(flow), '不得再声明已移除的 player.eventOccurred 处理器');
  assert.match(
    flow,
    /player\.on\(\s*['"]apple-music-style\.seek['"]\s*,\s*['"]seek['"]/,
    '须按宿主白名单事件订阅 seek',
  );
  // balancedBlock 从给定位置回溯最近的 '{'，故锚点要落在块首花括号上
  const sub = balancedBlock(
    flow,
    flow.indexOf('function watchSeek()') + 'function watchSeek()'.length + 10,
  );
  assert.match(sub, /__projSeekPending\s*=\s*true/, '订阅回调仍负责置透传标记');
  assert.match(flow, /watchSeek\(\);/, '组件完成时建立订阅');
  const gone = balancedBlock(
    flow,
    flow.indexOf('Component.onDestruction:') + 'Component.onDestruction:'.length + 3,
  );
  assert.match(gone, /seekLease\.dispose\(\)/, '销毁时释放租约');
  // target 是 Connections 块内首行：从它回溯花括号即该连接块本体
  const conn = balancedBlock(flow, flow.indexOf('target: flow.page.player'));
  assert.match(conn, /function onPositionChanged\(\)/, 'positionChanged 连接保持不变');
  assert.ok(
    !/function\s+on(?:Changed|EventOccurred)\b|on(?:Changed|EventOccurred):/.test(conn),
    '该 Connections 内不得再有已移除信号的处理器',
  );
});
