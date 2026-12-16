// 元素倒影，对应 -webkit-box-reflect: below <间距> linear-gradient(transparent S%, <fadeAlpha>)：
// 把源纹理垂直翻转，再乘一层渐变 alpha。Blink 的遮罩是跟着内容一起翻转的，
// 所以渐变「下端」落在倒影的顶缘：倒影从顶缘的 fadeAlpha 起，向下到 fadeEnd 处渐隐为 0。
// 源是预乘 alpha 的图层纹理，直接按系数缩放即可。
#version 440
layout(location = 0) in vec2 qt_TexCoord0;
layout(location = 0) out vec4 fragColor;
layout(std140, binding = 0) uniform buf
{
    mat4 qt_Matrix;
    float qt_Opacity;
    float fadeEnd;
    float fadeAlpha;
    vec4 qt_SubRect_source;
};
layout(binding = 1) uniform sampler2D source;

void main()
{
    vec2 uv = vec2(qt_TexCoord0.x, 1.0 - qt_TexCoord0.y);
    uv = qt_SubRect_source.xy + uv * qt_SubRect_source.zw;
    float span = max(fadeEnd, 0.0001);
    float fade = clamp(1.0 - qt_TexCoord0.y / span, 0.0, 1.0) * fadeAlpha;
    fragColor = texture(source, uv) * (fade * qt_Opacity);
}
