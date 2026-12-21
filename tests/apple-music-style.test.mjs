import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  DEFAULT_SETTINGS,
  SKIN_ID,
  clamp,
  normalizeSettings,
  qualityLabel,
  qualityTag,
  validateSettings,
} from '../plugins/apple-music-style/src/config.ts';

test('skin settings defaults mirror the AMLL alignment default', () => {
  assert.equal(SKIN_ID, 'apple-music');
  assert.deepEqual(DEFAULT_SETTINGS, {
    fontScale: 100,
    fontWeight: 850,
    enableBlur: true,
    enableScale: true,
    enableSpring: true,
    // AMLL wordFadeWidth 默认 0.5；本皮肤收窄至 0.3（慢音节尾字宽灰带，
    // 2026-11-16 用户确认的形态调校；设置面板 0..100 可调回）
    fadeWidth: 30,
    alignPosition: 35,
    // 2026-12-20 用户要求默认开启（皮肤不画自己的底色，露出宿主播放页背景）
    followHostBackground: true,
  });
});

test('skin settings validation accepts the default set and full ranges', () => {
  assert.equal(validateSettings(DEFAULT_SETTINGS), true);
  assert.equal(validateSettings({}), true);
  assert.equal(
    validateSettings({ fontScale: 50, fontWeight: 300, fadeWidth: 0, alignPosition: 0 }),
    true,
  );
  assert.equal(
    validateSettings({
      fontScale: 200,
      fontWeight: 900,
      fadeWidth: 100,
      alignPosition: 100,
      enableBlur: false,
      enableScale: false,
      enableSpring: false,
    }),
    true,
  );
});

test('skin settings validation rejects wrong types and out-of-range values', () => {
  assert.ok(validateSettings('no').errors);
  assert.ok(validateSettings([]).errors);
  assert.ok(validateSettings({ fontScale: '150' }).errors);
  assert.ok(validateSettings({ fontScale: 49 }).errors);
  assert.ok(validateSettings({ fontScale: 201 }).errors);
  assert.ok(validateSettings({ fontWeight: 299 }).errors);
  assert.ok(validateSettings({ fontWeight: 901 }).errors);
  assert.ok(validateSettings({ fadeWidth: -1 }).errors);
  assert.ok(validateSettings({ fadeWidth: 101 }).errors);
  assert.ok(validateSettings({ alignPosition: -1 }).errors);
  assert.ok(validateSettings({ alignPosition: 101 }).errors);
  // 已移除的 enhanceContrast 键按未知键忽略，不得再参与校验
  assert.equal(validateSettings({ enhanceContrast: 1 }), true);
  assert.equal(validateSettings({ enhanceContrast: true }), true);
  assert.ok(validateSettings({ enableBlur: 'yes' }).errors);
  assert.ok(validateSettings({ enableScale: 0 }).errors);
  assert.ok(validateSettings({ enableSpring: null }).errors);
});

test('skin settings normalization clamps and fills defaults', () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS);
  // 已移除的 enhanceContrast 不再出现在归一化结果里
  assert.equal('enhanceContrast' in normalizeSettings({ enhanceContrast: 1 }), false);
  assert.deepEqual(normalizeSettings({ fontScale: 999 }), { ...DEFAULT_SETTINGS, fontScale: 200 });
  assert.deepEqual(normalizeSettings({ fontWeight: -5 }), { ...DEFAULT_SETTINGS, fontWeight: 300 });
  assert.deepEqual(normalizeSettings({ fadeWidth: 80 }), { ...DEFAULT_SETTINGS, fadeWidth: 80 });
  assert.deepEqual(normalizeSettings({ enableBlur: false }), {
    ...DEFAULT_SETTINGS,
    enableBlur: false,
  });
  assert.deepEqual(normalizeSettings({ enableScale: 0 }).enableScale, true);
  assert.deepEqual(normalizeSettings({ alignPosition: 33 }), {
    ...DEFAULT_SETTINGS,
    alignPosition: 33,
  });
  assert.equal(clamp(5, 0, 3), 3);
  assert.equal(clamp(-5, 0, 3), 0);
});

test('quality badges mirror host quality keys and cloud sources', () => {
  for (const [quality, tag] of [
    ['standard', 'SD'],
    ['higher', 'HQ'],
    ['flac', 'SQ'],
    ['hi_res', 'HR'],
    ['viper_tape', 'VPT'],
    ['viper_clear', 'VPC'],
    ['viper_atmos', 'VPA'],
  ])
    assert.equal(qualityTag(quality, false), tag);
  assert.equal(qualityTag('cloud', true), 'CLD');
  assert.equal(qualityTag('unknown', false), '');
  assert.equal(qualityLabel('flac', false), '无损');
  assert.equal(qualityLabel('anything', true), '云盘文件');
  assert.equal(qualityLabel('unknown', false), '');
});

test('quality badge popup mirrors host popup rows and switches via the quality command', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const skin = await readFile(pluginRoot + 'qml/Skin.qml', 'utf8');

  // 候选键/徽标/色值逐项对照宿主 PlaybackService::qualities 常量（云盘置顶）
  for (const [value, tag, color] of [
    ['cloud', 'CLD', '#0EA5E9'],
    ['standard', 'SD', '#64748B'],
    ['higher', 'HQ', '#8B5CF6'],
    ['flac', 'SQ', '#2563EB'],
    ['hi_res', 'HR', '#F59E0B'],
    ['viper_tape', 'VPT', '#E11D48'],
    ['viper_clear', 'VPC', '#0891B2'],
    ['viper_atmos', 'VPA', '#7C3AED'],
  ]) {
    assert.ok(skin.includes(`"value": "${value}"`), `qualityCatalog 缺少 ${value}`);
    assert.ok(skin.includes(`"tag": "${tag}"`), `qualityCatalog ${value} 徽标不符`);
    assert.ok(skin.includes(`"color": "${color}"`), `qualityCatalog ${value} 色值不符`);
  }

  // 徽标可点开弹层，选中态比对生效音质，选择即切换并收起
  assert.ok(skin.includes('cursorShape: Qt.PointingHandCursor'), '徽标须有可点提示光标');
  assert.ok(skin.includes('anchorItem: qualityBadge'), '弹层须锚定音质徽标');
  assert.ok(skin.includes('root.quality === option.modelData.value'), '选中态须比对生效音质');
  assert.ok(
    skin.includes('root.page.command("quality"'),
    '切换须走 page.command quality 白名单命令',
  );
  assert.ok(skin.includes('qualityPopup.close()'), '选择后收起弹层');
  // 承载走宿主共享弹窗约定：EchoPopupLoader 只持有配方，首次打开才实例化，
  // 关闭过渡结束后释放。已发布的 0.1.12 没有 owner.toggle，须回退 open/close
  assert.ok(skin.includes('EchoPopupLoader {'), '弹层须经 EchoPopupLoader 承载');
  assert.match(skin, /EchoPopupLoader \{\s*id: qualityOwner\s*hostItem: root/);
  assert.ok(
    skin.includes('typeof qualityOwner.toggle === "function"') &&
      skin.includes('qualityOwner.open(properties)'),
    '开关须优先走 owner.toggle 并回退 open/close（兼容 0.1.12）',
  );

  // viper 三档随宿主 playback.viperQualityEnabled 过滤（隐藏而非禁用，同宿主弹层）
  assert.ok(
    skin.includes("settings.read('playback')"),
    'viper 开关经 settings.read(playback) 读取',
  );
  assert.ok(skin.includes('viperQualityEnabled !== false'), 'viper 开关语义须为默认开启');
  assert.ok(skin.includes('startsWith("viper_")'), '关闭时过滤 viper 档');
});

test('AMLL base modules are dependency-free ES modules consumable from QML and Node', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const config = JSON.parse(await readFile(pluginRoot + 'plugin.config.json', 'utf8'));

  // base 模块全部入包：qml 目录级资产随整树打包，modules 声明使 .mjs 在
  // 构建期转译到包要求的 ES2016（工具不再放行未转译的 ES2020 语法）
  assert.ok(config.assets.includes('qml'), 'plugin.config.json 缺少 qml 目录资产');
  assert.ok(
    (config.modules ?? []).includes('qml'),
    'plugin.config.json modules 须声明 qml（.mjs 构建期转译 ES2016）',
  );
  for (const mod of [
    'consts',
    'easing',
    'focus',
    'gpu-frame',
    'gpu-leases',
    'index',
    'interlude',
    'layout',
    'line-group',
    'mask-animator',
    'player',
    'scroll',
    'seek-detector',
    'spring',
    'timeline',
  ])
    assert.ok(existsSync(pluginRoot + `qml/amll/base/${mod}.mjs`), `缺少 base 模块文件 ${mod}.mjs`);
  // base 出口是零依赖 ES module（可直接被 QML 引擎与 Node 消费）
  const player = await readFile(pluginRoot + 'qml/amll/base/player.mjs', 'utf8');
  assert.ok(player.includes('export class LyricPlayerCore'));
  assert.ok(player.includes('import {'), 'base 模块按 ES module 相对导入');
  assert.ok(!/from ['"]node:[^'"]+['"]/.test(player), '产物不得依赖 Node 内建模块');
  assert.ok(!/require\(/.test(player), '产物不得使用 CommonJS');
});

// 同一份默认值/区间手抄在四处（config.ts、Skin.qml、SkinSettings.qml、entry.mjs 的
// 捆绑副本）：漂移不会报错，只在真机上表现为「重置后取值与面板初值不同」或
// 「旧宿主兜底取到别的数」，逐键比对才能挡住
test('settings tables agree across config.ts, both QML readers and the bundled entry', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const configSource = await readFile(pluginRoot + 'src/config.ts', 'utf8');
  const skin = await readFile(pluginRoot + 'qml/Skin.qml', 'utf8');
  const skinSettings = await readFile(pluginRoot + 'qml/SkinSettings.qml', 'utf8');
  const entry = await readFile(pluginRoot + 'entry.mjs', 'utf8');

  const numeric =
    /const NUMBER_SETTINGS: Record<string, \[number, number\]> = \{([\s\S]*?)\n\};/.exec(
      configSource,
    );
  assert.ok(numeric, 'config.ts 须保留数值项区间表 NUMBER_SETTINGS');
  const ranges = new Map();
  for (const m of numeric[1].matchAll(/(\w+):\s*\[\s*(-?\d+),\s*(-?\d+)\s*\]/g))
    ranges.set(m[1], [Number(m[2]), Number(m[3])]);
  assert.deepEqual(
    [...ranges.keys()].sort(),
    Object.keys(DEFAULT_SETTINGS)
      .filter((k) => typeof DEFAULT_SETTINGS[k] === 'number')
      .sort(),
    '区间表必须覆盖 DEFAULT_SETTINGS 的每个数值项',
  );
  for (const [key, [min, max]] of ranges) {
    const def = DEFAULT_SETTINGS[key];
    // 只报键名不整份贴文件：assert.match 失败会把 6 万字符的 QML 打进诊断
    const call = new RegExp(`values\\.${key},\\s*${def},\\s*${min},\\s*${max}`);
    assert.ok(
      call.test(skin),
      `Skin.qml 的 ${key} 兜底须写成 num(values.${key}, ${def}, ${min}, ${max})`,
    );
    assert.ok(
      call.test(skinSettings),
      `SkinSettings.qml 的 ${key} 兜底须写成 num(values.${key}, ${def}, ${min}, ${max})`,
    );
    assert.ok(
      new RegExp(`${key}:\\s*${def}\\b`).test(entry),
      `entry.mjs 捆绑 DEFAULT_SETTINGS 的 ${key} 须为 ${def}`,
    );
  }

  // 布尔项：默认值决定 QML 的缺键读法（默认 true → `!== false`，默认 false → `=== true`），
  // 读反就等于把默认值改了
  for (const [key, def] of Object.entries(DEFAULT_SETTINGS)) {
    if (typeof def !== 'boolean') continue;
    const op = def ? '!== false' : '=== true';
    assert.ok(
      skin.includes(`values.${key} ${op}`),
      `Skin.qml 的 ${key} 缺键须按默认 ${def} 解读（${op}）`,
    );
    assert.ok(
      skinSettings.includes(`values.${key} ${op}`),
      `SkinSettings.qml 的 ${key} 缺键须按默认 ${def} 解读（${op}）`,
    );
    assert.ok(
      new RegExp(`${key}:\\s*${def}\\b`).test(entry),
      `entry.mjs 捆绑 DEFAULT_SETTINGS 的 ${key} 须为 ${def}`,
    );
  }
});

