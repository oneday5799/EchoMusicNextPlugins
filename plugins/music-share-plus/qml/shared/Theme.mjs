// 卡片共用常量。字体栈与原版 CSS 的 font-family 一一对应：
// QML 的 font 只有单个 family，按字体栈用 pickFamily 选首个已安装的字体：
// macOS 落到 PingFang，Windows 落到雅黑。
// 本文件被 QML 直接导入，只使用 ES2016 语法（不用对象展开、async/await 等）。

/** 'PingFang SC','Microsoft YaHei','Segoe UI',sans-serif */
export const SANS = ['PingFang SC', 'Microsoft YaHei', 'Segoe UI'];
/** 'Manrope','PingFang SC','Microsoft YaHei','Segoe UI',sans-serif（酷狗同款模板） */
export const MANROPE = ['Manrope', 'PingFang SC', 'Microsoft YaHei', 'Segoe UI'];
/** 'Noto Serif SC','Songti SC',SimSun,serif（信笺模板） */
export const SERIF = ['Noto Serif SC', 'Songti SC', 'SimSun'];

/** 原版模板的默认画布尺寸（750×1000）；各模板可以有自己的尺寸。 */
export const CARD_WIDTH = 750;
export const CARD_HEIGHT = 1000;

/**
 * 主封面统一的解码上限。QML 图片缓存按「URL + 解码尺寸」区分条目，换尺寸会重新加载（联网封面
 * 就是重新下载），所以预览、缩略图与导出舞台共用同一个尺寸：切模板、导出都直接命中缓存。
 * 取 1024：导出时卡片放大两倍左右，封面按 1:1 上屏仍够用；小于它的原图（酷狗 {size} 换成 400
 * 的常规封面）不会被放大，不多占内存。
 */
export const COVER_DECODE = 1024;

/** 模糊背景源的解码尺寸：强模糊之后低分辨率源与原图没有可见差异。 */
export const BLUR_DECODE = 64;

/** 品牌行固定文案（与原版 brandHtml 一致）。 */
export const BRAND_NAME = 'EchoMusic';
export const BRAND_TIP = '长按识别可播放歌曲';
export const SHARE_SOURCE = '来自 EchoMusic 的分享';

/**
 * 在字体栈里选第一个本机已安装的字体，对应 CSS font-family 的回退顺序。
 * QML 的 font 值类型只有单个 family，没有字体栈，所以在 QML 侧用
 * Theme.pickFamily(stack, Qt.fontFamilies()) 还原「首个可用字体生效」的规则。
 */
export function pickFamily(stack, installed) {
  for (let i = 0; i < stack.length; i++) {
    if (installed.indexOf(stack[i]) >= 0) return stack[i];
  }
  return stack[stack.length - 1];
}

/**
 * MultiEffect.blurMax → 等效高斯 σ（像素），在 500px 见方的色块上实测（Qt 6.12.1 / D3D11）。
 * MultiEffect 的模糊核不是严格高斯（中心略陡、拖尾略重），表里取距边缘 20px 处反解的 σ。
 * blurMax 超过 128 不再出图，所以单次模糊能到的 σ 约 35px。
 */
export const BLUR_TABLE = [
  [0, 0],
  [32, 9.8],
  [48, 15.2],
  [64, 19.2],
  [80, 23.4],
  [96, 27.2],
  [112, 31.5],
  [128, 34.7],
];

/** 单次模糊可稳定达到的最大 σ，留一点余量 */
export const BLUR_MAX_SIGMA = 33;

/**
 * 把 CSS `filter: blur(Rpx)` 换算成 BlurCover 的渲染参数。
 * CSS filter 的 blur() 半径就是高斯 σ（与 box-shadow 不同，后者是半径的一半）；
 * 这一点在 Edge 里用半平面色块实测过：blur(50px) 反解 σ≈48，blur(95px) 反解 σ≈90+。
 * detail 是调用方给的分辨率倍率（缩略图可以更低）；σ 超出单次模糊上限时
 * 自动继续调低分辨率——模糊背景放大回去看不出区别。
 * 返回 { sigma: 低分辨率下的 σ, blurMax, resolution }。
 */
export function blurSettings(blurRadius, detail) {
  const wanted = Math.max(0, blurRadius);
  if (!wanted) return { sigma: 0, blurMax: 0, resolution: Math.min(1, detail) };
  const resolution = Math.min(1, detail, BLUR_MAX_SIGMA / wanted);
  const sigma = wanted * resolution;
  let blurMax = 0;
  for (let i = 1; i < BLUR_TABLE.length; i += 1) {
    const [max, limit] = BLUR_TABLE[i];
    if (sigma <= limit) {
      const [prevMax, prevLimit] = BLUR_TABLE[i - 1];
      blurMax = Math.round(prevMax + ((sigma - prevLimit) * (max - prevMax)) / (limit - prevLimit));
      break;
    }
    blurMax = max;
  }
  return { sigma: sigma, blurMax: blurMax, resolution: resolution };
}

/** 信笺模板在歌词片段为空时使用的默认句子。 */
export const DEFAULT_SNIPPET = '把这首歌分享给你，愿它恰好唱中你的心情。';

/**
 * CSS 角度渐变 → 端点。0deg 指向正上方，顺时针增大。
 * 返回覆盖整个 width×height 矩形的渐变线端点（起点、终点）。
 */
export function gradientLine(angle, width, height) {
  const radians = (angle * Math.PI) / 180;
  const dx = Math.sin(radians);
  const dy = -Math.cos(radians);
  const half = (Math.abs(width * dx) + Math.abs(height * dy)) / 2;
  const cx = width / 2;
  const cy = height / 2;
  return {
    x1: cx - dx * half,
    y1: cy - dy * half,
    x2: cx + dx * half,
    y2: cy + dy * half,
  };
}
