// Per-pixel shadows (estimate d): one lookup per screen pixel at the splat's own surface point.
//
// A second camera, at the main camera's pose, renders the splats into uSplatDepth (RGBA16F) with
// the splat shader in its depth mode (splatShadow.glsl.frag, uSplatPass = 1): r = ray distance of
// the surface, premultiplied by a. Here the point is rebuilt on this pixel's camera ray, looked up
// through the shared lightVisibility(), and the frame is darkened by a multiplicative blend,
// exactly like a shadow catcher whose mesh is the splat's own depth.
//
// shadowCommon.glsl is prepended in JS.
uniform sampler2D uSplatDepth;
uniform mat4 uCamInvViewProj;
uniform vec3 uCamPos;
uniform vec2 uViewport;
uniform float uShadowIntensity;

void main(void) {
    vec2 uv = gl_FragCoord.xy / uViewport;
    vec4 d = texture(uSplatDepth, uv);
    float shade = 1.0;
    if (d.a > 0.01) {
        vec2 ndc = uv * 2.0 - 1.0;
        vec4 w = uCamInvViewProj * vec4(ndc, 0.0, 1.0);
        vec3 dir = normalize(w.xyz / w.w - uCamPos);
        bool inside;
        float vis = lightVisibility(uCamPos + (d.r / d.a) * dir, inside);
        shade = mix(1.0 - uShadowIntensity, 1.0, vis);
    }
    gl_FragColor = vec4(vec3(shade), 1.0);
}
