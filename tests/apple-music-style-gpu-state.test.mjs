import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import * as GpuFrame from '../plugins/apple-music-style/qml/amll/base/gpu-frame.mjs';
import * as GpuLeases from '../plugins/apple-music-style/qml/amll/base/gpu-leases.mjs';
import * as MaskAnimator from '../plugins/apple-music-style/qml/amll/base/mask-animator.mjs';

// AmlGpuRenderer 接管纪律的行为测试：把 QML 里的函数体原样切出来，挂到
// 一个带组件属性的模拟对象上执行（宿主 surface/租约/墨源/行全部是假对象）。
// 源码文本断言只能证明「某行代码在」，这里证明的是状态机在切歌重建、
// 租约失就绪、视口剔除、滑动窗口、持续出错等场景下真的按纪律行事。
//
// 核心不变式（实机「切歌后只剩底部一行」的教训）：被标记为 GPU 接管的行
//（gpuLeaseReady）当帧必须真的被画出来；标记为否的行由原生画。任何时刻
// 一行恰好落在其中一边，绝不允许「原生已隐身 + GPU 没画」。
// 「真的被画出来」分两层：帧里带了该行的实例（下面第一层断管不到的另一
// 层：实例提交了，宿主却没把它留在屏幕上）。所以假 surface 不再只收帧，
// 而是像宿主帧循环那样真的光栅化——清屏的 surface pass 先清空工作目标，
// load 的 pass 叠加——并支持回读输出纹理：渲染器的接管自检靠它核对。
const RENDERER_URL = new URL(
  '../plugins/apple-music-style/qml/amll/AmlGpuRenderer.qml',
  import.meta.url,
);
const GLYPHS_PER_LINE = 3;
const FRAME_MS = 16;
// 假行高：12 行恰好铺满 600px 视口（行位置随 view.scroll 滚动）
const ROW = 50;
const VIEW_WIDTH = 800;
const VIEW_HEIGHT = 600;

// 从 open（指向 '{'）起按花括号配平切出块内文本，跳过字符串与注释
function sliceBlock(source, open) {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    const n = source[i + 1];
    if (c === '/' && n === '/') {
      i = source.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (c === '/' && n === '*') {
      i = source.indexOf('*/', i + 2) + 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < source.length; i++) {
        if (source[i] === '\\') i++;
        else if (source[i] === c) break;
      }
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced block');
}

// 切出组件级函数（4 空格缩进的 `function name(...) {`），去掉参数/返回类型
// 注解；返回 [名称, 参数表, 函数体]
function componentFunctions(source) {
  const out = [];
  const re = /\n    function (\w+)\(([^)]*)\)(?::\s*\w+)?\s*\{/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    const params = m[2]
      .split(',')
      .map((part) => part.trim().split(':')[0].trim())
      .filter(Boolean);
    // QML 的 `as 类型` 强转只为静态检查服务，JS 里没有这个语法：剥掉
    //（运行期本就是动态类型）
    const body = sliceBlock(source, m.index + m[0].length - 1).replace(/\s+as\s+[A-Z]\w*/g, '');
    out.push([m[1], params, body]);
  }
  return out;
}

// 假租约：镜像宿主 EchoGpuGlyphAtlas 的可观察行为——dispose() 同步发一次
// changed，随后对象被删（任何属性访问都是 TypeError）
let leaseSeq = 0;
class FakeLease {
  constructor(events) {
    this.id = `lease${++leaseSeq}`;
    this.errorString = '';
    this.pages = [];
    this.handlers = [];
    this.events = events;
    this.live = true;
    this.value = false;
    this.deleted = false;
  }
  get active() {
    if (this.deleted) throw new TypeError('lease wrapper deleted');
    return this.live;
  }
  get ready() {
    if (this.deleted) throw new TypeError('lease wrapper deleted');
    return this.value;
  }
  get changed() {
    return { connect: (handler) => this.handlers.push(handler) };
  }
  // 宿主内部的存活判定（C++ 侧 QPointer + active()，不经过已删包装器）
  hostActive() {
    return !this.deleted && this.live;
  }
  // 宿主 publish：墨就绪，页资源生效
  publish(pages = 1) {
    this.value = true;
    this.pages = Array.from({ length: pages }, (_, i) => ({
      id: `${this.id}/page${i}`,
      active: true,
    }));
    this.events.push(`publish:${this.id}`);
    this.emit();
  }
  // 宿主重备/回收前的失就绪报告
  unpublish(error = '') {
    this.value = false;
    this.pages = [];
    this.errorString = error;
    this.emit();
  }
  emit() {
    for (const handler of this.handlers.slice()) handler();
  }
  dispose() {
    if (!this.live) throw new Error('dispose on inactive lease');
    this.live = false;
    this.value = false;
    this.pages = [];
    this.events.push(`dispose:${this.id}`);
    this.emit();
    this.deleted = true;
  }
}

// 假回读操作：镜像宿主 EchoPluginOperation（state 0..4 = Pending/Running/
// Succeeded/Failed/Canceled；终结时发 completed，其后不再发）
function makeOperation() {
  const handlers = [];
  const op = {
    state: 0,
    result: null,
    errorCode: '',
    errorMessage: '',
    // handlers 暴露给测试：宿主送达 completed = 逐个调用
    handlers,
    completed: { connect: (handler) => handlers.push(handler) },
    succeed(result) {
      op.state = 2;
      op.result = result;
      for (const handler of handlers) handler();
    },
    fail(errorCode, errorMessage) {
      op.state = 3;
      op.errorCode = errorCode;
      op.errorMessage = errorMessage;
      for (const handler of handlers) handler();
    },
  };
  return op;
}

function makeLine(index, view) {
  return {
    index,
    text: `line ${index}`,
    width: 800,
    textHeight: 60,
    font: { pixelSize: 48 },
    culled: false,
    gpuActive: true,
    __sweepCapable: true,
    gpuLeaseReady: false,
    dimColor: { r: 1, g: 1, b: 1, a: 0.15 },
    brightColor: { r: 1, g: 1, b: 1, a: 1 },
    scale: 1,
    gpuFrameData(lease) {
      if (!lease.ready) return null;
      return {
        line: this,
        glyphs: Array.from({ length: GLYPHS_PER_LINE }, (_, i) => ({
          quad: [i * 60, 0, 50, 50],
          text: [i * 60, i * 60 + 50, 0, 50],
          uv: [0, 0, 0.25, 0.5],
          bandCenter: i * 60 + 25,
          fade: 20,
          alpha: 1,
          haloRadius: 0,
          haloOpacity: 0,
          page: '0',
        })),
      };
    },
    mapToItem(item, x, y) {
      return { x: 10 + x * this.scale, y: index * ROW - view.scroll + y * this.scale };
    },
  };
}

