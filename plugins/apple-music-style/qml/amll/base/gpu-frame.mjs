/**
 * GPU 扫掠渲染的每帧实例打包（纯数据，Node 可单测）。
 *
 * AmlGpuRenderer 每帧把可见行的字形状态交给 planFrame，得到一次
 * writeBuffer 的 Float32Array 与按图集页分组的 pass/draw 计划。实例布局
 * 与 shaders/glyph.vert 的 8 个 location 一一对应（8×vec4 = 32 float，
 * stride 128B）：
 *
 *   loc0 quad   [x, y, w, h]      强调缩放后的 run 内逻辑 px 墨盒（再乘行缩放 line.scale）
 *   loc1 uv     [u, v, du, dv]    所选 mip 级归一化 uv（V 向下）
 *   loc2 origin [x, y, alpha, haloOpacity] 行原点（surface 逻辑 px）+ 行透明度
 *   loc3 band   [center, fade, glyphAlpha, haloRadius] 文本坐标（带心已按行前缀换行内）
 *   loc4 text   [x0, x1, y0, y1]  未缩放文本坐标（遮罩求值域，CSS 先遮后变换语义）
 *   loc5 played [r, g, b, a]      亮色 sRGB
 *   loc6 dim    [r, g, b, a]      暗色 sRGB
 *   loc7 blur   [sigma, 0, 0, 0]  行模糊高斯 σ（surface 逻辑 px，0 = 锐利）。
 *                                mip 级只是降采样源：单 tap 双线性放大 1/4、
 *                                1/8 级是块状马赛克，模糊本身由 shader 7×7 高斯完成
 *
 * pass 分组：GLSL 330 无动态 sampler 索引，一页一 pass（GpuRenderPass
 * bindings 是 pass 级）；同页实例连续排布，draw 以 firstInstance/instances
 * 指向各自区段。可见剔除按行原点 + 墨盒与视口（含 margin）相交判定。
 * 可见的每行各占一页图集、各成一个 pass：宿主对清屏（loadOp 缺省/clear）
 * 的 surface pass 一律先清空工作纹理再画，所以渲染器只让第一个 pass 清屏，
 * 其余 load 叠加——全部清屏时后一行抹掉前一行，整帧只剩最后一个 pass。
 *
 * pass 清单只证明「提交了什么」，证明不了「画出了什么」（上面那个缺陷在
 * 实机上接管/提交/状态全部正常，屏幕上却只有最下面一行）。planFrame 另
 * 给出各被画出行的墨带（bands），渲染器接管后回读一次 surface 核对。
 */

/** 单实例 float 数（8 × vec4）。 */
export const INSTANCE_FLOATS = 32;

/** 单实例字节数。 */
export const INSTANCE_BYTES = INSTANCE_FLOATS * 4;

// ---- 接管自检 ----

/** 回读图里判定「着墨」的字节阈值（任一通道超过即着墨）。宿主每帧先把工作
 * 纹理清成全透明，没画的墨带里是严格的 0，阈值可以压得很低。不能高：远行
 * 按 mip 级模糊（最远一级是 8×8 盒滤波），细笔画被摊到两成上下；可检权重
 * 下限（INK_WEIGHT_MIN）的行满覆盖才 24——阈值高了会把「淡而模糊」当成没画 */
export const INK_THRESHOLD = 3;

/** 着墨采样步长（物理像素，行列同） */
export const INK_STRIDE = 2;

/** 可检行的最低着墨权重（行透明度 × 暗/亮两色较低的 alpha）：满覆盖的字节
 * 须是判定阈值的八倍，免得把「本来就很淡」当成没画 */
export const INK_WEIGHT_MIN = 24 / 255;

/** 墨带内至少要有这么多个着墨采样才算画出 */
export const INK_SAMPLES_MIN = 6;

// 非有限值一律落 0：宿主对提交数据做有限性校验，NaN/Inf 会整帧拒绝
function safe(value) {
  return Number.isFinite(value) ? value : 0;
}

