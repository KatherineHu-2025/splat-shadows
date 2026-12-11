// Full-screen pass, three uses (uTruth):
//
// 0 = per-pixel shadows (estimate d): one lookup per screen pixel at the splat's own surface point.
//     A second camera, at the main camera's pose, renders the splats into uSplatDepth (RGBA16F) with
//     the splat shader in its depth mode (splatShadow.glsl.frag, uSplatPass = 1): r = ray distance of
//     the surface, premultiplied by a. Here the point is rebuilt on this pixel's camera ray, looked up
//     through the shared lightVisibility(), and the frame is darkened by a multiplicative blend,
//     exactly like a shadow catcher whose mesh is the splat's own depth.
// 1 = proxy truth: the same lookup at the nearest hit of the pixel's ray with the proxy geometry
//     (floor plane + tabletop rectangle, proxyScene.glsl). Where the tabletop blocks the light the
//     point gets no virtual shadow: the table is an occluder, so this reference scores the leak.
//     Does not use uSplatDepth.
// 2 = proxy mask: white where the proxy is the visible surface, black where it isn't (no proxy
//     hit, or splats in front of it). uSplatDepth then holds the accumulated opacity of the splat
//     fragments in front of the proxy (uDepthMode = 2 in the splat depth pass).
//
// shadowCommon.glsl and proxyScene.glsl are prepended in JS.
uniform sampler2D uSplatDepth;
uniform mat4 uCamInvViewProj;
uniform vec3 uCamPos;
uniform vec2 uViewport;
uniform float uShadowIntensity;
uniform float uTruth;
uniform vec2 uDepthSize;   // uSplatDepth size in texels (smaller than the canvas when depthScale < 1)

// Ray distance from the splat depth texture, upsampled depth-aware: bilinear between the 2x2
// nearest texels, skipping texels with no surface and texels across a depth jump (> 5 cm + 2%
// from the nearest texel), so object edges don't blend into points in mid-air. With a full-size
// texture the weights collapse onto the nearest texel. Returns -1 where there is no surface.
float splatRayDist(vec2 uv) {
    ivec2 maxp = ivec2(uDepthSize) - 1;
    vec4 dn = texelFetch(uSplatDepth, clamp(ivec2(uv * uDepthSize), ivec2(0), maxp), 0);
    if (dn.a <= 0.01) {
        return -1.0;
    }
    float tn = dn.r / dn.a;
    vec2 st = uv * uDepthSize - 0.5;
    ivec2 p0 = ivec2(floor(st));
    vec2 f = fract(st);
    float sum = 0.0, wsum = 0.0;
    for (int j = 0; j <= 1; j++) {
        for (int i = 0; i <= 1; i++) {
            vec4 d = texelFetch(uSplatDepth, clamp(p0 + ivec2(i, j), ivec2(0), maxp), 0);
            if (d.a <= 0.01) continue;
            float t = d.r / d.a;
            if (abs(t - tn) > 0.05 + 0.02 * tn) continue;
            float w = (i == 1 ? f.x : 1.0 - f.x) * (j == 1 ? f.y : 1.0 - f.y);
            sum += w * t;
            wsum += w;
        }
    }
    return wsum > 1e-4 ? sum / wsum : tn;
}

void main(void) {
    vec2 uv = gl_FragCoord.xy / uViewport;
    vec2 ndc = uv * 2.0 - 1.0;
    vec4 w = uCamInvViewProj * vec4(ndc, 0.0, 1.0);
    vec3 dir = normalize(w.xyz / w.w - uCamPos);
    bool inside;
    float shade = 1.0;

    if (uTruth > 1.5) {
        float occluded = texture(uSplatDepth, uv).a;
        shade = (proxyRayDist(uCamPos, dir) > 0.0 && occluded < 0.5) ? 1.0 : 0.0;
    } else if (uTruth > 0.5) {
        gFirstSurfaceOn = 0.0; // the truth uses its own analytic tabletop test, not the splat's
        float t = proxyRayDist(uCamPos, dir);
        if (t > 0.0) {
            vec3 p = uCamPos + t * dir;
            float vis = proxyTableBlocksLight(p) ? 1.0 : lightVisibility(p, inside);
            shade = mix(1.0 - uShadowIntensity, 1.0, vis);
        }
    } else {
        float t = splatRayDist(uv);
        if (t > 0.0) {
            float vis = lightVisibility(uCamPos + t * dir, inside);
            shade = mix(1.0 - uShadowIntensity, 1.0, vis);
        }
    }
    gl_FragColor = vec4(vec3(shade), 1.0);
}