// options.patch：改写渲染器源码后再切函数（复现已修掉的缺陷，验证自检能抓到）
// options.dpr：假窗口的设备像素比（输出纹理 = 逻辑尺寸 × dpr）
async function createHarness(t, { count = 12, autoReady = true, patch = null, dpr = 1 } = {}) {
  let source = await readFile(RENDERER_URL, 'utf8');
  if (patch) {
    const patched = patch(source);
    assert.notEqual(patched, source, 'patch 须真的改到渲染器源码');
    source = patched;
  }
  const events = [];
  const logs = [];
  const clock = { now: 1_000_000 };
  t.mock.method(Date, 'now', () => clock.now);

  // —— 假输出纹理：镜像宿主帧循环（GpuRhiRenderer.cpp render）——
  // 清屏的 surface pass 画到默认工作目标（每次 beginPass 先清空），load 的
  // pass 以保留内容的方式叠加；帧末合成到输出纹理（预乘 alpha、8 位）
  const texWidth = Math.ceil(VIEW_WIDTH * dpr);
  const texHeight = Math.ceil(VIEW_HEIGHT * dpr);
  const working = new Uint8Array(texWidth * texHeight * 4);
  let output = new Uint8Array(texWidth * texHeight * 4);
  let instanceData = new Float32Array(0);
  // 宿主 validateFrame：loadOp 只认 clear/load
  function rasterize(frame) {
    for (const pass of frame.passes) {
      if (!['clear', 'load'].includes(pass.loadOp ?? 'clear')) {
        graphics.errorMessage = 'Pass loadOp must be clear or load';
        return false;
      }
      if ((pass.type ?? 'render') !== 'render') continue;
      if ((pass.loadOp ?? 'clear') !== 'load') working.fill(0);
      if (pass.pipeline === 'clear-pipeline') continue;
      for (const draw of pass.draws ?? []) {
        // 实例所属的行：纹理绑定 → 租约 → 墨源（skipLines 用）
        const page = (pass.bindings ?? []).find((b) => b.kind === 'texture')?.resource;
        const lease = leasesById.get(page?.split('/page')[0]);
        const skipped = lease && surface.skipLines.has(lease.lineIndex);
        for (let i = 0; i < (draw.instances ?? 1); ++i) {
          if (skipped) continue;
          const o = (draw.firstInstance + i) * GpuFrame.INSTANCE_FLOATS;
          const d = instanceData;
          // 宿主着色器 + 合成的近似：预乘后的着墨字节 = 行透明度 × 暗色 alpha
          const value = Math.round(255 * d[o + 10] * d[o + 27]);
          // 字形笔画块：占墨盒中间一大块（留边 = 笔画的抗锯齿边缘与字腔）
          const px = (v) => Math.round(v * dpr);
          const left = Math.max(0, px(d[o + 8] + d[o] + d[o + 2] * 0.1));
          const right = Math.min(texWidth, px(d[o + 8] + d[o] + d[o + 2] * 0.9));
          const top = Math.max(0, px(d[o + 9] + d[o + 1] + d[o + 3] * 0.2));
          const bottom = Math.min(texHeight, px(d[o + 9] + d[o + 1] + d[o + 3] * 0.8));
          for (let y = top; y < bottom; ++y) {
            for (let x = left; x < right; ++x) {
              const at = (y * texWidth + x) * 4;
              working.fill(value, at, at + 4);
            }
          }
        }
      }
    }
    output.set(working);
    return true;
  }

  // —— 假宿主 ——
  // 宿主把每个资源按 cost() 计在 graphics 作用域的对象/字节预算上（上限见
  // EchoPluginGraphics.h 的 maxObjects 与 maxBytes），只有插件显式 dispose 或
  // context 退休才归还；到顶后 create* 直接返回 null。假宿主按同口径记账，
  // 否则「只 own 不 dispose」的泄漏在本夹具里永远全绿。writeBuffer 同样镜像
  // 宿主：对已退休资源返回 false
  const createdResources = [];
  let liveResources = 0;
  const graphics = {
    active: true,
    errorMessage: '',
    capabilities: { state: 'ready', instancing: true, backend: 'test' },
    // 用例可临时收紧来验预算到顶的降级；默认不设限
    objectLimit: Number.POSITIVE_INFINITY,
    objects: () => liveResources,
    created: createdResources,
    create(id) {
      if (liveResources >= graphics.objectLimit) {
        graphics.errorMessage = `Resource count exceeds ${graphics.objectLimit}`;
        return null;
      }
      liveResources += 1;
      const resource = {
        id,
        active: true,
        dispose() {
          // 宿主 EchoGpuResource::dispose 是幂等的（if (m_active) 才 retire）
          if (!resource.active) return;
          resource.active = false;
          liveResources -= 1;
          events.push(`dispose:${id}`);
        },
      };
      createdResources.push(resource);
      return resource;
    },
    createBuffer: () => graphics.create('buffer'),
    createSampler: () => graphics.create('sampler'),
    createRenderPipeline: (config) =>
      graphics.create(
        config.vertexShader === 'shaders/clear.vert.qsb' ? 'clear-pipeline' : 'pipeline',
      ),
    writeBuffer: (buffer, data) => {
      if (buffer && buffer.active !== true) return false;
      instanceData = new Float32Array(data);
      return true;
    },
  };
  const plugin = { active: true, graphics };
  // QML 的附加属性 `Item.Window.window`（同一窗口）
  const sharedWindow = {};
  const leasesById = new Map();
  // readbackMode：ok | inactive（readback 内同步拒绝）| error（渲染线程报错）
  //   | timeout（永不完成）| hdr（浮点格式）| flip（首行在底）| garbage（数据不完整）
  //   | text（数据不是 ArrayBuffer）
  const surface = {
    Window: { window: sharedWindow },
    status: { state: 'ready', available: true, reason: '' },
    frames: [],
    imports: [],
    rejectImports: false,
    acceptSubmit: true,
    readbackMode: 'ok',
    skipLines: new Set(),
    pending: [],
    lastInstances: () => instanceData,
    submit(frame) {
      events.push(`submit:${frame.passes.reduce((n, p) => n + p.draws.length, 0)}`);
      if (!this.acceptSubmit) return false;
      if (frame.passes.some((pass) => pass.type === 'render' && pass.draws.length === 0)) {
        graphics.errorMessage = 'A render pass requires 1..256 draws';
        return false;
      }
      if (!rasterize(frame)) return false;
      this.frames.push(frame);
      return true;
    },
    readback(resource, region = {}) {
      events.push('readback');
      if (this.readbackMode === 'inactive' || !this.status.available) {
        const op = makeOperation();
        op.fail('InvalidResource', 'Surface is inactive or resource is unavailable');
        return op;
      }
      const rect = {
        x: region.x ?? 0,
        y: region.y ?? 0,
        width: region.width ?? texWidth,
        height: region.height ?? texHeight,
      };
      const op = makeOperation();
      // 宿主：区域须落在纹理内（"GPU readback range exceeds resource"）
      if (
        !(rect.width > 0) ||
        !(rect.height > 0) ||
        rect.x + rect.width > texWidth ||
        rect.y + rect.height > texHeight
      ) {
        op.fail('InvalidResource', 'GPU readback range exceeds resource');
        return op;
      }
      this.pending.push({ op, rect });
      this.readbackRegion = rect;
      return op;
    },
    importGlyphAtlas(inkSource) {
      this.imports.push(inkSource.index);
      if (this.rejectImports) {
        graphics.errorMessage = 'Glyph atlas must belong to the same active plugin and window';
        return null;
      }
      // 宿主：先剔除已停用的租约，同一墨源仍有存活租约则复用
      //（EchoGpuSurface::importGlyphAtlas）
      const existing = inkSource.lease;
      if (existing && existing.hostActive()) return existing;
      const lease = new FakeLease(events);
      lease.lineIndex = inkSource.index;
      leasesById.set(lease.id, lease);
      inkSource.lease = lease;
      events.push(`import:${lease.id}:${inkSource.index}`);
      return lease;
    },
  };
  // 宿主渲染线程处理回读请求的那一帧：把输出纹理回传，GUI 线程随后收到
  // completed。timeout 模式下请求挂着（测试自行触发超时）
  function settle() {
    const held = [];
    for (const request of surface.pending) {
      const { op, rect } = request;
      const mode = surface.readbackMode;
      // timeout：请求一直挂着（宿主的 5 秒计时器由测试触发）
      if (mode === 'timeout') {
        held.push(request);
        continue;
      }
      if (mode === 'error') {
        op.fail('GraphicsError', 'Shared GPU resource or lease retired');
        continue;
      }
      const bytes = mode === 'hdr' ? 8 : 4;
      const data = new Uint8Array(rect.width * rect.height * bytes);
      for (let y = 0; y < rect.height; ++y) {
        // flip：首行在底的原生帧缓冲行序（Vulkan/OpenGL）
        const row = mode === 'flip' ? rect.y + rect.height - 1 - y : rect.y + y;
        const from = (row * texWidth + rect.x) * 4;
        data.set(output.subarray(from, from + rect.width * 4), y * rect.width * bytes);
      }
      op.succeed({
        // garbage：数据只有一半；text：类型不对（按字符串送来，全零的垃圾数据）
        data:
          mode === 'garbage'
            ? data.buffer.slice(0, data.byteLength / 2)
            : mode === 'text'
              ? '\u0000'.repeat(data.byteLength)
              : data.buffer,
        width: rect.width,
        height: rect.height,
        format: mode === 'hdr' ? 'rgba16f' : 'rgba8',
        level: 0,
        layer: 0,
        offset: 0,
        yUp: mode === 'flip',
      });
    }
    surface.pending = held;
  }
  const inks = { created: 0, destroyed: 0 };
  const sources = [];
  const inkSources = {
    itemAt(index) {
      return sources[index] ?? null;
    },
  };
  let inkCount = 0;
  Object.defineProperty(inkSources, 'count', {
    get: () => inkCount,
    set(value) {
      while (sources.length > value) {
        sources.pop();
        inks.destroyed++;
      }
      while (sources.length < value) {
        sources.push({
          index: sources.length,
          font: null,
          width: 0,
          height: 0,
          runs: [],
          lease: null,
          Window: { window: sharedWindow },
        });
        inks.created++;
      }
      inkCount = value;
    },
  });

  // —— 假行/视图 ——
  // gpuSelfChecks / gpuSelfCheckFailures：AmlLyricView 上的自检记账（跨实例）
  const view = {
    groupCount: count,
    lines: [],
    groups: [],
    scroll: 0,
    gpuSelfChecks: 0,
    gpuSelfCheckFailures: 0,
  };
  const setLines = (n) => {
    view.lines = Array.from({ length: n }, (_, i) => makeLine(i, view));
    view.groups = view.lines.map((line) => ({
      gpuLine: line,
      blur: 2,
      opacity: 1,
      edgeFade: 1,
    }));
    view.groupCount = n;
  };
  setLines(count);
  const groupAt = (index) => view.groups[index] ?? null;
  view.groupAt = groupAt;

  // —— 渲染器模拟对象：组件属性 + 原样切出的函数 ——
  const constants = {};
  for (const m of source.matchAll(/readonly property (?:int|real) (\w+): (\d+)\s*$/gm))
    constants[m[1]] = Number(m[2]);
  // console.log/warn 的多个实参并成一条（与 QML 侧日志一致）
  const quiet = {
    log: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
  };
  const screen = { devicePixelRatio: dpr };
  // 渲染器实例。切歌时 Loader 销毁重建渲染器，视图（及其自检记账）不变：
  // h.recreate() 复现这一点
  function buildRenderer() {
    const renderer = {
      plugin,
      view,
      flow: { live: true, scrollable: true },
      surface,
      inkSources,
      width: VIEW_WIDTH,
      height: VIEW_HEIGHT,
      failure: '',
      frameLogged: false,
      tornDown: false,
      submitStreak: 0,
      importFailures: 0,
      importFailingSince: 0,
      surfaceErrorReports: 0,
      surfaceErrorSince: 0,
      phase: constants.phaseIdle,
      leases: new Map(),
      releases: [],
      leaseToken: 0,
      tickCount: 0,
      holdSince: 0,
      progressAt: 0,
      liveNotBefore: 0,
      frameDirty: false,
      frameHasInk: false,
      visibleNow: [],
      churnTick: 0,
      churnMovedTick: 0,
      churnFirst: -2,
      churnLast: -2,
      broken: new Map(),
      texelBudget: GpuLeases.POOL_TEXELS * GpuLeases.BUDGET_FRACTION,
      capacity: 1,
      inkCount: 0,
      yieldLogged: 0,
      gpuResources: [],
      instanceBuffer: null,
      sampler: null,
      pipeline: null,
      clearPipeline: null,
      setupDone: false,
      bands: [],
      bandsStable: 0,
      checkOp: null,
      checkAttempts: 0,
      checkDone: false,
      mistrusted: false,
      ...constants,
      // 滚动抑制窗默认关：本模拟的可见范围由 scrollTo 显式搬动，多数用例要验的
      // 正是「窗口滑出就让位重借」本身，门开着会把它们全冻住。
      // h.churnGate(true) 单独把生产值开回来验证这道门
      churnQuietFrames: 0,
      instanceBytes: GpuFrame.INSTANCE_BYTES * constants.instanceCapacity,
    };
    // 墨源数量经 inkCount 属性落到假 Repeater 上
    Object.defineProperty(renderer, 'inkCount', {
      get: () => inkCount,
      set: (value) => {
        inkSources.count = value;
      },
    });
    // QML 里 `renderer` 是根对象的 id（不在属性作用域内）：显式注入
    for (const [name, params, body] of componentFunctions(source)) {
      renderer[name] = new Function(
        'GpuFrame',
        'GpuLeases',
        'Screen',
        'console',
        'renderer',
        `return function (${params.join(', ')}) { with (this) {${body}\n} };`,
      )(GpuFrame, GpuLeases, screen, quiet, renderer);
    }
    return renderer;
  }
  const renderer = buildRenderer();
  // Connections.onStatusChanged（12 空格缩进，读 renderer.*/surface.status）
  const statusMatch = /\n {12}function onStatusChanged\(\): void \{/.exec(source);
  assert.ok(statusMatch, '渲染器须有 surface.onStatusChanged 处理器');
  const statusBody = sliceBlock(source, statusMatch.index + statusMatch[0].length - 1);
  const onStatusChanged = new Function('renderer', 'surface', statusBody);

  const h = {
    renderer,
    surface,
    view,
    events,
    logs,
    clock,
    inks,
    graphics,
    constants,
    visible: () => view.lines.filter((line) => !line.culled),
    setLines,
    // 可见范围滚到 [first, last]：首行贴视口顶
    scrollTo(first, last = first) {
      for (const line of view.lines) line.culled = line.index < first || line.index > last;
      view.scroll = first * ROW;
    },
    // 开/关滚动抑制窗（开=生产值 churnQuietFrames）；切换时清掉窗口跟踪，
    // 免得上一段的移动状态残留
    churnGate(on) {
      const r = h.renderer;
      r.churnQuietFrames = on ? constants.churnQuietFrames : 0;
      r.churnFirst = -2;
      r.churnLast = -2;
      r.churnMovedTick = r.churnTick;
    },
    rebuild(n) {
      // AmlLyricView.notifyGroupsChanged：先通知渲染器，再清零/重建行视图
      h.renderer.holdForRebuild();
      setLines(n);
    },
    // 切歌：Loader 销毁旧渲染器、在同一视图上建新的
    recreate() {
      h.renderer.dispose();
      h.renderer = buildRenderer();
    },
    surfaceError() {
      surface.status = { state: 'error', available: true, reason: 'frame failed' };
      onStatusChanged(h.renderer, surface);
      surface.status = { state: 'ready', available: true, reason: '' };
    },
    // 输出纹理上一个逻辑 px 墨带内的着墨采样数（与渲染器自检同一把尺）
    ink(top, bottom) {
      return GpuFrame.measureInk(
        { bytes: output, width: texWidth, height: texHeight, yUp: false, scale: dpr },
        [{ top, bottom }],
      )[0];
    },
    // 在途回读（未完成）数量
    pendingReads: () => surface.pending.length,
    selfChecks: () =>
      logs
        .filter((entry) => entry.includes('GPU self-check'))
        .map((entry) => entry.replace(/^\[apple-music-style\] GPU self-check /, '')),
    // 一帧：ticker 推进 → renderFrame → 渲染线程处理回读；autoReady 模拟宿主
    // 在帧间完成备墨。settle: false 把回读押后到之后的 h.settle()
    tick({ ready = autoReady, settle: settleReads = true } = {}) {
      h.clock.now += FRAME_MS;
      h.renderer.renderFrame();
      if (ready)
        for (const entry of h.renderer.leases.values()) if (!entry.ready) readyLease(entry);
      if (settleReads) settle();
    },
    settle,
    // 推进到渲染器接管（或步数耗尽）
    takeOver(maxFrames = 60) {
      for (let i = 0; i < maxFrames && h.renderer.phase !== h.renderer.phaseLive; ++i) h.tick();
      assert.equal(h.renderer.phase, h.renderer.phaseLive, '渲染器应在限定帧数内接管');
    },
    // 推进到墨带静止并完成自检（或帧数耗尽）
    selfCheck(maxFrames = 30) {
      for (let i = 0; i < maxFrames && !h.renderer.checkDone && !h.renderer.mistrusted; ++i)
        h.tick();
      settle();
    },
    yields: () => h.logs.filter((entry) => entry.includes('GPU yield')).length,
    disposes: () => h.events.filter((e) => e.startsWith('dispose:')).length,
  };
  function readyLease(entry) {
    if (entry.lease.active && !entry.lease.ready) entry.lease.publish();
  }
  return h;
}

// 核心不变式：gpuLeaseReady 的行数 == 最近一次提交帧里的实例行数；
// 渲染器自认 live 时，那一帧必须真的带实例（不能是清屏帧）
function assertNoBlankFrame(h) {
  const leased = h.view.lines.filter((line) => line.gpuLeaseReady);
  for (const line of leased) {
    assert.ok(
      !line.culled && line.gpuActive && line.__sweepCapable,
      `被标记接管的行 ${line.index} 必须在屏且可交 GPU`,
    );
  }
  if (leased.length === 0) return;
  const last = h.surface.frames.at(-1);
  assert.ok(last, '有行被标记接管时本帧必须有提交');
  const instances = last.passes.reduce(
    (sum, pass) => sum + pass.draws.reduce((n, draw) => n + draw.instances, 0),
    0,
  );
  assert.equal(instances, leased.length * GLYPHS_PER_LINE, '接管行数与帧内实例数须一致');
  assert.equal(h.renderer.phase, h.renderer.phaseLive, '有接管行时渲染器须处于 live');
}

// 宿主每逢租约 publish/refresh/dispose 都 invalidateGlyphFrame() 清空已存帧，
// 空帧建出零个 pass、工作纹理不清却照常合成——上一次画进去的内容（上一首
// 的歌词）重新露出来。所以非 live 期每帧都要重申清屏帧：断言最近 n 帧全是
// 无绘制的清屏帧
function assertClearFrame(h, n, message) {
  const recent = h.surface.frames.slice(-n);
  assert.equal(recent.length, n, message);
  for (const frame of recent) {
    assert.ok(
      frame.passes.every((pass) => pass.pipeline === 'clear-pipeline'),
      message,
    );
    assert.ok(
      frame.passes.every((pass) => pass.loadOp === 'clear'),
      message,
    );
  }
  assert.equal(h.ink(0, VIEW_HEIGHT), 0, message);
}

function drawnLines(h) {
  return h.view.lines.filter((line) => line.gpuLeaseReady).map((line) => line.index);
}

function leasedIndices(h) {
  return [...h.renderer.leases.keys()].sort((a, b) => a - b);
}

test('切歌入场：首批未就绪即进入 preparing，整批就绪后一次接管，稳态零租约变动', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  // 行数 ≤ 容量：整曲全借
  assert.ok(renderer.texelBudget / GpuLeases.inkEstimate(800, 60, 1) >= 12);
  assert.equal(drawnLines(h).length, 0);
  assert.equal(renderer.phase, renderer.phaseIdle);

  // 首帧：借出 3 行、墨未就绪。回归：idle 起步的批次必须进入 preparing——
  // 早先停在 idle，下一帧按 idle 重开批次，让位期起点被清零，看门狗与
  // 整批超时永不触发（tests 侧「墨迟迟不就绪」场景直接卡死）
  h.tick();
  assert.equal(renderer.phase, renderer.phasePreparing);
  const holdSince = renderer.holdSince;
  assert.equal(holdSince, h.clock.now, '让位期起点 = 本帧');
  h.tick();
  assert.equal(renderer.holdSince, holdSince, '后续帧不得重开批次');
  assertClearFrame(h, 2, '让位期每帧重申清屏帧');
  assert.equal(drawnLines(h).length, 0, '备墨窗口期整页原生绘制');

  h.takeOver();
  assert.deepEqual(
    drawnLines(h),
    Array.from({ length: 12 }, (_, i) => i),
  );
  assertNoBlankFrame(h);

  // 稳态：20 帧内不借不放不清屏，每帧都带实例
  const imports = h.surface.imports.length;
  const disposes = h.disposes();
  const frames = h.surface.frames.length;
  for (let i = 0; i < 20; ++i) {
    h.tick();
    assertNoBlankFrame(h);
  }
  assert.equal(h.surface.imports.length, imports);
  assert.equal(h.disposes(), disposes);
  assert.equal(h.surface.frames.length, frames + 20);
  assert.ok(
    h.logs.some((entry) => entry.includes('GPU take-over') && entry.includes('(full)')),
    '整曲全借时须打 take-over 日志并标注 full',
  );
});

