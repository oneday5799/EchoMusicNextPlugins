import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INK_SAMPLES_MIN,
  INK_STRIDE,
  INK_THRESHOLD,
  INK_WEIGHT_MIN,
  INSTANCE_BYTES,
  INSTANCE_FLOATS,
  inkProfile,
  judgeInk,
  measureInk,
  planFrame,
} from '../plugins/apple-music-style/qml/amll/base/gpu-frame.mjs';
import {
  BEHIND,
  BUDGET_FRACTION,
  MAX_AHEAD,
  POOL_TEXELS,
  importOrder,
  inkEstimate,
  planWindow,
} from '../plugins/apple-music-style/qml/amll/base/gpu-leases.mjs';

const VIEW = { width: 800, height: 600 };

// 单行两字形（同一页）的基线夹具
function lineFixture(page = '1/0') {
  return {
    origin: [10, 20],
    alpha: 1,
    dim: [1, 1, 1, 0.15],
    played: [1, 1, 1, 1],
    glyphs: [
      {
        quad: [0, 5, 40, 50],
        text: [0, 40, 5, 55],
        uv: [0, 0, 0.25, 0.5],
        bandCenter: 30,
        fade: 20,
        alpha: 1,
        haloRadius: 3,
        haloOpacity: 0.4,
        page,
      },
      {
        quad: [45, 5, 36, 50],
        text: [45, 81, 5, 55],
        uv: [0.25, 0, 0.2, 0.5],
        bandCenter: 70,
        fade: 20,
        alpha: 1,
        haloRadius: 0,
        haloOpacity: 0,
        page,
      },
    ],
  };
}

test('实例布局常量与 shader location 对齐（8×vec4）', () => {
  assert.equal(INSTANCE_FLOATS, 32);
  assert.equal(INSTANCE_BYTES, 128);
});

// 远行模糊须在 shader 里做真高斯：mip 级只是降采样源，单 tap 双线性放大
// 1/4、1/8 级 = 马赛克（实机「非播放行有锯齿像马赛克」根因）
test('loc7 打包行模糊 σ（逻辑 px）；缺省/非法落 0 = 锐利单 tap', () => {
  const line = lineFixture();
  line.blur = 3;
  const plan = planFrame([line], VIEW.width, VIEW.height);
  assert.deepEqual(Array.from(plan.data.slice(28, 32)), [3, 0, 0, 0]);
  assert.equal(plan.data[INSTANCE_FLOATS + 28], 3);
  for (const bad of [undefined, NaN, -2]) {
    line.blur = bad;
    assert.equal(planFrame([line], VIEW.width, VIEW.height).data[28], 0, `blur=${String(bad)}`);
  }
});

test('视口剔除余量含模糊外扩（3σ）：模糊尾部入屏的字形不被丢弃', () => {
  const line = lineFixture();
  line.glyphs[0].quad = [-60, 5, 40, 50];
  line.glyphs[0].text = [-60, -20, 5, 55];
  // origin 10 − 60 + 40 = −10：锐利时整盒出界
  assert.equal(planFrame([line], VIEW.width, VIEW.height).count, 1);
  // σ=5 外扩 15px：右缘 −10 + 15 > 0 → 保留
  line.blur = 5;
  assert.equal(planFrame([line], VIEW.width, VIEW.height).count, 2);
});

