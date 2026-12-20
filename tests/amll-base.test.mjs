import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FocusController,
  InterludeDots,
  LayoutCalculator,
  LayoutReason,
  LayoutReasonStrategyMap,
  LyricLineCore,
  LyricPlayerCore,
  MAX_FRAME_DELTA,
  ScrollInteractionEngine,
  SeekDetector,
  Spring,
  TimelineController,
  getPosYSpringPolicy,
} from '../plugins/apple-music-style/qml/amll/base/index.mjs';

function approx(actual, expected, epsilon = 1e-3, message) {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    message ?? `expected ${actual} ≈ ${expected} (±${epsilon})`,
  );
}

/** 连续推进弹簧直至静止，返回最终位置 */
function settle(spring, stepMs = 16, maxSteps = 600) {
  for (let i = 0; i < maxSteps; i++) {
    spring.update(stepMs);
    if (spring.arrived()) break;
  }
  return spring.getCurrentPosition();
}

/** 驱动播放器弹簧若干帧，模拟真实渲染循环 */
function pump(player, frames = 120) {
  for (let i = 0; i < frames; i++) player.update(16);
}

test('getPosYSpringPolicy mirrors AMLL interval policy', () => {
  assert.deepEqual(getPosYSpringPolicy(true, false), {
    stiffness: 90,
    damping: 15,
  });
  assert.deepEqual(getPosYSpringPolicy(false, true), {
    stiffness: 90,
    damping: 15,
  });
  assert.deepEqual(getPosYSpringPolicy(false, false, undefined, true), {
    stiffness: 140,
    damping: 22,
  });
  assert.deepEqual(getPosYSpringPolicy(false, false, undefined, false), {
    stiffness: 90,
    damping: 15,
  });
  // 短间隔（钳制到 100ms）→ 最快档 stiffness 220
  const fast = getPosYSpringPolicy(false, false, 50);
  assert.equal(fast.stiffness, 220);
  approx(fast.damping, 2.2 * Math.sqrt(220));
  // 长间隔（钳制到 800ms）→ 最慢档 stiffness 170
  const slow = getPosYSpringPolicy(false, false, 1200);
  assert.equal(slow.stiffness, 170);
  approx(slow.damping, 2.2 * Math.sqrt(170));
  // 中点间隔 → ratio^0.2 插值
  const mid = getPosYSpringPolicy(false, false, 450);
  const ratio = (1 - (450 - 100) / 700) ** 0.2;
  approx(mid.stiffness, 170 + ratio * 50);
});

test('Spring settles analytically and honours queued targets/params', () => {
  const spring = new Spring(5);
  assert.equal(spring.getCurrentPosition(), 5);
  assert.equal(spring.arrived(), true);

  spring.setTargetPosition(10);
  assert.equal(spring.arrived(), false);
  const settled = settle(spring);
  approx(settled, 10, 0.05);

  // 软弹簧（过阻尼）不应过冲
  const soft = new Spring(0);
  soft.updateParams({ soft: true, stiffness: 100, damping: 10, mass: 1 });
  soft.setTargetPosition(100);
  let maxSeen = 0;
  for (let i = 0; i < 600; i++) {
    soft.update(16);
    maxSeen = Math.max(maxSeen, soft.getCurrentPosition());
    if (soft.arrived()) break;
  }
  assert.ok(maxSeen <= 100 + 1e-6, `soft spring overshoot: ${maxSeen}`);
  approx(soft.getCurrentPosition(), 100, 0.05);

  // 带延迟的目标：延迟到期前不动，到期后开始逼近
  const queued = new Spring(0);
  queued.setTargetPosition(20, 100);
  queued.update(50);
  approx(queued.getCurrentPosition(), 0, 0.05, '延迟未到期位置应保持');
  assert.equal(queued.arrived(), false, '存在排队目标时不得视为 arrived');
  queued.update(60);
  assert.equal(queued.arrived(), false, '目标生效后应处于运动中');
  queued.update(3000);
  approx(queued.getCurrentPosition(), 20, 0.05);
});

test('TimelineController keeps finished lines highlighted until replaced', () => {
  const timeline = new TimelineController();
  const bounds = [
    { startTime: 1000, endTime: 5000 },
    { startTime: 8000, endTime: 12000 },
  ];
  timeline.setTimeBounds(bounds);

  let diff = timeline.sync(2000);
  assert.deepEqual([...diff.addedPlaying], [0]);
  assert.ok(timeline.getSnapshot().highlightedGroups.has(0));
  assert.equal(timeline.getSnapshot().scrollToIndex, 0);

  // 唱完不熄灭：line0 结束后没有新行接续，高亮保持
  diff = timeline.sync(6000);
  assert.deepEqual([...diff.removedPlaying], [0]);
  assert.deepEqual([...diff.removedHighlighted], []);
  assert.ok(timeline.getSnapshot().highlightedGroups.has(0));
  assert.equal(timeline.getSnapshot().scrollToIndex, 0);
  assert.equal(timeline.getSnapshot().latestHighlightedIndex, 0);

  // 新行开始播放时旧高亮一起熄灭
  diff = timeline.sync(8500);
  assert.deepEqual([...diff.addedPlaying], [1]);
  assert.deepEqual([...diff.removedHighlighted], [0]);
  assert.deepEqual([...timeline.getSnapshot().highlightedGroups], [1]);
  assert.equal(timeline.getSnapshot().scrollToIndex, 1);

  // 曲末清空全部高亮
  diff = timeline.sync(12500);
  assert.equal(timeline.getSnapshot().isEndOfSong, true);
  assert.deepEqual([...timeline.getSnapshot().highlightedGroups], []);
  assert.deepEqual([...diff.removedHighlighted], [1]);
  assert.equal(timeline.getSnapshot().latestHighlightedIndex, undefined);
});

test('TimelineController precalculates interludes with prefix-max union', () => {
  const timeline = new TimelineController();
  // 行 1 的结束时间早于行 0（被行 0 包住），前缀最大并集必须仍然不与歌词重叠
  timeline.setTimeBounds([
    { startTime: 1000, endTime: 9000 },
    { startTime: 2000, endTime: 3000 },
    { startTime: 18000, endTime: 19000 },
  ]);

  timeline.sync(10000);
  const interlude = timeline.getSnapshot().activeInterlude;
  assert.ok(interlude, '9s 空隙必须命中间奏');
  assert.equal(interlude.startTime, 9000);
  assert.equal(interlude.endTime, 18000);
  // 锚点 = 显示顺序上间奏前的最后一行（行 1 起始时间晚于行 0）
  assert.equal(interlude.anchorLineIndex, 1);
  assert.equal(timeline.getSnapshot().isFocusOnInterlude, true);

  // 短空隙不构成间奏
  const short = new TimelineController();
  short.setTimeBounds([
    { startTime: 0, endTime: 5000 },
    { startTime: 9000, endTime: 12000 },
  ]);
  short.sync(2000);
  short.sync(6000);
  assert.equal(short.getSnapshot().activeInterlude, undefined);
  assert.equal(short.getSnapshot().isFocusOnInterlude, false);
  // 4s 空隙小于 7s 阈值，高亮保持
  assert.ok(short.getSnapshot().highlightedGroups.has(0));
});