// 实机「非播放行有锯齿像马赛克」：旧版按模糊档直接选 1/4、1/8 mip 级单 tap
// 放大，没有任何真模糊。现在 σ 随实例进 shader（7×7 高斯），mip 级只为让
// σ ≤ 2 纹素（±3 tap 覆盖 ±1.5σ）而降采样——绝不能比这更粗
test('远行模糊：σ 随实例下发，mip 级按物理 σ 取最精细的 ≤ 2 纹素级', async (t) => {
  const h = await createHarness(t, { count: 12, dpr: 1.25 });
  const { renderer } = h;
  // AMLL 渲染端钳制 min(5, blur)
  assert.equal(renderer.blurSigma(0), 0);
  assert.equal(renderer.blurSigma(3), 3);
  assert.equal(renderer.blurSigma(9), 5);
  assert.equal(renderer.blurSigma(-1), 0);
  for (const dpr of [1, 1.25, 1.5, 2, 3]) {
    for (let sigma = 0; sigma <= 5; sigma += 0.25) {
      const level = renderer.blurLevel(sigma, dpr);
      assert.ok(level >= 0 && level <= 3, `dpr=${dpr} σ=${sigma}: 级 ${level} 越界`);
      const texels = (sigma * dpr) / 2 ** level;
      // 最粗一级兜底（σ 过大时）之外，σ 须落在 7×7 核能覆盖的 2 纹素内
      if (level < 3) assert.ok(texels <= 2 + 1e-9, `dpr=${dpr} σ=${sigma}: ${texels} 纹素`);
      // 最精细：再精细一级就超出核覆盖（避免无谓地降采样）
      if (level > 0) assert.ok(texels * 2 > 2, `dpr=${dpr} σ=${sigma}: 级 ${level} 过粗`);
    }
  }
  // 旧版病例：blur 3 在 dpr 1.25 时直接取 1/8 级（σ=0 的单 tap 放大）
  assert.equal(renderer.blurLevel(3, 1.25), 1);

  // 端到端：组 blur 经 renderFrame 打包到 loc7，行 σ = min(5, blur)
  h.view.groups[4].blur = 3;
  h.view.groups[5].blur = 8;
  h.takeOver();
  h.tick();
  const data = h.surface.lastInstances();
  const sigmas = new Map();
  for (let o = 0; o < data.length; o += GpuFrame.INSTANCE_FLOATS)
    sigmas.set(Math.round(data[o + 9] / ROW), data[o + 28]);
  assert.equal(sigmas.get(4), 3);
  assert.equal(sigmas.get(5), 5);
  assert.equal(sigmas.get(0), 2, '夹具缺省 blur 2');
});

