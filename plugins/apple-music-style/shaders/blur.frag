#version 440
// 原生回退路径的远行模糊：可分离高斯的一个方向（AmlGroupView 两遍串接）。
// σ 以逻辑 px 给出，与 GPU 路径 glyph.frag 同一口径（σ = min(5, blur)），
// 交接前后观感一致；纹素换算按实际纹理尺寸 / 逻辑尺寸，不依赖屏幕 DPR。
// 输入为 Qt 的预乘纹理，预乘域直接加权平均。
layout(location = 0) in vec2 qt_TexCoord0;
layout(location = 0) out vec4 fragColor;
layout(std140, binding = 0) uniform buf {
    mat4 qt_Matrix;
    float qt_Opacity;
    vec2 direction;
    vec2 logicalSize;
    float sigma;
};
layout(binding = 1) uniform sampler2D source;
void main()
{
    vec2 size = vec2(textureSize(source, 0));
    float texels = dot(direction, size / max(logicalSize, vec2(1.0)));
    // 循环上限 ±48 纹素：σ 封顶 16 纹素（σ=5 逻辑 px 时 DPR ≤ 3.2 精确）
    float s = min(sigma * texels, 16.0);
    if (s < 0.05) {
        fragColor = texture(source, qt_TexCoord0) * qt_Opacity;
        return;
    }
    vec2 stride = direction / size;
    float radius = ceil(3.0 * s);
    vec4 total = vec4(0.0);
    float weights = 0.0;
    for (int i = -48; i <= 48; ++i) {
        float o = float(i);
        if (abs(o) > radius)
            continue;
        float w = exp(-0.5 * o * o / (s * s));
        total += texture(source, qt_TexCoord0 + stride * o) * w;
        weights += w;
    }
    fragColor = total / weights * qt_Opacity;
}