test('TimelineController seek rebuilds highlight state like playback', () => {
  const timeline = new TimelineController();
  timeline.setTimeBounds([
    { startTime: 1000, endTime: 5000 },
    { startTime: 5000, endTime: 8000 },
    { startTime: 8000, endTime: 11000 },
  ]);

  // 跳到第二行中段：锚点向前重建，锚点前已结束的行不再亮
  timeline.sync(0, true);
  timeline.sync(6000, true);
  let snapshot = timeline.getSnapshot();
  assert.deepEqual([...snapshot.playingGroups], [1]);
  assert.deepEqual([...snapshot.highlightedGroups], [1]);
  assert.equal(snapshot.scrollToIndex, 1);

  // 跳到曲末：无行在播，高亮清空
  timeline.sync(9000, false); // 先让 line2 进入播放
  timeline.sync(14000, true);
  snapshot = timeline.getSnapshot();
  assert.equal(snapshot.isEndOfSong, true);
  assert.deepEqual([...snapshot.highlightedGroups], []);

  // 跳回开头
  timeline.sync(500, true);
  snapshot = timeline.getSnapshot();
  assert.deepEqual([...snapshot.playingGroups], []);
  assert.deepEqual([...snapshot.highlightedGroups], []);
  assert.equal(snapshot.scrollToIndex, 0);
  assert.equal(snapshot.isEndOfSong, false);
});

test('Seek into interlude with no playing lines clears highlights', () => {
  const timeline = new TimelineController();
  timeline.setTimeBounds([
    { startTime: 1000, endTime: 5000 },
    { startTime: 15000, endTime: 18000 },
  ]);

  timeline.sync(2000);
  assert.ok(timeline.getSnapshot().highlightedGroups.has(0));

  const diff = timeline.sync(10000, true);
  const snapshot = timeline.getSnapshot();
  assert.ok(snapshot.activeInterlude);
  assert.deepEqual([...snapshot.playingGroups], []);
  assert.deepEqual([...snapshot.highlightedGroups], []);
  assert.deepEqual([...diff.removedHighlighted], [0]);
  assert.equal(snapshot.isFocusOnInterlude, true);
});

test('FocusController freezes during suspension and follows playback otherwise', () => {
  const focus = new FocusController();
  const baseSnapshot = {
    isFocusOnInterlude: false,
    activeInterlude: undefined,
    isEndOfSong: false,
    scrollToIndex: 2,
  };

  // 先在未挂起状态跟随到 index 1，再挂起 → 冻结保持
  focus.resolve({ ...baseSnapshot, scrollToIndex: 1 }, 5, {
    isAutoAlignSuspended: false,
    canDisplayInterlude: false,
  });
  let target = focus.resolve(baseSnapshot, 5, {
    isAutoAlignSuspended: true,
    canDisplayInterlude: false,
  });
  assert.deepEqual(target, { type: 'line', index: 1 });

  // 未挂起时常规跟随 scrollToIndex
  target = focus.resolve(baseSnapshot, 5, {
    isAutoAlignSuspended: false,
    canDisplayInterlude: false,
  });
  assert.deepEqual(target, { type: 'line', index: 2 });

  // 间奏命中且可显示 → 对齐间奏点
  target = focus.resolve(
    {
      ...baseSnapshot,
      isFocusOnInterlude: true,
      activeInterlude: { startTime: 0, endTime: 1, anchorLineIndex: 2 },
    },
    5,
    {
      isAutoAlignSuspended: false,
      canDisplayInterlude: true,
    },
  );
  assert.deepEqual(target, { type: 'interlude', anchorIndex: 2 });

  // 间奏不可显示 → 顺延到下一行
  target = focus.resolve(
    {
      ...baseSnapshot,
      isFocusOnInterlude: true,
      activeInterlude: { startTime: 0, endTime: 1, anchorLineIndex: 2 },
    },
    5,
    {
      isAutoAlignSuspended: false,
      canDisplayInterlude: false,
    },
  );
  assert.deepEqual(target, { type: 'line', index: 3 });

  // 曲末 → 最后一行（无底栏）
  target = focus.resolve({ ...baseSnapshot, isEndOfSong: true }, 5, {
    isAutoAlignSuspended: false,
    canDisplayInterlude: false,
  });
  assert.deepEqual(target, { type: 'line', index: 4 });
});

test('ScrollInteractionEngine clamps offsets and resumes auto-align after 500ms', () => {
  let clock = 0;
  const events = [];
  const engine = new ScrollInteractionEngine(
    {
      onScrollUpdate: (isContinuous) => events.push(['scroll', isContinuous]),
      onInteractionStart: (type) => events.push(['start', type]),
    },
    () => clock,
  );

  engine.updateBoundary(-100, 500);
  assert.equal(engine.offset, 0);

  // 滚轮：离散输入，直接叠加
  engine.wheel(120, true);
  assert.equal(engine.offset, 120);
  assert.equal(engine.isInteracting, true);
  assert.ok(events.some((e) => e[0] === 'start' && e[1] === 'wheel'));
  assert.ok(events.some((e) => e[0] === 'scroll' && e[1] === false));

  // 150ms 空闲后结束交互；结束后 500ms 才允许恢复自动对齐
  clock += 150;
  engine.tick();
  assert.equal(engine.isInteracting, false);
  clock += 100;
  assert.equal(engine.canResumeAutoAlign(), false);
  clock += 500;
  assert.equal(engine.canResumeAutoAlign(), true);

  // 边界钳制
  engine.resetScroll(400);
  assert.equal(engine.offset, 400);
  engine.wheel(500, true);
  assert.equal(engine.offset, 500, '滚轮 500px 不应越过 max 500');
  engine.wheel(-1000, true);
  assert.equal(engine.offset, -100, '向下滚动不应越过 min -100');
});

test('ScrollInteractionEngine touch intent, inertia decay and boundary clamp', () => {
  let clock = 0;
  const engine = new ScrollInteractionEngine(
    { onScrollUpdate: () => {}, onInteractionStart: () => {} },
    () => clock,
  );
  engine.updateBoundary(-1000, 1000);

  // 5px 不确认意图
  engine.beginTouch(0, 0, clock);
  assert.equal(engine.moveTouch(0, 5, clock + 50), false);
  assert.equal(engine.isInteracting, false);

  // 超过 10px 确认意图，offset = startOffset - deltaY
  assert.equal(engine.moveTouch(0, 30, clock + 100), true);
  assert.equal(engine.isInteracting, true);
  assert.equal(engine.offset, -30);

  // 松手启动惯性（速度 0.3px/ms）
  clock += 100;
  engine.endTouch(clock);
  assert.equal(engine.inertiaActive, true);

  // 单步惯性：offset -= speed*dt，speed *= 0.95^(dt/16.67)
  const before = engine.offset;
  const speedBefore = engine.touchState.speed;
  clock += 101; // 超过 100ms 的帧被丢弃
  engine.tick();
  assert.equal(engine.offset, before, '超过 100ms 的帧应丢弃步进');
  clock += 16;
  engine.tick();
  assert.ok(engine.offset < before, '惯性应继续推进 offset');
  approx(engine.touchState.speed, speedBefore * 0.95 ** (16 / (1000 / 60)), 1e-6);

  // 惯性衰减到 0.05 以下后结束
  for (let i = 0; i < 200; i++) {
    clock += 16;
    engine.tick();
  }
  assert.equal(engine.inertiaActive, false);
  assert.equal(engine.isInteracting, false);

  // 触摸拖动越界被钳制
  engine.beginTouch(0, 0, clock);
  engine.moveTouch(0, -5000, clock + 50);
  assert.equal(engine.offset, 1000, '向上拖动不应越过 max 1000');
});

