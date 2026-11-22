# 按 AMLL WebMaskAnimator 模型重构渐变扫掠内核

## Context（背景）

现插件的扫掠前沿（`AmlLineView.qml` 的 `rawEdge` 手写累积）经逐项比对已与 AMLL `WebMaskAnimator` 的关键帧时间线**数学等价**（首词 +1.5f/末词 +0.5f 行程、间隙冻结、带心在词的演唱区间扫过词文本均一致），但它是手写公式，未按 AMLL 的 mask-animator 架构组织：AMLL 为每个词生成独立的钳制关键帧时间线（`generateWordKeyframes`：游标推进 + 间隙停驻帧 + 越界折点帧），逐帧求值词带位置。用户已确认本次目标 = **架构镜像**：把 AMLL 的关键帧游标模型移植为 base 层纯数据模块（Node 可单测），QML 只消费词带位置；观感保持不变（已等价）。

不改动：切片渲染机制（不透明外观切片 + F 外伸 + 暗基底，pose API 对 CSS mask 的等价实现，其不变量注释保留）、强调动画、halo、交叉淡化 300/450ms、`fade = rowHeight × fadeWidth`。

## 实施

### M1：新增 `plugins/apple-music-style/qml/amll/base/mask-animator.mjs`

移植 AMLL `dom/animation/mask/`（utils.ts + animator-web.ts，只读参考 `D:\Code\applemusic-like-lyrics-main\packages\core\src\lyric-player\dom\animation\mask\`）为纯数据模块：

- `generateWordKeyframes(words, lineStart, lineEnd, fadeWidth)`：words = `[{width, t0, t1, first, last}]`（width 为连续文本坐标词宽 = x1−x0）。逐词游标推进（verbatim 语义）：
  - `widthBeforeSelf = Σ前词宽 + fade`（AMLL `words[0] ? fadeWidth : 0`——有词即 +f）
  - `minOffset = −(width + fade)`（plugin 无 DOM padding，p=0）
  - `initialPos = −widthBeforeSelf − width − fade`
  - `advancePauseTimeline`：词间停顿只走时间不走位置；`advancePlainWordTimeline`：movePx = 词宽 +1.5f（行首）+0.5f（行尾）
  - `pushClampedKeyframe`：位置钳制到 [minOffset, 0]，穿越 minOffset/0 边界时按 msPerPixel 插值折点帧（msPerPixel 除零守卫）
  - 返回每词 `{minOffset, frames: [{offset(0..1), position}]}`
- `evaluateMaskPosition(frames, timeMs, lineStart, lineEnd)`：时间 → 行时长分数（钳 [0,1]）→ 二分 + 线性插值，返回词局部 X。
- 导出 `maskBandCenter(x0, width, x, fade)` 辅助：全局带心 = x0 + X + width + fade/2。
- ruby 不移植（无输入），注释注明。词表含空格词也参与游标（宽度自洽抵消，视觉等价——空格无墨迹）。

### M2：新增 `tests/amll-mask-animator.test.mjs`（`tests/*.test.mjs` glob 自动发现）

1. 行首带心 = 首词文本起点 −1.5f；词 i 开始（i>0）带心 = 词文本起点；词 i 结束（非末）带心 = 词文本终点；末词结束时带左缘恰在文本终点（全亮）
2. 间隙冻结：停顿前后求值同值
3. 钳制驻停：未入场词 X=minOffset（全暗）、出场词 X=0（全亮）；折点帧使驻停→线性启动
4. 零时长词位置跳变折叠；负时长（t1<t0）按 0 处理
5. **等价性回归**：contiguous 词表（含空格）逐时刻比对模块带心 vs 旧 `rawEdge` 公式移植（锚定"观感不变"）
6. fade 下限 0.0001、空词表返回空

### M3：改写 `AmlLineView.qml` 消费词带位置

- `import "base/mask-animator.mjs" as MaskAnimator`（沿用 LyricFlow.qml:7 的 import 模式）
- `__refreshGeometry` 末尾：按 spans 生成关键帧存回 span 对象（`span.maskFrames/maskMinOffset`）；新增 `onFadeWidthChanged` 触发重建（词宽/时序变化已由现有触发器覆盖）；lineStart/lineEnd 从 spans 推导（`spans[0].t0` / `max(t1)`），不新增 AmlGroupView 属性——避免 offsetMs 时钟混用
- 删除 `rawEdge`/`edge` 属性（143-160 行）；`__sweepPosesCore` 每帧先按 span 求值一次带心数组（`centers[span.idx]`，spans 构建时加 idx 字段），6 处 edge 引用改为 span 带心：
  - :494 `g0/g1`、:568-569 `oL/oR = 0.5 + (center − x)/fade`、:576 全亮并列守卫、:657 tau——全部 span 作用域化
  - `timeMs < 0` / `highlightAmount <= 0` 守卫：分数 0 求值天然全暗（首词带心在 x0−1.5f 左侧），保留非逐词 `__flatPoses`/`__transitionalPoses` 路径不动
- 头注释与 473-503 块注释改为引用 mask-animator.mjs 语义；切片不变量注释保留

### M4：更新 `tests/apple-music-style.test.mjs`

- :314 `0.5 + (edge - x) / fade` 断言改为新表达式（保留"簇透明度由前沿与软边求值"语义）
- 新增架构断言：AmlLineView 必须含 `generateWordKeyframes` 调用与 mask-animator import（扫掠时间线来自 base 层）
- 其余断言（fade 公式、layer.enabled、300/450、切片机制）不动

### M5：管线 + 实机验证

`npm run format:write && npm run check && npm test && npm run build` → `publish-manifest --out` + prettier + sha256 一致 → 部署宿主实机验证：

- 播放中扫掠逐词推进、词间带停驻（间隙冻结）、seek 后带位置即时正确、暂停冻结
- 首词头部起点、末词唱完恰好全亮、换行第二行渐变方向正确（既有修复不回退）
- 与重构前同曲对照截图应无可见差异（等价性）

## 关键文件

新增：`plugins/apple-music-style/qml/amll/base/mask-animator.mjs`、`tests/amll-mask-animator.test.mjs`
修改：`plugins/apple-music-style/qml/amll/AmlLineView.qml`、`tests/apple-music-style.test.mjs`、（如 README 有扫掠描述则同步）
只读参考：`D:\Code\applemusic-like-lyrics-main\packages\core\src\lyric-player\dom\animation\mask\{utils,animator-web,animator-calc,types}.ts`

按惯例：完成后不自动提交，临时截图删除。