test('打包字段按 location 顺序落位（quad/uv/origin/band/text/played/dim）', () => {
  const plan = planFrame([lineFixture()], VIEW.width, VIEW.height);
  assert.equal(plan.count, 2);
  assert.equal(plan.data.length, 2 * INSTANCE_FLOATS);
  assert.equal(plan.passes.length, 1);
  assert.deepEqual(plan.passes[0], { key: '1/0', first: 0, count: 2 });
  // Float32 存储：期望值经 fround 对齐（0.4 → 0.4000000059…）
  const f = (values) => values.map((value) => Math.fround(value));
  const o = 0;
  // loc0 quad
  assert.deepEqual(Array.from(plan.data.slice(o, o + 4)), [0, 5, 40, 50]);
  // loc1 uv
  assert.deepEqual(Array.from(plan.data.slice(o + 4, o + 8)), [0, 0, 0.25, 0.5]);
  // loc2 origin + 行 alpha + haloOpacity
  assert.deepEqual(Array.from(plan.data.slice(o + 8, o + 12)), f([10, 20, 1, 0.4]));
  // loc3 band：带心/软边/字形 alpha/辉光半径
  assert.deepEqual(Array.from(plan.data.slice(o + 12, o + 16)), [30, 20, 1, 3]);
  // loc4 text（未缩放求值域）
  assert.deepEqual(Array.from(plan.data.slice(o + 16, o + 20)), [0, 40, 5, 55]);
  // loc5 played / loc6 dim
  assert.deepEqual(Array.from(plan.data.slice(o + 20, o + 24)), [1, 1, 1, 1]);
  assert.deepEqual(Array.from(plan.data.slice(o + 24, o + 28)), f([1, 1, 1, 0.15]));
  // 第二实例起点对齐 stride
  assert.equal(plan.data[INSTANCE_FLOATS], 45);
});

test('按图集页分组 pass，同页实例连续，firstInstance 指向区段', () => {
  const first = lineFixture('a/0');
  const second = lineFixture('b/0');
  const plan = planFrame([first, second], VIEW.width, VIEW.height);
  assert.equal(plan.count, 4);
  assert.equal(plan.passes.length, 2);
  assert.deepEqual(plan.passes[0], { key: 'a/0', first: 0, count: 2 });
  assert.deepEqual(plan.passes[1], { key: 'b/0', first: 2, count: 2 });
  // 同页实例在缓冲中连续：pass 1 起点 = 第二页首实例的 quad.x
  assert.equal(plan.data[2 * INSTANCE_FLOATS], 0);
});

test('视口剔除：整盒出界（含 margin）被丢弃，跨边界保留', () => {
  const line = lineFixture();
  line.glyphs.push({
    quad: [1000, 0, 40, 50],
    text: [1000, 1040, 0, 50],
    uv: [0, 0, 0.1, 0.1],
    bandCenter: 0,
    fade: 20,
    alpha: 1,
    haloRadius: 0,
    haloOpacity: 0,
    page: '1/0',
  });
  // origin 10 + quad 1000 = 1010 ≥ 800 + margin 2 → 剔除
  const plan = planFrame([line], VIEW.width, VIEW.height, 2);
  assert.equal(plan.count, 2);
  // 部分越界（右缘 801 < 802）保留
  const partial = lineFixture();
  partial.glyphs[1].quad = [780, 5, 30, 50];
  const kept = planFrame([partial], VIEW.width, VIEW.height, 2);
  assert.equal(kept.count, 2);
});

test('空行 / 空字形 / 无效墨盒安全跳过', () => {
  const plan = planFrame(
    [
      null,
      { origin: [0, 0], glyphs: [] },
      { origin: [0, 0], glyphs: [null, { quad: [0, 0, 0, 0], page: 'p' }] },
      lineFixture(),
    ],
    VIEW.width,
    VIEW.height,
  );
  assert.equal(plan.count, 2);
  assert.equal(plan.passes.length, 1);
});

test('非有限输入落 0（宿主对提交数据做有限性校验）', () => {
  const line = lineFixture();
  line.origin = [NaN, Infinity];
  line.glyphs[0].bandCenter = NaN;
  const plan = planFrame([line], VIEW.width, VIEW.height);
  assert.deepEqual(Array.from(plan.data.slice(8, 10)), [0, 0]);
  assert.equal(plan.data[12], 0);
});