test('surface 只在接管期可见：租约变动期宿主会合成未清的旧工作纹理', async () => {
  const source = await readFile(RENDERER_URL, 'utf8');
  const surfaceAt = source.indexOf('EchoGpuSurface {');
  const block = sliceBlock(source, source.indexOf('{', surfaceAt));
  const match = /\n {8}opacity: (.+)\n/.exec(block);
  assert.ok(match, 'EchoGpuSurface 须声明 opacity 绑定');
  const opacity = (phase) =>
    new Function('renderer', `return ${match[1]};`)({
      phase,
      phaseIdle: 0,
      phasePreparing: 1,
      phaseLive: 2,
    });
  assert.equal(opacity(2), 1, '接管期完全可见');
  for (const phase of [0, 1]) {
    const value = opacity(phase);
    // 宿主按 opacity ≤ 0 判定停呈现（回收墨、永不接管）：必须 > 0；又须低于
    // 8 位输出的一级，旧纹理露出也不可见
    assert.ok(value > 0, `phase ${phase}：不得为 0（宿主会停呈现）`);
    assert.ok(value * 255 < 1, `phase ${phase}：残留内容须不可见`);
  }
  assert.ok(!/\n {8}visible:/.test(block), 'surface 不得用 visible 隐藏（同样停呈现）');
});

test('切歌重建：先交还清屏，旧租约延后落定，墨源随后才跟随行数', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();
  const oldLeases = [...renderer.leases.values()].map((entry) => entry.lease);
  const submits = h.surface.frames.length;

  h.rebuild(6);
  // 通知即交还：新行视图全部原生，surface 已清屏
  assert.equal(drawnLines(h).length, 0);
  assert.equal(renderer.phase, renderer.phaseIdle);
  assert.equal(h.surface.frames.length, submits + 1, '重建须提交恰一次清屏帧');
  assert.equal(h.ink(0, VIEW_HEIGHT), 0, '输出纹理须清透明');
  // 旧租约此刻仍在（渲染线程可能还在画引用它们的上一帧），墨源未销毁
  assert.ok(oldLeases.every((lease) => lease.active));
  assert.equal(h.inks.destroyed, 0);
  assert.equal(renderer.inkCount, 12);

  h.tick();
  assert.ok(
    oldLeases.every((lease) => lease.active),
    '清屏帧同步之前不得 dispose',
  );
  assert.equal(h.surface.imports.length, 12, '旧租约落定前不借新墨');
  assert.equal(drawnLines(h).length, 0);
  assert.equal(renderer.phase, renderer.phasePreparing, '等落定的同时已进入让位期');

  h.tick();
  assert.ok(
    oldLeases.every((lease) => lease.deleted),
    '延后到期后 dispose',
  );
  assert.equal(renderer.inkCount, 6, '租约落定后墨源才跟随新行数');
  assert.equal(h.inks.destroyed, 6);
  // 回归（切歌时新旧歌词交替出现）：旧租约 dispose 与新租约 publish 都会让
  // 宿主清空已存帧并合成残留的工作纹理——接管前每一帧都必须重申清屏
  assert.equal(h.surface.frames.length, submits + 3, '接管前每帧重申清屏帧');
  assertClearFrame(h, 3, '接管前提交的只能是清屏帧');
  for (let i = 0; i < 3 && renderer.phase !== renderer.phaseLive; ++i) {
    const before = h.surface.frames.length;
    h.tick();
    if (renderer.phase !== renderer.phaseLive) {
      assert.equal(h.surface.frames.length, before + 1, '让位期每帧恰一次清屏');
      assertClearFrame(h, 1, '让位期只提交清屏帧');
    }
  }

  h.takeOver();
  assert.deepEqual(drawnLines(h), [0, 1, 2, 3, 4, 5]);
  assertNoBlankFrame(h);
  // 留下的墨源复用同一 GlyphRun，但拿到的是新租约（宿主只复用 active 的）
  assert.ok(
    [...renderer.leases.values()].every((entry) => !oldLeases.includes(entry.lease)),
    '重建后须借新租约',
  );
});

test('live 期租约失就绪（宿主重备）：同一次报告内整体交还并清屏，就绪后重新接管', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();
  const entry = renderer.leases.get(4);
  const submits = h.surface.frames.length;

  // 宿主（surface 恢复/重备）先报未就绪
  entry.lease.unpublish();
  assert.equal(drawnLines(h).length, 0, '未就绪报告内须全部交还原生');
  assert.equal(renderer.phase, renderer.phasePreparing);
  assert.ok(h.surface.frames.length > submits, '须同步提交清屏帧');
  assert.equal(h.ink(0, VIEW_HEIGHT), 0, '输出纹理须清透明');

  // 等待期：帧循环继续，行保持原生
  h.tick({ ready: false });
  h.tick({ ready: false });
  assert.equal(drawnLines(h).length, 0);
  assert.equal(renderer.failure, '');

  entry.lease.publish();
  h.takeOver();
  assertNoBlankFrame(h);
  assert.equal(renderer.failure, '');
});

test('视口剔除与滚回（整曲全借）：稳态不产生任何租约变动或让位', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();
  const imports = h.surface.imports.length;
  const disposes = h.disposes();
  const submits = h.surface.frames.length;
  const yields = h.yields();

  // 一半行滚出视口
  for (const line of h.view.lines.slice(0, 6)) line.culled = true;
  h.tick();
  assertNoBlankFrame(h);
  assert.deepEqual(drawnLines(h), [6, 7, 8, 9, 10, 11]);
  assert.equal(renderer.phase, renderer.phaseLive);
  assert.equal(h.surface.imports.length, imports);
  assert.equal(h.disposes(), disposes);

  // 滚回：墨一直在，当帧即被画（这正是「墨源集中持有」要保证的）
  for (const line of h.view.lines) line.culled = line.index >= 8;
  h.tick();
  assertNoBlankFrame(h);
  assert.deepEqual(drawnLines(h), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(renderer.phase, renderer.phaseLive);
  assert.equal(h.surface.imports.length, imports);
  assert.equal(h.disposes(), disposes);
  assert.equal(h.yields(), yields);
  assert.equal(h.surface.frames.length, submits + 2, '稳态每帧恰一次提交、无清屏');
});

// 实机「字体粗细调完毫无反应」（2026-12-20）：字重只改 QFont，CJK 下 advance
// 宽度几乎不变，失效判定只看 text/width 时租约永不作废——宿主按新字体重备的
// 墨永远进不来（暂停态 849→900 逐像素相同）。字体必须参与比较，且比较得按值：
// QML 每次读 line.font 都返回新的值包装，比引用会让每帧都判定过期、让位风暴。
test('字体变化作废借出的墨：改字重后让位重借，同值换绑不抖动', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();
  const sig = renderer.leases.get(0).font;
  assert.ok(typeof sig === 'string' && sig.length > 0, '借入时记下字体签名');

  const imports = h.surface.imports.length;
  const disposes = h.disposes();
  for (const line of h.view.lines) line.font = { pixelSize: 48 };
  for (let i = 0; i < 10; ++i) {
    h.tick();
    assertNoBlankFrame(h);
  }
  assert.equal(h.surface.imports.length, imports, '同值字体换绑不得重借');
  assert.equal(h.disposes(), disposes);

  for (const line of h.view.lines) line.font = { pixelSize: 48, weight: 300 };
  h.tick();
  assert.equal(renderer.phase, renderer.phasePreparing, '字重变了要让位重借');
  h.takeOver();
  assert.notEqual(renderer.leases.get(0).font, sig, '重借后记的是新字体签名');
  assert.equal(drawnLines(h).length, 12, '新墨就绪后照常全量接管：字体变化不能把行留在原生');
  assertNoBlankFrame(h);
  assert.ok(h.disposes() > disposes, '过期租约按让位纪律交还');
});

// 回归：把失效判定退回「只比 text/width」（修掉之前的样子）——同一场景下渲染器
// 毫无反应，租约一直带着旧字体，屏幕上永远是旧字重
function staleIgnoresFont(source) {
  return source.replace(/\n\s*\|\|\s*entry\.font !== fontSignature\(line\.font\);/, ';');
}

test('回归（字体不参与失效判定）：改字重不重借，行一直用旧墨', async (t) => {
  const h = await createHarness(t, { count: 12, patch: staleIgnoresFont });
  const { renderer } = h;
  h.takeOver();
  const imports = h.surface.imports.length;

  for (const line of h.view.lines) line.font = { pixelSize: 48, weight: 300 };
  for (let i = 0; i < 20; ++i) h.tick();
  assert.equal(h.surface.imports.length, imports, '旧版：字重变了也不重借');
  assert.equal(renderer.phase, renderer.phaseLive, '旧版：状态机根本不知道墨已过期');
});

test('全部行滚出视口（live）：只清屏一次，其后不提交；滚回当帧即画', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();
  const submits = h.surface.frames.length;
  const imports = h.surface.imports.length;

  for (const line of h.view.lines) line.culled = true;
  h.tick();
  assert.equal(drawnLines(h).length, 0, '滚出视口的行须撤下接管标记');
  assert.equal(h.surface.frames.length, submits + 1, 'surface 上有旧墨：恰清一次');
  assert.equal(h.ink(0, VIEW_HEIGHT), 0, '输出纹理须清透明');
  for (let i = 0; i < 10; ++i) {
    h.tick();
    assert.equal(h.surface.frames.length, submits + 1, '无墨可清时不逐帧提交空帧');
  }
  // 租约留在手里（不因滚出而丢）
  assert.equal(renderer.leases.size, 12);
  assert.equal(renderer.phase, renderer.phaseLive);

  for (const line of h.view.lines) line.culled = false;
  h.tick();
  assertNoBlankFrame(h);
  assert.equal(h.surface.frames.length, submits + 2);
  assert.equal(h.surface.imports.length, imports, '滚回不重借');
});

for (const [direction, first, next, shift] of [
  ['向下', 50, 70, 0],
  ['向上', 50, 30, -450],
]) {
  test(`快滚${direction}滑出租约窗口：边缘旧墨当帧清除，不等静止重借`, async (t) => {
    const h = await createHarness(t, { count: 100 });
    h.renderer.texelBudget = GpuLeases.inkEstimate(800, 60, 1) * 12;
    h.scrollTo(first, first + 2);
    h.view.scroll += shift;
    h.takeOver();
    assert.ok(h.ink(0, VIEW_HEIGHT) > 0, '起始输出纹理确实有歌词');
    const imports = h.surface.imports.length;
    h.churnGate(true);
    h.view.core = { scrollEngine: { isInteracting: true } };
    h.scrollTo(next, next + 2);
    for (let i = 0; i < 20; ++i) {
      h.tick();
      assert.equal(h.ink(0, VIEW_HEIGHT), 0, '滚动期间旧歌词不能钉在视口边缘');
      assert.equal(h.renderer.frameDirty, false, '清屏须通过宿主提交契约');
      assert.equal(h.surface.imports.length, imports, '清屏不重借租约');
    }
  });
}

