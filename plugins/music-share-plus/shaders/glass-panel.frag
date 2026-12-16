// 毛玻璃面板，对应 CSS：
//   background: rgba(255,255,255,.13); border: 1.5px solid rgba(255,255,255,.28);
//   box-shadow: inset 0 1px 0 rgba(255,255,255,.25);
//   backdrop-filter: blur(26px) brightness(1.12)
// source 是整张背景的模糊结果（MultiEffect 的输出），这里按面板形状裁剪，
// 依次叠上亮度、底色、内高光、描边，顺序与浏览器绘制盒模型一致。
// brightness 与 CSS filter 同义：在 sRGB 上直接乘，最后裁到 alpha 以内（背景不透明时即 0..1）。
// 面板只占背景中的一块：sourceOffset / sourceScale 是面板在背景纹理里的归一化矩形。
#version 440
layout(location = 0) in vec2 qt_TexCoord0;
layout(location = 0) out vec4 fragColor;
layout(std140, binding = 0) uniform buf
{
    mat4 qt_Matrix;
    float qt_Opacity;
    vec2 itemSize;
    float cornerRadius;
    float borderWidth;
    vec4 borderColor;
    vec4 tintColor;
    float brightness;
    vec2 insetOffset;
    // QML 的 color 属性传入着色器时已是预乘 alpha
    vec4 insetColor;
    // 面板在源纹理中的归一化位置与大小
    vec2 sourceOffset;
    vec2 sourceScale;
    // 源纹理可能位于图集内：Qt 注入它在纹理中的子矩形
    vec4 qt_SubRect_source;
};
layout(binding = 1) uniform sampler2D source;

// 点到圆角矩形边界的距离：内部为负，外部为正
float roundedDistance(vec2 point, vec2 halfSize, float radius)
{
    vec2 corner = abs(point) - halfSize + radius;
    return length(max(corner, vec2(0.0))) + min(max(corner.x, corner.y), 0.0) - radius;
}

void main()
{
    vec2 point = qt_TexCoord0 * itemSize;
    vec2 halfSize = itemSize * 0.5;
    float radius = clamp(cornerRadius, 0.0, min(halfSize.x, halfSize.y));
    float distance = roundedDistance(point - halfSize, halfSize, radius);
    float devicePixel = max(length(vec2(dFdx(distance), dFdy(distance))), 0.0001);
    float coverage = clamp(0.5 - distance / devicePixel, 0.0, 1.0);

    vec2 uv = qt_SubRect_source.xy + (sourceOffset + qt_TexCoord0 * sourceScale) * qt_SubRect_source.zw;
    vec4 color = texture(source, uv);
    color.rgb = min(color.rgb * brightness, vec3(color.a));

    // 底色（预乘 over）
    color.rgb = color.rgb * (1.0 - tintColor.a) + tintColor.rgb;
    color.a = color.a * (1.0 - tintColor.a) + tintColor.a;

    // 内高光裁剪到边框内侧；硬边，按设备像素抗锯齿。
    // 它是「边框内侧的形状按 insetOffset 平移」之后露出来的那一侧，即 inner 为正的区域
    vec2 innerHalf = halfSize - borderWidth;
    float inner = roundedDistance(point - insetOffset - halfSize, innerHalf, max(radius - borderWidth, 0.0));
    float insetAlpha = clamp(0.5 + inner / devicePixel, 0.0, 1.0) * insetColor.a;
    color.rgb = color.rgb * (1.0 - insetAlpha) + insetColor.rgb * (insetAlpha / max(insetColor.a, 0.0001));
    color.a = color.a * (1.0 - insetAlpha) + insetAlpha;

    // 描边：形状内 borderWidth 宽的一圈，即 distance ∈ [-borderWidth, 0]
    float borderAlpha = clamp(0.5 + distance / devicePixel, 0.0, 1.0)
        * clamp(0.5 + (distance + borderWidth) / devicePixel, 0.0, 1.0) * borderColor.a;
    color.rgb = color.rgb * (1.0 - borderAlpha) + borderColor.rgb * (borderAlpha / max(borderColor.a, 0.0001));
    color.a = color.a * (1.0 - borderAlpha) + borderAlpha;

    fragColor = color * (coverage * qt_Opacity);
}
