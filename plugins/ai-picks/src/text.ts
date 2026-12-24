/**
 * 文本出口共用的那一把尺子：**按码点裁，不按 UTF-16 码元**。
 *
 * 为什么单独一个模块：`queue.ts` 的 `clip`、`view.ts` 的 `cut`、`kugou.ts` 的 `clampText`
 * 是三个互不相干文件里的同一件活儿，而依赖方向是 `kugou → queue`、`cache/favorite → kugou`，
 * 谁当前一处都会绕出环或把「裁剪」塞进一个不相干的名字底下。R66 审查 D-10 数出来这三把尺子
 * 全都用 `slice(0, max)`：歌名/歌手名里的表情或生僻扩展汉字（代理对）正好压在上界时，
 * 会从一对中间劈开，留下一个孤立高位代理。落点不是「少看一个字」那么轻 —— 副标题那次修它时
 * 就写过理由（`entry.ts` 的 `picksSubject`），界面末尾是一个豆腐块；而 `favorite.ts` 那条路
 * 会把残缺码位**写进用户真实收藏夹**，酷狗原样存下，界面之外也留了痕。
 *
 * 口径换代的代价，说清而不是掩盖：上界从此数的是**码点**，纯非 BMP 的串最多能占 `2 × max`
 * 个码元，比旧尺子宽一倍。这不会碰宿主那两道尺寸闸 —— `ui.state` 与缓存的预算都按真实字节量
 * （`cache.ts` 的 `utf8Length` + `CACHE_BYTES` 整包计），代理对本来也按 4 字节记；变的只是
 * 「一条字段最多几个字符」这一层，而合法载荷里 BMP 汉字与 ASCII 的码点数与码元数相等，
 * 所以逐字段对比新旧输出，只有真出现代理对压界时才有差别，且差别是「少劈一刀」。
 */

/**
 * 裁到 `max` 个码点，绝不返回带孤立代理的结尾。调用方各自的 `trim` 语义留在调用方：
 * `view.ts` 与 `kugou.ts` 先 trim（纯空白要落成空串，即「无专辑」），`queue.ts` 不 trim。
 */
export function clipPoints(value: string | undefined, max: number): string {
  const raw = typeof value === 'string' ? value : '';
  // 快路：码元数都不到上界时，码点数一定也不到，不必展开数组。
  if (raw.length <= max) return raw;
  return Array.from(raw).slice(0, max).join('');
}
