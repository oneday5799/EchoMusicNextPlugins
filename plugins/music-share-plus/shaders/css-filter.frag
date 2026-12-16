// CSS filter 颜色滤镜：brightness() 与 saturate()，语义与 Chromium 一致——
// 直接在 sRGB 上做线性运算（不转线性光），中间结果不裁剪，最后裁到 0..1。
//   brightness(b)：逐通道乘 b
//   saturate(s)：  围绕 Rec.709 亮度插值，out = luma + s × (c - luma)，
//                 luma = 0.213 r + 0.715 g + 0.072 b
// Qt Quick 的 MultiEffect 做法不同（brightness 是加法、饱和度用 Rec.601 权重），
// 无法换算出等价参数，所以单独写这个着色器，接在模糊之后。
// 纹理是预乘 alpha：先还原直通色，变换后再预乘回去。
#version 440
layout(location = 0) in vec2 qt_TexCoord0;
layout(location = 0) out vec4 fragColor;
layout(std140, binding = 0) uniform buf
{
    mat4 qt_Matrix;
    float qt_Opacity;
    float brightness;
    float saturation;
    // 源纹理可能位于图集内：Qt 注入它在纹理中的子矩形
    vec4 qt_SubRect_source;
};
layout(binding = 1) uniform sampler2D source;

void main()
{
    vec2 uv = qt_SubRect_source.xy + qt_TexCoord0 * qt_SubRect_source.zw;
    vec4 texel = texture(source, uv);
    float alpha = texel.a;
    vec3 color = alpha > 0.0001 ? texel.rgb / alpha : vec3(0.0);
    color *= brightness;
    float luma = dot(color, vec3(0.213, 0.715, 0.072));
    color = luma + saturation * (color - luma);
    color = clamp(color, vec3(0.0), vec3(1.0));
    fragColor = vec4(color * alpha, alpha) * qt_Opacity;
}
