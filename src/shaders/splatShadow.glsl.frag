// gsplatModifyPS override for the splat fragment shader (gsplatPS). It runs once per covered pixel
// per Gaussian, after the Gaussian's alpha is known and before the premultiplied colour is written:
//     vec4 fragColor = vec4(gaussianColor.xyz, alpha);
//     modifySplatColor(gaussianUV, fragColor);
//     gl_FragColor = vec4(fragColor.xyz * fragColor.a, fragColor.a);
//
// Per-Gaussian data comes from the vertex shader through flat user varyings
// (app.scene.gsplat.varyings, see main.js): getShadowCenter() world center, getShadowNormal() unit
// shortest axis, getShadowRadius() 3 sigma along the longest axis, getShadowFlag() 0 = the cull test
// proved this Gaussian cannot be shadowed.
//
// The same shader serves three cameras, told apart by uSplatPass (set per camera through the
// device scope in main.js, NOT a material parameter):
//   uSplatPass = 2  first-surface camera along the light: writes where the light first hits the
//                   splat, for the leak fix in shadowCommon.glsl.
//   uSplatPass = 0  main camera. Per-fragment shadows when uShadowMode = 3: every pixel of every
//                   Gaussian estimates its own 3D point and looks THAT up in the light depth map.
//   uSplatPass = 1  splat depth camera, for per-pixel shadows (uShadowMode = 4). Writes the ray
//                   distance of the surface instead of colour; screenShadow.glsl.frag reads it.
//
// uPosEstimate (per-fragment) picks the 3D point on the pixel's camera ray:
//   0 = (a) at the same view depth as the Gaussian's center
//   1 = (b) where the ray crosses the plane through the center spanned by the two longest axes,
//           falling back to (a) when the crossing lies more than 3 sigma from the center (rays
//           nearly parallel to the plane)
//   9 = check: ray / catcher-plane intersection (y = uGroundY). Not a method (it needs the proxy
//       plane), but on open floor it must reproduce Catcher (ours), which validates the ray
//       reconstruction independently of any position estimate.
//
// lightVisibility() and its uniforms come from shadowCommon.glsl, and proxyRayDist() from
// proxyScene.glsl; main.js prepends both.
uniform float uShadowMode;
uniform float uShadowIntensity;
uniform float uPosEstimate;
uniform float uSplatPass;
uniform float uDepthMode;      // splat depth pass: 0 = front-most Gaussian with alpha >= uDepthAlpha, 1 = opacity-weighted mean,
                               // 2 = opacity of fragments in front of the proxy surface (truth mask; proxyScene.glsl)
uniform float uProxyMargin;    // mask: a fragment counts as "in front" if it is this much nearer than the proxy (m)
uniform float uDepthAlpha;
uniform mat4 uCamInvViewProj;  // inverse of the main camera's view-projection
uniform vec3 uCamPos;          // main camera position, world space
uniform vec3 uCamFwd;          // main camera forward (-Z), world space, unit length
uniform vec2 uViewport;        // main camera's render target size in pixels
uniform vec2 uDepthViewport;   // splat depth camera's target size (smaller when depthScale < 1)
uniform float uGroundY;        // catcher plane height (check estimate only)
// first-surface pass from the light (uSplatPass = 2); uToLight and uLightDepthRange come from the
// prepended chunks
uniform mat4 uLightInvViewProj;
uniform vec2 uLightViewport;   // first-surface map size in texels
uniform float uLightDepthAlpha;

// world-space direction of the camera ray through this pixel
vec3 pixelRayDir() {
    // the splat depth camera (uSplatPass = 1) may render at a lower resolution than the main one
    vec2 size = (uSplatPass > 0.5 && uSplatPass < 1.5) ? uDepthViewport : uViewport;
    vec2 ndc = gl_FragCoord.xy / size * 2.0 - 1.0;
    vec4 w = uCamInvViewProj * vec4(ndc, 0.0, 1.0);   // any NDC depth gives a point on the ray
    return normalize(w.xyz / w.w - uCamPos);
}

// (a): distance along the (unit) ray to the point whose view depth equals the center's. Exact for a
// Gaussian facing the camera; on a surface seen at an angle it lies on a plane parallel to the
// image, not on the surface.
float rayDistAtCenterDepth(vec3 center, vec3 dir) {
    return dot(center - uCamPos, uCamFwd) / dot(dir, uCamFwd);
}

