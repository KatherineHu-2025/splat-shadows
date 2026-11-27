// gsplatModifyVS override for the quad renderer's vertex shader (gsplatVS). It runs once per
// Gaussian per frame, at render time; the work buffer is not re-rendered.
//
// Call order inside gsplatVS (engine 2.23.3):
//   modifySplatCenter -> initCorner -> modifySplatRotationScale -> ... -> modifySplatColor
// so the rotation/scale captured in modifySplatRotationScale are available in modifySplatColor.
// In the unified renderer the work buffer stores world-space data, so "center", "rotation" and
// "scale" here are world space. (They would be model space in the non-unified renderer.)
//
// Samples a light-space depth map that contains ONLY the virtual objects (see lightDepth.js), so
// splats never shadow themselves.
//
// uShadowMode:
//   0 = off (unmodified splat)
//   1 = per-Gaussian: visibility averaged over uSamples points on the Gaussian (1, 5 or 9)
//   2 = debug: green = lit, red = shadowed, blue = outside the light frustum (center sample only)
//   3 = per-fragment: this shader only passes per-Gaussian data on (center, normal, radius, cull
//       flag); the lookup runs per pixel in splatShadow.glsl.frag
//   4 = per-pixel: splat left unmodified; a full-screen pass (screenShadow.glsl.*) darkens it using
//       a splat depth texture rendered by a second camera
// The cull flag (maybeShadowed) also skips the per-Gaussian lookups, with uCull = 1.
// uVisView = 1 replaces the splat colour with its shadow factor, so the framebuffer holds the
// alpha-blended visibility sum_i T_i a_i v_i instead of colour. Used for error measurement.

// lightVisibility(), uLightViewProj, uLightDepth, uShadowBias, uPcfRadius come from
// shadowCommon.glsl, which main.js prepends to this chunk.
uniform float uShadowMode;
uniform float uShadowIntensity;
uniform float uSamples;      // 1, 5 or 9
uniform float uSampleSigma;  // sample offset in units of the Gaussian's std-dev
uniform float uVisView;
uniform float uStencil;      // 0 = ring (equal weights), 1 = Gauss-Hermite (density weighted)
// Culling (uCull = 1): skip all lookups for Gaussians that cannot be shadowed. The CPU sends the
// casters' bounds in light space: uCasterRect = (minU, minV, maxU, maxV) in shadow-map uv and
// uCasterMinZ = the casters' nearest normalized light depth. uLightUvPerM / uLightZPerM convert
// metres into those units (the light camera is orthographic, so both are constants).
uniform float uCull;
uniform float uSplatPass;   // which camera is drawing (set per camera in main.js; 2 = first-surface pass)
uniform vec4 uCasterRect;
uniform float uCasterMinZ;
uniform float uLightUvPerM;
uniform float uLightZPerM;

// Every lookup point of every method stays within this many std-devs of the center: the
// per-Gaussian stencil reaches 2 sigma, the rendered quad ~2.8 sigma, and (b) is clamped to 3 sigma.
// 3.5 leaves a margin for perspective in the per-fragment estimates.
const float CULL_SIGMAS = 3.5;

vec4 gRotation = vec4(0.0, 0.0, 0.0, 1.0);  // xyzw
vec3 gScale = vec3(0.0);

void modifySplatCenter(inout vec3 center) {
}

void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) {
    gRotation = rotation;
    gScale = scale;
}

vec3 quatRotate(vec4 q, vec3 v) {
    vec3 t = 2.0 * cross(q.xyz, v);
    return v + q.w * t + cross(q.xyz, t);
}

float vis(vec3 p) {
    bool inside;
    return lightVisibility(p, inside);
}

float maxScale() {
    return max(gScale.x, max(gScale.y, gScale.z));
}

// unit normal of a flat Gaussian: its shortest axis, rotated to world space
vec3 shortestAxis() {
    vec3 ax = gScale.x <= gScale.y && gScale.x <= gScale.z ? vec3(1.0, 0.0, 0.0)
            : (gScale.y <= gScale.z ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0));
    return normalize(quatRotate(gRotation, ax));
}

// Conservative: false only if no point within radius r of the center can be behind a caster.
// The caster rect is grown by r plus the PCF kernel, and compared as a square, so it can only
// over-include. Gaussians that pass still run the exact test.
bool maybeShadowed(vec3 center, float r) {
    if (uCull < 0.5) {
        return true;
    }
    vec4 clip = uLightViewProj * vec4(center, 1.0);
    vec3 coord = (clip.xyz / clip.w) * 0.5 + 0.5;
    float grow = r * uLightUvPerM + (uPcfRadius + 1.0) * uLightTexel;
    bool overlap = all(greaterThanEqual(coord.xy, uCasterRect.xy - grow)) && all(lessThanEqual(coord.xy, uCasterRect.zw + grow));
    bool behind = coord.z + r * uLightZPerM > uCasterMinZ;
    return overlap && behind;
}