// 行缩放：非有限/非正一律按 1（旧调用方不传 scale）
function lineScale(line) {
  return Number.isFinite(line.scale) && line.scale > 0 ? line.scale : 1;
}

// 行模糊 σ：非有限/非正一律按 0（锐利）
function lineBlur(line) {
  return Number.isFinite(line.blur) && line.blur > 0 ? line.blur : 0;
}

/**
 * 打包一帧实例并输出 pass 计划。
 *
 * @param {Array<object>} lines 可见行；每行 {
 *   origin: [x, y]            行原点（surface 逻辑 px，组 y 已提交），
 *   scale: number             行缩放（组级 scale，非活动行 97%；缺省 1）。
 *                            原点已是缩放后的行原点，墨盒坐标乘以它即得
 *                            surface 坐标——与原生路径的 transform 同式，
 *                            两路交接时行宽不跳
 *   alpha: number             行透明度（组 opacity × edgeFade），
 *   blur: number              行模糊高斯 σ（surface 逻辑 px；缺省 0）。墨盒
 *                            在 shader 里外扩 3σ，剔除余量同步外扩
 *   dim: [r,g,b,a]            暗色（sRGB），
 *   played: [r,g,b,a]         亮色（sRGB），
 *   glyphs: Array<{
 *     quad: [x, y, w, h]      强调缩放后 run 内墨盒（逻辑 px），
 *     text: [x0, x1, y0, y1]  未缩放文本坐标（遮罩求值域），
 *     uv: [u, v, du, dv]      所选 mip 级归一化 uv，
 *     bandCenter: number      带心（行内局部 x；行前缀已扣除），
 *     fade: number            软边带宽（px，> 0），
 *     alpha: number           字形透明度（cross-fade ρ），
 *     haloRadius: number      辉光半径（逻辑 px，0 = 无），
 *     haloOpacity: number     辉光强度（0 = 无），
 *     page: string            图集页键（租约页标识，同页同 pass）
 *   }>
 * } 空行/空字形安全跳过。
 * @param {number} width 视口逻辑宽（surface 宽）。
 * @param {number} height 视口逻辑高。
 * @param {number} [margin] 剔除余量（px；默认 0）。
 * @returns {{data: Float32Array, count: number, passes: Array<{key: string, first: number, count: number}>, drawnLines: Set<object>, bands: Array<object>}}
 *   data 长度 = count × INSTANCE_FLOATS；passes 按首次出现顺序，first/count
 *   为实例区段（draw = {count: 4, instances: count, firstInstance: first}）；
 *   drawnLines = 实际产出了实例的行；bands = 这些行的墨带 {line, top, bottom,
 *   weight}（top/bottom 为 surface 逻辑 px，上缘含、下缘不含；weight 为可检
 *   权重，见 INK_WEIGHT_MIN）。
 */