// distance along the ray (o, dir) to the Gaussian's own plane, or `fallback` if the crossing lies
// more than `radius` from the center (rays nearly parallel to the plane)
float rayDistPlane(vec3 o, vec3 dir, vec3 center, vec3 normal, float radius, float fallback) {
    float dn = dot(dir, normal);
    if (abs(dn) < 1e-4) {
        return fallback;
    }
    float t = dot(center - o, normal) / dn;
    return (t > 0.0 && distance(o + t * dir, center) <= radius) ? t : fallback;
}

// (b): distance along the camera ray to the Gaussian's own plane, or (a) if that misses the Gaussian
float rayDistOnGaussianPlane(vec3 center, vec3 normal, float radius, vec3 dir) {
    return rayDistPlane(uCamPos, dir, center, normal, radius, rayDistAtCenterDepth(center, dir));
}

// ray distance of this fragment's 3D point, by uPosEstimate (shared by both passes)
float estimateRayDist(vec3 dir) {
    if (uPosEstimate > 8.5) {
        return (uGroundY - uCamPos.y) / dir.y;
    }
    if (uPosEstimate > 0.5) {
        return rayDistOnGaussianPlane(getShadowCenter(), getShadowNormal(), getShadowRadius(), dir);
    }
    return rayDistAtCenterDepth(getShadowCenter(), dir);
}

void modifySplatColor(vec2 gaussianUV, inout vec4 color) {
    if (uSplatPass > 1.5) {
        // First-surface pass from the light (orthographic, same frustum as the light depth map).
        // The light ray through this texel starts on the near plane; its point on the Gaussian
        // is estimate (b) along the light, falling back to the center's light depth. Written as
        // metres from the frustum's mid-depth, nearest fragment with alpha >= uLightDepthAlpha
        // wins (MIN blend on this camera's material copy, see main.js).
        if (color.a < uLightDepthAlpha) {
            discard;
        }
        vec2 luv = gl_FragCoord.xy / uLightViewport;
        vec2 ndc = luv * 2.0 - 1.0;
        vec4 o4 = uLightInvViewProj * vec4(ndc, -1.0, 1.0);
        vec3 o = o4.xyz / o4.w;
        vec3 dir = -uToLight;
        vec3 c = getShadowCenter();
        float t = rayDistPlane(o, dir, c, getShadowNormal(), getShadowRadius(), dot(c - o, dir));
        // Only surfaces BEHIND the caster on this light ray count: the leak is the shadow passing
        // through splat geometry between caster and receiver. Anything nearer the light (walls,
        // roof, far background splats, 17 m up in this scene) would also hide the caster itself,
        // and the baked lighting says the light reaches the scene, so it is ignored. Texels with no
        // caster (occ = 1) keep nothing: nothing to shadow there anyway.
        if (t / uLightDepthRange <= texture(uLightDepth, luv).r) {
            discard;
        }
        color = vec4(t - 0.5 * uLightDepthRange, 0.0, 0.0, 1.0);
        return;
    }
    if (uSplatPass > 0.5) {
        // Splat depth pass: t of this fragment's point, by the same uPosEstimate as per-fragment.
        //   front: alpha = 1 and MIN blending (set on this camera's material in main.js), so the
        //          nearest fragment with alpha >= uDepthAlpha wins whatever the draw order.
        //   mean:  true alpha, premultiplied blending over the back-to-front sort, accumulating
        //          (sum T_i a_i t_i, sum T_i a_i); the reader divides r by a.
        vec3 dir = pixelRayDir();
        float t = estimateRayDist(dir);
        if (uDepthMode > 1.5) {
            // proxy mask: only fragments clearly in front of the proxy surface count, and only
            // their opacity is kept (premultiplied alpha blending composes it order-independently:
            // a = 1 - prod(1 - a_i))
            float tp = proxyRayDist(uCamPos, dir);
            if (tp < 0.0 || t >= tp - uProxyMargin) {
                discard;
            }
            color = vec4(0.0, 0.0, 0.0, color.a);
        } else if (uDepthMode < 0.5) {
            if (color.a < uDepthAlpha) {
                discard;
            }
            color = vec4(t, 0.0, 0.0, 1.0);
        } else {
            color = vec4(t, 0.0, 0.0, color.a);
        }
        return;
    }

    // the cull flag assumes the point stays within a few sigma of the center: true for (a) and (b),
    // not for the plane check, which can land anywhere along the ray
    if (abs(uShadowMode - 3.0) > 0.5 || (getShadowFlag() < 0.5 && uPosEstimate < 8.5)) {
        return;
    }
    vec3 dir = pixelRayDir();
    bool inside;
    float v = lightVisibility(uCamPos + estimateRayDist(dir) * dir, inside);
    // in the visibility view the vertex shader already set rgb = 1, so this leaves the shadow factor
    color.rgb *= mix(1.0 - uShadowIntensity, 1.0, v);
}