// Average visibility over a small stencil on the Gaussian's two largest axes.
// Still ONE value per Gaussian: it turns a hard 0/1 into the fraction of the footprint in shadow,
// but cannot vary across the footprint (that needs the per-fragment method).
float perGaussianVisibility(vec3 center) {
    float v = vis(center);
    if (uSamples < 1.5) {
        return v;
    }

    // pick the two largest axes (a flat floor Gaussian lies in that plane)
    vec3 s = gScale;
    vec3 ax0 = vec3(1.0, 0.0, 0.0), ax1 = vec3(0.0, 1.0, 0.0), ax2 = vec3(0.0, 0.0, 1.0);
    float s0 = s.x, s1 = s.y, s2 = s.z;
    if (s0 < s1) { float t = s0; s0 = s1; s1 = t; vec3 a = ax0; ax0 = ax1; ax1 = a; }
    if (s1 < s2) { float t = s1; s1 = s2; s2 = t; vec3 a = ax1; ax1 = ax2; ax2 = a; }
    if (s0 < s1) { float t = s0; s0 = s1; s1 = t; vec3 a = ax0; ax0 = ax1; ax1 = a; }

    if (uStencil > 0.5) {
        // Gauss-Hermite: nodes 0, +-sqrt(3) sigma per axis, weights 2/3, 1/6, 1/6. This estimates
        // the Gaussian-weighted shadow fraction of the footprint. uSampleSigma is ignored.
        //   k = 5: center 1/3, axis points 1/6 each
        //   k = 9: tensor product: center 4/9, axis points 1/9, corners 1/36
        vec3 gu = quatRotate(gRotation, ax0) * (s0 * 1.7320508);
        vec3 gw = quatRotate(gRotation, ax1) * (s1 * 1.7320508);
        float axes = vis(center + gu) + vis(center - gu) + vis(center + gw) + vis(center - gw);
        if (uSamples < 5.5) {
            return v / 3.0 + axes / 6.0;
        }
        float corners = vis(center + gu + gw) + vis(center + gu - gw) + vis(center - gu + gw) + vis(center - gu - gw);
        return v * (4.0 / 9.0) + axes / 9.0 + corners / 36.0;
    }

    vec3 u = quatRotate(gRotation, ax0) * (s0 * uSampleSigma);
    vec3 w = quatRotate(gRotation, ax1) * (s1 * uSampleSigma);

    // ring stencil: equal weights, diagonals on the same circle (radius = spread)
    float sum = v + vis(center + u) + vis(center - u) + vis(center + w) + vis(center - w);
    float n = 5.0;
    if (uSamples > 5.5) {
        // diagonals at the same radius
        vec3 d0 = (u + w) * 0.70710678;
        vec3 d1 = (u - w) * 0.70710678;
        sum += vis(center + d0) + vis(center - d0) + vis(center + d1) + vis(center - d1);
        n = 9.0;
    }
    return sum / n;
}

void modifySplatColor(vec3 center, inout vec4 clr) {
    // per-Gaussian data for the fragment shader (splatShadow.glsl.frag). Written in every mode so
    // the varyings are always defined; per-fragment (mode 3) and the splat depth pass read them.
    float r = CULL_SIGMAS * maxScale();
    bool maybe = maybeShadowed(center, r);
    setShadowCenter(center);
    setShadowNormal(shortestAxis());
    setShadowRadius(3.0 * maxScale());
    setShadowFlag(maybe ? 1.0 : 0.0);

    // First-surface pass from the light: it only keeps fragments behind a caster in that caster's
    // texels, which is exactly what maybeShadowed() tests conservatively. Every other Gaussian is
    // dropped before rasterization (the engine discards splats with alpha <= alphaClip right after
    // this call), so the pass costs only the Gaussians near a shadow.
    if (uSplatPass > 1.5 && !maybe) {
        clr.a = 0.0;
        return;
    }

    if (abs(uShadowMode - 3.0) < 0.5) {
        // per-fragment: the lookup happens per pixel in the fragment shader
        if (uVisView > 0.5) {
            clr.rgb = vec3(1.0);
        }
        return;
    }

    // 0 = off, 4 = per-pixel (the full-screen pass darkens the frame afterwards, like a catcher)
    if (uShadowMode < 0.5 || uShadowMode > 3.5) {
        if (uVisView > 0.5) {
            clr.rgb = vec3(1.0);   // no direct shadow: fully lit (the catcher may still darken it)
        }
        return;
    }

    if (uShadowMode > 1.5) {
        bool inside;
        float v = lightVisibility(center, inside);
        vec3 tint = !inside ? vec3(0.2, 0.3, 1.0) : mix(vec3(1.0, 0.1, 0.1), vec3(0.1, 1.0, 0.1), v);
        clr.rgb = mix(clr.rgb, tint, 0.6);
        return;
    }

    float shade = mix(1.0 - uShadowIntensity, 1.0, maybe ? perGaussianVisibility(center) : 1.0);
    if (uVisView > 0.5) {
        clr.rgb = vec3(shade);
    } else {
        // baked lighting already contains ambient, so darken rather than black out
        clr.rgb *= shade;
    }
}
