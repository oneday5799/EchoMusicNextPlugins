#version 440
// AMLL 扫掠主文本 GPU 渲染——顶点着色器。
// 每实例 8×vec4（stride 128B，stepMode instance），quad 以 triangle-strip
// 4 顶点角生成；坐标全部为逻辑 px（top-left 原点），像素换算用 frame
// uniform 的 viewport.z（窗口 DPR），NDC 映射与 spectrum.vert 同式。
layout(location = 0) in vec4 aQuad;   // [x, y, w, h] 强调缩放后的 run 内逻辑 px 墨盒
layout(location = 1) in vec4 aUv;     // [u, v, du, dv] 所选 mip 级归一化 uv（V 向下）
layout(location = 2) in vec4 aOrigin; // [x, y, lineAlpha, haloOpacity] 行原点（surface 逻辑 px）
layout(location = 3) in vec4 aBand;   // [center, fade, glyphAlpha, haloRadius] 文本坐标
layout(location = 4) in vec4 aText;   // [x0, x1, y0, y1] 未缩放文本坐标（遮罩求值域）
layout(location = 5) in vec4 aPlayed; // 亮色 sRGB
layout(location = 6) in vec4 aDim;    // 暗色 sRGB
layout(location = 7) in vec4 aBlur;   // [sigma, 0, 0, 0] 行模糊 σ（surface 逻辑 px）
layout(location = 0) out vec2 vUv;
layout(location = 1) out vec2 vTexel; // 每 surface 逻辑 px 的 uv 步长（辉光/模糊 tap 偏移用）
layout(location = 2) out vec3 vMask;  // textX, bandCenter, fade
layout(location = 3) out vec4 vAlpha; // lineAlpha, glyphAlpha, haloRadius, haloOpacity
layout(location = 4) out vec4 vPlayed;
layout(location = 5) out vec4 vDim;
layout(location = 6) out vec4 vBounds; // 墨盒 uv 范围 [u0, v0, u1, v1]（盒外覆盖率为 0）
layout(location = 7) out float vSigma;
layout(std140, binding = 0) uniform Frame
{
    vec4 viewport;
    vec4 outputInfo;
    mat4 correction;
}
frame;
void main()
{
    // 模糊尾部外扩 3σ：角在 [-e, 1+e] 上生成，uv/遮罩域按同一线性映射外推
    // （盒外由片元着色器按 vBounds 置零，图集邻居不会被采进来）
    float sigma = max(aBlur.x, 0.0);
    vec2 e = vec2(3.0 * sigma) / max(aQuad.zw, vec2(1e-3));
    vec2 c = vec2(float(gl_VertexIndex & 1), float(gl_VertexIndex >> 1)) * (1.0 + 2.0 * e) - e;
    vec2 local = aQuad.xy + c * aQuad.zw;
    vUv = aUv.xy + c * aUv.zw;
    vBounds = vec4(aUv.xy, aUv.xy + aUv.zw);
    vSigma = sigma;
    // 遮罩按未缩放文本坐标求值（CSS mask 先遮罩后变换语义；强调缩放围绕
    // 簇锚点，带宽内 0.2×字高量级的位移差异由此精确消除）
    float textX = mix(aText.x, aText.y, c.x);
    vMask = vec3(textX, aBand.x, aBand.y);
    vAlpha = vec4(aOrigin.z, aBand.z, aBand.w, aOrigin.w);
    vTexel = vec2(aUv.z / max(aQuad.z, 1e-3), aUv.w / max(aQuad.w, 1e-3));
    vPlayed = aPlayed;
    vDim = aDim;
    float dpr = max(1.0, frame.viewport.z);
    vec2 px = (aOrigin.xy + local) * dpr;
    vec2 ndc = vec2(px.x / frame.viewport.x * 2.0 - 1.0,
                    1.0 - px.y / frame.viewport.y * 2.0);
    gl_Position = frame.correction * vec4(ndc, 0.0, 1.0);
}