test('GPU 清屏被拒：保留待清屏状态，下一帧重试并移除旧墨', async (t) => {
  const h = await createHarness(t, { count: 12 });
  h.takeOver();
  assert.ok(h.ink(0, ROW) > 0, '清屏前输出纹理确实含有歌词');
  h.scrollTo(20, 20);
  h.surface.acceptSubmit = false;
  h.tick();
  assert.equal(h.renderer.frameDirty, true, '被拒的清屏不能记作已完成');
  assert.equal(h.renderer.frameHasInk, true, '提交被拒时旧纹理仍有墨');
  h.surface.acceptSubmit = true;
  h.tick();
  assert.equal(h.renderer.frameDirty, false);
  assert.equal(h.renderer.frameHasInk, false);
  assert.equal(h.ink(0, ROW), 0, '重试成功后必须实际清掉旧墨');
});

test('无在屏行时不借墨：让位期挂起，行进视口后照常接管', async (t) => {
  const h = await createHarness(t, { count: 100 });
  const { renderer } = h;
  h.scrollTo(0, -1); // 全部滚出视口
  for (let i = 0; i < 5; ++i) h.tick();
  assert.equal(h.surface.imports.length, 0, '没有在屏行不得借墨');
  assert.equal(renderer.phase, renderer.phaseIdle);

  h.scrollTo(40, 45);
  h.takeOver();
  assert.deepEqual(drawnLines(h), [40, 41, 42, 43, 44, 45]);
  assertNoBlankFrame(h);
});

test('surface 帧级错误：按报告份数容忍，单次只让位并稳定后重新接管', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();

  h.surfaceError();
  assert.equal(drawnLines(h).length, 0, '出错报告后须全部交还原生');
  assert.equal(renderer.surfaceErrorReports, 1);
  assert.equal(renderer.failure, '', '单次帧错误不得锁存');

  // 稳定期内即使墨全就绪也不接管
  h.tick();
  h.tick();
  assert.equal(renderer.phase, renderer.phasePreparing);
  assert.equal(drawnLines(h).length, 0);
  h.takeOver();
  assertNoBlankFrame(h);
  assert.equal(renderer.failure, '');

  // 零星错误分散在时间窗外：计数清零，永不锁存
  for (let i = 0; i < 5; ++i) {
    h.clock.now += renderer.surfaceErrorWindowMs + 1;
    h.surfaceError();
    h.takeOver();
  }
  assert.equal(renderer.failure, '');

  // 时间窗内出错报告超过上限（每帧都错 ≈ 0.3 秒即达）才回退。先走出上一段
  // 的计数窗，从一个干净的窗口开始
  h.clock.now += renderer.surfaceErrorWindowMs + 1;
  for (let i = 0; i < renderer.surfaceErrorReportLimit; ++i) h.surfaceError();
  assert.equal(renderer.surfaceErrorReports, renderer.surfaceErrorReportLimit);
  assert.equal(renderer.failure, '', '恰好到上限仍不锁存');
  h.surfaceError();
  assert.equal(renderer.failure, 'frame failed');
  assert.ok(
    h.logs.some((entry) => entry.includes('GPU renderer disabled: frame failed')),
    '回退须留下可检索的日志',
  );
});

test('surface 暂停/未激活：交还原生且不提交；恢复后自动重新接管', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();
  h.surface.status.available = false;
  h.surface.status.state = 'suspended';
  const submits = h.surface.frames.length;
  h.tick();
  h.tick();
  assert.equal(drawnLines(h).length, 0);
  assert.equal(renderer.failure, '', '未激活是暂态，不得锁存');
  assert.equal(h.surface.frames.length, submits, 'surface 未在跑时不提交');
  // 宿主恢复：租约仍在手里，重新就绪后接管
  h.surface.status.available = true;
  h.surface.status.state = 'ready';
  h.takeOver();
  assertNoBlankFrame(h);
});

test('import 暂态被拒：按时间窗容忍（与帧率无关），拒绝解除后照常接管', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.surface.rejectImports = true;
  const frames = Math.floor((renderer.importRetryMs * 2) / 3 / FRAME_MS);
  for (let i = 0; i < frames; ++i) {
    h.tick();
    assert.equal(drawnLines(h).length, 0);
    assert.equal(renderer.failure, '');
  }
  assert.equal(renderer.phase, renderer.phasePreparing);
  assert.ok(
    renderer.importFailures > 3 * 40,
    '本场景的累计次数早已超过旧的 120 次预算——按次数计会在高刷/多行下提前锁存',
  );
  assert.ok(
    h.logs.some((entry) => entry.includes('importGlyphAtlas retry')),
    '被拒须留下含各前置状态的日志',
  );

  h.surface.rejectImports = false;
  h.takeOver();
  assertNoBlankFrame(h);
  assert.equal(renderer.failure, '');
});

test('import 持续被拒超过时间窗：锁存回退，行始终原生', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.surface.rejectImports = true;
  const frames = Math.ceil(renderer.importRetryMs / FRAME_MS) + 2;
  for (let i = 0; i < frames; ++i) {
    h.tick();
    assert.equal(drawnLines(h).length, 0);
  }
  assert.match(renderer.failure, /Glyph atlas must belong/);
  assert.ok(h.logs.some((entry) => entry.includes('GPU renderer disabled')));
  // 锁存后即使前置恢复也不再推进
  const imports = h.surface.imports.length;
  h.surface.rejectImports = false;
  for (let i = 0; i < 10; ++i) h.tick();
  assert.equal(h.surface.imports.length, imports);
});

test('提交持续被拒：让位并按连续次数容忍，超阈值才回退', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();
  h.surface.acceptSubmit = false;
  // 第一次被拒：交还并清屏（清屏帧同样被拒，但不再推进状态）
  h.tick();
  assert.equal(drawnLines(h).length, 0);
  assert.equal(renderer.failure, '');
  for (let i = 0; i < renderer.submitStreakLimit - 1; ++i) h.tick();
  assert.equal(renderer.failure, '', '恰好到阈值仍不回退');
  h.tick();
  assert.equal(renderer.failure, 'submit rejected repeatedly');
});

test('墨迟迟不就绪（个别行）：看门狗重借并计失败，达上限后该行留在原生、其余接管', async (t) => {
  const h = await createHarness(t, { count: 6, autoReady: false });
  const { renderer } = h;
  assert.equal(renderer.leases.size, 0);
  const start = h.clock.now;

  // 只让除 3 号外的租约就绪；3 号永不就绪
  const tickOthersReady = () => {
    h.tick({ ready: false });
    for (const [index, entry] of renderer.leases) if (index !== 3) entry.lease.publish();
  };
  for (let i = 0; i < 8; ++i) tickOthersReady();
  assert.equal(renderer.phase, renderer.phasePreparing);
  assert.deepEqual(leasedIndices(h), [0, 1, 2, 3, 4, 5]);
  assert.equal(drawnLines(h).length, 0, '整批未就绪：不接管');

  // 看门狗（400ms 无进展）：未就绪的租约被丢弃重借，并计一次失败
  h.clock.now += renderer.stallMs + 1;
  tickOthersReady();
  assert.equal(renderer.leases.has(3), false, '卡住的租约须被丢弃');
  assert.equal(renderer.broken.get(3), 1);
  assert.equal(renderer.broken.size, 1, '已就绪的行不计失败');
  // 释放落定 → 重借 → 再等满一个看门狗周期
  h.tick({ ready: false });
  h.tick({ ready: false });
  assert.ok(renderer.leases.has(3), '未达上限的行重借');
  h.clock.now += renderer.stallMs + 1;
  tickOthersReady();
  assert.equal(renderer.broken.get(3), 2);

  // 第三次：达上限，不再借它，其余行接管
  h.tick({ ready: false });
  h.tick({ ready: false });
  h.clock.now += renderer.stallMs + 1;
  tickOthersReady();
  assert.equal(renderer.broken.get(3), 3);
  h.takeOver();
  assert.deepEqual(drawnLines(h), [0, 1, 2, 4, 5]);
  assertNoBlankFrame(h);
  assert.equal(renderer.failure, '', '个别行不就绪不得锁存整个 GPU 路径');
  assert.ok(
    h.clock.now - start < renderer.holdTimeoutMs,
    '个别行卡住须在看门狗周期内退出，不拖到整批超时（实机约 1.3 秒）',
  );
  // 该行此后不再借
  const imports = h.surface.imports.filter((index) => index === 3).length;
  for (let i = 0; i < 10; ++i) h.tick({ ready: false });
  assert.equal(h.surface.imports.filter((index) => index === 3).length, imports);
});

test('墨迟迟不就绪（一个都没有）：整批放弃回 idle，不逐行空转', async (t) => {
  const h = await createHarness(t, { count: 12, autoReady: false });
  const { renderer } = h;
  const start = h.clock.now;
  // 备墨通道根本没在交付（例如墨源不可见）：看门狗 4 行一组地丢弃重借，
  // 整批超时后整窗计失败
  while (h.clock.now - start < renderer.holdTimeoutMs + renderer.stallMs * 3) h.tick();
  assert.equal(renderer.phase, renderer.phaseIdle, '放弃后回 idle');
  assert.equal(renderer.leases.size, 0);
  assert.equal(drawnLines(h).length, 0);
  assert.equal(renderer.failure, '', '放弃本批不等于 GPU 路径永久失效');
  for (let i = 0; i < renderer.view.groupCount; ++i)
    assert.equal(renderer.broken.get(i), renderer.brokenLimit, `行 ${i} 须达失败上限`);
  // 之后不再借
  const imports = h.surface.imports.length;
  for (let i = 0; i < 30; ++i) h.tick();
  assert.equal(h.surface.imports.length, imports);
  // 重建清空失败计数：备墨恢复后照常接管
  h.rebuild(4);
  for (let i = 0; i < 3; ++i) h.tick();
  assert.equal(h.surface.imports.length, imports + 4, '重建后重新借墨');
});