// GPU 路径须应用组缩放（非活动行 97%），否则两路交接时行宽会跳。缩放只
// 作用于墨盒：原点已是缩放后的行原点，遮罩域按未缩放文本坐标求值
test('行缩放：墨盒乘 scale，原点与遮罩域不变', () => {
  const line = lineFixture();
  line.scale = 0.97;
  const plan = planFrame([line], VIEW.width, VIEW.height);
  const f = (values) => values.map((value) => Math.fround(value));
  assert.deepEqual(Array.from(plan.data.slice(0, 4)), f([0, 4.85, 38.8, 48.5]));
  assert.deepEqual(Array.from(plan.data.slice(8, 10)), [10, 20]);
  assert.deepEqual(Array.from(plan.data.slice(12, 14)), [30, 20]);
  assert.deepEqual(Array.from(plan.data.slice(16, 20)), [0, 40, 5, 55]);
  assert.deepEqual(
    Array.from(plan.data.slice(INSTANCE_FLOATS, INSTANCE_FLOATS + 4)),
    f([43.65, 4.85, 34.92, 48.5]),
  );
  // uv 步长（辉光 tap 用）不随缩放改写
  assert.deepEqual(Array.from(plan.data.slice(4, 8)), [0, 0, 0.25, 0.5]);
});

test('行缩放：缺省/非正/非有限一律按 1（旧调用方输出不变）', () => {
  for (const bad of [undefined, 0, -1, NaN, Infinity, '0.5']) {
    const line = lineFixture();
    line.scale = bad;
    const plan = planFrame([line], VIEW.width, VIEW.height);
    assert.deepEqual(Array.from(plan.data.slice(0, 4)), [0, 5, 40, 50], `scale=${String(bad)}`);
  }
});

test('行缩放：视口剔除按缩放后的墨盒判定', () => {
  const line = lineFixture();
  line.glyphs[0].quad = [790, 5, 40, 50];
  line.glyphs[0].text = [790, 830, 5, 55];
  // 未缩放右缘 10 + 790 + 40 = 840 > 800 → 剔除
  assert.equal(planFrame([line], VIEW.width, VIEW.height).count, 1);
  // 缩到 0.5：右缘 10 + 395 + 20 = 425 → 保留
  line.scale = 0.5;
  assert.equal(planFrame([line], VIEW.width, VIEW.height).count, 2);
});

// ---- 墨源租约窗口规划（宿主墨池 8 页 × 1024²，租约存续期间墨被钉住）----

test('墨池常量与宿主 GlyphRun.h 一致，预算留出余量', () => {
  assert.equal(POOL_TEXELS, 8 * 1024 * 1024);
  assert.ok(BUDGET_FRACTION > 0.25 && BUDGET_FRACTION < 0.5);
  // 典型行（800×60 逻辑 px）下预算至少容纳约十行——常量调得离谱时在此暴露
  const dpr2 = inkEstimate(800, 60, 2);
  assert.ok((POOL_TEXELS * BUDGET_FRACTION) / dpr2 >= 10);
});

test('inkEstimate：宽 × 高 × dpr² × 四级 mip × 打包余量；非法入参归一', () => {
  const exact = 800 * 60 * (1 + 1 / 4 + 1 / 16 + 1 / 64) * 1.25;
  assert.equal(inkEstimate(800, 60, 1), exact);
  assert.equal(inkEstimate(800, 60, 2), exact * 4);
  assert.equal(inkEstimate(0, 60, 1), 0);
  assert.equal(inkEstimate(NaN, 60, 1), 0);
  assert.equal(inkEstimate(800, -1, 1), 0);
  assert.equal(inkEstimate(800, 60, 0), exact);
  assert.equal(inkEstimate(800, 60, NaN), exact);
  assert.ok(inkEstimate(1600, 60, 1) > inkEstimate(800, 60, 1));
});