export function planFrame(lines, width, height, margin = 0) {
  const passes = [];
  const passIndex = new Map();
  const chunks = [];
  const right = width + margin;
  const bottom = height + margin;
  for (const line of lines) {
    if (!line || !line.glyphs || line.glyphs.length === 0 || !line.origin) continue;
    const ox = safe(line.origin[0]);
    const oy = safe(line.origin[1]);
    const scale = lineScale(line);
    // 模糊尾部与 shader 外扩同宽（3σ），尾部入屏的字形不能剔掉
    const spread = 3 * lineBlur(line);
    for (const glyph of line.glyphs) {
      if (!glyph || !glyph.quad || !(glyph.quad[2] > 0) || !(glyph.quad[3] > 0)) continue;
      // 视口剔除：墨盒右/下缘越过左/上余量界、或左/上缘越过右/下界即整盒出界
      const qx = ox + scale * glyph.quad[0] - spread;
      const qy = oy + scale * glyph.quad[1] - spread;
      const qw = scale * glyph.quad[2] + 2 * spread;
      const qh = scale * glyph.quad[3] + 2 * spread;
      if (qx + qw <= -margin || qy + qh <= -margin || qx >= right || qy >= bottom) continue;
      let index = passIndex.get(glyph.page);
      if (index === undefined) {
        index = passes.length;
        passIndex.set(glyph.page, index);
        passes.push({ key: String(glyph.page), first: 0, count: 0 });
        chunks.push([]);
      }
      chunks[index].push([line, glyph]);
    }
  }
  let count = 0;
  for (const chunk of chunks) count += chunk.length;
  const data = new Float32Array(count * INSTANCE_FLOATS);
  // 实际产出了实例的行（Set）：渲染器只在提交成功后回写这些行的接管标记，
  // 被视口剔除的行必须交回原生绘制——否则「已接管但本帧无实例」= 该行空白
  const drawnLines = new Set();
  // 各行墨带（接管自检用）：只计本帧实际产出实例的墨盒，被视口剔除的不算
  const bandOf = new Map();
  let write = 0;
  for (let p = 0; p < passes.length; ++p) {
    const pass = passes[p];
    pass.first = write / INSTANCE_FLOATS;
    for (const [line, glyph] of chunks[p]) {
      drawnLines.add(line);
      const o = write;
      let band = bandOf.get(line);
      if (!band) {
        band = {
          // 行视图：帧数据是每帧的临时对象，跨帧比对墨带是否静止要认它背后
          // 的行（gpuFrameData 的 line 字段；无此字段的调用方退回帧对象）
          line: line.line || line,
          top: Infinity,
          bottom: -Infinity,
          // 行透明度 × 暗/亮两色较低的 alpha = 预乘后着墨的上限（×255）
          weight:
            safe(line.alpha) *
            Math.min(safe((line.dim || [0, 0, 0, 0])[3]), safe((line.played || [0, 0, 0, 0])[3])),
        };
        bandOf.set(line, band);
      }
      const dim = line.dim || [0, 0, 0, 0];
      const played = line.played || [0, 0, 0, 0];
      const quad = glyph.quad;
      const uv = glyph.uv;
      const text = glyph.text;
      const scale = lineScale(line);
      // 墨盒按行缩放输出（遮罩域 text 不缩放；uv 步长随缩放后的盒宽求出，
      // 辉光半径仍以逻辑 px 计）
      data[o] = safe(quad[0] * scale);
      data[o + 1] = safe(quad[1] * scale);
      data[o + 2] = safe(quad[2] * scale);
      data[o + 3] = safe(quad[3] * scale);
      data[o + 4] = safe(uv[0]);
      data[o + 5] = safe(uv[1]);
      data[o + 6] = safe(uv[2]);
      data[o + 7] = safe(uv[3]);
      data[o + 8] = safe(line.origin[0]);
      data[o + 9] = safe(line.origin[1]);
      data[o + 10] = safe(line.alpha);
      data[o + 11] = safe(glyph.haloOpacity);
      data[o + 12] = safe(glyph.bandCenter);
      data[o + 13] = safe(glyph.fade);
      data[o + 14] = safe(glyph.alpha);
      data[o + 15] = safe(glyph.haloRadius);
      data[o + 16] = safe(text[0]);
      data[o + 17] = safe(text[1]);
      data[o + 18] = safe(text[2]);
      data[o + 19] = safe(text[3]);
      data[o + 20] = safe(played[0]);
      data[o + 21] = safe(played[1]);
      data[o + 22] = safe(played[2]);
      data[o + 23] = safe(played[3]);
      data[o + 24] = safe(dim[0]);
      data[o + 25] = safe(dim[1]);
      data[o + 26] = safe(dim[2]);
      data[o + 27] = safe(dim[3]);
      data[o + 28] = lineBlur(line);
      const y = safe(line.origin[1]);
      band.top = Math.min(band.top, y + data[o + 1]);
      band.bottom = Math.max(band.bottom, y + data[o + 1] + data[o + 3]);
      write += INSTANCE_FLOATS;
    }
    pass.count = chunks[p].length;
  }
  return { data, count, passes, drawnLines, bands: Array.from(bandOf.values()) };
}

