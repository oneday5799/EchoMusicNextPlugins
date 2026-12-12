// 圆角封面：封面纹理等比裁切采样，边缘按圆角矩形的有符号距离逐像素抗锯齿。
// 距离以图元的逻辑像素为单位，用屏幕空间导数换算到设备像素——预览缩放、高 DPI
// 以及导出放大时，边缘过渡都保持约一个设备像素。输出预乘 alpha，与 Qt Quick 一致。
#version 440
layout(location = 0) in vec2 qt_TexCoord0;
layout(location = 0) out vec4 fragColor;
layout(std140, binding = 0) uniform buf
{
    mat4 qt_Matrix;
    float qt_Opacity;
    vec2 itemSize;
    float cornerRadius;
    vec2 cropScale;
    // 封面纹理可能位于图集内：Qt 注入它在纹理中的子矩形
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
    vec2 halfSize = itemSize * 0.5;
    float radius = clamp(cornerRadius, 0.0, min(halfSize.x, halfSize.y));
    float distance = roundedDistance(qt_TexCoord0 * itemSize - halfSize, halfSize, radius);
    float devicePixel = max(length(vec2(dFdx(distance), dFdy(distance))), 0.0001);
    float coverage = clamp(0.5 - distance / devicePixel, 0.0, 1.0);
    vec2 uv = (qt_TexCoord0 - 0.5) * cropScale + 0.5;
    uv = qt_SubRect_source.xy + uv * qt_SubRect_source.zw;
    fragColor = texture(source, uv) * (qt_Opacity * coverage);
}