test('planWindow：整曲装得下则全借（此后换行零切换）', () => {
  assert.deepEqual(planWindow(30, 0, 29, 40), { lo: 0, hi: 30, full: true });
  assert.deepEqual(planWindow(30, 5, 9, 30), { lo: 0, hi: 30, full: true });
  // 容量恰等于行数、可见范围未给出也照常全借
  assert.deepEqual(planWindow(30, -1, -1, 30), { lo: 0, hi: 30, full: true });
});

test('planWindow：装不下时围绕可见范围滑动，窗口恒为容量大小', () => {
  // 中段：可见 [50,55]，容量 20 → 后方 4、前方 10
  assert.deepEqual(planWindow(100, 50, 55, 20), { lo: 46, hi: 66, full: false });
  // 曲首：后方无处可留，额度全部顺延给前方
  assert.deepEqual(planWindow(100, 0, 5, 20), { lo: 0, hi: 20, full: false });
  // 曲尾：前方到头，额度全部顺延给后方
  assert.deepEqual(planWindow(100, 94, 99, 20), { lo: 80, hi: 100, full: false });
  // 远离两端时前方最多多备 MAX_AHEAD、后方最多 BEHIND，用不完的额度不硬塞
  const capped = planWindow(1000, 500, 500, 60);
  assert.deepEqual(capped, { lo: 500 - BEHIND, hi: 501 + MAX_AHEAD, full: false });
  // 不越界
  for (const [first, last] of [
    [0, 0],
    [0, 99],
    [99, 99],
    [40, 60],
  ]) {
    const plan = planWindow(100, first, last, 25);
    assert.ok(plan.lo >= 0 && plan.hi <= 100, `${first}-${last}`);
    assert.ok(plan.lo <= first && plan.hi > last, `${first}-${last}: 可见范围须在窗口内`);
    // 可见行自身超过容量时只覆盖可见行，其余情形窗口不超过容量
    const bound = Math.max(25, last - first + 1);
    assert.ok(plan.hi - plan.lo <= bound, `${first}-${last}: 不得超出容量`);
  }
});

test('planWindow：可见范围自身占满容量时只覆盖可见行', () => {
  assert.deepEqual(planWindow(100, 10, 40, 20), { lo: 10, hi: 41, full: false });
  assert.deepEqual(planWindow(100, 10, 40, 31), { lo: 10, hi: 41, full: false });
  assert.deepEqual(planWindow(5, 0, 4, 0), { lo: 0, hi: 5, full: false });
});

test('planWindow：行数非正或可见范围非法时返回 null（调用方维持现状）', () => {
  assert.equal(planWindow(0, 0, 0, 20), null);
  assert.equal(planWindow(-3, 0, 0, 20), null);
  assert.equal(planWindow(NaN, 0, 0, 20), null);
  assert.equal(planWindow(100, -1, -1, 20), null);
  assert.equal(planWindow(100, 30, 10, 20), null);
  assert.equal(planWindow(100, 98, 100, 20), null);
  assert.equal(planWindow(100, 10.5, 12, 20), null);
});

test('importOrder：离可见范围近的先借，可见行当帧就要；不修改入参', () => {
  const indices = [14, 3, 11, 9, 10, 12];
  assert.deepEqual(importOrder(indices, 10, 10), [10, 11, 9, 12, 14, 3]);
  assert.deepEqual(indices, [14, 3, 11, 9, 10, 12]);
  // 前方（播放方向）先于后方
  assert.deepEqual(importOrder([7, 3], 5, 5), [7, 3]);
  assert.deepEqual(importOrder([8, 2], 5, 5), [8, 2]);
  // 可见范围内的行与首行等距时按下标升序，结果稳定
  assert.deepEqual(importOrder([13, 11, 12], 10, 14), [11, 12, 13]);
  assert.deepEqual(importOrder([], 10, 10), []);
});

// ---- 接管自检：墨带与着墨采样（纯数据；渲染器据此核对回读的输出纹理）----
//
// 实机上「每个 pass 都清屏」的缺陷里，帧结构（实例数/pass 清单）完全正常，
// 只有输出纹理不对。这些函数是「输出上到底有没有墨」的那把尺。