test('LayoutCalculator prefix sums, focal metrics and interlude shift', () => {
  const layout = new LayoutCalculator();
  layout.initHeights(3, 100);
  assert.equal(layout.getLineHeight(1), 100);
  layout.setLineHeight(1, 250);
  assert.equal(layout.getLineHeight(1), 250);
  assert.equal(layout.getLineHeight(0), 100);
  assert.equal(layout.getLineHeight(2), 100);

  const ctx = {
    containerHeight: 1000,
    scrollOffset: 0,
    target: { type: 'line', index: 1 },
    interlude: undefined,
  };
  const config = { alignPosition: 0.5, overscanPx: 0 };

  const { bounds, session } = layout.beginFrame(ctx, config);
  // focalTopY = 100，anchorOffset = 125
  approx(session.focalTopY, 100);
  approx(session.anchorOffset, 125);
  assert.equal(bounds.min, -100);
  // base = -100 + 500 - 125 = 275；max = max(0, 275 + 450 - 500) = 225
  assert.equal(bounds.max, 225);

  const result = layout.commit(session, 0);
  assert.equal(result.lineCount, 3);
  approx(result.lineInstructions[0].y, 275);
  approx(result.lineInstructions[1].y, 375);
  approx(result.lineInstructions[2].y, 625);
  assert.ok(result.lineInstructions.every((ins) => ins.isInViewport));

  // 间奏挂在行 0 之后：焦点行（>锚点）与后续行整体下移
  const interludeCtx = {
    containerHeight: 1000,
    scrollOffset: 0,
    target: { type: 'line', index: 1 },
    interlude: { totalHeight: 200, anchorIndex: 0 },
  };
  const withInterlude = layout.beginFrame(interludeCtx, config);
  approx(withInterlude.session.focalTopY, 300, 0.001, '焦点行应被间奏高度下推');
  const shifted = layout.commit(withInterlude.session, 0);
  approx(shifted.lineInstructions[0].y, 75);
  approx(shifted.lineInstructions[1].y, 375);
  approx(shifted.lineInstructions[2].y, 625);
  assert.equal(shifted.hasInterlude, true);
  approx(shifted.interludeY, 175);

  // 滚动偏移整体上移
  const scrolled = layout.commit(withInterlude.session, 50);
  approx(scrolled.lineInstructions[1].y, 325);
});

test('SeekDetector distinguishes drift from jitter', () => {
  let clock = 0;
  const detector = new SeekDetector(() => clock);

  // 首次建立基线
  assert.equal(detector.detect(1000, true), false);

  // 播放中：推进量与物理时钟一致 → 非跳转
  clock += 100;
  assert.equal(detector.detect(1100, true), false);

  // 播放中超量前进（容差 = max(150, wallDelta*0.5)，wallDelta 钳到 800）→ 跳转
  clock += 100;
  assert.equal(detector.detect(1400, true), true);

  // 暂停中前进超过抖动底限（150ms）→ 跳转；底限内 → 连续
  assert.equal(detector.detect(1650, false), true, '暂停中前进 250ms 应视为跳转');
  clock += 50;
  assert.equal(detector.detect(1750, false), false, '暂停中 100ms 内的微动不应视为跳转');

  // 倒退一律跳转
  assert.equal(detector.detect(1000, true), true);
});

test('InterludeDots full lifecycle: enter, breathe, fallback and dismiss fade', () => {
  const dots = new InterludeDots();

  // 20s 间奏：body = 20000 - 500 - 1000 = 18500 ≥ 3s → breathe 模式
  assert.equal(dots.setInterlude([20000, 40000]), true);
  assert.equal(dots.phase, 'performing');
  assert.equal(dots.mode, 'breathe');

  // 入场延迟 500ms 内完全透明
  dots.syncClock(20000);
  dots.update(0);
  assert.equal(dots.getSnapshot().isActive, true);
  assert.equal(dots.getSnapshot().opacity, 0);

  // 入场后容器渐入，圆点 1 先点亮
  dots.update(600);
  let snap = dots.getSnapshot();
  assert.ok(snap.opacity > 0, '入场延迟结束后应开始渐入');
  assert.ok(snap.dotOpacities[0] > 0, '圆点 1 应开始点亮');
  assert.equal(snap.dotOpacities[2], 0, '圆点 3 应在错峰延迟（160ms）前保持熄灭');
  assert.ok(snap.scale > 1, '呼吸缩放应处于上升段');

  // 演出时长不足进退场 → 隐藏
  const short = new InterludeDots();
  assert.equal(short.setInterlude([0, 2000]), false);
  assert.equal(short.phase, 'idle');

  // 短主体降级 fallback-hold：缩放恒 1，三颗圆点错峰淡入并保持全亮
  const fallback = new InterludeDots();
  assert.equal(fallback.setInterlude([0, 4000]), true);
  assert.equal(fallback.mode, 'fallback-hold');
  fallback.syncClock(0);
  fallback.update(1600);
  snap = fallback.getSnapshot();
  assert.equal(snap.scale, 1);
  assert.ok(snap.dotOpacities[0] > 0.2, '圆点错峰淡入完成后应接近全亮');

  // 演出自然结束 → 回到 idle
  const ending = new InterludeDots();
  ending.setInterlude([0, 4000]);
  ending.syncClock(0);
  for (let i = 0; i < 200; i++) ending.update(50);
  assert.equal(ending.phase, 'idle');
  assert.equal(ending.getSnapshot().isActive, false);

  // dismiss 触发 150ms 淡出
  const dismissing = new InterludeDots();
  dismissing.setInterlude([0, 60000]);
  dismissing.syncClock(0);
  dismissing.update(600);
  const fadeStart = dismissing.getSnapshot().opacity;
  assert.ok(fadeStart > 0);
  dismissing.dismiss();
  assert.equal(dismissing.phase, 'fading');
  dismissing.update(200);
  assert.equal(dismissing.getSnapshot().isActive, false, '淡出完成后应隐藏');
  assert.equal(dismissing.getSnapshot().opacity, 0);
});

// 立即隐藏必须清零快照是本类既有契约（performing 中打断、pause 都如此）。
// 淡出途中被要求立即隐藏时，cancelFadeOut 先把相位改成 idle，hidePerformance
// 的 wasActive 随即为假，脏快照永久留在 getSnapshot() 里；dismiss 顶部的
// idle 早退又让后续每帧 clearInterlude 全成空操作——三点压在歌词上不自愈
test('InterludeDots immediate hide clears a performance that is fading out', () => {
  const dots = new InterludeDots();
  dots.setInterlude([0, 60000]);
  dots.syncClock(0);
  dots.update(600);
  dots.dismiss();
  assert.equal(dots.phase, 'fading');
  assert.ok(dots.getSnapshot().opacity > 0, '淡出起点须有可见内容');

  // 淡出未满 150ms 就被 seek/切歌打断（player.mjs 的 clearInterlude(true)）
  dots.clearInterlude(true);
  const snap = dots.getSnapshot();
  assert.equal(snap.isActive, false);
  assert.equal(snap.opacity, 0);
  assert.deepEqual([...snap.dotOpacities], [0, 0, 0]);
  for (let i = 0; i < 40; ++i) dots.update(50);
  assert.equal(dots.getSnapshot().isActive, false, '残留快照会一直压在歌词上');
  assert.equal(dots.getSnapshot().opacity, 0);
});

