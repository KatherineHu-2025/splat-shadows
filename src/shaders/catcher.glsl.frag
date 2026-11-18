// Our shadow catcher: same idea as PlayCanvas's ShadowCatcher (multiply-blended proxy mesh), but
// it reads OUR light depth map through the shared lightVisibility(), so the comparison with
// per-Gaussian isolates the receiver geometry. (shadowCommon.glsl is prepended in JS.)
//
// Output goes through a multiplicative blend: framebuffer *= shade.

uniform float uShadowIntensity;
varying vec3 vWorldPos;

void main(void) {
    bool inside;
    float vis = lightVisibility(vWorldPos, inside);
    float shade = mix(1.0 - uShadowIntensity, 1.0, vis);
    gl_FragColor = vec4(vec3(shade), 1.0);
}