test('滑动窗口：容量不足时只借可见范围附近，滚出窗口才让位一次', async (t) => {
  const h = await createHarness(t, { count: 100, autoReady: false });
  const { renderer } = h;
  // 容量 12 行；可见范围 [50,55]
  renderer.texelBudget = GpuLeases.inkEstimate(800, 60, 1) * 12;
  h.scrollTo(50, 55);

  // 未给出租约时帧循环照常推进（看门狗会丢卡住的，故在每帧后放行就绪）
  const tickAllReady = () => {
    h.tick({ ready: false });
    for (const entry of renderer.leases.values()) entry.lease.publish();
  };
  for (let i = 0; i < 12 && renderer.phase !== renderer.phaseLive; ++i) tickAllReady();
  assert.equal(renderer.phase, renderer.phaseLive);
  assert.deepEqual(drawnLines(h), [50, 51, 52, 53, 54, 55]);
  assertNoBlankFrame(h);
  // 容量 12 = 可见 6 + 后方 3 + 前方 3
  assert.deepEqual(
    leasedIndices(h),
    Array.from({ length: 12 }, (_, i) => 47 + i),
  );

  // 播放推进到 [53,58]：仍在窗口内，稳态不让位、不动租约
  const yields = h.yields();
  const disposes = h.disposes();
  h.scrollTo(53, 58);
  h.tick();
  h.tick();
  assert.deepEqual(drawnLines(h), [53, 54, 55, 56, 57, 58]);
  assert.equal(renderer.phase, renderer.phaseLive);
  assert.equal(h.yields(), yields);
  assert.equal(h.disposes(), disposes);

  // 越过窗口：让位 → 释放窗口外 → 借入新窗口 → 重新接管，期间无空白
  h.scrollTo(56, 61);
  tickAllReady();
  assert.equal(renderer.phase, renderer.phasePreparing, '可见范围越过窗口须让位');
  assert.equal(drawnLines(h).length, 0);
  for (let i = 0; i < 40 && renderer.phase !== renderer.phaseLive; ++i) tickAllReady();
  assert.equal(renderer.phase, renderer.phaseLive);
  assert.deepEqual(drawnLines(h), [56, 57, 58, 59, 60, 61]);
  assertNoBlankFrame(h);
  assert.equal(h.yields(), yields + 1);
  assert.ok(h.disposes() > disposes, '让位期须释放窗口外的租约');
  assert.deepEqual(
    leasedIndices(h),
    Array.from({ length: 12 }, (_, i) => 53 + i),
  );
});

async function nativeInkGroup(view, mainView = { gpuDrawn: false, hasWordTiming: true }) {
  const source = await readFile(
    new URL('../plugins/apple-music-style/qml/amll/AmlGroupView.qml', import.meta.url),
    'utf8',
  );
  const viewSource = await readFile(
    new URL('../plugins/apple-music-style/qml/amll/AmlLyricView.qml', import.meta.url),
    'utf8',
  );
  const [, , budgetBody] = componentFunctions(viewSource).find(([name]) => name === 'takeBakeSlot');
  view.takeBakeSlot = new Function(`with (this) { ${budgetBody} }`);
  const [, , body] = componentFunctions(source).find(([name]) => name === 'needsNativeInk');
  const group = {
    groupCore: { mainLine: { isEnabled: false } },
    wasGpuDrawn: false,
    bakeWaitSince: 0,
    revealed: false,
  };
  group.needsNativeInk = new Function(
    'view',
    'mainView',
    'group',
    `return function () {
    with (group) { ${body} }
  };`,
  )(view, mainView, group);
  return group;
}

test('快滚首次入屏：GPU 未覆盖的行当帧补原生墨，不等待接管宽限期', async () => {
  const view = {
    gpuLive: true,
    bakeGraceMs: 700,
    bakeBudget: 1,
    core: { scrollEngine: { isInteracting: true } },
  };
  const group = await nativeInkGroup(view);
  assert.equal(group.needsNativeInk(), true);
  assert.equal(view.bakeBudget, 0);
  const next = await nativeInkGroup(view);
  assert.equal(next.needsNativeInk(), false, '同帧新增行仍须服从一行烘焙限额');
});

test('快滚补墨：GPU 已画的行不重复烘焙，静止入场仍保留宽限期', async () => {
  const view = {
    gpuLive: true,
    bakeGraceMs: 700,
    bakeBudget: 1,
    core: { scrollEngine: { isInteracting: true } },
  };
  const covered = await nativeInkGroup(view, { gpuDrawn: true, hasWordTiming: true });
  assert.equal(covered.needsNativeInk(), false);
  assert.equal(view.bakeBudget, 1);
  view.core.scrollEngine.isInteracting = false;
  const entering = await nativeInkGroup(view);
  assert.equal(entering.needsNativeInk(), false);
  assert.equal(view.bakeBudget, 1);
  entering.bakeWaitSince = Date.now() - 701;
  assert.equal(entering.needsNativeInk(), true);
  assert.equal(view.bakeBudget, 0);
});

// AmlLineView.__sweepCapable 源自逐词时序：普通 LRC（宿主报"已同步"却没有逐词
// 数据）里没有任何行能借到租约，于是 gpuDrawn 恒假而 gpuLive（= Loader 在场且
// 开关开）恒真。落到宽限期就是每行首次入屏先空 700ms，与 AmlLyricView 顶部
// 「不留空白」的契约相矛盾，也与 GPU 通路不在场时的行为不一致
test('无逐词时序的行不等接管：GPU 永不覆盖它，当帧就取烘焙名额', async () => {
  const view = {
    gpuLive: true,
    bakeGraceMs: 700,
    bakeBudget: 1,
    core: { scrollEngine: { isInteracting: false } },
  };
  const group = await nativeInkGroup(view, { gpuDrawn: false, hasWordTiming: false });
  assert.equal(group.needsNativeInk(), true, 'GPU 永不会覆盖的行必须当帧补墨');
  assert.equal(view.bakeBudget, 0);
  // 逐词行照旧等接管：抢先烘焙会把 GPU 接管变成白烘
  const timed = await nativeInkGroup(view, { gpuDrawn: false, hasWordTiming: true });
  assert.equal(timed.needsNativeInk(), false, '逐词行须保留接管宽限期');
});

test('快滚滑出租约窗口：原生墨逐帧补齐，滚动期间不重借 GPU 租约', async (t) => {
  const h = await createHarness(t, { count: 100 });
  h.renderer.texelBudget = GpuLeases.inkEstimate(800, 60, 1) * 12;
  h.scrollTo(50, 55);
  h.takeOver();
  h.churnGate(true);
  h.view.core = { scrollEngine: { isInteracting: true } };
  h.view.gpuLive = true;
  h.view.bakeGraceMs = 700;
  const yields = h.yields();
  const disposes = h.disposes();
  const imports = h.surface.imports.length;
  h.scrollTo(70, 75);
  const groups = await Promise.all(
    h.visible().map((line) =>
      nativeInkGroup(h.view, {
        get gpuDrawn() {
          return line.gpuLeaseReady;
        },
      }),
    ),
  );
  for (let frame = 0; frame < 6; ++frame) {
    h.view.bakeBudget = 1;
    for (const group of groups)
      if (!group.revealed && group.needsNativeInk()) group.revealed = true;
    h.tick();
  }
  assert.ok(
    groups.every((group) => group.revealed),
    '整批新行应在六帧内补齐，而非等停手',
  );
  assert.equal(h.yields(), yields);
  assert.equal(h.disposes(), disposes);
  assert.equal(h.surface.imports.length, imports);
});

test('滚动抑制窗：快滚连续滑窗不逐次让位，停手满 quiet 帧后一次接管', async (t) => {
  const h = await createHarness(t, { count: 100, autoReady: false });
  const { renderer } = h;
  renderer.texelBudget = GpuLeases.inkEstimate(800, 60, 1) * 12;
  h.scrollTo(50, 55);
  const tickAllReady = () => {
    h.tick({ ready: false });
    for (const entry of renderer.leases.values()) entry.lease.publish();
  };
  for (let i = 0; i < 12 && renderer.phase !== renderer.phaseLive; ++i) tickAllReady();
  assert.equal(renderer.phase, renderer.phaseLive);
  const yields = h.yields();
  const disposes = h.disposes();

  // 开生产值的抑制窗，然后连续把可见范围往同一方向搬 8 次（每次都越过窗口）
  h.churnGate(true);
  for (let step = 1; step <= 8; ++step) {
    h.scrollTo(50 + step * 4, 55 + step * 4);
    tickAllReady();
    assert.equal(renderer.phase, renderer.phaseLive, `滚动中第 ${step} 次滑窗不得让位`);
    assertNoBlankFrame(h);
  }
  assert.equal(h.yields(), yields, '滚动期间一次让位都不该发生');
  assert.equal(h.disposes(), disposes, '滚动期间不该释放任何租约');
  // 新入屏的行按 mixed 规则留在原生：只剩旧窗口里仍在屏的那几行由 GPU 画
  assert.ok(drawnLines(h).length < 6, '滑出窗口的行须退回原生');

  // 停手：可见范围不再变化，满 quiet 帧后恰好一次让位并重新接管
  let frames = 0;
  while (h.yields() === yields && frames < renderer.churnQuietFrames + 4) {
    tickAllReady();
    ++frames;
  }
  assert.equal(h.yields(), yields + 1, '静止后须恰好一次让位');
  assert.ok(
    frames >= renderer.churnQuietFrames && frames <= renderer.churnQuietFrames + 2,
    `让位须落在停手后满 quiet 帧处（实际 ${frames} 帧）`,
  );
  for (let i = 0; i < 40 && renderer.phase !== renderer.phaseLive; ++i) tickAllReady();
  assert.equal(renderer.phase, renderer.phaseLive);
  assert.deepEqual(drawnLines(h), [82, 83, 84, 85, 86, 87]);
  assertNoBlankFrame(h);
});

test('滚动抑制窗放过正确性让位：冻结期里已借出的墨过期仍立即让位重借', async (t) => {
  const h = await createHarness(t, { count: 100, autoReady: false });
  const { renderer } = h;
  renderer.texelBudget = GpuLeases.inkEstimate(800, 60, 1) * 12;
  h.scrollTo(50, 55);
  const tickAllReady = () => {
    h.tick({ ready: false });
    for (const entry of renderer.leases.values()) entry.lease.publish();
  };
  for (let i = 0; i < 12 && renderer.phase !== renderer.phaseLive; ++i) tickAllReady();
  assert.equal(renderer.phase, renderer.phaseLive);

  h.churnGate(true);
  // 视口扩到 [50,60]：59/60 没有租约 → 属「窗口滑出」，被抑制窗拦住
  h.scrollTo(50, 60);
  tickAllReady();
  assert.equal(renderer.phase, renderer.phaseLive, '滚动抑制窗内不该因窗口滑出让位');
  // 同一时刻改字重：已借出的墨全部过期，这种让位是正确性要求，门必须放过
  for (const line of h.view.lines) line.font = { pixelSize: 48, weight: 300 };
  tickAllReady();
  assert.equal(renderer.phase, renderer.phasePreparing, '借出的墨过期须立即让位，抑制窗不得拦');
  for (let i = 0; i < 40 && renderer.phase !== renderer.phaseLive; ++i) tickAllReady();
  assert.equal(renderer.phase, renderer.phaseLive);
  assert.equal(drawnLines(h).length, 11, '重借后新视口范围内的行全部由 GPU 画');
  assertNoBlankFrame(h);
});