test('planFrame.bands：只计实际产出实例的墨盒，weight = 行透明度 × 暗/亮两色较低的 alpha', () => {
  const line = lineFixture();
  // 无 line 字段的调用方：墨带认帧对象本身
  const [band] = planFrame([line], VIEW.width, VIEW.height).bands;
  assert.equal(band.line, line);
  assert.equal(band.top, 25); // origin.y 20 + quad.y 5
  assert.equal(band.bottom, 75); // 20 + 5 + 50
  assert.equal(band.weight, 0.15);
  // 有 line 字段（gpuFrameData 的行视图）：跨帧比对认它
  const view = { id: 'line-view' };
  line.line = view;
  assert.equal(planFrame([line], VIEW.width, VIEW.height).bands[0].line, view);
  // 行透明度是乘数
  line.alpha = 0.5;
  line.played = [1, 1, 1, 0.4];
  assert.equal(planFrame([line], VIEW.width, VIEW.height).bands[0].weight, 0.075);

  // 被视口剔除的字形不计；整行出界则没有墨带
  const mixed = lineFixture();
  mixed.glyphs.push({
    quad: [100, 900, 40, 50],
    text: [100, 140, 900, 950],
    uv: [0, 0, 0.1, 0.1],
    bandCenter: 0,
    fade: 20,
    alpha: 1,
    haloRadius: 0,
    haloOpacity: 0,
    page: '1/0',
  });
  assert.deepEqual(planFrame([mixed], VIEW.width, VIEW.height).bands, [
    { line: mixed, top: 25, bottom: 75, weight: 0.15 },
  ]);
  mixed.origin = [10, 900];
  assert.deepEqual(
    [
      planFrame([mixed], VIEW.width, VIEW.height).count,
      planFrame([mixed], VIEW.width, VIEW.height).bands,
    ],
    [0, []],
  );
  // 按首次出现顺序，每行一条
  const plan = planFrame([lineFixture('a/0'), lineFixture('b/0')], VIEW.width, VIEW.height);
  assert.equal(plan.bands.length, 2);
  assert.notEqual(plan.bands[0].line, plan.bands[1].line);
});

// 小幅 RGBA8 图：按行着墨（每行四个通道写同一个值，模拟预乘输出）
function paintRow(bytes, width, row, value, channel = null) {
  for (let x = 0; x < width; ++x) {
    const at = (row * width + x) * 4;
    if (channel === null) bytes.fill(value, at, at + 4);
    else bytes[at + channel] = value;
  }
}

test('measureInk：墨带内步长 2 采样、上下缘各收进 1px、任一通道超过阈值即着墨', () => {
  const width = 16;
  const height = 8;
  const bytes = new Uint8Array(width * height * 4);
  // 第 3 行整行 38（未唱墨本体 15% 白、满行透明度的预乘输出）
  paintRow(bytes, width, 3, 38);
  // 第 5 行只有 alpha 通道「阈值 + 1」：超过才算
  paintRow(bytes, width, 5, INK_THRESHOLD + 1, 3);
  // 第 7 行恰好等于阈值：不算
  paintRow(bytes, width, 7, INK_THRESHOLD);
  const image = { bytes, width, height, yUp: false, scale: 1 };
  // 墨带 [2,7)：行 3、5 各 8 个采样（x = 0,2,…,14）
  assert.deepEqual(measureInk(image, [{ top: 2, bottom: 7 }]), [16]);
  // 放进第 7 行也不多算
  assert.deepEqual(measureInk(image, [{ top: 2, bottom: 8 }]), [16]);
  // 上下缘收进：墨带恰为第 3 行 [3,4) 时采样行是空的
  assert.deepEqual(measureInk(image, [{ top: 3, bottom: 4 }]), [0]);
  // 越出图像的部分不计
  assert.deepEqual(
    measureInk(image, [
      { top: -5, bottom: 2 },
      { top: 20, bottom: 30 },
      { top: -9, bottom: -1 },
    ]),
    [0, 0, 0],
  );
  assert.equal(INK_STRIDE, 2);
  assert.equal(INK_THRESHOLD, 3);
  // 最淡的可检行（权重下限）经最重一档模糊（8×8 盒滤波，孤立细笔画剩两成）
  // 后笔画像素仍有 4-5：阈值必须压在它下面，免得把「淡而模糊」当成没画
  const blurred = Math.floor(255 * INK_WEIGHT_MIN * 0.2);
  assert.ok(blurred > INK_THRESHOLD, `模糊后的淡墨 ${blurred} 须高于阈值 ${INK_THRESHOLD}`);
});

