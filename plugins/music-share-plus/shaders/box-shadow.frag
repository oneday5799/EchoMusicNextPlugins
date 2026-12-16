// 圆角矩形的盒阴影，对应 CSS box-shadow: [inset] Xpx Ypx Bpx color。
// 浏览器的做法：取元素形状按 (X, Y) 平移后的区域，把它的一侧涂成阴影色，
// 按 σ = B / 2 做高斯模糊，最后裁剪到元素内侧（inset）或元素外侧（普通阴影）。
// 于是在距形状边缘 d 处（形状外为正）：
//   内阴影  不透明度 = 1 − Φ(d / σ)
//   外阴影  不透明度 = Φ(−d / σ)
// Φ 为标准正态分布函数。B = 0 时是硬边（差集），边缘按设备像素抗锯齿。
// 到边缘的距离用屏幕空间导数换算到设备像素，预览缩放、高 DPI 与导出放大时过渡宽度一致。
//
// 没有直接用 QtQuick.Effects 的 RectangularShadow：它只有外阴影，而这里的磁带窗口
// 还需要带模糊的内阴影，两者共用一套实现，参数也与 CSS 一一对应（半径不用另外写）。
// 与 Chromium 的盒阴影逐点对比，各方向的亮度差在 4/255 以内。
#version 440
layout(location = 0) in vec2 qt_TexCoord0;
layout(location = 0) out vec4 fragColor;
layout(std140, binding = 0) uniform buf
{
    mat4 qt_Matrix;
    float qt_Opacity;
    vec2 itemSize;
    // 投影形状相对本项四边的内缩：外阴影的本项比目标大一圈
    float shapeInset;
    float cornerRadius;
    vec2 offset;
    float blur;
    // QML 的 color 属性传入着色器时已是预乘 alpha
    vec4 color;
    float inset;
};

// 点到圆角矩形边界的距离：内部为负，外部为正
float roundedDistance(vec2 point, vec2 halfSize, float radius)
{
    vec2 corner = abs(point) - halfSize + radius;
    return length(max(corner, vec2(0.0))) + min(max(corner.x, corner.y), 0.0) - radius;
}

// 标准正态分布函数 Φ(x) = (1 + erf(x / √2)) / 2，erf 用 Abramowitz-Stegun 7.1.26 近似
float normalCdf(float x)
{
    float z = abs(x) * 0.70710678;
    float t = 1.0 / (1.0 + 0.3275911 * z);
    float erf = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-z * z);
    return 0.5 * (1.0 + (x >= 0.0 ? erf : -erf));
}

void main()
{
    vec2 halfSize = itemSize * 0.5;
    vec2 shapeHalf = halfSize - shapeInset;
    float radius = clamp(cornerRadius, 0.0, min(shapeHalf.x, shapeHalf.y));
    vec2 point = qt_TexCoord0 * itemSize - halfSize;
    float distance = roundedDistance(point - offset, shapeHalf, radius);
    float coverage;
    if (blur > 0.0) {
        coverage = normalCdf((inset > 0.5 ? distance : -distance) / (blur * 0.5));
    } else {
        float devicePixel = max(length(vec2(dFdx(distance), dFdy(distance))), 0.0001);
        coverage = clamp(0.5 + (inset > 0.5 ? distance : -distance) / devicePixel, 0.0, 1.0);
    }
    // 内阴影只存在于元素自己（未平移的形状）内侧，圆角外面不能留阴影色
    if (inset > 0.5) {
        float own = roundedDistance(point, shapeHalf, radius);
        float devicePixel = max(length(vec2(dFdx(own), dFdy(own))), 0.0001);
        coverage *= clamp(0.5 - own / devicePixel, 0.0, 1.0);
    }
    fragColor = vec4(color.rgb, color.a) * (coverage * qt_Opacity);
}