test('销毁：撤下全部接管标记，不再触碰租约', async (t) => {
  const h = await createHarness(t, { count: 6 });
  const { renderer } = h;
  h.takeOver();
  const leases = [...renderer.leases.values()].map((entry) => entry.lease);
  renderer.dispose();
  assert.equal(renderer.tornDown, true);
  assert.equal(drawnLines(h).length, 0);
  assert.equal(renderer.phase, renderer.phaseIdle, '析构后状态机归零');
  assert.ok(
    leases.every((lease) => lease.active),
    '析构不得 dispose（租约随 surface 由宿主回收）',
  );
  // 析构后帧循环/租约回调都不得推进状态机
  const submits = h.surface.frames.length;
  renderer.renderFrame();
  for (const lease of leases) lease.unpublish();
  assert.equal(h.surface.frames.length, submits);
  assert.equal(renderer.phase, renderer.phaseIdle);
});

// 宿主把 buffer/sampler/pipeline 计在 graphics 作用域的对象与显存预算上
// （EchoPluginGraphics.h 的 maxObjects/maxBytes），只有插件显式 dispose 或
// context 退休才归还。渲染器随 Loader 销毁重建，只清引用不回收就是每轮泄 4 个
// 活资源，到顶后 create* 返回 null → setup 判失败 → 本会话 GPU 通路永久下线
test('销毁：自建 GPU 资源交还宿主预算，之后不再创建', async (t) => {
  const h = await createHarness(t, { count: 6 });
  h.takeOver();
  assert.deepEqual(
    h.graphics.created.map((resource) => resource.id),
    ['buffer', 'sampler', 'pipeline', 'clear-pipeline'],
  );
  assert.equal(h.graphics.objects(), 4);
  const owned = [...h.graphics.created];
  // 接管期间不得回收：帧循环要写 buffer、绑管线
  for (let i = 0; i < 20; ++i) h.tick();
  assert.equal(h.graphics.objects(), 4, '稳态帧循环不动资源预算');

  h.renderer.dispose();
  assert.ok(
    owned.every((resource) => !resource.active),
    'dispose() 必须逐个交还自建资源，不能只丢引用',
  );
  assert.equal(h.graphics.objects(), 0);
  for (let i = 0; i < 20; ++i) h.tick();
  assert.equal(h.graphics.created.length, 4, '析构后不得再建资源');
});

test('切歌反复重建渲染器：活资源数恒定，不因泄漏顶满预算而下线', async (t) => {
  const h = await createHarness(t, { count: 4 });
  for (let round = 1; round <= 80; ++round) {
    h.recreate();
    h.takeOver();
    assert.equal(h.graphics.objects(), 4, `第 ${round} 轮重建后活资源须仍是 setup() 的 4 个`);
    assert.equal(h.renderer.failure, '', `第 ${round} 轮不得判 GPU 不可用`);
  }
  assert.deepEqual(drawnLines(h), [0, 1, 2, 3]);
  assertNoBlankFrame(h);
});

test('对象预算耗尽：setup 按宿主报错降级下线，行全留原生', async (t) => {
  const h = await createHarness(t, { count: 4 });
  // 前一个渲染器（或别处）把额度用光：本次只能建出 2 个资源
  h.graphics.objectLimit = 2;
  h.recreate();
  for (let i = 0; i < 30; ++i) h.tick();
  assert.equal(h.renderer.setupDone, false);
  assert.equal(h.renderer.failure, 'Resource count exceeds 2');
  assert.ok(
    h.logs.some((entry) => entry.includes('GPU renderer disabled: Resource count exceeds 2')),
  );
  assert.deepEqual(drawnLines(h), [], '降级后不得有任何接管行');
  // 建了一半的资源随失败一次性交还，不给下一轮留残余占用
  h.renderer.dispose();
  assert.equal(h.graphics.objects(), 0);
});

// ---- 输出纹理与接管自检 ----
//
// 实机缺陷（自 GPU 迁移起就有，上一轮的状态机重写没碰到它）：drawFrame 让
// 每个 pass 都清屏。可见的每行各占一页图集、各成一个 pass，宿主对清屏的
// surface pass 一律先清空工作纹理再画——后一行抹掉前一行，整帧只剩最后一个
// pass。期间接管/提交/租约状态全部正常，上面的 assertNoBlankFrame 也全绿：
// 它只看「帧里有没有该行的实例」，看不到「宿主有没有把实例留在屏幕上」。

// 已修掉的写法：每个 pass 都清屏
function clearEveryPass(source) {
  return source.replace('"loadOp": passes.length === 0 ? "clear" : "load"', '"loadOp": "clear"');
}

test('多 pass 叠加：每个被接管的行都留在输出纹理上；墨带静止后自检一次，通过只记一条日志', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  h.takeOver();
  assertNoBlankFrame(h);
  // 每行各占一页图集、各成一个 pass：只有第一个清屏，其余 load 叠加
  const frame = h.surface.frames.at(-1);
  assert.equal(frame.passes.length, 12);
  assert.deepEqual(
    frame.passes.map((pass) => pass.loadOp),
    ['clear', ...Array(11).fill('load')],
  );
  for (const line of h.view.lines)
    assert.ok(h.ink(line.index * ROW, line.index * ROW + ROW) > 100, `行 ${line.index} 须有墨`);

  // 回读是实打实的 GPU 回传：接管后不立刻发，等墨带静止（接管那一帧算第
  // 1 帧，满 checkStableFrames 帧才发）
  assert.equal(renderer.bandsStable, 1);
  for (let i = 2; i < renderer.checkStableFrames; ++i) {
    h.tick();
    assert.equal(h.view.gpuSelfChecks, 0, '墨带静止之前不回读');
  }
  h.tick();
  assert.equal(renderer.bandsStable, renderer.checkStableFrames);
  assert.equal(h.view.gpuSelfChecks, 1);
  assert.ok(renderer.checkDone);
  assert.equal(renderer.mistrusted, false);
  assert.equal(h.view.gpuSelfCheckFailures, 0);
  assert.equal(renderer.failure, '');
  assert.deepEqual(h.selfChecks(), ['ok: drawn=12 checked=12 image=800x600']);

  // 结论已出：此后不再回读，GPU 路径照常
  for (let i = 0; i < 40; ++i) h.tick();
  assert.equal(h.view.gpuSelfChecks, 1);
  assertNoBlankFrame(h);
});

test('回归（逐 pass 清屏）：帧里每行都有实例、输出纹理上只剩最后一行；自检抓到后交还原生', async (t) => {
  const h = await createHarness(t, { count: 12, patch: clearEveryPass });
  const { renderer } = h;
  h.takeOver();
  // 第一层不变式是「正常」的：12 行都被标记接管，帧里 36 个实例一个不少
  assertNoBlankFrame(h);
  assert.equal(drawnLines(h).length, 12);
  // 输出纹理上只有最后一个 pass 的那一行（实机：只剩最下面一行、上方空白）
  assert.deepEqual(
    h.view.lines.filter((line) => h.ink(line.index * ROW, line.index * ROW + ROW) > 0),
    h.view.lines.slice(11),
  );

  // 自检：墨带静止后回读，11 行没墨 → 整体交还原生并清屏
  h.selfCheck();
  assert.ok(renderer.mistrusted, '输出上没有墨的行必须被判为没画');
  assert.deepEqual(drawnLines(h), []);
  assert.equal(h.ink(0, VIEW_HEIGHT), 0, '须实际清除输出纹理');
  assert.equal(h.view.gpuSelfCheckFailures, 1);
  assert.equal(renderer.failure, '', '单次未通过不得锁存');
  const log = h.logs.find((entry) => entry.includes('GPU self-check failed'));
  assert.match(log, /missing=11\/12 lines=\[0,1,2,3,4,5,6,7,8,9,10\] bands\(y:ink\)=0-50:0 /);
  assert.match(log, /50-100:0 .* 500-550:0 550-600:\d+ image=800x600 profile=/);

  // 租约全部延后释放，本实例不再接管
  for (let i = 0; i < 4; ++i) h.tick();
  assert.equal(renderer.leases.size, 0);
  assert.equal(renderer.phase, renderer.phaseIdle);
  for (let i = 0; i < 20; ++i) h.tick();
  assert.equal(drawnLines(h).length, 0);
  assert.equal(h.view.gpuSelfChecks, 1, '已有结论的实例不再回读');
});

test('自检未通过按连续计：连续三个实例才锁存回退', async (t) => {
  const h = await createHarness(t, { count: 12, patch: clearEveryPass });
  for (let round = 1; round <= 2; ++round) {
    h.takeOver();
    h.selfCheck();
    assert.ok(h.renderer.mistrusted, `第 ${round} 个实例须判为没画`);
    assert.equal(h.view.gpuSelfCheckFailures, round);
    assert.equal(h.renderer.failure, '', `第 ${round} 次不得锁存`);
    h.recreate();
  }
  h.takeOver();
  h.selfCheck();
  assert.equal(h.view.gpuSelfCheckFailures, 3);
  assert.equal(h.renderer.failure, 'self-check mismatch x3');
  assert.ok(
    h.logs.some((entry) => entry.includes('GPU renderer disabled: self-check mismatch x3')),
  );
  assert.deepEqual(drawnLines(h), []);
  assert.equal(h.view.gpuSelfChecks, 3);
});

test('自检未通过按实例算：下一个实例输出正常即通过，连续计数清零', async (t) => {
  const h = await createHarness(t, { count: 12 });
  // 某一行实例提交了却没出现在输出上（例如那一页图集没画出来）
  h.surface.skipLines.add(5);
  h.takeOver();
  assert.deepEqual(
    h.view.lines.filter((line) => h.ink(line.index * ROW, line.index * ROW + ROW) > 0),
    h.view.lines.filter((line) => line.index !== 5),
    '另外 11 行确实画了：没画的是第 5 行',
  );
  h.selfCheck();
  assert.ok(h.renderer.mistrusted);
  assert.match(
    h.logs.find((entry) => entry.includes('GPU self-check failed')),
    /missing=1\/12 lines=\[5\]/,
  );
  // 其余行一并交还：surface 清屏，整页原生
  assert.equal(h.ink(0, ROW), 0);
  assert.deepEqual(drawnLines(h), []);

  h.surface.skipLines.clear();
  h.recreate();
  h.takeOver();
  h.selfCheck();
  assert.ok(h.renderer.checkDone);
  assert.equal(h.renderer.mistrusted, false);
  assert.equal(h.view.gpuSelfCheckFailures, 0);
  assert.equal(h.view.gpuSelfChecks, 2);
  assertNoBlankFrame(h);
});

