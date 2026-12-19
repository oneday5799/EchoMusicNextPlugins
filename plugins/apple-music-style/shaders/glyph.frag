#version 440
// AMLL 扫掠主文本 GPU 渲染——片元着色器。
// 逐像素带遮罩（CSS mask 线性渐变的精确等价）取代宿主 pose 切片 + 外伸
// 近似；墨色直通 alpha（无切片叠画 ⇒ 不再需要不透明外观与背景估计锚定）；
// 辉光 = 覆盖率三环（0.4r/0.8r/1.2r）加权环采（半径由宿主侧钳到 ≤2 逻辑
// px，与切片路径同档），随扫掠带遮罩渐入。
// 工作目标为线性预乘 RGBA（gpu-glyph-atlases.md「普通覆盖直接乘线性前
// 景色」；spectrum.frag 同口径 fragColor = vec4(rgb*alpha, alpha)）：
// 实例色以 sRGB 分量到达（Qt.color），先在 sRGB 域做带内插值（与 QML
// 路径观感一致），再整体线性化后预乘输出。
layout(location = 0) in vec2 vUv;
layout(location = 1) in vec2 vTexel;
layout(location = 2) in vec3 vMask;  // textX, bandCenter, fade
layout(location = 3) in vec4 vAlpha; // lineAlpha, glyphAlpha, haloRadius, haloOpacity
layout(location = 4) in vec4 vPlayed;
layout(location = 5) in vec4 vDim;
layout(location = 6) in vec4 vBounds;
layout(location = 7) in float vSigma;
layout(location = 0) out vec4 fragColor;
layout(binding = 1) uniform sampler2D page;
vec3 srgbToLinear(vec3 c)
{
    return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)),
               greaterThan(c, vec3(0.04045)));
}
// 墨盒外覆盖率为 0：外扩后的 uv 越过本字形的图集矩形，不能采到邻居字形
float coverage(vec2 uv)
{
    vec2 inside = step(vBounds.xy, uv) * step(uv, vBounds.zw);
    return texture(page, uv).r * inside.x * inside.y;
}
// 远行模糊：7×7 高斯。mip 级只当降采样源——单 tap 双线性放大 1/4、1/8 级
// 会把纹素格子直接放大成块（「马赛克」）。渲染器选级保证 σ ≤ 2 纹素（±3
// tap 覆盖 ±1.5σ）；所选级已含约半纹素的降采样预模糊，核只补 σ 的差额
float blurredCoverage(vec2 uv)
{
    if (vSigma < 0.05)
        return coverage(uv);
    vec2 texel = 1.0 / vec2(textureSize(page, 0));
    vec2 sigmaTex = vSigma * vTexel / texel;
    vec2 k = sqrt(max(sigmaTex * sigmaTex - 0.25, vec2(0.0)));
    if (max(k.x, k.y) < 0.05)
        return coverage(uv);
    vec2 inv = 1.0 / max(k, vec2(1e-3));
    float sum = 0.0;
    float total = 0.0;
    for (int j = -3; j <= 3; ++j) {
        float wy = exp(-0.5 * float(j * j) * inv.y * inv.y);
        for (int i = -3; i <= 3; ++i) {
            float w = wy * exp(-0.5 * float(i * i) * inv.x * inv.x);
            sum += w * coverage(uv + vec2(float(i), float(j)) * texel);
            total += w;
        }
    }
    return sum / total;
}
void main()
{
    float cov = blurredCoverage(vUv);
    // 逐像素带遮罩：带心 bandCenter、软边宽 fade。方向与原生切片路径同式：
    // o = 0.5 + (bandCenter − textX)/fade（AmlLineView.__sweepPosesCore 的 oL/oR）
    // ⇒ 带左（扫掠已过 = 已唱）为满亮，带右（未唱）为暗端。
    // 剖面不同式（有意保留）：原生把每片切片的 o 过一遍 smoothstep 后再平铺
    // 该片颜色，GPU 直接线性逐像素插值——两端点值一致，中段灰带宽度略有出入。
    // 早先写成 (textX − (center − fade/2))/fade，把两端贴反：同一行同一帧
    // 原生画 dimColor、GPU 画 brightColor（2026-12-20 红/蓝对照实测：原生
    // hist 全暗分支、GPU 整行取 vPlayed）。三条恒等判据的浮点舍入分歧
    // （切片消失 bug 根因）在连续求值下仍不存在。
    float fade = max(vMask.z, 1e-4);
    float m = clamp((vMask.y + fade * 0.5 - vMask.x) / fade, 0.0, 1.0);
    vec3 ink = mix(vDim.rgb, vPlayed.rgb, m);
    float body = cov * mix(vDim.a, vPlayed.a, m) * vAlpha.x * vAlpha.y;
    vec3 pm = srgbToLinear(ink) * body;
    // 辉光：向外环采覆盖率的低频项；半径是宿主侧已钳到 ≤2 逻辑 px 的意图半径，
    // 与切片路径同档（宿主另有 pose 四边形外扩直边与 16px 模糊档钳制）。
    // 单半径 8 tap 是 8 份不衰减的偏移副本——笔画外缘留下一圈比字形大出
    // radius 的硬边描边（2026-12-20 用户实测「播放行末尾关键字高亮描边」：
    // 句尾词 blurBase 额外 ×1.5，半径最大最显眼）。CSS text-shadow .1em 是
    // 高斯剖面，中心亮向外衰减，故按 0.4r/0.8r/1.2r 三环加权（权重和 1，
    // 峰值亮度不变）；半径本身由宿主侧钳到 ≤2，见上一条。
    // 另乘带遮罩 m：切片路径的 halo 随每片切片自身的颜色走（未唱片是暗色
    // halo，几乎不可见），原先无条件取亮色会在扫掠还没到的字上先画亮环。
    float glow = 0.0;
    if (vAlpha.z > 0.01 && vAlpha.w > 0.003 && m > 0.0) {
        vec2 t = vTexel * vAlpha.z;
        float g = 0.0;
        for (int k = 0; k < 8; ++k) {
            float ang = 0.78539816 * float(k);
            vec2 dir = vec2(cos(ang), sin(ang)) * t;
            g += 0.5 * coverage(vUv + dir * 0.4);
            g += 0.3 * coverage(vUv + dir * 0.8);
            g += 0.2 * coverage(vUv + dir * 1.2);
        }
        glow = g * 0.125 * vAlpha.w * m;
    }
    float outA = body + glow * (1.0 - body);
    pm += srgbToLinear(vPlayed.rgb) * (glow * (1.0 - body));
    fragColor = vec4(pm, outA);
}