test('InterludeDots seek into a too-short interlude while fading clears the old performance', () => {
  const dots = new InterludeDots();
  dots.setInterlude([0, 60000]);
  dots.syncClock(0);
  dots.update(600);
  dots.dismiss();
  assert.equal(dots.phase, 'fading');
  // 淡出中 seek 进只剩半秒的间奏尾：撑不住进退场，直接走隐藏分支
  assert.equal(dots.setInterlude([1000, 1500], 1000, true), false);
  assert.equal(dots.phase, 'idle');
  assert.equal(dots.getSnapshot().isActive, false);
  assert.equal(dots.getSnapshot().opacity, 0);
});

test('LyricPlayerCore end-to-end: highlight lifecycle, opacity, blur, stagger', () => {
  const rebuilds = [];
  const player = new LyricPlayerCore({ onGroupsChanged: () => rebuilds.push(1) }, { now: () => 0 });
  // 关闭自动跳转推导，用显式 forceSeek 测试跳转路径（时钟冻结下推导必然误报）
  player.setEnableAutoSeekDetection(false);
  player.setSize(800, 1000);
  player.setBaseFontSize(30);
  player.resume();

  const words = (start, end, n) =>
    Array.from({ length: n }, (_, i) => ({
      startTime: start + ((end - start) * i) / n,
      endTime: start + ((end - start) * (i + 1)) / n,
      word: `w${i}`,
    }));
  const lines = [
    { startTime: 1000, endTime: 5000, words: words(1000, 5000, 2) },
    { startTime: 8000, endTime: 12000, words: words(8000, 12000, 2) },
    { startTime: 12000, endTime: 16000, words: words(12000, 16000, 2) },
  ];
  player.setLyricLines(lines, 500);
  assert.equal(player.currentLyricGroups.length, 3);
  assert.equal(rebuilds.length, 1);
  assert.equal(player.isNonDynamic, false);

  const [g0, g1, g2] = player.currentLyricGroups;

  // 高亮行 0：isActive、GRADIENT、0.85 透明度；焦点行无模糊
  player.setCurrentTime(1500);
  assert.equal(g0.isActive, true);
  assert.equal(g0.mainLine.renderMode, 1, '活动行应为 GRADIENT 模式');
  assert.equal(g0.opacity, 0.85);
  assert.equal(g0.blur, 0);
  assert.equal(g0.mainLine.isEnabled, true);
  assert.equal(g0.mainLine.enabledAtTime, 1500, '启用时间应为命中高亮的媒体时间');

  // 非活动行保持动态歌词全透明度并按距离模糊（宽 800 ≤ 1024 → 窄视口打 0.8 折）
  assert.equal(g1.opacity, 1);
  approx(g1.blur, (1 + 1) * 0.8, 1e-9, '窄视口下模糊档位应打 0.8 折');
  approx(g2.blur, (1 + 2) * 0.8);

  // 阶梯延迟：0 / 50 / 50+50/1.05
  assert.equal(g0.delay, 0);
  approx(g1.delay, 50);
  approx(g2.delay, 50 + 50 / 1.05);

  // 重建后的默认弹簧参数（AMLL posY 起步 {m0.9, d15, k90}）
  approx(player.posYSpringParams.stiffness, 90);

  // 唱完不熄灭：6000ms 处 line0 已唱完且无新行，高亮保持
  player.setCurrentTime(6000);
  assert.equal(g0.isActive, true, '唱完后应保持高亮直到新行开始');
  assert.equal(g0.mainLine.renderMode, 1);
  assert.equal(g1.isActive, false, '句间空隙内下一行尚未点亮');

  // 新行开始 → 旧行熄灭、新行 GRADIENT；scrollToIndex 变更触发区间弹簧策略
  player.setCurrentTime(8500);
  assert.equal(g0.isActive, false);
  assert.equal(g1.isActive, true);
  assert.equal(g1.mainLine.renderMode, 1);
  assert.equal(g0.mainLine.renderMode, 0, '熄灭行应回到 SOLID');
  approx(g0.blur, (1 + 2) * 0.8, 1e-9, '焦点后方第 1 行模糊档位为 3');
  assert.equal(g1.blur, 0, '焦点行无模糊');
  approx(
    player.posYSpringParams.stiffness,
    170,
    1e-9,
    '行间隔 7000ms 钳制到 800ms 档 → stiffness 170',
  );

  // 末行高亮保持；曲末判定后清空
  player.setCurrentTime(15500);
  assert.equal(g2.isActive, true);
  assert.equal(g2.opacity, 0.85);
  player.setCurrentTime(16000);
  assert.equal(
    player.timelineController.getSnapshot().isEndOfSong,
    true,
    '越过最晚结束时间即判定曲末',
  );
  assert.equal(
    player.currentLyricGroups.every((g) => !g.isActive),
    true,
  );
  assert.equal(g2.opacity, 1, '高亮清空后回到非高亮透明度');
  assert.equal(g2.blur, 0, '高亮清空后最后演唱行仍是当前行（latestIndex），不得留 1 档模糊');

  // 逐行歌词：非高亮行 0.2 透明度
  const linePlayer = new LyricPlayerCore({}, { now: () => 0 });
  linePlayer.setEnableAutoSeekDetection(false);
  linePlayer.setSize(800, 1000);
  linePlayer.setLyricLines(
    [
      { startTime: 0, endTime: 4000, words: [{ startTime: 0, endTime: 4000, word: '整行' }] },
      {
        startTime: 4000,
        endTime: 8000,
        words: [{ startTime: 4000, endTime: 8000, word: '第二行' }],
      },
    ],
    0,
  );
  linePlayer.setCurrentTime(1000);
  assert.equal(linePlayer.isNonDynamic, true);
  assert.equal(linePlayer.currentLyricGroups[1].opacity, 0.2);
});

test('LyricPlayerCore interlude focus, dots placement and seek policy', () => {
  const player = new LyricPlayerCore({}, { now: () => 0 });
  player.setEnableAutoSeekDetection(false);
  player.setSize(800, 1000);
  player.setBaseFontSize(30);
  player.setInterludeMeasured(60, 24);
  player.resume();

  player.setLyricLines(
    [
      {
        startTime: 1000,
        endTime: 5000,
        words: [
          { startTime: 1000, endTime: 3000, word: 'a' },
          { startTime: 3000, endTime: 5000, word: 'b' },
        ],
      },
      {
        startTime: 15000,
        endTime: 19000,
        words: [{ startTime: 15000, endTime: 19000, word: 'c' }],
      },
    ],
    1000,
  );

  player.setCurrentTime(10000);
  const snapshot = player.timelineController.getSnapshot();
  assert.equal(snapshot.isFocusOnInterlude, true);
  assert.ok(player.interludeDots.getSnapshot().isActive, '间奏点应进入演出');
  assert.ok(player.interludeDots.top > 0, '间奏点应挂在行 0 之后的排版位置');

  approx(player.posYSpringParams.stiffness, 90, 1e-9, '间奏期间应使用慢速弹簧');

  // 间奏结束回到歌词行，弹簧恢复区间策略
  player.setCurrentTime(16000);
  approx(player.posYSpringParams.stiffness, 170, 1e-9, '行间隔 14000ms 钳制到 800ms 档');

  // 跳转路径：慢速弹簧 + 间奏重置
  player.setCurrentTime(10000, true);
  approx(player.posYSpringParams.stiffness, 90, 1e-9, 'Seek 期间应使用慢速弹簧');
});