/**
 * 在回读图内数各墨带的着墨采样。
 *
 * @param {{bytes: ArrayLike<number>, width: number, height: number, yUp: boolean, scale: number}} image
 *   宿主回读结果：RGBA8 像素；yUp = 首行在底（RHI 原生帧缓冲行序，Vulkan/
 *   OpenGL 为 true，D3D 为 false）；scale = 每逻辑像素的物理像素数。
 * @param {Array<{top: number, bottom: number}>} bands 墨带（surface 逻辑 px，
 *   上缘含、下缘不含）。
 * @returns {Array<number>} 各墨带内着墨采样数：步长 INK_STRIDE，越出图像的
 *   部分不计；上下缘各收进 1 个物理像素——相邻行的字形出界不算本行的墨。
 */
export function measureInk(image, bands) {
  const { bytes, width, height, yUp, scale } = image;
  return bands.map((band) => {
    const top = Math.max(0, Math.ceil(band.top * scale) + 1);
    const bottom = Math.min(height, Math.floor(band.bottom * scale) - 1);
    let count = 0;
    for (let y = top; y < bottom; y += INK_STRIDE) {
      const base = (yUp ? height - 1 - y : y) * width;
      for (let x = 0; x < width; x += INK_STRIDE) {
        const o = (base + x) * 4;
        if (
          bytes[o] > INK_THRESHOLD ||
          bytes[o + 1] > INK_THRESHOLD ||
          bytes[o + 2] > INK_THRESHOLD ||
          bytes[o + 3] > INK_THRESHOLD
        )
          count++;
      }
    }
    return count;
  });
}

/**
 * 自检裁决：哪些墨带没有墨。
 *
 * @param {object} image 同 measureInk。
 * @param {Array<{top: number, bottom: number}>} bands
 * @returns {{counts: number[], blank: number[]}} counts = 各墨带内着墨采样数
 *   （按最终采信的行序）；blank = 没墨的墨带下标。
 */
export function judgeInk(image, bands) {
  let counts = measureInk(image, bands);
  let blank = blankBands(counts);
  if (blank.length > 0) {
    // 行序与报告相反时墨带对不上：按相反行序再数一遍，取空得少的一边——
    // 回读行序各后端不同（D3D 首行在顶，Vulkan/OpenGL 相反），本插件只在
    // D3D11 上实测过，不拿它当判据
    const flipped = measureInk(Object.assign({}, image, { yUp: !image.yUp }), bands);
    const flippedBlank = blankBands(flipped);
    if (flippedBlank.length < blank.length) {
      counts = flipped;
      blank = flippedBlank;
    }
  }
  return { counts, blank };
}

function blankBands(counts) {
  const blank = [];
  for (let k = 0; k < counts.length; ++k) if (counts[k] < INK_SAMPLES_MIN) blank.push(k);
  return blank;
}

/**
 * 回读图的行剖面（自检未通过时的诊断）：按高度均分 buckets 份，各份的着墨
 * 采样数（步长 8），自上而下——日志里一眼看出墨实际落在哪一段。
 *
 * @param {{bytes: ArrayLike<number>, width: number, height: number, yUp: boolean}} image
 * @param {number} [buckets]
 * @returns {number[]}
 */
export function inkProfile(image, buckets = 16) {
  const { bytes, width, height, yUp } = image;
  const profile = new Array(buckets).fill(0);
  for (let y = 0; y < height; y += 8) {
    const index = Math.min(buckets - 1, Math.floor((y * buckets) / height));
    const base = (yUp ? height - 1 - y : y) * width;
    for (let x = 0; x < width; x += 8) {
      const o = (base + x) * 4;
      if (
        bytes[o] > INK_THRESHOLD ||
        bytes[o + 1] > INK_THRESHOLD ||
        bytes[o + 2] > INK_THRESHOLD ||
        bytes[o + 3] > INK_THRESHOLD
      )
        profile[index]++;
    }
  }
  return profile;
}