test('只核对确实该看得见的行：很淡的行与纯空白的行不作数', async (t) => {
  const h = await createHarness(t, { count: 12 });
  // 行透明度 0.1 × 墨本体 15% = 输出上只有约 4/255，本来就低于判定阈值
  h.view.groups[3].opacity = 0.1;
  // 纯空白行没有墨迹
  h.view.lines[7].text = '   ';
  // 这两行就算没画出来，也不能算「GPU 说画了却没有」
  h.surface.skipLines.add(3);
  h.surface.skipLines.add(7);
  h.takeOver();
  h.selfCheck();
  assert.ok(h.renderer.checkDone);
  assert.equal(h.renderer.mistrusted, false);
  assert.equal(h.view.gpuSelfCheckFailures, 0);
  assert.deepEqual(h.selfChecks(), ['ok: drawn=12 checked=10 image=800x600']);
});

test('回读期间行在动：不下结论也不计失败，行静止后用剩余次数重试', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  // 不结算回读，等请求发出
  for (let i = 0; i < 20 && h.pendingReads() === 0; ++i) h.tick({ settle: false });
  assert.equal(h.pendingReads(), 1);
  assert.equal(renderer.checkAttempts, 1);
  // 用户滚动：行整体上移 20px（超过容差），回读送到的还是旧画面
  h.view.scroll += 20;
  h.tick({ settle: false });
  h.settle();
  assert.equal(renderer.checkDone, false, '画面与墨带对不上：没有结论');
  assert.equal(renderer.mistrusted, false);
  assert.equal(h.view.gpuSelfCheckFailures, 0);
  assert.equal(h.selfChecks().length, 0, '没有结论就不留日志');
  assertNoBlankFrame(h);
  assert.deepEqual(
    drawnLines(h),
    Array.from({ length: 12 }, (_, i) => i),
  );

  // 静止后重试，通过
  h.selfCheck();
  assert.ok(renderer.checkDone);
  assert.equal(renderer.mistrusted, false);
  assert.equal(h.view.gpuSelfChecks, 2);
  assert.deepEqual(h.selfChecks(), ['ok: drawn=12 checked=12 image=800x600']);
});

test('回读不可用（拒绝/报错/HDR/数据不完整/类型不对）：没有结论、不计失败，GPU 路径照常', async (t) => {
  const cases = [
    ['inactive', /unavailable: InvalidResource Surface is inactive/],
    ['error', /unavailable: GraphicsError Shared GPU resource or lease retired/],
    ['hdr', /unavailable: format rgba16f/],
    ['garbage', /unavailable: unexpected readback \d+\/800x600/],
    ['text', /unavailable: data type/],
  ];
  for (const [mode, expected] of cases) {
    const h = await createHarness(t, { count: 12 });
    h.surface.readbackMode = mode;
    h.takeOver();
    // 每个实例至多试 3 次
    for (let i = 0; i < 40; ++i) h.tick();
    assert.ok(h.renderer.checkDone, mode);
    assert.equal(h.renderer.mistrusted, false, mode);
    assert.equal(h.renderer.failure, '', mode);
    assert.equal(h.view.gpuSelfCheckFailures, 0, mode);
    assert.equal(h.view.gpuSelfChecks, 3, mode);
    assert.equal(h.selfChecks().length, 3, `${mode}：每次请求一条`);
    assert.match(h.selfChecks()[0], expected);
    assertNoBlankFrame(h);
  }
});

test('回读超时：挂起期间不重复请求，超时后同样没有结论', async (t) => {
  const h = await createHarness(t, { count: 12 });
  h.surface.readbackMode = 'timeout';
  for (let i = 0; i < 20 && h.pendingReads() === 0; ++i) h.tick();
  assert.equal(h.pendingReads(), 1);
  for (let i = 0; i < 40; ++i) h.tick();
  assert.equal(h.pendingReads(), 1, '在途期间不得再发');
  assert.equal(h.view.gpuSelfChecks, 1);
  // 宿主的 5 秒计时器
  h.surface.pending[0].op.fail('GraphicsTimeout', 'GPU readback timed out');
  assert.deepEqual(h.selfChecks(), ['unavailable: GraphicsTimeout GPU readback timed out']);
  assert.equal(h.renderer.mistrusted, false);
  assert.equal(h.renderer.failure, '');
  assertNoBlankFrame(h);
});

test('回读次数有视图级上限：用完后新实例不再回读，GPU 路径照常', async (t) => {
  const h = await createHarness(t, { count: 12 });
  h.surface.readbackMode = 'inactive';
  h.takeOver();
  h.selfCheck();
  h.recreate();
  h.takeOver();
  h.selfCheck();
  assert.equal(h.view.gpuSelfChecks, h.renderer.checkLimit);
  h.recreate();
  h.takeOver();
  for (let i = 0; i < 40; ++i) h.tick();
  assert.equal(h.view.gpuSelfChecks, h.renderer.checkLimit);
  assert.equal(h.renderer.checkAttempts, 0);
  assert.equal(h.selfChecks().length, h.renderer.checkLimit);
  assertNoBlankFrame(h);
});

test('销毁时回读仍在途：完成回调不得再碰渲染器', async (t) => {
  const h = await createHarness(t, { count: 12 });
  const { renderer } = h;
  for (let i = 0; i < 20 && h.pendingReads() === 0; ++i) h.tick({ settle: false });
  assert.equal(h.pendingReads(), 1);
  const op = h.surface.pending[0].op;
  let finished = 0;
  renderer.finishSelfCheck = () => {
    finished++;
  };
  // 切歌：Loader 销毁渲染器，宿主随后才送达完成
  renderer.dispose();
  h.settle();
  assert.equal(finished, 0, '完成回调不得再进状态机');
  assert.equal(op.state, 2, '宿主照常完成了这次回读');
  assert.equal(h.selfChecks().length, 0);
  assert.equal(h.view.gpuSelfChecks, 1, '已发出的请求照常计数');
});

test('高 DPR：整幅超过单次回读上限时只读靠上一段，放不下的墨带不核对', async (t) => {
  // 输出纹理 2080×1561 ≈ 13 MB，超过 12 MiB 上限
  const h = await createHarness(t, { count: 12, dpr: 2.6 });
  h.takeOver();
  h.selfCheck();
  assert.ok(h.renderer.checkDone, '自检须有结论');
  assert.equal(h.renderer.mistrusted, false);
  assert.equal(h.view.gpuSelfCheckFailures, 0);
  // 区域 = floor(逻辑尺寸 × DPR) 宽、高度裁到上限内
  assert.deepEqual(
    (({ x, y, width, height }) => ({ x, y, width, height }))(h.surface.readbackRegion),
    { x: 0, y: 0, width: 2080, height: 1512 },
  );
  // 第 12 行（下缘 600 > 1512/2.6 ≈ 581）不在回读范围内
  assert.deepEqual(h.selfChecks(), ['ok: drawn=12 checked=11 image=2080x1512']);
});

test('回读行序与预期相反（首行在底）：按相反行序复核，不冤判', async (t) => {
  const h = await createHarness(t, { count: 12 });
  h.surface.readbackMode = 'flip';
  h.takeOver();
  h.selfCheck();
  assert.ok(h.renderer.checkDone);
  assert.equal(h.renderer.mistrusted, false);
  assert.deepEqual(h.selfChecks(), ['ok: drawn=12 checked=12 image=800x600']);
  // 行序救不了真的没画：逐 pass 清屏时上下翻转也只剩一行
  const broken = await createHarness(t, { count: 12, patch: clearEveryPass });
  broken.surface.readbackMode = 'flip';
  broken.takeOver();
  broken.selfCheck();
  assert.ok(broken.renderer.mistrusted);
});

// 行几何重建的取数时机。宿主 GlyphRun::rebuild() 先写 d->metrics 再 emit
// layoutChanged（GlyphRun.cpp:2018-2044），所以「直读 run.metrics」在处理器里
// 一定是新布局；而组件自己的 readonly property runMetrics 是同一信号的另一个
// 接收者，与 onLayoutChanged 的先后无保证。实机 2026-12-20 23:00:44.290 探针：
// 字号 24→46 那一次刷新里绑定值还是上一代（boundAdv 24 / directAdv 46，
// boundH 32 / directH 61），词跨度、簇基与遮罩关键帧于是全建在旧像素坐标上；
// 缩小时旧坐标比新字形更靠右，整行读作已唱（用户报「拖小窗口进度增加」）。
test('几何重建取宿主当前布局，不取可能滞后一代的 runMetrics 绑定值', async () => {
  const source = await readFile(
    new URL('../plugins/apple-music-style/qml/amll/AmlLineView.qml', import.meta.url),
    'utf8',
  );
  const layout = (step) => ({
    height: step + 15,
    baseline: step,
    graphemes: Array.from({ length: 6 }, (_, i) => ({
      start: i,
      length: 1,
      x: i * step,
      y: 0,
      advance: step,
      clusterStart: i,
    })),
  });
  const view = {
    // 上一代布局：模拟尚未重算的绑定值
    runMetrics: layout(24),
    // 宿主当前布局
    run: { metrics: [layout(46)] },
    text: '一二三四五六',
    words: [
      { text: '一二', t0: 0, t1: 1000 },
      { text: '三四', t0: 1000, t1: 2000 },
      { text: '五六', t0: 2000, t1: 3000 },
    ],
    em: 46,
    fade: 15,
    rowHeight: 40,
    wordSpans: [],
    clusterBases: [],
    maskLineStart: 0,
    maskLineEnd: 0,
    refreshLifts: () => {},
    MaskAnimator,
  };
  view.line = view;
  for (const [name, params, body] of componentFunctions(source)) {
    view[name] = new Function(...params, `with (this) { ${body} }`);
  }
  // 上浮位移与遮罩取数无关，桩掉（它另依赖 animateWords/lifts 一组状态）
  view.refreshLifts = () => {};
  view.__refreshGeometry();
  assert.deepEqual(
    view.wordSpans.map((s) => Math.round(s.x0)),
    [0, 92, 184],
    '词起点须按当前布局的像素步进，不得沿用上一代',
  );
  assert.equal(Math.round(view.wordSpans[2].x1), 276, '末词右缘须是当前行的行末');
  assert.equal(Math.round(view.clusterBases[5]), 230, '簇基须与当前布局同源');
  assert.equal(view.rowHeight, 61, '单行行盒高须取当前布局');
  // 宿主清空布局（releaseResources 后重备）时不得退回绑定值造出假跨度
  view.run = { metrics: [] };
  view.__refreshGeometry();
  assert.deepEqual(view.wordSpans, [], '无当前布局即无词跨度');
  assert.equal(view.clusterBases.length, 0, '簇基须同步清空');
});
