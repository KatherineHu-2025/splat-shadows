// Shared light-visibility lookup, used by BOTH the splat shader (per-Gaussian) and our own shadow
// catcher material. Keeping one implementation means those two methods differ only in WHERE they
// evaluate visibility (Gaussian vs. proxy mesh), not in how.

uniform mat4 uLightViewProj;
uniform sampler2D uLightDepth;
uniform float uShadowBias;     // normalized light depth (main.js converts from metres)
uniform float uShadowMaxDist;  // normalized light depth; 0 = unbounded shadow column
uniform float uPcfRadius;   // 0 = single hard tap, 1 = 3x3, 2 = 5x5
uniform float uLightTexel;  // 1 / shadow map resolution

// First-surface map (fix for the leak, docs/dev-notes.md issue A). A splat depth camera along the
// light writes, per texel, where the light first hits the splat: the front-most Gaussian with
// alpha >= tau, stored as metres from the light frustum's mid-depth (RGBA16F keeps cm precision
// there), FAR where nothing was hit. A receiver more than uFirstSurfaceTol (normalized light depth)
// behind that surface is occluded by the splat itself, so a virtual caster adds no shadow there:
// it is already in the splat's baked shadow.
uniform float uFirstSurface;       // 1 = apply the test
uniform sampler2D uFirstSurfaceMap;
uniform float uFirstSurfaceTol;    // normalized light depth
uniform float uLightDepthRange;    // metres covered by normalized light depth 0..1
// Callers that must not use the splat's first surface (the proxy truth) set this to 0.
float gFirstSurfaceOn = 1.0;

// normalized light depth of the first splat surface at uv (> 1 where the light hits no splat)
float firstSurfaceDepth(vec2 uv) {
    return texture(uFirstSurfaceMap, uv).r / uLightDepthRange + 0.5;
}

// returns 1 = lit, 0 = shadowed (fractional with PCF); inside = point is in the light frustum
float lightVisibility(vec3 worldPos, out bool inside) {
    vec4 clip = uLightViewProj * vec4(worldPos, 1.0);
    vec3 coord = (clip.xyz / clip.w) * 0.5 + 0.5;   // WebGL NDC [-1,1] -> [0,1]
    inside = all(greaterThanEqual(coord, vec3(0.0))) && all(lessThanEqual(coord, vec3(1.0)));
    if (!inside) {
        return 1.0;
    }
    float ref = coord.z - uShadowBias;
    bool useFirstSurface = uFirstSurface > 0.5 && gFirstSurfaceOn > 0.5;
    int r = int(uPcfRadius + 0.5);
    float lit = 0.0;
    float n = 0.0;
    for (int y = -2; y <= 2; y++) {
        for (int x = -2; x <= 2; x++) {
            if (abs(x) > r || abs(y) > r) continue;
            vec2 uv = coord.xy + vec2(float(x), float(y)) * uLightTexel;
            float occ = texture(uLightDepth, uv).r;
            // Shadowed if behind the occluder; with uShadowMaxDist > 0, only within that distance
            // behind it (a cheap stand-in for receiver-to-receiver occlusion, see docs/dev-notes.md, issue A).
            float behind = coord.z - occ;
            bool shadowed = ref > occ && (uShadowMaxDist <= 0.0 || behind < uShadowMaxDist);
            // ...and not hidden from the light by the splat's own first surface
            if (shadowed && useFirstSurface) {
                shadowed = coord.z <= firstSurfaceDepth(uv) + uFirstSurfaceTol;
            }
            lit += shadowed ? 0.0 : 1.0;
            n += 1.0;
        }
    }
    return lit / n;
}