test('measureInk：yUp 时首行在底（Vulkan/OpenGL），scale 按物理像素折算', () => {
  // 16×8，首行在底：缓冲区第 4 行 = 图像自上而下的第 3 行
  const width = 16;
  const bytes = new Uint8Array(width * 8 * 4);
  paintRow(bytes, width, 4, 38);
  assert.deepEqual(
    measureInk({ bytes, width, height: 8, yUp: true, scale: 1 }, [{ top: 2, bottom: 7 }]),
    [8],
  );
  assert.deepEqual(
    measureInk({ bytes, width, height: 8, yUp: false, scale: 1 }, [{ top: 2, bottom: 7 }]),
    [0],
  );
  // 32×16 的 2 倍图：逻辑墨带 [1,3) → 物理行 2..5，收进 1px 后采行 3
  const wide = new Uint8Array(32 * 16 * 4);
  paintRow(wide, 32, 3, 38);
  const big = { bytes: wide, width: 32, height: 16, yUp: false, scale: 2 };
  assert.deepEqual(measureInk(big, [{ top: 1, bottom: 3 }]), [16]);
  assert.deepEqual(measureInk(big, [{ top: 2, bottom: 3 }]), [0]);
});

test('judgeInk：空墨带给出下标；行序与报告相反时按相反行序复核，不冤判', () => {
  // 两行字：逻辑 [2,10) 与 [22,30)，scale 1，自上而下画在缓冲区里（各 8 行墨）。
  // 宽 8、步长 2 ⇒ 每个采样行 4 个采样；上下缘各收进 1px ⇒ 每条带采 3 行
  const width = 8;
  const height = 48;
  const bytes = new Uint8Array(width * height * 4);
  const bands = [
    { top: 2, bottom: 10 },
    { top: 22, bottom: 30 },
  ];
  for (const band of bands)
    for (let row = band.top; row < band.bottom; ++row) paintRow(bytes, width, row, 40);
  const straight = judgeInk({ bytes, width, height, yUp: false, scale: 1 }, bands);
  assert.deepEqual(straight, { counts: [12, 12], blank: [] });
  // 宿主报告 yUp（首行在底）而画面其实是自上而下的：按报告的行序第一条带
  // 落在没墨的地方，翻转复核后两条都有墨 → 不冤判
  assert.deepEqual(measureInk({ bytes, width, height, yUp: true, scale: 1 }, bands), [0, 8]);
  const misreported = judgeInk({ bytes, width, height, yUp: true, scale: 1 }, bands);
  assert.deepEqual(misreported, { counts: [12, 12], blank: [] });
  // 真的没画（第一条带不在输出上）：翻转也救不回来
  const missing = Uint8Array.from(bytes);
  for (let row = 2; row < 10; ++row) paintRow(missing, width, row, 0);
  assert.deepEqual(judgeInk({ bytes: missing, width, height, yUp: false, scale: 1 }, bands), {
    counts: [0, 12],
    blank: [0],
  });
  assert.deepEqual(
    judgeInk({ bytes: missing, width, height, yUp: true, scale: 1 }, bands).blank,
    [0],
  );
  // 全空
  const empty = new Uint8Array(width * height * 4);
  assert.deepEqual(judgeInk({ bytes: empty, width, height, yUp: false, scale: 1 }, bands), {
    counts: [0, 0],
    blank: [0, 1],
  });
  assert.ok(INK_SAMPLES_MIN < 12);
  assert.ok(INK_SAMPLES_MIN > 4, '一个采样行的墨不够，免得把邻行出界的笔画当成本行');
});