test('LyricPlayerCore wheel suspension freezes focus and resumes after 500ms', () => {
  let clock = 0;
  const player = new LyricPlayerCore({}, { now: () => clock });
  player.setEnableAutoSeekDetection(false);
  player.setSize(800, 1000);
  player.setLyricLines(
    [
      { startTime: 0, endTime: 4000, words: [{ startTime: 0, endTime: 4000, word: 'a' }] },
      { startTime: 4000, endTime: 8000, words: [{ startTime: 4000, endTime: 8000, word: 'b' }] },
      { startTime: 8000, endTime: 12000, words: [{ startTime: 8000, endTime: 12000, word: 'c' }] },
      {
        startTime: 12000,
        endTime: 16000,
        words: [{ startTime: 12000, endTime: 16000, word: 'd' }],
      },
    ],
    0,
  );
  player.resume();
  player.setCurrentTime(1000);
  pump(player);

  // 滚轮挂起自动对齐
  player.scrollEngine.wheel(200, true);
  assert.equal(player.scrollState.isAutoAlignSuspended, true);
  assert.equal(player.scrollState.isTouchScrolled, false);
  assert.equal(player.focusController.target.index, 0, '焦点应冻结在首行');

  // 挂起期间时间推进不跟随（scrollToIndex 已变为 1）
  player.setCurrentTime(5000);
  assert.equal(player.focusController.target.index, 0, '挂起期间焦点应保持冻结');
  assert.equal(player.scrollState.isAutoAlignSuspended, true);

  // 滚轮空闲 150ms 后结束交互，但 500ms 内仍不恢复
  clock += 300;
  player.update(16);
  assert.equal(player.scrollEngine.isInteracting, false);
  player.setCurrentTime(5600);
  assert.equal(player.scrollState.isAutoAlignSuspended, true);

  // 静止超过 500ms 且 scrollToIndex 再次变化 → 恢复自动对齐
  clock += 600;
  pump(player, 200);
  player.setCurrentTime(8300);
  assert.equal(player.scrollState.isAutoAlignSuspended, false, '滚动静止 500ms 后应恢复跟随');
  assert.equal(player.scrollEngine.offset, 0, '恢复时应清空滚动偏移');
});

// AMLL 的恢复门要求焦点行此刻仍在真实视口内（isInRenderRange(false)），把当前行彻底
// 滚出视口后就只剩 seek / 切歌能复位。皮肤歌词区矮、滚轮一格即出界，故本移植新增：
// 播放中滚动停止超过 3s 无条件回位（不等换行、不看是否在视口内）
test('LyricPlayerCore resumes auto-align on a timeout even when the line is scrolled off view', () => {
  let clock = 0;
  const player = new LyricPlayerCore({}, { now: () => clock });
  player.setEnableAutoSeekDetection(false);
  player.setSize(800, 300);
  player.setBaseFontSize(30);
  player.setLyricLines(
    Array.from({ length: 20 }, (_, i) => ({
      startTime: i * 2000,
      endTime: (i + 1) * 2000,
      words: [{ startTime: i * 2000, endTime: (i + 1) * 2000, word: `L${i}` }],
    })),
    0,
  );
  player.resume();
  while (clock < 11000) {
    clock += 40;
    player.setCurrentTime(clock);
    player.update(40);
  }

  // 滚出视口：AMLL 原门（换行 + 在视口内）此后不会再命中
  player.scrollEngine.wheel(600, true);
  for (let i = 0; i < 40; i++) {
    clock += 16;
    player.update(16);
  }
  assert.equal(player.scrollEngine.offset, 600);
  assert.equal(player.scrollState.isAutoAlignSuspended, true);
  const group = player.currentLyricGroups[player.timelineController.getSnapshot().scrollToIndex];
  assert.equal(group.isInRenderRange(false), false, '用例须让焦点行真的滚出视口');

  // 焦点行不变（时间停在同一行内）推进 1s：既不该靠换行复位，也不该立刻弹回
  for (let i = 0; i < 25; i++) {
    clock += 40;
    player.setCurrentTime(11000);
    player.update(40);
  }
  assert.equal(player.scrollEngine.offset, 600, '空闲未满超时窗口应保持用户浏览位置');
  assert.equal(player.focusController.target.index, 5, '挂起期间焦点应仍冻结');

  // 超过超时窗口即回位，且无需等待换行
  for (let i = 0; i < 60; i++) {
    clock += 40;
    player.setCurrentTime(11000);
    player.update(40);
  }
  assert.equal(player.scrollEngine.offset, 0, '播放中滚动停止 3s 后应自动回位');
  assert.equal(player.scrollState.isAutoAlignSuspended, false);
});

test('LyricPlayerCore keeps the browsed position while paused or hidden', () => {
  const build = () => {
    let clock = 0;
    const player = new LyricPlayerCore({}, { now: () => clock });
    player.setEnableAutoSeekDetection(false);
    player.setSize(800, 300);
    player.setBaseFontSize(30);
    player.setLyricLines(
      Array.from({ length: 20 }, (_, i) => ({
        startTime: i * 2000,
        endTime: (i + 1) * 2000,
        words: [{ startTime: i * 2000, endTime: (i + 1) * 2000, word: `L${i}` }],
      })),
      0,
    );
    return { player, advance: (ms) => (clock += ms) };
  };

  // 暂停：AmlLyricView 仍在逐帧调 update，但不得抢走用户正在看的歌词
  const paused = build();
  paused.player.resume();
  paused.player.setCurrentTime(11000);
  paused.player.pause();
  paused.player.scrollEngine.wheel(600, true);
  paused.advance(400);
  for (let i = 0; i < 5; i++) paused.player.update(16);
  paused.advance(4000);
  for (let i = 0; i < 10; i++) paused.player.update(16);
  // 滚轮空闲 150ms 的结束判定已落地，超时窗口只由播放/可见性挡住
  assert.equal(paused.player.scrollEngine.isInteracting, false);
  assert.ok(paused.player.scrollEngine.canResumeAutoAlign());
  assert.equal(paused.player.scrollEngine.offset, 600, '暂停时不得自动回位');
  assert.equal(paused.player.scrollState.isAutoAlignSuspended, true);

  // 页面隐藏（宿主切走播放页）：同样等回到前台再归位
  const hidden = build();
  hidden.player.resume();
  hidden.player.setCurrentTime(11000);
  hidden.player.setPageVisible(false);
  hidden.player.scrollEngine.wheel(600, true);
  hidden.advance(400);
  for (let i = 0; i < 5; i++) hidden.player.update(16);
  hidden.advance(4000);
  for (let i = 0; i < 10; i++) hidden.player.update(16);
  assert.ok(hidden.player.scrollEngine.canResumeAutoAlign());
  assert.equal(hidden.player.scrollEngine.offset, 600, '页面隐藏时不得自动回位');
});

