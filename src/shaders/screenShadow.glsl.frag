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
        vec4 d = texture(uSplatDepth, uv);
        if (d.a > 0.01) {
            float vis = lightVisibility(uCamPos + (d.r / d.a) * dir, inside);
            shade = mix(1.0 - uShadowIntensity, 1.0, vis);
        }
    }
    gl_FragColor = vec4(vec3(shade), 1.0);
}