test('inkProfile：自上而下按高度均分的着墨采样数（步长 8）', () => {
  // 16×16：每 8 行采一行（每行 x = 0, 8 两个采样）。采样行固定在缓冲区，
  // yUp 只决定它算图像自上而下的第几行：首行在顶读缓冲区第 0、8 行，
  // 首行在底读第 15、7 行
  const width = 16;
  const topDown = new Uint8Array(width * 16 * 4);
  paintRow(topDown, width, 0, 40);
  paintRow(topDown, width, 8, 40);
  assert.deepEqual(inkProfile({ bytes: topDown, width, height: 16, yUp: false }, 2), [2, 2]);
  assert.deepEqual(inkProfile({ bytes: topDown, width, height: 16, yUp: true }, 2), [0, 0]);
  // 默认 16 份：落在第 0 与第 8 份
  assert.deepEqual(
    inkProfile({ bytes: topDown, width, height: 16, yUp: false }),
    [2, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0],
  );
  const bottomUp = new Uint8Array(width * 16 * 4);
  paintRow(bottomUp, width, 7, 40);
  paintRow(bottomUp, width, 15, 40);
  assert.deepEqual(inkProfile({ bytes: bottomUp, width, height: 16, yUp: true }, 2), [2, 2]);
  assert.deepEqual(inkProfile({ bytes: bottomUp, width, height: 16, yUp: false }, 2), [0, 0]);
  // 只有一行墨：剖面按行序归到上/下半（日志里「墨落在哪一段」才是真的）
  const lowest = new Uint8Array(width * 16 * 4);
  paintRow(lowest, width, 15, 40);
  assert.deepEqual(inkProfile({ bytes: lowest, width, height: 16, yUp: true }, 2), [2, 0]);
  const lower = new Uint8Array(width * 16 * 4);
  paintRow(lower, width, 7, 40);
  assert.deepEqual(inkProfile({ bytes: lower, width, height: 16, yUp: true }, 2), [0, 2]);
  const upper = new Uint8Array(width * 16 * 4);
  paintRow(upper, width, 0, 40);
  assert.deepEqual(inkProfile({ bytes: upper, width, height: 16, yUp: false }, 2), [2, 0]);
  const higher = new Uint8Array(width * 16 * 4);
  paintRow(higher, width, 8, 40);
  assert.deepEqual(inkProfile({ bytes: higher, width, height: 16, yUp: false }, 2), [0, 2]);
  // 恰为阈值不算着墨，高一个字节才算
  const faint = new Uint8Array(width * 16 * 4);
  paintRow(faint, width, 0, INK_THRESHOLD);
  paintRow(faint, width, 8, INK_THRESHOLD + 1);
  assert.deepEqual(inkProfile({ bytes: faint, width, height: 16, yUp: false }, 2), [0, 2]);
});

test('自检阈值自洽：可检权重下满覆盖的着墨至少是判定阈值的八倍', () => {
  // 预乘输出字节 = 255 × weight × 覆盖率；可检权重须让模糊后的笔画也稳稳过线
  assert.ok(255 * INK_WEIGHT_MIN >= 8 * INK_THRESHOLD);
  assert.ok(INK_WEIGHT_MIN < 0.15, '未唱墨本体（15% 白）在满行透明度下须可检');
  // 误伤与漏检的代价不对称：没画的墨带里是宿主清屏后的严格 0，阈值压得越低
  // 越不会把画对的行判成没画。普通未唱行（满行透明度 38）留出四倍余量给
  // 模糊与淡出
  assert.ok(INK_THRESHOLD <= 38 / 4);
});