test('LyricPlayerCore measures lines and rebuilds view deterministically', () => {
  const player = new LyricPlayerCore({}, { now: () => 0 });
  player.setEnableAutoSeekDetection(false);
  player.setSize(800, 1000);

  player.setLyricLines(
    [
      { startTime: 0, endTime: 4000, words: [{ startTime: 0, endTime: 4000, word: 'a' }] },
      { startTime: 4000, endTime: 8000, words: [{ startTime: 4000, endTime: 8000, word: 'b' }] },
    ],
    0,
  );

  // 未测量前使用回退高度 containerHeight / 5
  assert.equal(player.getLineHeight(0), 200);
  player.setGroupMeasured(0, 800, 260);
  assert.equal(player.getLineHeight(0), 260);
  player.setGroupMeasured(0, 800, 260);
  assert.equal(player.getLineHeight(0), 260, '重复上报相同尺寸不应重复排版');

  // MAX_FRAME_DELTA 钳制页面挂起场景（常量锁定）
  assert.equal(MAX_FRAME_DELTA, 100);

  // 对唱行检测：间奏点在下一行是对唱时右对齐
  player.setLyricLines(
    [
      { startTime: 0, endTime: 1000, words: [{ startTime: 0, endTime: 1000, word: 'a' }] },
      {
        startTime: 9000,
        endTime: 12000,
        words: [{ startTime: 9000, endTime: 12000, word: 'b' }],
        isDuet: true,
      },
    ],
    0,
  );
  assert.equal(player.hasDuetLine, true);
  player.setCurrentTime(5000);
  assert.ok(player.interludeDots.left > 0, '下一行对唱时间奏点应右对齐');
});

test('LayoutReasonStrategyMap and line core mirrors AMLL semantics', () => {
  assert.equal(LayoutReasonStrategyMap[LayoutReason.ContinuousScroll].snapPosY, true);
  assert.equal(LayoutReasonStrategyMap[LayoutReason.Seek].resetInterlude, true);
  assert.equal(LayoutReasonStrategyMap[LayoutReason.RebuildView].snapPosY, false);
});

test('Spring defers parameter updates behind a delay', () => {
  const spring = new Spring(0);
  spring.setTargetPosition(100);

  // 延迟参数：到期前保持原轨迹与原参数，到期后生效并继续收敛
  spring.updateParams({ stiffness: 90, damping: 15 }, 100);
  assert.ok(spring.queueParams, '延迟参数应进入队列');
  assert.equal(spring.params.stiffness, undefined, '到期前参数不得生效');
  spring.update(50);
  assert.equal(spring.params.stiffness, undefined, '50ms 后仍未到期');
  spring.update(60);
  assert.equal(spring.params.stiffness, 90, '累计 110ms > 100ms，参数应生效');
  // 回归（AMLL 上游同位置漏清队）：参数生效后必须摘队，否则后续每帧
  // 重复触发参数生效并重建解算器
  assert.equal(spring.queueParams, undefined, '参数生效后应摘除参数队列');
  assert.equal(spring.queuePosition, undefined, '参数无延迟生效应清掉待生效位置队列');
  for (let i = 0; i < 300; i++) spring.update(16);
  approx(spring.getCurrentPosition(), 100, 0.05, '参数生效后应继续收敛到目标');

  // 回归：延迟参数并入参数队列而非位置队列（不得混入 position 键，
  // 也不得覆盖先前排队的参数）
  spring.updateParams({ stiffness: 120 }, 150);
  assert.ok(!('position' in spring.queueParams), '参数队列不得混入 position 键');
  assert.equal(spring.queueParams.stiffness, 120);
  spring.update(150);
  assert.equal(spring.params.stiffness, 120, '150ms 到期参数生效');
  assert.equal(spring.queueParams, undefined, '参数生效后应摘除参数队列');
  assert.equal(spring.targetPosition, 100, '参数生效不改变目标位置');
});

test('SeekDetector trusts at most 800ms of wall time per verdict', () => {
  let clock = 0;
  const detector = new SeekDetector(() => clock);

  // 长挂起（2s）后媒体超量推进：wallDelta 钳到 800，drift = 1300 − 800 = 500
  // 仍超过 max(150, 800×0.5) → 跳转。若不钳制，drift 为负将漏判
  detector.detect(1000, true);
  clock += 2000;
  assert.equal(detector.detect(2300, true), true, '挂起 2s 后推进 1300ms 应判跳转');

  // 对照：同样挂起 2s，但媒体推进 700ms ≤ 钳制后的期望推进 → 不判跳转
  detector.reset();
  detector.detect(10000, true);
  clock += 2000;
  assert.equal(detector.detect(10700, true), false, 'wallDelta 钳制后 700ms 推进在容差内');
});

test('ScrollInteractionEngine wheel line/page mode scales deltas by 50x', () => {
  let clock = 0;
  const engine = new ScrollInteractionEngine(
    { onScrollUpdate: () => {}, onInteractionStart: () => {} },
    () => clock,
  );
  engine.updateBoundary(-50, 50);

  // 行/页模式：每次 +2 行 = +100px（AMLL 语义放大 50 倍），50 次连续输入
  // 不产生 NaN/越界，最终钳到上边界
  for (let i = 0; i < 50; i++) engine.wheel(2, false);
  assert.equal(engine.offset, 50);
  assert.equal(engine.isInteracting, true);

  // 150ms 空闲后交互结束
  clock += 150;
  engine.tick();
  assert.equal(engine.isInteracting, false);
});

test('ScrollInteractionEngine cancelTouch stops inertia and honours interrupted state', () => {
  let clock = 0;
  const engine = new ScrollInteractionEngine(
    { onScrollUpdate: () => {}, onInteractionStart: () => {} },
    () => clock,
  );
  engine.updateBoundary(-1000, 1000);

  // 无既有交互且意图未确认：取消是空操作
  engine.beginTouch(0, 0, clock);
  engine.cancelTouch();
  assert.equal(engine.isInteracting, false, '无交互时取消不得触发结束回调');

  // 有既有交互（滚轮进行中）但触摸意图未确认：按打断既有状态处理
  engine.wheel(100, true);
  clock += 10;
  engine.beginTouch(0, 0, clock);
  engine.cancelTouch();
  assert.equal(engine.isInteracting, false, '未确认意图的取消应结束被打断的交互');

  // 意图已确认：立即静止，不进入惯性
  engine.beginTouch(0, 0, clock);
  engine.moveTouch(0, 40, clock + 50);
  assert.equal(engine.isInteracting, true);
  engine.cancelTouch();
  assert.equal(engine.inertiaActive, false, '取消后不得进入惯性');
  assert.equal(engine.touchState.speed, 0, '取消应清零触摸速度');
  assert.equal(engine.isInteracting, false);
});

test('LyricPlayerCore rejects invalid lyric timestamps early', () => {
  const player = new LyricPlayerCore({}, { now: () => 0 });

  // 非负有限校验（TypeError），行与词两级都查
  assert.throws(
    () => player.setLyricLines([{ startTime: -1, endTime: 1000, words: [] }]),
    TypeError,
  );
  assert.throws(
    () => player.setLyricLines([{ startTime: 0, endTime: Number.POSITIVE_INFINITY, words: [] }]),
    TypeError,
  );
  assert.throws(
    () =>
      player.setLyricLines([
        { startTime: 0, endTime: 1000, words: [{ startTime: 500, endTime: 200, word: 'x' }] },
      ]),
    RangeError,
  );
  // start ≤ end 校验（RangeError）
  assert.throws(
    () => player.setLyricLines([{ startTime: 2000, endTime: 1000, words: [] }]),
    RangeError,
  );

  // 合法数据正常构建；坏数据不得流入时间线
  player.setLyricLines([{ startTime: 0, endTime: 1000, words: [] }], 0);
  assert.equal(player.currentLyricGroups.length, 1);
});