test('AMLL refactor wiring drives the lyric page through the base core', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const skin = await readFile(pluginRoot + 'qml/Skin.qml', 'utf8');
  const flow = await readFile(pluginRoot + 'qml/LyricFlow.qml', 'utf8');
  const view = await readFile(pluginRoot + 'qml/amll/AmlLyricView.qml', 'utf8');
  const group = await readFile(pluginRoot + 'qml/amll/AmlGroupView.qml', 'utf8');
  const line = await readFile(pluginRoot + 'qml/amll/AmlLineView.qml', 'utf8');
  const dots = await readFile(pluginRoot + 'qml/amll/AmlInterludeDots.qml', 'utf8');
  const skinSettings = await readFile(pluginRoot + 'qml/SkinSettings.qml', 'utf8');
  const entry = await readFile(pluginRoot + 'entry.mjs', 'utf8');
  const config = JSON.parse(await readFile(pluginRoot + 'plugin.config.json', 'utf8'));
  const manifest = JSON.parse(await readFile(pluginRoot + 'manifest.json', 'utf8'));

  // 八项设置全部接线到渲染属性（enhanceContrast 已移除）
  for (const key of [
    'fontScale',
    'fontWeight',
    'enableBlur',
    'enableScale',
    'enableSpring',
    'fadeWidth',
    'alignPosition',
    'followHostBackground',
  ])
    assert.ok(skin.includes(`"${key}"`), `Skin.qml missing setting ${key}`);
  // 跟随宿主背景：注册位恒为 true（宿主 AppearanceEntry.keepsHostBackground 是
  // CONSTANT，运行时改不了），开关只在皮肤侧决定是否盖住宿主那一层
  assert.ok(
    entry.includes('keepsHostBackground: true'),
    'registerSkin 必须声明 keepsHostBackground，否则宿主不保留背景层',
  );
  assert.equal(
    (skin.match(/visible: !root\.s\.followHostBackground/g) || []).length,
    2,
    '皮肤两层底色矩形都要受开关门控（基础渐变底 + 最终材质四边形）',
  );
  assert.ok(
    skinSettings.includes('patch("followHostBackground", checked)'),
    '设置面板必须提供跟随宿主背景开关',
  );
  // 默认开启 = 缺键必须按「开启」解读：三个读取点都用 !== false 而非 === true
  assert.match(
    skin,
    /"followHostBackground":\s*root\.configuration\.values\.followHostBackground !== false/,
    'Skin.qml 缺键时须按开启处理',
  );
  assert.match(
    skinSettings,
    /checked:\s*settingsRoot\.configuration\.values\.followHostBackground !== false/,
    'SkinSettings.qml 开关初值须与皮肤侧同一缺省语义',
  );
  assert.equal(normalizeSettings({}).followHostBackground, true, '归一化缺键须按开启处理');
  assert.equal(normalizeSettings({ followHostBackground: false }).followHostBackground, false);
  assert.ok(skin.includes('LyricFlow {'), '右栏必须使用 AMLL 歌词流');
  assert.ok(skin.includes('sublineOpacity: 0.56'));
  assert.ok(!skin.includes('enhanceContrast'), '增强对比度设置已整体移除');
  assert.ok(skin.includes('wordFade: root.s.fadeWidth / 100'));
  assert.ok(skin.includes('focusPosition: root.s.alignPosition / 100'));
  // 对齐位置 AMLL 默认 0.35：QML 兜底与 entry.mjs 捆绑须与 config.ts 同步
  assert.ok(skin.includes('values.alignPosition, 35, 0, 100'), 'Skin.qml 兜底默认须为 35');
  assert.ok(
    skinSettings.includes('values.alignPosition, 35, 0, 100'),
    'SkinSettings.qml 兜底默认须为 35',
  );
  assert.ok(
    entry.includes('alignPosition: 35'),
    'entry.mjs 捆绑 DEFAULT_SETTINGS 须与 config.ts 同步',
  );
  // 渐变宽度默认 0.3（AMLL 0.5 收窄，2026-11-16 用户确认的形态调校）：
  // QML 兜底与 entry.mjs 捆绑须与 config.ts 同步
  assert.ok(skin.includes('values.fadeWidth, 30, 0, 100'), 'Skin.qml 兜底默认须为 30');
  assert.ok(
    skinSettings.includes('values.fadeWidth, 30, 0, 100'),
    'SkinSettings.qml 兜底默认须为 30',
  );
  assert.ok(entry.includes('fadeWidth: 30'), 'entry.mjs 捆绑 DEFAULT_SETTINGS 须与 config.ts 同步');
  // 恢复默认入口由宿主抽屉统一渲染（LyricSkinDrawer 底部 EchoSoftButton），
  // 插件设置面板不得自带——否则抽屉里出现两个重置按钮（忽略注释里的字样）
  const skinSettingsCode = skinSettings.replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!skinSettingsCode.includes('恢复默认'), 'SkinSettings 不得自带恢复默认按钮');
  assert.ok(!skinSettingsCode.includes('errorMessage'), '错误提示同样由宿主抽屉渲染');
  assert.ok(!skinSettingsCode.includes('调整歌词外观'), '设置面板顶部说明文字已移除');
  assert.ok(
    entry.includes('"Apple Music Style"'),
    '皮肤注册标题须为 Apple Music Style（换肤卡片与设置页头共用）',
  );
  assert.ok(!skin.includes('EchoPluginLyricsView'), '不再依赖宿主原生歌词视图');
  // 背景不得依赖宿主内部组件：PlaybackBlurredBackground 的
  // required property PlaybackService playback / pulseSource 无法由插件 SDK 的
  // EchoPluginPlayer 满足（0.1.16 实测每次装载刷 5 条未初始化警告，且 ready
  // 永不成立、抓取链全程空转）。皮肤只画单层材质底色四边形
  assert.ok(skin.includes('import EchoMusic.Playback'), '动效/配置类型仍需宿主 Playback 模块');
  assert.ok(!skin.includes('PlaybackBlurredBackground'), '不得实例化宿主内部背景组件');
  assert.ok(!skin.includes('grabToImage'), '背景不再有渲染结果抓取链');
  assert.ok(skin.includes('lyricBackground'), '底色必须走宿主 lyricBackground(封面主色)');
  assert.ok(!skin.includes('blurMax: 64'), '不再手搓封面模糊');
  assert.ok(
    skin.includes('Qt.rgba(1, 1, 1, 0.15)'),
    '未唱色必须用调暗后的 15% 白（2026-11-16 观感校准）',
  );
  assert.ok(!skin.includes('Qt.rgba(1, 1, 1, 0.2)'), '未唱色不得回退宿主默认 20% 白');
  // 逐像素背景 LUT 与背景律动随该依赖一并删除（宿主 lyrics 设置组也未暴露
  // backgroundRhythm 键，读取恒为 undefined），切片背景项只有 backdropColor
  assert.ok(!skin.includes("settings.read('lyrics')"), '不再有 lyrics 组读取');
  assert.ok(!skin.includes('backgroundRhythm'), '不再有宿主律动跟随');
  assert.ok(!skin.includes('hostPhase'), '不再有背景相位推进帧循环');
  assert.ok(!skin.includes('__bgLut'), '不再有背景 LUT');
  assert.ok(!flow.includes('backdropSampler'), 'LyricFlow 不再挂背景采样回调');
  assert.ok(!group.includes('backdropSampler'), '组视图不再挂背景采样回调');
  assert.ok(skin.includes("settings.read('playback')"), '弹层 viper 档仍须读宿主 playback 组');

  // LyricFlow 瘦身为宿主适配器：核心创建/时间推送/歌词数据/跳转
  assert.ok(flow.includes('import "amll/base/player.mjs" as AmlPlayer'));
  assert.ok(flow.includes('new AmlPlayer.LyricPlayerCore'));
  assert.ok(flow.includes('core.setCurrentTime'), '媒体时间必须推送进编排核心');
  assert.ok(flow.includes('core.setLyricLines'), '歌词数据必须进编排核心');
  assert.ok(flow.includes('setAlignPosition(focusPosition)'));
  assert.ok(
    group.includes('fadeWidth: flow.wordFade'),
    '软边宽度必须直达 AmlGroupView（核心不再持有 wordFadeWidth）',
  );
  assert.ok(flow.includes('setLinePosYSpringParams'), 'posY 弹簧参数 m0.9/d15/k90');
  assert.ok(flow.includes('seekToGroup'));
  // 拖窗期间冻结歌词视口：行宽随父逐帧变化会让宿主整行重排并重烘焙字形，
  // 每个 WM_SIZE 付一次（实测 paint 峰值 ~300ms/步 = 拖动掉帧）。松手 150ms
  // 后由 when 门控的 Binding 一次性补上最终尺寸
  assert.ok(flow.includes('property bool resizing: false'));
  assert.ok(flow.includes('onWidthChanged: flow.deferSize()'));
  assert.ok(flow.includes('onHeightChanged: flow.deferSize()'));
  assert.ok(
    /Binding \{[\s\S]{0,120}property: "width"[\s\S]{0,120}when: !flow\.resizing/.test(flow),
    '歌词视图宽度必须由 when 门控的 Binding 驱动（冻结期尺寸不变）',
  );
  assert.ok(
    /Binding \{[\s\S]{0,160}property: "height"[\s\S]{0,160}when: !flow\.resizing/.test(flow),
    '歌词视图高度必须由 when 门控的 Binding 驱动',
  );
  assert.ok(
    !/AmlLyricView \{\n        id: lyricView\n        anchors\.fill/.test(flow),
    '歌词视图不得 anchors.fill（否则冻结期间尺寸仍随父变化）',
  );
  assert.ok(
    flow.includes('flow.core.setSize(flow.width, flow.height)'),
    '落定后必须把最终尺寸补进编排核心',
  );
  // 宿主歌词模型在尺寸变化中会被重新激活并连续重置（实测一次真机拖拽内两轮
  // static↔scrollable 重建，每轮 50–86ms 外加入场 reveal）：冻结期的重建请求
  // 必须记账，落定后补做一次
  assert.ok(flow.includes('rebuildPending = true'), '拖窗期间的重建请求须记账推迟');
  assert.ok(flow.includes('rebuildPending = false'), '落定后须补做被推迟的重建');
  // 帧循环同样停摆（宿主每个 WM_SIZE 强制一次同步 sync，逐帧 pose/弹簧落盘
  // 会让歌词子树在每次强制重绘里整片重建）
  assert.ok(
    view.includes(
      'running: flow.live && lyricView.core !== null && flow.scrollable && !flow.resizing',
    ),
    '拖窗期间必须暂停歌词帧循环',
  );
  // 短时值接缝裁剪（对照宿主 LyricTimeline::rebuild）：源数据每行尾词时长
  // 普遍越过下一行开始 ~300ms，不裁会让「唱完不熄灭」的上一行在锚点重建与
  // 常规更替中都被判为仍在演唱（点击下一行后上一行持续高亮，2026-11-15 实测）
  assert.ok(
    flow.includes('overlap < 500'),
    '接缝判定阈值必须与宿主 LyricTimeline 一致（<500ms 且 ≤100ms 或 ≤后行 10%）',
  );
  assert.ok(
    flow.includes('out[i].endTime = Math.max(out[i].startTime, out[j].startTime)'),
    '前行呈现区间必须裁到后行开始（词时间不动，不得倒挂）',
  );
  assert.ok(!flow.includes('ListView'), '排版与滚动交由 base 核心（无 ListView）');
  assert.ok(!flow.includes('EchoWheelScroll'));
  assert.ok(!flow.includes('AmllLineMotion'), '旧组件已删除');
  assert.ok(!flow.includes('AmllInterlude'));

  // AmlLyricView：帧循环推进核心 + 滚动引擎输入
  assert.ok(view.includes('FrameAnimation'));
  assert.ok(view.includes('c.update(frameTime * 1000)'), '帧循环必须推进编排核心');
  assert.ok(view.includes('lyricView.commitFrame()'));
  assert.ok(view.includes('scrollEngine.wheel('));
  // 歌词位置固定：DragHandler 把按住拖动接进 AMLL 的 touch 滚动，鼠标按住即把
  // 整片歌词推走且不回位（2026-12-20 用户要求固定）。滚轮浏览与点击跳词保留。
  assert.ok(!view.includes('DragHandler'), '歌词视口不得挂 DragHandler（按住会拖走歌词）');
  assert.ok(!view.includes('beginTouch('), '滚动引擎的 touch 入口不得由 QML 驱动');
  assert.ok(view.includes('notifyGroupsChanged'));

  // AMLL :hover → 所有行 filter unset（lyric-player.module.css:304）：
  // 悬停歌词视口暂时禁用远行模糊，经组级 blur Behavior 0.4s 双向过渡
  assert.ok(view.includes('HoverHandler'), '歌词视口必须有悬停处理器');
  assert.ok(view.includes('hoverBlurOff'), '悬停禁模糊状态必须暴露给组视图');
  assert.ok(
    group.includes('view.hoverBlurOff ? 0 : blurTarget'),
    '悬停时组模糊必须归零（Behavior 0.4s 双向过渡恢复）',
  );

  // AmlGroupView：弹簧落盘 + AMLL 过渡时长 + 测量上报
  assert.ok(group.includes('g.posY.getCurrentPosition()'), '组 y 由 posY 弹簧逐帧落盘');
  assert.ok(group.includes('setGroupMeasured'), '自然高度必须上报布局计算器');
  assert.ok(group.includes('duration: 400'), 'wrapper 透明度/模糊 0.4s（AMLL CSS）');
  assert.ok(group.includes('? 300 : 450'), '亮层点亮 0.3s / 熄灭 0.45s（AMLL 亮度层）');
  // 回归（切歌后演唱中的行先暗后亮）：重建出生的组首个 revision 须直接落到
  // 目标态——三条 Behavior 都由 settled 门控，且 settled 在目标写入之后才置位
  assert.equal(
    (group.match(/enabled: group\.settled/g) ?? []).length,
    3,
    '透明度/模糊/高亮量的 Behavior 须全部由 settled 门控',
  );
  assert.ok(
    group.indexOf('group.settled = true') > group.indexOf('group.highlightTarget = newHighlight'),
    'settled 须在首批目标写入之后才置位',
  );
  // 回归（切歌先原生后 GPU 观感跳变）：原生远行模糊须与 GPU 路径同核同 σ——
  // 两遍可分离高斯（blur.frag），σ = min(5, blur) 逻辑 px，与渲染器 blurSigma 同式
  const gpuRenderer = await readFile(pluginRoot + 'qml/amll/AmlGpuRenderer.qml', 'utf8');
  assert.ok(
    !group.includes('MultiEffect {'),
    '原生模糊不得再用 MultiEffect（×2.5 增益形状与高斯不同）',
  );
  assert.ok(group.includes('Math.min(5, Math.max(0, group.blur))'), '原生 σ = min(5, blur)');
  assert.ok(gpuRenderer.includes('return Math.min(5, Math.max(0, blur));'), 'GPU σ = min(5, blur)');
  assert.equal(
    (
      group.match(/fragmentShader: Qt\.resolvedUrl\("\.\.\/\.\.\/shaders\/blur\.frag\.qsb"\)/g) ??
      []
    ).length,
    2,
    '原生模糊须为横竖两遍 blur.frag',
  );
  const blurConfig = JSON.parse(await readFile(pluginRoot + 'plugin.config.json', 'utf8'));
  assert.ok(blurConfig.assets.includes('shaders/blur.frag'), 'blur.frag 须列为资产');
  assert.ok(
    blurConfig.shaders.some((entry) => entry.source === 'shaders/blur.frag'),
    'blur.frag 须声明 qsb 编译条目',
  );

  // 行层采样滤波随运动状态切换：恒 bilinear 静态发糊（亚像素 origin 半纹素
  // 混合），恒 nearest 换行弹簧振荡期 1 设备像素步进抖动
  assert.ok(line.includes('layer.smooth: lineSmooth'), '行层采样必须由 lineSmooth 驱动');
  assert.ok(
    group.includes('lineLayerSmooth') && group.includes('lineStillFrames > 12'),
    '组必须按弹簧运动状态（200ms 迟滞 + 位移窗）驱动行层采样',
  );

  // AmlInterludeDots：快照消费 + 测量上报
  assert.ok(dots.includes('getSnapshot()'));
  assert.ok(dots.includes('setInterludeMeasured'));
  // 帧循环（AmlLyricView ticker）只在 flow.scrollable 为真时跑，commitFrame 是
  // root.visible 与 content.opacity 的唯一写方：scrollable 翻假（切到未同步
  // 歌词）后无人再提交，最后一次快照会冻在静态列上。root.visible 已被命令式
  // 写入占用，门只能挂在无其他写方的 content 上
  assert.ok(
    /\n {4}Item \{\n {8}id: content\n {8}visible: flow\.scrollable/.test(dots),
    '间奏点内容盒必须随 scrollable 断开（非滚动歌词时不留残影）',
  );

  // AmlLineView 扫掠内核（宿主 GlyphRun 原生塑形 + 1px 切片）
  // 活动行必须经 layer 离屏合成：Qt 对非分层子树的 item opacity 逐 draw
  // 相乘，扫掠带「前片外伸 + 本片」叠画在 ρ<1 时底层亮墨以 (1−ρ) 泄漏
  // （带比平台亮 +20~28、亮端窗口 +17 斑，2026-11-12 dpr1.25 实测）；
  // 抵消用的 pose.opacity=1/ρ 被宿主 finiteRange(opacity,0,1) 拒收（整行
  // poses 丢弃 → 高亮消失）。layer 内满 α 合成、ρ 只在出口乘一次。
  assert.ok(line.includes('import EchoMusic.PluginSdk'), 'AmlLineView 必须使用宿主 GlyphRun');
  assert.ok(line.includes('GlyphRun {'));
  assert.ok(line.includes('clusterStart'));
  assert.ok(line.includes('maxWidth'));
  assert.ok(line.includes('__sweepPoses'), '扫掠必须按词元簇求值');
  // 扫掠时间线来自 AMLL WebMaskAnimator 移植层（base/mask-animator.mjs）：
  // 逐词钳制关键帧 + 逐帧词带心求值，QML 不再手写前沿累积
  assert.ok(
    line.includes('import "base/mask-animator.mjs" as MaskAnimator'),
    'AmlLineView 必须导入 mask-animator（扫掠时间线来自 base 层）',
  );
  assert.ok(
    line.includes('MaskAnimator.generateWordKeyframes'),
    '遮罩关键帧必须由 mask-animator 生成（词间停顿/钳制驻停/越界折点）',
  );
  assert.ok(line.includes('MaskAnimator.evaluateMaskPosition'), '带心必须逐帧从关键时间线求值');
  assert.ok(
    !line.includes('rawEdge') && !line.includes('line.edge'),
    '手写前沿累积必须移除（AMLL 架构镜像）',
  );
  assert.ok(line.includes('span.blank'), '纯空白词的词元簇必须跳过（无墨迹且不入游标）');
  assert.ok(line.includes('0.5 + (center - x) / fade'), '簇透明度必须由词带心与软边求值');
  assert.ok(
    line.includes('line.highlightAmount <= 0'),
    '行静息态必须整行走半透明暗墨（切片背景项不随高亮量收敛，静止冻结带会把估计残差/回退常量烘进字迹）',
  );
  assert.ok(line.includes('dimColor'), '未唱样必须随高亮量提亮（当前行 0.15 → 0.45）');
  assert.ok(
    line.includes('unplayedColor.a * (1 + 2 * highlightAmount)'),
    '暗端提亮必须为 ×(1+2×高亮量)（对比度校准：91 级亮度浪在慢音节尾字上驻留读作灰带，2026-11-16 对照宿主等亮度边带收窄可见过渡）',
  );
  assert.ok(
    line.includes('-em * 0.10 * __ease'),
    '已唱词持久上浮必须为 em×10%（2026-11-16 按观感翻倍，宿主/AMLL 默认 5%）',
  );
  assert.ok(
    line.includes('tauLin * tauLin * (3 - 2 * tauLin)'),
    '带内颜色映射必须过 smoothstep（可见过渡压成窄边，慢音节上不再形成线性灰面）',
  );
  assert.ok(line.includes('brightColor'), '已唱样必须从未唱色渐入');
  // 取色方向（2026-12-20 用户二次裁决定稿）：已唱段=已播色、未唱段=未播色，
  // 不做反转。dimColor 直接由 unplayedColor 求 alpha，brightColor 由它向
  // playedColor 渐入；切片分区与 GPU 帧的 dim/played 槽都读这两个属性
  assert.ok(
    line.includes('dimColor: Qt.rgba(unplayedColor.r') &&
      line.includes('unplayedColor.r + (playedColor.r - unplayedColor.r) * highlightAmount'),
    '已唱段必须渐入 playedColor、未唱段必须取 unplayedColor（不得再引入反转层）',
  );
  assert.ok(
    !/__playedInk|__unplayedInk/.test(line),
    '反转层已撤销：残留 __playedInk/__unplayedInk 说明两端又被交换过一次',
  );
  assert.ok(
    line.includes('solidDimColor: nonDynamicLyric ?') &&
      line.includes('solidBrightColor: nonDynamicLyric ?'),
    '全局逐行歌词走全 alpha 播放色（明暗由组透明度承担）',
  );
  // 整行单 pose 的两个分支（无逐词时序 / 塑形未就绪）不得把 alpha 带两遍：
  // 宿主 glyph-run.frag 末尾 fragColor = result × (opacity × clip × pose.opacity)，
  // result 的 alpha 已含 pose.color.alpha，再写一遍就是平方（实机署名行 0.15→0.0225，
  // 比同屏其他行暗一个量级）
  const flatPoses = /function __flatPoses\(\): var \{[\s\S]*?\n    \}/.exec(line);
  const transPoses = /function __transitionalPoses\(\): var \{[\s\S]*?\n    \}/.exec(line);
  assert.ok(flatPoses && transPoses, '缺少 __flatPoses/__transitionalPoses');
  for (const pose of [flatPoses[0], transPoses[0]])
    assert.ok(
      pose.includes('"opacity": 1,') &&
        !/\"opacity\": (?:line\.)?solid(?:Bright|Dim)Color\.a/.test(pose),
      '整行单 pose 的 opacity 必须是 1，alpha 只由 color 携带一次',
    );
  // 同一条乘法适用于扫掠切片路径的每个分支（全亮/全暗/交叉/暗基底）：
  // 宿主 fragColor 的 pose.opacity 与 pose.color.alpha 相乘，任一处再带一遍
  // alpha 就是平方。halo 描述子的 opacity 是辉光档位、不是行墨，是唯一例外
  const sweepPoses = /function __sweepPosesCore\(\): var \{[\s\S]*?\n    \}/.exec(line);
  assert.ok(sweepPoses, '缺少 __sweepPosesCore');
  const sweepOpacity = [...sweepPoses[0].matchAll(/"opacity":\s*([^,\n]+)/g)].map((m) =>
    m[1].trim(),
  );
  assert.ok(
    sweepOpacity.length >= 4 &&
      sweepOpacity.every((v) => v === '1' || v === 'emp.haloOpacity') &&
      !sweepOpacity.some((v) => /\.a\b/.test(v)),
    `扫掠 pose 的 opacity 只能是 1（halo 档位除外），实际：${sweepOpacity.join(' | ')}`,
  );
  assert.ok(
    line.includes('layer.enabled: current && hasWordTiming'),
    '活动行必须离屏合成（逐 draw 行链 ρ 使切片叠画泄漏）',
  );
  assert.ok(
    !line.includes('layer.sourceRect'),
    '禁用 sourceRect 外扩：外扩区域会被缩放映射回 item 矩形（行压扁、右移，2026-11-12 实测）',
  );
  // 同一条陷阱在组级模糊层上重演过一次（2026-12-20：拖窗与大幅跳转后整行矮胖，
  // 根因是源矩形四周外扩 15px ⇒ 45px 高的行竖向只剩 0.6 倍）。门必须同时盯住
  // AmlGroupView，只盯行视图会漏。先剥整行注释，免得解释性文字自己触发关键字
  const groupCode = group
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  assert.ok(
    !groupCode.includes('layer.sourceRect') && !groupCode.includes('blurPad'),
    '组级模糊层同样禁用 sourceRect 外扩（各向异性映射把字压扁，模糊尾部由 em 内缩吸收）',
  );
  // AMLL fade 语义：软边 = 单行行盒高 × fadeWidth（下限 0.0001），
  // 移除宿主的 em×1.2 与 [0.05, 1] 钳制
  assert.ok(
    line.includes('rowHeight * Math.max(0.0001, fadeWidth)'),
    '软边宽度必须按 AMLL word.height × wordFadeWidth',
  );
  assert.ok(
    !line.includes('em * 1.2 * Math.min(1, Math.max(0.05'),
    'AMLL fade 不得保留宿主 [0.05,1] 钳制',
  );

  // 包配置：qml 目录级资产整树入包（新视图 + base 模块），旧组件须从源树
  // 移除（目录资产下「未列出」不再成立，以文件不存在为准）。shaders 逐文件
  // 列资产（不含 .qsb）：.qsb 由 shaders 条目构建期现编译进包，源树入库的
  // .qsb（松散联调用）不进 staging——整目录资产会让两份撞路径（shaders.mjs
  // 禁止覆盖已生成文件），逐文件列出则两边共存
  assert.ok(config.assets.includes('qml'), 'plugin.config.json 缺少 qml 目录资产');
  for (const asset of ['shaders/glyph.vert', 'shaders/glyph.frag'])
    assert.ok(config.assets.includes(asset), `plugin.config.json 缺少 shader 源资产 ${asset}`);
  assert.ok(
    !config.assets.includes('shaders'),
    'shaders 须逐文件列资产：目录整树会把源树 .qsb 拷进 staging 撞现编译路径',
  );
  for (const removed of [
    'qml/AmllLine.qml',
    'qml/AmllLineMotion.qml',
    'qml/AmllSpring.qml',
    'qml/AmllInterlude.qml',
  ])
    assert.ok(!existsSync(pluginRoot + removed), `旧组件须移出源树：${removed}`);
  assert.ok(
    Array.isArray(config.shaders) &&
      config.shaders.some((entry) => entry.source === 'shaders/glyph.vert') &&
      config.shaders.some((entry) => entry.source === 'shaders/glyph.frag'),
    'GPU 扫掠路径须声明 glyph.vert/glyph.frag 的 qsb 编译条目',
  );
  assert.ok(existsSync(pluginRoot + 'shaders/glyph.vert'), '缺少 shaders/glyph.vert');
  assert.ok(existsSync(pluginRoot + 'shaders/glyph.frag'), '缺少 shaders/glyph.frag');
  // 播放控制与播放顺序按钮样式对照旧插件：旧版内联 SVG 资产 + .amms-ctrl-btn 尺寸/配色
  assert.ok(skin.includes('AmCtrlButton'), '播放控制按钮必须使用旧版样式组件');
  assert.ok(skin.includes('icons/shuffle.svg'), '随机播放使用旧版图标');
  assert.ok(skin.includes('icons/loop.svg'), '列表循环使用旧版图标');
  assert.ok(skin.includes('icons/skip.svg'), '上一首/下一首使用旧版图标');
  assert.ok(skin.includes('icons/pause.svg') && skin.includes('icons/play.svg'));
  assert.ok(skin.includes('anchors.leftMargin: -13'), '两侧模式钮外扩 13px（旧版 margin 0 -13px）');
  assert.ok(skin.includes('alpha: root.playMode === 2 ? 1 : 0.5'), '随机激活态全白、非激活 0.5 白');
  for (const icon of ['shuffle', 'skip', 'play', 'pause', 'loop'])
    assert.ok(existsSync(pluginRoot + `qml/icons/${icon}.svg`), `缺少旧版图标资产 ${icon}.svg`);

  // 收藏按钮：收藏态只切换爱心填充字形，不点亮圆底或改变图标颜色
  assert.ok(
    skin.includes('root.player.snapshot.favorite ? "heart-filled" : "heart"'),
    '收藏态必须只切换爱心填充字形',
  );
  assert.ok(!skin.includes('actionButton.active'), '收藏态不得改变按钮背景或图标颜色');
  // 更多外观按钮用宿主内置横向三点图标（dots：24×24 内 y=12 的 x=5/12/19 三点）
  assert.ok(skin.includes('glyph: "dots"'), '更多外观按钮必须用宿主 dots 图标');

  // 封面投影：对照旧插件 .amms-cover-img 双层 box-shadow（12/40 + 2/8），
  // 用宿主 EchoSurfaceShadow（SDF 环带，不画源矩形）；无封面占位不投影
  assert.ok(skin.includes('EchoSurfaceShadow'), '封面投影必须用宿主 EchoSurfaceShadow');
  assert.ok(
    skin.includes('blur: 40') && skin.includes('Qt.vector2d(0, 12)'),
    '主投影层 0 12px 40px',
  );
  assert.ok(skin.includes('blur: 8') && skin.includes('Qt.vector2d(0, 2)'), '贴合投影层 0 2px 8px');
  assert.ok(skin.includes('visible: coverItem.hasArtwork'), '无封面占位时不投影');

  // 宿主能力声明：GPU 扫掠路径须声明 graphics.rhi + graphics.glyphAtlases
  //（0.1.6− 旧宿主无可选 feature 机制，整包 Incompatible ⇒ hostVersion 同步
  // 提至 >=0.1.7）；QML 切片路径仍保留为运行时回退。高潮标记读 SDK
  // player.climax，须声明 playback.climax（自 0.1.12 起提供 ⇒ 下限再提至
  // >=0.1.12）。自检要回读合成结果（AmlGpuRenderer 的 surface.readback）⇒
  // 按 docs/graphics.md 另声明 graphics.readback。0.1.16 把播放状态拆成逐属性
  // 信号，Skin/LyricFlow 连的是 player 的 playingChanged/loadingChanged 与
  // page.active ⇒ 按 docs/plugin-change-notifications.md 声明 playback.properties
  for (const feature of [
    'text.glyphs',
    'graphics.glyphRun.canvas',
    'graphics.rhi',
    'graphics.glyphAtlases',
    'graphics.readback',
    'settings.host',
    'playback.climax',
    'playback.properties',
    'ui.lyricsPage.hostBackground',
  ])
    assert.ok(manifest.requires.features.includes(feature), `manifest missing ${feature}`);
  assert.ok(
    manifest.capabilities.includes('hostSettings'),
    '读取宿主歌词设置需声明 hostSettings capability',
  );
  assert.ok(
    manifest.capabilities.includes('graphics'),
    'GPU 路径需声明 graphics capability（scope 激活前置）',
  );
  assert.equal(
    manifest.requires.hostVersion,
    '>=0.1.16',
    'ui.lyricsPage.hostBackground 自宿主 0.1.16 起提供 ⇒ hostVersion 下限提至 >=0.1.16',
  );

  // GPU 主文本渲染接线（宿主 0.1.7 图形栈）：GlyphRun atlasOnly 借租约 ink
  // 页 + 逐像素带遮罩；QML 切片路径完整保留为回退（失败锁存互斥切换）
  const renderer = await readFile(pluginRoot + 'qml/amll/AmlGpuRenderer.qml', 'utf8');
  const vert = await readFile(pluginRoot + 'shaders/glyph.vert', 'utf8');
  const frag = await readFile(pluginRoot + 'shaders/glyph.frag', 'utf8');
  assert.ok(
    renderer.includes('import "base/gpu-frame.mjs"') && renderer.includes('planFrame'),
    '渲染器须消费 base/gpu-frame.mjs 实例打包器',
  );
  assert.ok(
    renderer.includes('importGlyphAtlas') && renderer.includes('surface.submit'),
    '渲染器须借 GlyphRun 租约 ink 页并提交命令图',
  );
  assert.ok(
    renderer.includes('property string failure'),
    '渲染器须有失败锁存（failure 置位后整体回退 QML 路径）',
  );
  assert.ok(
    renderer.includes('line.gpuLeaseReady') &&
      renderer.includes('leaseImportsPerFrame') &&
      renderer.includes('frameLogged'),
    '渲染器须逐帧回写 gpuLeaseReady 租约握手并打首帧正向日志',
  );
  // 瞬态租约错误不锁存（18:29 教训：准备窗口期的 pose 校验拒绝一两个
  // changed 内自愈）——连续超过阈值才认定持久失败；报错期间保持原生
  assert.ok(
    renderer.includes('leaseErrorStreakLimit') &&
      renderer.includes('pending.streak = pending.streak + 1') &&
      renderer.includes('!entry.lease.errorString'),
    '租约瞬态错误须按连续次数容忍，仅持久错误锁存',
  );
  // canvas 栅格倍数须收至 1（默认 32 超出宿主四目标源容量，准备失败无 ink，
  // 18:36 事故）。墨源在渲染器里集中持有；显示行恒为 static 模式，不设该项
  assert.ok(
    renderer.includes('maximumRasterScale: 1') && !/^\s*maximumRasterScale\s*:/m.test(line),
    'canvas 墨源 maximumRasterScale 须为 1（四目标容量内），显示行保持默认',
  );
  // ready 禁入 poses 绑定（随准备周期翻转 → pose 值来回切换 → metrics 重
  // 通知 → 绑定环；瞬态拒绝由渲染器连续阈值吸收）
  assert.ok(
    !/poses:.*glyphRun\.ready/.test(line) && !/poses:.*line\.measureOnly/.test(line),
    'poses 绑定禁止依赖 run.ready / line.measureOnly（防绑定环、防与宿主标志失序）',
  );
  assert.ok(
    line.includes(
      'poses: !line.culled && !line.gpuDrawn && !run.measurementOnly ? line.__sweepPoses() : []',
    ),
    'poses 绑定须由视口剔除、GPU 接管与宿主测量态标志共同守卫',
  );

  // import 暂态拒绝按帧重试（presentation 授权往返/孵化竞态），持续超过时间
  // 窗才锁存。按时间而非次数：每帧最多借 3 行，次数预算在高刷屏上几帧耗尽
  assert.ok(
    renderer.includes('readonly property int importRetryMs: 1500') &&
      renderer.includes('now - importFailingSince > importRetryMs') &&
      renderer.includes('importFailures') &&
      !renderer.includes('importRetries'),
    '渲染器须对 import 拒绝做有界重试并打印各前置状态（定位失败条件）',
  );
  // 宿主租约自管生命周期：EchoGpuGlyphAtlas 是 surface 子对象且 dispose()
  // 末尾 deleteLater 自删（EchoGpuGlyphAtlas.cpp:130），presentation 重建后
  // 旧包装器已失效——渲染器再调 dispose() 即 TypeError → 皮肤加载失败
  //（实机 18:01:45 事故）。dispose 只许经 disposeEntry 的存活守卫调用，且
  // 必须走延后释放队列（在途帧引用的租约被作废 = 整帧透明/报错）
  assert.deepEqual(
    renderer.match(/\w+\.lease\.dispose\(\)/g),
    ['entry.lease.dispose()'],
    '渲染器只许在 disposeEntry 内对租约调一次 dispose()（宿主自管回收）',
  );
  assert.ok(
    /function disposeEntry[\s\S]*?entry\.lease\.active === true[\s\S]*?entry\.lease\.dispose\(\)/.test(
      renderer,
    ) && !/resource\.dispose\(\)/.test(renderer),
    'dispose 前须判租约仍存活；GPU 资源一律交宿主作用域回收',
  );
  assert.ok(
    renderer.includes('leaseAlive') && renderer.includes('setLeased(entry.line, false)'),
    '租约失效须安全剔除并撤下该行 gpuLeaseReady（防「借而不画」整行消失）',
  );
  // 接管标记只在「本帧确实产出了实例」时置位（实机切歌后上半区空白事故）：
  // 若按租约 ready 提前置位，而该行本帧被视口剔除 / 字形为空 / mip 级缺失，
  // opacity 已归 0 且原生已隐藏 ⇒ 整行空白。planFrame 须回报 drawnLines
  assert.ok(
    renderer.includes('plan.drawnLines.has(frame)') && renderer.includes('drawnLines'),
    '接管标记须按本帧实际产出的行置位（drawnLines），不得只看租约 ready',
  );
  const frameSource = await readFile(pluginRoot + 'qml/amll/base/gpu-frame.mjs', 'utf8');
  assert.ok(
    frameSource.includes('drawnLines') && frameSource.includes('drawnLines.add(line)'),
    'planFrame 须回报实际产出实例的行集合（drawnLines）',
  );
  // 提交被拒是切歌/页面重建代际切换的暂态（宿主报 "Shared GPU resource or
  // lease retired"）：按连续次数容忍并立即交回原生，不得一次就永久回退
  assert.ok(
    renderer.includes('submitStreakLimit') &&
      renderer.includes('submitStreak = submitStreak + 1') &&
      !/fail\("submit rejected"\)/.test(renderer),
    '提交失败须按连续次数容忍（切歌代际切换是暂态），不得一次锁存',
  );
  // 暂停/未激活是暂态：只有 unavailable/error（软件渲染、超限）才锁存失败
  assert.ok(
    renderer.includes('status.state === "unavailable"') &&
      renderer.includes('status.state === "error"') &&
      !/fail\(status\.reason \|\| "surface unavailable"\)/.test(renderer),
    '渲染器不得把 waiting/suspended 暂态锁存为失败（实机 16:12 教训）',
  );
  // surface 帧级错误不得一次锁存（实机 17:57：一帧 "Shared GPU resource or
  // lease retired" 即被永久关闭 GPU 路径）。宿主渲染线程的 state=error 分两种：
  // available 已撤销 = 渲染目标超限（持久，即时锁存）；available 仍为 true =
  // 出错帧（瞬态，下一帧成功即恢复）。且出错帧必发状态报告、成功帧只在
  // 首帧/每 30 帧/代际变化时报告（GpuRhiRenderer.cpp:384-385）——须按报告份数
  // 在时间窗内计数，不能在 renderFrame 里按帧累加滞留的状态串
  assert.ok(
    renderer.includes('status.state === "error" && !status.available') &&
      !/status\.state === "error"\) \{/.test(renderer),
    '仅 available 已撤销的 error 才即时锁存，帧级 error 走计数',
  );
  assert.ok(
    renderer.includes('surfaceErrorReportLimit') &&
      renderer.includes('surfaceErrorWindowMs') &&
      renderer.includes('function onStatusChanged(): void') &&
      renderer.includes('renderer.surfaceErrorReports = renderer.surfaceErrorReports + 1'),
    '帧级 surface 错误须按状态报告份数在时间窗内计数（持续出错才回退）',
  );
  assert.ok(
    renderer.includes('function clearFrame(): bool') &&
      /function onStatusChanged\(\): void \{[\s\S]*?renderer\.retract\(\);[\s\S]*?renderer\.liveNotBefore = now \+ renderer\.settleMs;/.test(
        renderer,
      ),
    '出错报告后须整体交还原生、只提交空帧，并稳一稳再重新接管（宿主已把出错帧清屏，防双画/防滞留）',
  );
  assert.ok(
    renderer.includes('stepMode') && renderer.includes('triangle-strip'),
    '实例步进顶点布局 + triangle-strip 角生成',
  );
  assert.ok(
    view.includes('AmlGpuRenderer') && view.includes('renderFrame()'),
    'AmlLyricView 须装载渲染器并在 ticker 提交后驱动',
  );
  // 宿主把皮肤的任何 QML 警告判为加载失败并下线（AppearanceHost）。
  // gpuEnabled 读宿主 plugin.graphics.capabilities（NOTIFY changed），Loader 若
  // 直接绑定它，就会在该绑定的写回窗口内同步创建渲染器，AmlGpuRenderer.setup()
  // 的 create* 再让宿主发 changed ⇒ Binding loop（实机 17:12:48：切歌歌词到位
  // 一次 6 条，皮肤随即被判失败）。翻转必须推迟到写回窗口之外
  const loaderAt = view.indexOf('id: gpuRenderer');
  assert.ok(loaderAt > 0, 'AmlLyricView 须声明 gpuRenderer Loader');
  const loaderSource = view.slice(loaderAt, view.indexOf('sourceComponent', loaderAt));
  assert.ok(
    !/^\s*active:\s*lyricView\.gpuEnabled\s*$/m.test(view),
    '渲染器 Loader 不得直接绑定 gpuEnabled（绑定环会让宿主判皮肤加载失败）',
  );
  assert.ok(
    loaderSource.includes('function onGpuEnabledChanged(): void'),
    'gpuEnabled 翻转须经 Connections 接住',
  );
  assert.ok(
    /Timer\s*\{[\s\S]*interval: 0[\s\S]*onTriggered: gpuRenderer\.active = lyricView\.gpuEnabled/.test(
      loaderSource,
    ) && loaderSource.includes('gpuSync.restart()'),
    'Loader 激活/停用须由 0 间隔定时器在绑定写回窗口之外同步，同一轮合并',
  );
  assert.ok(
    /Component\.onCompleted: gpuRenderer\.active = lyricView\.gpuEnabled/.test(loaderSource),
    '首次装载仍在组件完成时同步进行',
  );
  assert.ok(
    flow.includes('gpuActive') && flow.includes('plugin: flow.plugin'),
    'LyricFlow 须透传 plugin 上下文与 gpuActive 开关',
  );
  // 开关须真正下放到行（曾断链：AmlLineView.gpuActive 固定 false ⇒ 渲染器
  // 每帧收集 0 行静默空转，QML 路径照画 = 观感无差别的假阴性）
  assert.ok(
    group.includes('gpuActive: flow.gpuActive'),
    '组视图须把 flow.gpuActive 绑到行视图（开关下放）',
  );
  assert.ok(skin.includes('plugin: root.plugin'), 'Skin 须把插件上下文传入 LyricFlow');
  assert.ok(
    group.includes('readonly property alias gpuLine: mainView'),
    '组视图须暴露主文本行给渲染器',
  );
  assert.ok(
    line.includes('readonly property bool gpuDrawn: gpuActive && gpuLeaseReady') &&
      line.includes('opacity: line.gpuDrawn ? 0 : 1') &&
      line.includes('function gpuFrameData'),
    '行视图须有 gpuDrawn 接管条件（开关+租约握手）统一两路守卫与 gpuFrameData',
  );
  // atlasOnly 禁用（实机 18:30 闪烁根因）：setAtlasOnly 每次都走
  // releaseResources，canvas 模式的 releaseResources 清空 metrics/boundaries
  //（GlyphRun.cpp:2466-2474）→ __sweepCapable 翻 false → 渲染器撤候选 →
  // 翻回 static → 重建 → 再批准 = 无限振荡。原生绘制隐藏改用 opacity
  //（不触碰任何准备状态）
  assert.ok(
    !/atlasOnly:\s*line\./.test(line),
    '行视图禁止把 atlasOnly 绑到逐帧波动的状态（会清空 metrics/boundaries 致振荡）',
  );
  // 绑定环防护（实机 209 次 Binding loop 的根因）：__sweepCapable 源自
  // runMetrics（GlyphRun 下游），经绑定进入 atlasOnly/haloSampling/
  // runDefinition/poses 会构成 mode↔layout 振荡环——租约握手必须由渲染器
  // 命令式回写（gpuLeaseReady），绑定图里不许出现 metrics 回边
  assert.ok(
    /readonly property bool gpuDrawn: gpuActive && (?!.*__sweepCapable)/.test(line) &&
      !line.includes('gpuDrawn: gpuActive && __sweepCapable'),
    'gpuDrawn 绑定禁止依赖 __sweepCapable（runMetrics 回边成环）',
  );
  // 模式不再在行上切换（实机：切歌后先正常出字、随后只剩底部一行）。早先
  // 让显示行自身在 static ↔ canvas 间翻转：一帧出错交还原生时 pose 被
  // canvas 模式拒收、metrics 已被 releaseResources 清空，原生再也画不出来。
  // 显示行现在恒为 static（模式类属性零出现），GPU 的墨由渲染器集中持有的
  // 不出画墨源提供，行侧只剩 opacity/poses 门控
  assert.ok(
    !line.includes('gpuMode') &&
      !line.includes('gpuCandidate') &&
      !/^\s*(haloSampling|atlasOnly)\s*:/m.test(line),
    '显示行不得再切换塑形/栅格模式（gpuMode/gpuCandidate 须移除，不得设 haloSampling/atlasOnly）',
  );
  const displayRunAt = line.lastIndexOf('GlyphRun {');
  assert.ok(displayRunAt > 0, 'AmlLineView 须声明显示用 GlyphRun');
  const displayRun = line.slice(displayRunAt);
  assert.ok(
    /^\s*measurementOnly: line\.measureOnly\s*$/m.test(displayRun),
    '显示用 GlyphRun 的 measurementOnly 只随 line.measureOnly（不得叠 GPU 模式条件）',
  );
  // 交还原生的那一帧 pose 必须立即合法：行侧只有 opacity 与 poses 两处门控，
  // 且都不触碰准备状态
  assert.ok(
    (displayRun.match(/^\s*opacity: line\.gpuDrawn \? 0 : 1\s*$/gm) || []).length === 1,
    '显示用 GlyphRun 只以 opacity 让位给 GPU（不触碰准备状态）',
  );
  // 借墨配额：同时在等墨就绪的行数 + 每帧新增租约数都有上限，等待中的行
  // 保持原生全质量顶住
  assert.ok(
    renderer.includes('candidateBudget') &&
      renderer.includes('awaiting') &&
      renderer.includes('leaseImportsPerFrame'),
    '渲染器须按等待配额/每帧借入上限限流（防 canvas 准备队列挤爆）',
  );
  // 原生 pose 恒带辉光：显示行预算恒为 40/8，不再随 GPU 模式归零
  assert.ok(
    line.includes('const halos = emp && emp.haloOpacity > 0.01'),
    '原生 pose 的辉光不得再受 GPU 模式门控（显示行预算恒定）',
  );
  // 墨源由渲染器集中持有（不挂在行视图下——行被视口剔除即隐藏，宿主对
  // 隐藏的 GlyphRun 同步作废其墨，渲染线程可能正在画引用它的帧）
  assert.ok(
    !line.includes('alias glyphRun') &&
      !/line\.glyphRun\b/.test(renderer) &&
      renderer.includes('id: inkSources') &&
      renderer.includes('atlasOnly: true'),
    'GPU 墨源须由渲染器集中持有（行视图不再暴露 GlyphRun）',
  );
  assert.ok(
    line.includes('const emp = line.__glyphEmphasis(span, i)'),
    '强调数学须为切片/GPU 两路共用的唯一实现（__glyphEmphasis）',
  );
  assert.ok(
    vert.includes('std140') && vert.includes('gl_VertexIndex'),
    '顶点着色器须用 frame uniform（std140）与角生成',
  );
  assert.ok(
    frag.includes('srgbToLinear') && frag.includes('vec4(pm, outA)'),
    '片元着色器须线性化输出预乘 alpha（spectrum 同口径）',
  );
  // 扫掠方向门：GPU 着色器与原生切片必须把两端贴在带的同一侧。实机事故
  // 2026-12-20 红/蓝对照：着色器原写 (textX − (center − fade/2))/fade，把带右
  // 判成满亮 ⇒ 同一行同一帧原生画 dimColor、GPU 画 brightColor（整行反色），
  // 表现为「切歌首帧整行已播色，GPU 接管后变了个样」
  const maskExpr = /float m = clamp\(([^;]*)\)/.exec(frag);
  assert.ok(maskExpr, '片元着色器须逐像素求带遮罩 m');
  assert.ok(
    maskExpr[1].indexOf('vMask.y') >= 0 &&
      maskExpr[1].indexOf('vMask.y') < maskExpr[1].indexOf('vMask.x'),
    `遮罩 m 必须由「带心 − 像素 x」求出（带左=扫掠已过=满亮），实际：${maskExpr[1]}`,
  );
  assert.ok(
    frag.includes('mix(vDim.rgb, vPlayed.rgb, m)') &&
      frag.includes('mix(vDim.a, vPlayed.a, m)') &&
      renderer.includes('frame.dim = [line.dimColor') &&
      renderer.includes('frame.played = [line.brightColor'),
    'm=1 侧须取 vPlayed=brightColor（已唱侧），与原生 o=1 全亮分支同向；槽位喂反即两头错',
  );
  assert.ok(
    line.includes('const oL = 0.5 + (center - x) / fade'),
    '原生侧亮度公式须保持 0.5 + (带心 − 簇左缘)/软边（着色器方向的对照基准）',
  );

  // 辉光剖面门（实机 2026-12-20「句尾关键字比字形大出一圈高亮描边」）：单一半
  // 径的等权环采 = 8 份不衰减的偏移副本，笔画外缘留下硬边描边。要多半径加权
  // （向外衰减，对齐 CSS text-shadow 的高斯剖面）且随带遮罩渐入（未唱侧不画亮
  // 环）；权重和为 1 保证峰值亮度与改动前一致。
  const glowBlock = /float glow = 0\.0;([\s\S]*?)float outA/.exec(frag);
  assert.ok(glowBlock, '片元着色器须有独立的辉光段');
  const glowRadii = [...glowBlock[1].matchAll(/dir \* ([\d.]+)/g)].map((mm) => Number(mm[1]));
  const glowWeights = [...glowBlock[1].matchAll(/g \+= ([\d.]+) \* coverage/g)].map((mm) =>
    Number(mm[1]),
  );
  assert.ok(
    glowRadii.length >= 2 && new Set(glowRadii).size === glowRadii.length,
    `辉光须按多个半径取样（向外衰减），不能是单半径等权：${glowRadii}`,
  );
  assert.ok(
    glowWeights.length === glowRadii.length &&
      Math.abs(glowWeights.reduce((a, b) => a + b, 0) - 1) < 1e-9,
    `环采权重须与半径一一对应且和为 1（峰值亮度不变）：${glowWeights}`,
  );
  assert.match(
    glowBlock[1],
    /glow = [\s\S]*\* m;/,
    '辉光须随带遮罩 m 渐入：扫掠未到的字不画亮环（切片路径的 halo 随切片颜色走）',
  );
  // 半径档位门：意图半径 = ceil(em×blurBase×0.15)，40px 字号可到 5px，最外环
  // 落在字形轮廓之外，读作「比字大出一圈」的描边。切片路径 2026-11-15 已钳到
  // ≤2，GPU 路径必须同档，否则两条路径的句尾强调字观感分叉。
  const sliceRadius = /"radius": Math\.min\((\d+), emp\.haloRadius\)/.exec(line);
  const gpuRadius = /"haloRadius": emp \? Math\.min\((\d+), emp\.haloRadius\)/.exec(line);
  assert.ok(sliceRadius && gpuRadius, '两条路径的 halo 半径都须显式钳档');
  assert.strictEqual(
    gpuRadius[1],
    sliceRadius[1],
    `GPU 环采半径档位须与切片路径一致（切片 ${sliceRadius[1]}，GPU ${gpuRadius[1]}）`,
  );

  // ---- 切歌入场（实机：切歌后 4−16 秒才出字，且先只在底部露出两行、上方
  // 大片空白）----
  // 1) 组创建即不可见：创建期可见会让每行 GlyphRun 在构造时做完整字形烘焙，
  // 几百行同时烘焙是主线程卡死的直接原因。visible 只由 commitFrame 命令式
  // 写入，初值必须是 false 字面量且写在行视图之前
  assert.ok(
    /^\s*visible: false\s*$/m.test(group) &&
      group.indexOf('visible: false') < group.indexOf('AmlLineView {'),
    'AmlGroupView 须创建即不可见（visible: false 字面量，声明在行视图之前）',
  );
  // 2) 从未入屏的行只塑形不烘焙：measureOnly 初值 true——本组件内的 GlyphRun
  // 先于调用方绑定建成并送入 runs，初值 false 的那一次就是非测量态的全量
  // 构建；宿主 measurementOnly 绑定须声明在 runs 之前
  assert.ok(
    line.includes('property bool measureOnly: true'),
    'AmlLineView.measureOnly 初值须为 true',
  );
  assert.ok(
    line.indexOf('measurementOnly: line.measureOnly') < line.indexOf('runs: line.runDefinition'),
    'GlyphRun.measurementOnly 须先于 runs 声明（首次送入 runs 即按测量态塑形）',
  );
  // 塑形态只到首次入屏为止，之后保持完整构建态：宿主只栅格化可见的 GlyphRun
  //（GlyphRun.cpp:995），视口外的行无从提前烘焙。入屏后的剔除是纯数据标记
  // （culledNow），可见性只单向打开——逐帧来回翻 visible 会让宿主同步
  // releaseResources 并在再显示时全量重栅格化（GlyphRun.cpp:2509），滚一轮
  // 视口就是一场重烘焙风暴（2026-12-20 真机快滚实测 commit 峰值 232ms）
  assert.ok(
    group.includes('property bool revealed: false') &&
      group.includes('measureOnly: !group.revealed') &&
      !group.includes('prebaked'),
    'AmlGroupView.revealed 须为首次入屏后的粘滞标记，驱动行的 measureOnly',
  );
  assert.ok(
    group.includes('culled: group.culledNow') &&
      renderer.includes('if (!line || line.culled || !line.gpuActive)'),
    '渲染器须按 culled（纯数据剔除标记）跳过视口外的行',
  );
  // 剔除标记本身：由 inView 取反，且行视图侧不得再绑一次 visible（多一对
  // 释放/重建）
  assert.ok(
    group.includes('property bool culledNow: true') && group.includes('group.culledNow = !inView;'),
    'AmlGroupView 须以 culledNow 承载视口剔除（初值 true = 未入屏即剔除）',
  );
  // 顺序：先算 inView → 单向打开可见性 → 再解除塑形态。反过来的话解除时行还
  // 不可见，宿主仍不栅格化，白做一次全量构建
  const order = [
    'const inView = (group.opacityTarget > 0.005',
    'if (inView && !group.visible)',
    'group.visible = true;',
    'if (inView && !group.revealed',
    'group.revealed = true;',
  ];
  const at = order.map((s) => group.indexOf(s));
  assert.ok(
    at.every((i) => i >= 0) && at.every((i, k) => k === 0 || i > at[k - 1]),
    'commitFrame 须按「算 inView → 单向显示 → 解除塑形态」的顺序落盘',
  );
  // 可见性只进不退：任何形式的 group.visible = <非 true> 都会把剔除变成
  // 宿主的释放/重建（本条就是那次重烘焙风暴的回归门）
  const visibleWrites = [...group.matchAll(/group\.visible\s*=\s*([^;\n]+)/g)].map((m) =>
    m[1].trim(),
  );
  assert.ok(
    visibleWrites.length === 1 && visibleWrites[0] === 'true',
    `AmlGroupView 的可见性只能单向打开（实际写入 ${JSON.stringify(visibleWrites)}）`,
  );
  // 可见性不再承担「不响应点击 / 退出无障碍树」，两者须显式跟着剔除标记走
  assert.ok(
    group.includes('enabled: flow.scrollable && group.opacityTarget > 0 && !group.culledNow') &&
      group.includes('Accessible.ignored: group.culledNow'),
    '剔除的组须同时退出点击命中与无障碍树（不再靠 visible=false 天然退出）',
  );
  // 原生字形烘焙只为「当帧真的需要墨」的行付钱：正在唱的行必烘，GPU 在画的不烘，
  // GPU 交还的行立刻补烘（否则整行空白），GPU 永不覆盖的（无逐词时序）与 GPU
  // 不在场的一样直接按每帧预算补齐，不去等一个永远不会结束的宽限期
  assert.ok(
    group.includes('if (g.mainLine.isEnabled)') &&
      group.includes('if (!view.gpuLive || !mainView.hasWordTiming)') &&
      group.includes('if (mainView.gpuDrawn)') &&
      group.includes('if (group.wasGpuDrawn)') &&
      group.includes('view.bakeGraceMs'),
    'needsNativeInk 须含四条放行判据（唱行必烘 / GPU 在画不烘 / 交还立刻补 / 宽限后按预算补）' +
      '，且 GPU 永不接管的行须与无 GPU 同路',
  );
  assert.ok(
    view.includes('readonly property bool gpuLive') &&
      view.includes('lyricView.bakeBudget = lyricView.bakePerFrame'),
    '视图须暴露 gpuLive 并每帧重置烘焙预算',
  );
  // 预算必须「只减不增、扣完即拒」，且 needsNativeInk 只在三个出口调用它：
  // 同一帧被调用两次（移进绑定 / 加了一个 onRunLayoutChanged 触发点）就会
  // 白扣一格，或把 bakeWaitSince 重置成当帧使宽限永不到期 → 该行走原生却
  // 拿不到名额，整行空白直到 GPU 接管
  assert.ok(
    /function takeBakeSlot\(\): bool \{[^}]*if \(bakeBudget <= 0\)\s*return false;[^}]*bakeBudget--;\s*return true;/.test(
      view,
    ),
    'takeBakeSlot 须先判 budget<=0 再自减（否则每帧多烘任意行，首帧 reveal 实测翻倍）',
  );
  const bakeCalls = (group.match(/view\.takeBakeSlot\(\)/g) ?? []).length;
  assert.equal(
    bakeCalls,
    3,
    `needsNativeInk 只应在无 GPU、滚动补墨与宽限后补墨三处取名额（实际 ${bakeCalls}）`,
  );
  // 剔除是纯数据标记，行视图不得再绑一次 visible：组的可见性现在只单向打开
  // （不再随剔除回落），绑上去既不表达剔除，又会经 Qt 递归传到每行 GlyphRun 的
  // itemChange（隐藏即 releaseResources，canvas 模式连 metrics/fragments 一并
  // 清掉，GlyphRun.cpp:2467）白白多出一对释放/重建
  assert.ok(
    line.includes('property bool culled: false') &&
      !/^\s*visible:\s*group\.visible\s*$/m.test(group),
    '视口剔除不得经由行视图的 visible 表达',
  );
  // 静态列行不滚动：显式出字，不走惰性栅格化
  assert.ok(
    /id: mainView\s+\/\/[^\n]*\n\s+measureOnly: false/.test(view),
    '静态列行视图须显式 measureOnly: false',
  );
  // 3) 入场直接落位：行不从视口下方两倍高度飞入。测量未齐备时扣住整页不提交
  // 视觉（commitFrame 提前返回），齐备或超时后一次性落位
  assert.ok(
    view.includes('core.settleEntrance()') &&
      /if \(!c\.settleEntrance\(Date\.now\(\) >= entranceDeadline\)\)\s+return;/.test(view) &&
      view.indexOf('if (entrancePending)') < view.indexOf('g.commitFrame()'),
    '重建后须先落位再提交视觉：未齐备时 commitFrame 不得写出任何组状态',
  );
  // 4) 模型信号合并重建：宿主一次歌词激活连发 2−3 次模型重置，逐个同步重建
  // 会让整页行视图反复销毁重建
  assert.ok(
    flow.includes('function scheduleRebuild(): void') &&
      /id: rebuildTimer\s+interval: 0/.test(flow),
    '模型信号须经 0 间隔定时器合并为一次重建',
  );
  assert.equal(
    (flow.match(/flow\.scheduleRebuild\(\)/g) || []).length,
    7,
    '四个模型信号 + 偏移/同步形态变化 + 拖窗落定补做，共七处须走合并重建',
  );
  assert.ok(
    !/function on(ModelReset|DataChanged|RowsInserted|RowsRemoved)\(\): void \{\s+flow\.rebuild\(\)/.test(
      flow,
    ),
    '模型信号处理器不得同步重建',
  );
  assert.ok(
    /onTriggered: if \(flow\.live\)\s+flow\.rebuild\(\)/.test(flow),
    '合并重建须在页面活跃时进行（不活跃时销毁整页行视图会让淡出中的歌词骤然消失）',
  );
  // 静态列读行快照，不直接绑宿主模型：首次模型重置时 lyricsInfo.scrollable
  // 还是上一首的值，直接绑模型会把已同步歌词的全部行当静态行建一遍再销毁
  assert.ok(
    flow.includes('property var staticLines: []') &&
      flow.includes('staticLines = scrollable ? [] : collectStaticLines();') &&
      flow.includes('function collectStaticLines(): var'),
    'LyricFlow 须在重建时按 scrollable 生成静态列快照',
  );
  assert.ok(
    view.includes('model: flow.staticLines.length') && !view.includes('flow.page.player.lyrics'),
    '静态列不得直接绑宿主歌词模型',
  );
});

// 接管纪律（实机：切歌后先正常出字、随后只剩底部一行，上方空白）。宿主
// 渲染线程有两条硬约束：任一租约绑定新墨的那一帧整张 surface 清透明；在途
// 帧引用的租约被作废即整帧透明/报错。所以租约变动只能发生在「全部行走
// 原生、surface 已清空」的让位期，稳态零租约变动
test('GPU take-over discipline: lease changes only while native draws', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const renderer = await readFile(pluginRoot + 'qml/amll/AmlGpuRenderer.qml', 'utf8');
  const view = await readFile(pluginRoot + 'qml/amll/AmlLyricView.qml', 'utf8');
  const flow = await readFile(pluginRoot + 'qml/LyricFlow.qml', 'utf8');

  // 三态状态机
  assert.ok(
    renderer.includes('readonly property int phaseIdle: 0') &&
      renderer.includes('readonly property int phasePreparing: 1') &&
      renderer.includes('readonly property int phaseLive: 2'),
    '渲染器须有 idle/preparing/live 三态',
  );
  // 稳态（live）只提交，不借不放：借入/释放只在让位期的 stepBatch 内
  const maintainAt = renderer.indexOf('function maintain(): void');
  const stepAt = renderer.indexOf('function stepBatch(): void');
  assert.ok(maintainAt > 0 && stepAt > maintainAt, '渲染器须有 maintain → stepBatch 结构');
  const maintainBody = renderer.slice(maintainAt, stepAt);
  assert.ok(
    /if \(phase === phaseLive\) \{[\s\S]*?if \(!missing\)\s+return;[\s\S]*?beginBatch\(\);/.test(
      maintainBody,
    ) &&
      !maintainBody.includes('importLine(') &&
      !maintainBody.includes('scheduleRelease('),
    'live 期无缺口时须直接返回：稳态不得借入/释放租约',
  );
  // 快滚与自动回位不做「仅因窗口滑出」的让位重借：一次滑动会连续滑过租约窗口，
  // 逐次交还全部租约再逐帧重借（借入当帧宿主整张 surface 清透明）就是那记卡顿。
  // 门只能推迟「新开批次」，且必须放过墨过期/未就绪这类正确性让位
  const churnAt = maintainBody.indexOf('if (slidOnly && churn())');
  assert.ok(
    churnAt > maintainBody.indexOf('if (phase === phaseLive) {') &&
      churnAt < maintainBody.indexOf('} else if (phase === phaseIdle) {') &&
      maintainBody.indexOf('beginBatch();', churnAt) <
        maintainBody.indexOf('} else if (phase === phaseIdle) {'),
    'churn 门须只在 live 期推迟 beginBatch，不得拦住在途批次或 idle 首次接管',
  );
  assert.ok(
    /else if \(!entry\.ready \|\| entryStale\(entry, line\)\) \{\s+missing = true;\s+slidOnly = false;/.test(
      maintainBody,
    ),
    '墨过期/未就绪须把 slidOnly 置假：正确性让位不受滚动抑制窗影响',
  );
  assert.ok(
    renderer.includes('readonly property int churnQuietFrames: 120') &&
      renderer.includes('++churnTick;') &&
      renderer.includes('eng && eng.isInteracting') &&
      !renderer.includes('churnQuietMs'),
    'churn 须按帧计数（60/180Hz 都等到画面真停）并叠着手势未落定',
  );
  // live 期收到任何未就绪报告 = 宿主已把 surface 清透明：同一次同步内整体
  // 交还原生并清屏，否则那一帧 GPU 行整行空白
  assert.ok(
    /if \(phase === phaseLive && !entry\.ready\) \{\s+retract\(\);\s+if \(setupDone\)\s+clearSafely\(\);/.test(
      renderer,
    ),
    'live 期租约失就绪须立即整体让位并清屏',
  );
  // 租约 dispose 必须延后到让位清屏之后的若干 tick，且经由存活守卫
  const scheduleAt = renderer.indexOf('function scheduleRelease(index: int): void');
  const scheduleBody = renderer.slice(
    scheduleAt,
    renderer.indexOf('function disposeEntry', scheduleAt),
  );
  assert.ok(
    scheduleAt > 0 &&
      scheduleBody.includes('releases.push({') &&
      !scheduleBody.includes('.dispose()') &&
      renderer.includes('readonly property int releaseDelayTicks: 2'),
    '撤下租约须进延后释放队列（清屏帧同步之后才 dispose），不得就地 dispose',
  );

  // 墨源集中持有：不出画、不在组视图的可见性链上，也不随 groupCount 立即
  // 销毁（墨源销毁时宿主同步 dispose 其租约，会砸到在途帧）
  assert.ok(
    renderer.includes('id: inkSources') &&
      renderer.includes('model: renderer.inkCount') &&
      renderer.includes('atlasOnly: true') &&
      renderer.includes('haloSampling: "canvas"') &&
      !renderer.includes('renderer.view.groupCount : 0'),
    'GPU 墨源须由渲染器集中持有，数量滞后于 groupCount',
  );
  assert.ok(
    view.indexOf('gpuRenderer.item.holdForRebuild()') > 0 &&
      view.indexOf('gpuRenderer.item.holdForRebuild()') < view.indexOf('groupCount = 0'),
    '歌词重建须在清零 groupCount 之前通知渲染器交还并清屏',
  );
  assert.ok(
    /function holdForRebuild\(\): void \{[\s\S]*?releases\.push\(\{[\s\S]*?leases\.clear\(\);/.test(
      renderer,
    ),
    '重建时旧租约须经延后释放队列落下（不得随墨源同步销毁）',
  );

  // 宿主墨池 8 页 × 1024²、租约存续期间墨被钉住：按容量整曲全借或滑动窗口
  assert.ok(
    renderer.includes('GpuLeases.planWindow') &&
      renderer.includes('GpuLeases.importOrder') &&
      renderer.includes('GpuLeases.inkEstimate'),
    '渲染器须按墨池容量规划租约窗口与借入顺序',
  );
  // 墨迟迟不就绪的兜底（宿主对不可见墨源不绑定墨也不发信号）
  assert.ok(
    renderer.includes('readonly property int stallMs: 400') &&
      renderer.includes('readonly property int holdTimeoutMs: 2500') &&
      renderer.includes('readonly property int brokenLimit: 3'),
    '渲染器须有未就绪看门狗与整批超时，失败行达上限后不再借',
  );
  // idle 起步（重建后首批）没有可交还的行，retract 到 idle 即返回：批次
  // 必须显式进入 preparing，否则下一帧按 idle 重开批次、让位期起点被清零，
  // 看门狗与整批超时永不触发（行为测试见 apple-music-style-gpu-state）
  assert.ok(
    /function beginBatch\(\): void \{[\s\S]*?phase = phasePreparing;/.test(renderer),
    '开批须显式进入 preparing',
  );
  // surface 上没有墨时不重复提交空帧：全部行滚出视口后只清一次
  assert.ok(
    /if \(frameHasInk \|\| frameDirty\)\s+clearSafely\(\);/.test(renderer),
    '清屏须以 surface 上确有旧墨为前提',
  );
  // GPU 路径须应用组缩放（非活动行 97%），否则两路交接时行宽会跳
  assert.ok(
    renderer.includes('frame.scale = sx') && renderer.includes('line.mapToItem(renderer, 1, 0)'),
    '渲染器须把组的缩放量打包进实例',
  );

  // QML 正确性：不得覆盖基类 Item.resources；Item.window 不是 Q_PROPERTY
  //（QML 里读 item.window 恒 undefined），须经 Window 附加属性读
  assert.ok(
    renderer.includes('property var gpuResources: []') &&
      !/^\s*property var resources:/m.test(renderer) &&
      !/\b(surface|source)\.window\b/.test(renderer),
    '渲染器不得覆盖 Item.resources，窗口须经 Window 附加属性读取',
  );

  // 空占位稳定宽限（实机：切歌后闪一次「暂无歌词」再出字）。宿主切歌先
  // 清空歌词模型、新歌词约 0.6s 后才到且期间 state 经过 "empty"
  assert.ok(
    flow.includes('readonly property int emptyGraceMs: 1200') &&
      flow.includes('property bool emptyStable: false') &&
      /id: emptyTimer\s+interval: flow\.emptyGraceMs/.test(flow),
    '空占位须有稳定宽限定时器',
  );
  assert.ok(
    flow.includes(
      'visible: flow.rawRowCount === 0 && (flow.emptyStable || (flow.info && flow.info.state === "error"))',
    ),
    '「暂无歌词」须等稳定宽限；加载失败是明确终态可立即显示',
  );
  assert.ok(
    /onRawRowCountChanged: \{[\s\S]*?emptyStable = false;/.test(flow),
    '行数恢复须撤销稳定空标记（下次清空重新计时）',
  );
});

// 多 pass 的清屏/叠加 + 接管自检（实机：切歌接管后只剩最下面一行、上方空白，
// 而接管/提交/状态全部正常）。可见的每行各占一页图集、各成一个 pass；宿主对
// 清屏的 surface pass 一律先清空工作纹理再画（GpuRhiTargets.cpp
// buildRenderTarget：非 load 的 surface pass 直接返回默认清屏的 output），
// 全部清屏时后一行抹掉前一行。帧清单只证明「提交了什么」，证明不了「画出
// 了什么」——所以接管后还要回读输出纹理核对（行为测试见
// apple-music-style-gpu-state：把 loadOp 改回全清屏，帧结构检查全绿，自检抓到）
test('GPU 帧的清屏/叠加与接管自检', async () => {
  const pluginRoot = fileURLToPath(new URL('../plugins/apple-music-style/', import.meta.url));
  const renderer = await readFile(pluginRoot + 'qml/amll/AmlGpuRenderer.qml', 'utf8');
  const view = await readFile(pluginRoot + 'qml/amll/AmlLyricView.qml', 'utf8');
  const frame = await readFile(pluginRoot + 'qml/amll/base/gpu-frame.mjs', 'utf8');

  // 每帧只有第一个 pass 清屏，其余 load 叠加；显式清屏帧照旧
  assert.ok(
    renderer.includes('"loadOp": passes.length === 0 ? "clear" : "load"'),
    '提交帧须只让第一个 pass 清屏，其余 pass load 叠加',
  );
  const clearAt = renderer.indexOf('function clearFrame(): bool');
  const loadOps = renderer.match(/"loadOp": [^\n]+/g);
  assert.deepEqual(
    loadOps,
    ['"loadOp": passes.length === 0 ? "clear" : "load",', '"loadOp": "clear",'],
    '渲染器只应有两处 loadOp：提交帧（首 pass 清屏）与清屏帧；不得再有逐 pass 清屏',
  );
  assert.ok(
    clearAt > 0 && renderer.indexOf('"loadOp": "clear",') > clearAt,
    '显式清屏帧须整帧清屏',
  );

  // planFrame 回报被画出行的墨带：渲染器据此核对回读的输出纹理
  assert.ok(
    frame.includes('bands: Array.from(bandOf.values())') &&
      frame.includes('line: line.line || line') &&
      frame.includes('export function measureInk(') &&
      frame.includes('export function judgeInk(') &&
      frame.includes('export function inkProfile(') &&
      frame.includes('export const INK_THRESHOLD =') &&
      frame.includes('export const INK_WEIGHT_MIN =') &&
      frame.includes('export const INK_SAMPLES_MIN ='),
    'planFrame 须回报各行墨带，gpu-frame 须提供着墨采样/裁决/行剖面',
  );

  // 自检在提交成功后排队；它自己的异常不得外泄（QML 警告即皮肤下线）
  assert.ok(
    /try \{\s+queueSelfCheck\(\);\s+\} catch \(error\) \{/.test(renderer) &&
      renderer.includes('bandsStable < checkStableFrames') &&
      renderer.includes('surface.readback(null, region)'),
    '接管后须在墨带静止若干帧后回读输出纹理自检，且自检异常不得波及渲染',
  );
  assert.ok(
    renderer.includes('readonly property int checkStableFrames: 6') &&
      renderer.includes('readonly property int checkAttemptLimit: 3') &&
      renderer.includes('readonly property int checkLimit: 6') &&
      renderer.includes('readonly property int checkFailLimit: 3'),
    '自检次数须有界（单实例尝试/视图级总数/锁存所需的连续失败数）',
  );
  // 次数记在视图上：渲染器随切歌重建，上限与连续失败须跨实例计
  assert.ok(
    view.includes('property int gpuSelfChecks: 0') &&
      view.includes('property int gpuSelfCheckFailures: 0') &&
      renderer.includes('view.gpuSelfChecks = (view.gpuSelfChecks || 0) + 1') &&
      renderer.includes('(view.gpuSelfChecks || 0) < checkLimit'),
    '自检次数须记在 AmlLyricView 上跨渲染器实例累计',
  );

  // 只有「回读成功 + 数据可信 + 画面没动」才下结论；其余一律记 unavailable，
  // 不计失败、不动 GPU 路径
  assert.ok(
    renderer.includes('op.state !== 2') &&
      renderer.includes('result.format !== "rgba8"') &&
      renderer.includes('result.data instanceof ArrayBuffer') &&
      renderer.includes('!bandsHold(bands, request.bands, checkSlopPx)') &&
      renderer.includes('image.bytes.length < image.width * image.height * 4'),
    '回读失败/格式不符/类型不符/数据不完整/画面已动时不得下结论',
  );
  const unavailableAt = renderer.indexOf('function selfCheckUnavailable(reason: string): void');
  const unavailableBody = renderer.slice(
    unavailableAt,
    renderer.indexOf('function lineIndex', unavailableAt),
  );
  assert.ok(
    unavailableAt > 0 &&
      !unavailableBody.includes('distrust(') &&
      !unavailableBody.includes('gpuSelfCheckFailures') &&
      !unavailableBody.includes('retract('),
    '没有结论的自检不得计入失败、不得让位',
  );
  assert.ok(
    renderer.includes('verdict.blank.length === 0') &&
      renderer.includes('view.gpuSelfCheckFailures = 0'),
    '自检通过须清零视图级连续失败计数',
  );

  // 未通过：整体交还原生并清屏，租约延后释放，本实例不再接管；视图级连续
  // 失败达上限才锁存——单次不得 fail（误伤一次不能丢掉整条 GPU 路径）
  assert.ok(
    /function distrust\([\s\S]*?mistrusted = true;\s+retract\(\);\s+if \(setupDone && surface\.status\.available\)\s+clearSafely\(\);/.test(
      renderer,
    ),
    '自检未通过须立即整体交还原生并清屏',
  );
  assert.ok(
    /if \(mistrusted\) \{\s+(?:\/\/[^\n]*\n\s+)?retireLeases\(\);\s+return;\s+\}/.test(renderer) &&
      /function retireLeases\(\): void \{[\s\S]*?scheduleRelease\(index\);[\s\S]*?phase = phaseIdle;/.test(
        renderer,
      ),
    '自检未通过的实例须停止接管（maintain 直接返回），租约走延后释放',
  );
  assert.ok(
    renderer.includes('if (view.gpuSelfCheckFailures >= checkFailLimit)') &&
      renderer.includes('fail("self-check mismatch x" + checkFailLimit)'),
    '自检未通过须按视图级连续次数锁存，单次不得锁存',
  );
  assert.ok(
    renderer.includes('if (checkOp || checkDone || mistrusted || failure.length > 0 || tornDown)'),
    '已 distrust/已有结论/已失败的实例不得再排自检',
  );

  // 销毁后回调仍可能到达：只看请求自己的 done 标记，不得再碰渲染器
  assert.ok(
    /function dispose\(\): void \{[\s\S]*?if \(checkOp\)\s+checkOp\.done = true;\s+checkOp = null;/.test(
      renderer,
    ) &&
      renderer.includes('if (request.done)') &&
      renderer.includes('self.finishSelfCheck(request)'),
    '销毁时须作废在途回读，完成回调须先看请求是否已作废',
  );
});
