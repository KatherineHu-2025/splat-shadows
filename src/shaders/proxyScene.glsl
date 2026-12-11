// Hand-measured proxy geometry for the stand-in ground truth (see docs/dev-notes.md, "Proxy truth").
// The floor is the plane y = uProxyFloorY. The tabletop is the rectangle y = uProxyTableY over
// x in [rect.x, rect.y], z in [rect.z, rect.w], measured from the splat centers; xmin > xmax means
// the scene has no table. Prepended to the splat fragment shader (occlusion mask pass) and to the
// full-screen pass (truth frame and mask frame).
uniform float uProxyFloorY;
uniform float uProxyTableY;
uniform vec4 uProxyTableRect;  // xmin, xmax, zmin, zmax
uniform vec3 uToLight;         // unit direction from the scene toward the light

// ray distance to the tabletop rectangle, or -1 if the ray misses it
float proxyRayTable(vec3 o, vec3 d) {
    if (abs(d.y) < 1e-6) {
        return -1.0;
    }
    float t = (uProxyTableY - o.y) / d.y;
    vec3 p = o + t * d;
    bool onTable = p.x >= uProxyTableRect.x && p.x <= uProxyTableRect.y && p.z >= uProxyTableRect.z && p.z <= uProxyTableRect.w;
    return (t > 0.0 && onTable) ? t : -1.0;
}

// ray distance to the nearest proxy surface (tabletop or floor), or -1 if it hits neither
float proxyRayDist(vec3 o, vec3 d) {
    float tt = proxyRayTable(o, d);
    float tf = abs(d.y) > 1e-6 ? (uProxyFloorY - o.y) / d.y : -1.0;
    if (tf <= 0.0) {
        tf = -1.0;
    }
    if (tt > 0.0 && (tf < 0.0 || tt < tf)) {
        return tt;
    }
    return tf;
}

// The tabletop blocks the light at p: p is already in the table's own (baked) shadow, so a
// virtual object above the table adds nothing there. Points on the tabletop itself (t = 0) are not
// blocked.
bool proxyTableBlocksLight(vec3 p) {
    return proxyRayTable(p, uToLight) > 1e-3;
}