test('LyricPlayerCore accepts empty lyric lines', () => {
  const player = new LyricPlayerCore({}, { now: () => 0 });
  player.setSize(800, 1000);
  player.resume();

  player.setLyricLines([], 0);
  assert.equal(player.currentLyricGroups.length, 0);
  // 空时间线上推送进度与逐帧更新不得抛错
  player.setCurrentTime(5000);
  player.update(16);
  const snapshot = player.timelineController.getSnapshot();
  assert.equal(snapshot.scrollToIndex, 0);
  assert.equal(snapshot.isEndOfSong, false, '无歌词时不应判定曲末');
  assert.equal(snapshot.latestHighlightedIndex, undefined);
});

test('LyricPlayerCore auto-detects seeks from wall-clock gaps', () => {
  let wall = 0;
  const player = new LyricPlayerCore({}, { now: () => wall });
  player.setSize(800, 1000);
  player.setBaseFontSize(30);
  player.resume();
  player.setLyricLines(
    [
      { startTime: 1000, endTime: 4000, words: [{ startTime: 1000, endTime: 4000, word: 'a' }] },
      { startTime: 4000, endTime: 8000, words: [{ startTime: 4000, endTime: 8000, word: 'b' }] },
    ],
    0,
  );

  // 先让物理时钟与媒体同幅推进，避免基线建立被误判
  wall += 1000;
  player.setCurrentTime(1000);
  player.scrollEngine.updateBoundary(-500, 500);
  player.scrollEngine.wheel(200, true);
  assert.equal(player.scrollState.isAutoAlignSuspended, true);
  const wheelOffset = player.scrollEngine.offset;
  assert.ok(wheelOffset > 0, '滚轮应产生实际偏移');

  // 连续推送（推送间隔与物理时钟一致）→ 不误判跳转，用户滚动不被打断
  for (let i = 1; i <= 4; i++) {
    wall += 250;
    player.setCurrentTime(1000 + i * 250);
  }
  assert.equal(player.scrollState.isAutoAlignSuspended, true, '连续推送不得误判为跳转');
  assert.equal(player.scrollEngine.offset, wheelOffset, '未跳转不得清空用户滚动偏移');

  // 长挂起后媒体超量推进（wall +2s，media +1300ms）→ 自动判跳转：
  // 滚动归位、恢复自动对齐、切慢速弹簧
  wall += 2000;
  player.setCurrentTime(3300);
  assert.equal(player.scrollState.isAutoAlignSuspended, false, '跳转后应恢复自动对齐');
  assert.equal(player.scrollEngine.offset, 0, '跳转应清空滚动偏移');
  approx(player.posYSpringParams.stiffness, 90, 1e-9, '跳转应使用慢速弹簧');
});

test('LyricPlayerCore freezes groups while hidden and clamps frame delta', () => {
  const player = new LyricPlayerCore({}, { now: () => 0 });
  player.setEnableAutoSeekDetection(false);
  player.setSize(800, 1000);
  player.setBaseFontSize(30);
  player.resume();
  player.setLyricLines(
    [
      { startTime: 0, endTime: 4000, words: [{ startTime: 0, endTime: 4000, word: 'a' }] },
      { startTime: 4000, endTime: 8000, words: [{ startTime: 4000, endTime: 8000, word: 'b' }] },
    ],
    0,
  );
  player.setCurrentTime(500);
  pump(player, 30);
  const g1 = player.currentLyricGroups[1];
  const frozenAt = g1.posY.getCurrentPosition();

  // 挂起期间组弹簧完全冻结（update 在可见性检查后返回）
  player.setPageVisible(false);
  player.update(500);
  assert.equal(g1.posY.getCurrentPosition(), frozenAt, '挂起期间组弹簧不得推进');

  // 恢复首帧强制重推当前时间，弹簧继续推进
  player.setPageVisible(true);
  pump(player, 60);
  assert.notEqual(g1.posY.getCurrentPosition(), frozenAt, '恢复后弹簧应继续推进');

  // 间奏演出中：update 的 delta 钳制到 MAX_FRAME_DELTA=100，
  // 页面挂起恢复后间奏时钟不会因单次大 delta 跳变
  const gapPlayer = new LyricPlayerCore({}, { now: () => 0 });
  gapPlayer.setEnableAutoSeekDetection(false);
  gapPlayer.setSize(800, 1000);
  gapPlayer.setInterludeMeasured(60, 24);
  gapPlayer.resume();
  gapPlayer.setLyricLines(
    [
      { startTime: 0, endTime: 4000, words: [{ startTime: 0, endTime: 4000, word: 'a' }] },
      {
        startTime: 15000,
        endTime: 19000,
        words: [{ startTime: 15000, endTime: 19000, word: 'b' }],
      },
    ],
    0,
  );
  gapPlayer.setCurrentTime(8000);
  assert.equal(gapPlayer.interludeDots.phase, 'performing', '间奏点应处于演出中');
  gapPlayer.update(500);
  assert.equal(
    gapPlayer.interludeDots.currentTime,
    8100,
    '单帧 500ms 应被钳制为 100ms 推进间奏时钟',
  );
});

test('performSeek skips zero-duration lines with index-0 fallback', () => {
  const timeline = new TimelineController();
  timeline.setTimeBounds([
    { startTime: 0, endTime: 0 },
    { startTime: 1000, endTime: 5000 },
    { startTime: 5000, endTime: 5000 },
    { startTime: 6000, endTime: 9000 },
  ]);

  // seek 到 3000：跳过零时长行 0，锚点 = 行 1
  timeline.sync(3000, true);
  let snapshot = timeline.getSnapshot();
  assert.deepEqual([...snapshot.playingGroups], [1]);
  assert.deepEqual([...snapshot.highlightedGroups], [1]);
  assert.equal(snapshot.scrollToIndex, 1);

  // seek 到 5500：行 1 已唱完保持高亮（零时长行 2 不接续），无新播放行
  timeline.sync(5500, true);
  snapshot = timeline.getSnapshot();
  assert.deepEqual([...snapshot.playingGroups], []);
  assert.deepEqual([...snapshot.highlightedGroups], [1]);
  assert.equal(snapshot.scrollToIndex, 1);

  // seek 回开头：此前全部为已开始行且均零时长 → scrollToIndex 回退 0
  timeline.sync(0, true);
  snapshot = timeline.getSnapshot();
  assert.deepEqual([...snapshot.highlightedGroups], []);
  assert.equal(snapshot.scrollToIndex, 0);
});

test('InterludeDots exit trailing tops up the third dot over 750ms', () => {
  const dots = new InterludeDots();
  // body = 4500 − 500（入场）− 1000（退场）= 3000ms：segment 1250，dot3 500ms
  assert.equal(dots.setInterlude([0, 4500]), true);
  assert.equal(dots.mode, 'breathe');
  approx(dots.dot3Target, 0.4, 1e-9, 'dot3Target = 500/1250');

  dots.syncClock(0);
  dots.update(0);

  // body 末（退场起点）：第三颗只亮到 dot3Target
  dots.syncClock(3500);
  dots.update(0);
  approx(dots.getSnapshot().dotOpacities[2], 0.2 + 0.7 * 0.4, 1e-6, '退场起点应停在 dot3Target');

  // 退场 750ms 内线性补齐剩余亮度
  dots.syncClock(3875);
  dots.update(0);
  approx(dots.getSnapshot().dotOpacities[2], 0.2 + 0.7 * 0.7, 1e-6, '退场中点应补齐一半');
  dots.syncClock(4250);
  dots.update(0);
  approx(dots.getSnapshot().dotOpacities[2], 0.9, 1e-6, '退场末第三颗应补齐到全亮');
});

test('InterludeDots keeps advancing posY spring during dismiss fade', () => {
  const dots = new InterludeDots();
  dots.setInterlude([0, 60000]);
  dots.syncClock(0);
  dots.update(600);
  assert.ok(dots.getSnapshot().opacity > 0);

  // 首次定位吸附，再次定位驱动弹簧飞行
  dots.setTransform(0, 200);
  dots.setTransform(0, 300);
  const before = dots.posY.getCurrentPosition();

  // dismiss 打断飞行中的弹簧：淡出期间位置应继续收敛而非冻结
  dots.dismiss();
  assert.equal(dots.phase, 'fading');
  dots.update(30);
  const after = dots.posY.getCurrentPosition();
  assert.ok(after > before, `淡出期间弹簧应继续向 300 收敛（${before} → ${after}）`);
});

test('Spring.snap pins the position to the current target and drops queues', () => {
  // 行的入场初始位置 = 视口下方两倍高度；目标一经设置（无延迟分支）即同步生效
  const spring = new Spring(2000);
  spring.setTargetPosition(350);
  spring.update(16);
  assert.ok(
    spring.getCurrentPosition() < 2000 && spring.getCurrentPosition() > 350,
    '落位前应在飞行途中',
  );
  spring.snap();
  assert.equal(spring.getCurrentPosition(), 350, 'snap 后位置钉在目标');
  assert.equal(spring.arrived(), true, 'snap 后弹簧应静止');
  spring.update(16);
  assert.equal(spring.getCurrentPosition(), 350, 'snap 后逐帧推进不再位移');

  // 排队中的延迟目标一并丢弃：不得在 snap 之后再冒出来
  const queued = new Spring(0);
  queued.setTargetPosition(100, 300);
  assert.equal(queued.targetPosition, 0, '延迟目标尚未生效');
  queued.snap();
  queued.update(400);
  assert.equal(queued.getCurrentPosition(), 0, 'snap 后排队目标不得生效');
});

test('LayoutCalculator.unmeasuredCount counts first real measurements only', () => {
  // 入场落位的齐备判据：只有「估算 → 实测」的首次上报扣减。已测行重复上报
  // 不得重复扣减，否则「一行报两次、另一行从未报」会被误判为齐备
  const layout = new LayoutCalculator();
  layout.initHeights(3, 100);
  assert.equal(layout.unmeasuredCount, 3);
  layout.setLineHeight(0, 50);
  layout.setLineHeight(0, 70);
  assert.equal(layout.unmeasuredCount, 2, '已测行再次上报不得重复扣减');
  layout.setLineHeight(1, 50);
  layout.setLineHeight(2, 50);
  assert.equal(layout.unmeasuredCount, 0);
  layout.setLineHeight(2, 90);
  assert.equal(layout.unmeasuredCount, 0, '计数不得为负');
  layout.initHeights(2, 100);
  assert.equal(layout.unmeasuredCount, 2, '重新装载后计数复位');
});

test('entrance settle pins lines at their layout targets instead of flying in', () => {
  // 渲染层在 onGroupsChanged 钩子内同步建齐全部行视图并逐行上报测量
  const layouts = [];
  const settled = [];
  const player = new LyricPlayerCore(
    {
      onGroupsChanged: () => {
        layouts.length = 0;
        for (let i = 0; i < player.currentLyricGroups.length; i++)
          player.setGroupMeasured(i, 800, 60);
        assert.deepEqual(layouts, [], '批量内的测量上报不得逐行排版（创建期是 O(行数²)）');
        settled.push(player.settleEntrance());
      },
    },
    { now: () => 0 },
  );
  player.setEnableAutoSeekDetection(false);
  player.setSize(800, 1000);
  const calcLayout = player.calcLayout.bind(player);
  player.calcLayout = (reason) => {
    layouts.push(reason);
    calcLayout(reason);
  };

  const lines = Array.from({ length: 8 }, (_, i) => ({
    startTime: i * 4000,
    endTime: i * 4000 + 3000,
    words: [{ startTime: i * 4000, endTime: i * 4000 + 3000, word: `w${i}` }],
  }));
  player.setLyricLines(lines, 0);
  assert.deepEqual(settled, [true], '测量齐备应当场落位');
  // 落位自身的唯一一次排版；批量出口不得再排一次
  assert.deepEqual(layouts, [LayoutReason.Resize]);

  const groups = player.currentLyricGroups;
  const targets = groups.map((g) => g.posY.targetPosition);
  assert.equal(new Set(targets).size, groups.length, '各行落位目标应各不相同');
  groups.forEach((g, i) => {
    assert.notEqual(targets[i], 2000, `第 ${i} 行不得停在入场初始位置（视口下方两倍高度）`);
    assert.equal(g.posY.getCurrentPosition(), targets[i], `第 ${i} 行应直接落在目标位`);
    assert.equal(
      g.mainLine.scaleSpring.getCurrentPosition(),
      g.mainLine.scaleSpring.targetPosition,
    );
  });

  // 落位后逐帧推进不再飞入
  pump(player, 60);
  groups.forEach((g, i) =>
    approx(g.posY.getCurrentPosition(), targets[i], 1e-6, `第 ${i} 行落位后应保持不动`),
  );
});

test('entrance settle waits for measurements and falls back when forced', () => {
  const settled = [];
  const player = new LyricPlayerCore(
    { onGroupsChanged: () => settled.push(player.settleEntrance()) },
    { now: () => 0 },
  );
  player.setEnableAutoSeekDetection(false);
  player.setSize(800, 1000);
  player.setLyricLines(
    [
      { startTime: 0, endTime: 4000, words: [{ startTime: 0, endTime: 4000, word: 'a' }] },
      { startTime: 4000, endTime: 8000, words: [{ startTime: 4000, endTime: 8000, word: 'b' }] },
      { startTime: 8000, endTime: 12000, words: [{ startTime: 8000, endTime: 12000, word: 'c' }] },
    ],
    0,
  );

  // 渲染层尚未上报任何测量：不落位，行保持在入场初始位置
  assert.deepEqual(settled, [false]);
  assert.equal(player.layoutCalculator.unmeasuredCount, 3);
  for (const g of player.currentLyricGroups)
    assert.equal(g.posY.getCurrentPosition(), 2000, '未齐备时不得提前落位');

  // 等待超时：未测行按估算高度强制落位
  assert.equal(player.settleEntrance(true), true);
  const groups = player.currentLyricGroups;
  const estimated = groups.map((g) => g.posY.targetPosition);
  assert.deepEqual(
    groups.map((g) => g.posY.getCurrentPosition()),
    estimated,
    '强制落位应把全部行钉在估算排版的target',
  );

  // 迟到的测量照常重排：目标更新，弹簧从落位点飞向新目标
  player.setGroupMeasured(0, 800, 160);
  assert.notEqual(groups[2].posY.targetPosition, estimated[2], '首行变高后其后各行目标下移');
  assert.equal(groups[2].posY.getCurrentPosition(), estimated[2], '重排不瞬移：当前位仍在原落位点');
  pump(player, 60);
  approx(
    groups[2].posY.getCurrentPosition(),
    groups[2].posY.targetPosition,
    0.5,
    '迟到的测量应经弹簧动画收敛到新目标',
  );
});
