import {
    Application,
    Asset,
    AssetListLoader,
    BLENDEQUATION_MAX,
    BLENDEQUATION_MIN,
    BLENDMODE_ONE,
    BLEND_MULTIPLICATIVE,
    BLEND_PREMULTIPLIED,
    BlendState,
    CULLFACE_NONE,
    Color,
    Entity,
    ADDRESS_CLAMP_TO_EDGE,
    FILLMODE_FILL_WINDOW,
    FILTER_NEAREST,
    GAMMA_NONE,
    LAYERID_WORLD,
    Layer,
    Mat4,
    Mouse,
    PIXELFORMAT_RGBA16F,
    PROJECTION_ORTHOGRAPHIC,
    RESOLUTION_AUTO,
    RenderTarget,
    SEMANTIC_POSITION,
    SHADOW_PCF3_32F,
    ShaderMaterial,
    StandardMaterial,
    Texture,
    TONEMAP_ACES,
    TONEMAP_LINEAR,
    TYPE_FLOAT32,
    TouchDevice,
    Vec2,
    Vec3,
    createGraphicsDevice
} from 'playcanvas';
import { CameraControls } from 'playcanvas/scripts/esm/camera-controls.mjs';
import { ShadowCatcher } from 'playcanvas/scripts/esm/shadow-catcher.mjs';

import { LightDepth } from './lightDepth.js';
import shadowCommonGLSL from './shaders/shadowCommon.glsl?raw';
import proxySceneGLSL from './shaders/proxyScene.glsl?raw';
import splatShadowVS from './shaders/splatShadow.glsl.vert?raw';
import splatShadowPS from './shaders/splatShadow.glsl.frag?raw';
import catcherVS from './shaders/catcher.glsl.vert?raw';
import catcherFS from './shaders/catcher.glsl.frag?raw';
import screenShadowVS from './shaders/screenShadow.glsl.vert?raw';
import screenShadowFS from './shaders/screenShadow.glsl.frag?raw';

// ---------------------------------------------------------------------------------------------
// App / device. Forced to WebGL2 so a single GLSL shader chunk is enough for now.
// ---------------------------------------------------------------------------------------------
const canvas = document.getElementById('app');
const device = await createGraphicsDevice(canvas, { deviceTypes: ['webgl2'], antialias: false });
device.maxPixelRatio = Math.min(window.devicePixelRatio, 2);

const app = new Application(canvas, {
    graphicsDevice: device,
    mouse: new Mouse(document.body),
    touch: new TouchDevice(document.body)
});
app.setCanvasFillMode(FILLMODE_FILL_WINDOW);
app.setCanvasResolution(RESOLUTION_AUTO);
window.addEventListener('resize', () => app.resizeCanvas());

// ---------------------------------------------------------------------------------------------
// Scenes and test scenarios. Pick with ?scene=apartment (default) or ?scene=bicycle.
//   position/euler/scale: splat transform
//   floorY: measured floor height (from splat centers), used for the catcher plane
//   anchor: centre of the light-depth frustum
//   proxy: hand-measured geometry for the stand-in ground truth (proxyScene.glsl). The tabletop
//          is the 0.5-99.5% extent of the splat centers in its top layer (median y 0.702); the
//          floor centers peak at y -0.04 (floorY -0.03 is ~1 cm high). See docs/dev-notes.md.
//   presets: test scenarios, positions in world space
// ---------------------------------------------------------------------------------------------
const SCENES = {
    apartment: {
        url: './assets/splats/apartment.sog', position: [0, 0.1, 0], euler: [180, 0, 0], scale: 1,
        floorY: -0.03, anchor: [-2.0, 0, 2.8],
        proxy: { table: { y: 0.70, x: [-3.56, -1.77], z: [1.55, 2.44] } },
        presets: {
            occluded: {
                label: 'Behind chair leg',
                note: 'Floor shadow partly hidden by a chair leg. The catcher paints over the leg.',
                camera: [-1.0, 1.4, 0.6], focus: [-2.2, 0.3, 2.9], az: 30, el: 55,
                ball: { pos: [-1.6, 0.6, 3.7], scale: 0.35 }, box: null
            },
            openFloor: {
                label: 'Open floor',
                note: 'Flat floor, nothing in front: the catcher\'s best case (its plane is the true surface).',
                camera: [-0.6, 1.2, 1.6], focus: [-1.2, 0.0, 2.8], az: 30, el: 55,
                ball: { pos: [-1.15, 0.35, 2.95], scale: 0.3 }, box: { pos: [-0.75, 0.3, 3.4], scale: 0.2 }
            },
            openFloorB: {
                label: 'Open floor (other side)',
                note: 'Same floor and casters as open floor, seen from the opposite side: checks that settings tuned on open floor carry over.',
                camera: [-1.0, 1.6, 4.4], focus: [-1.0, 0.0, 2.9], az: 30, el: 55,
                ball: { pos: [-1.15, 0.35, 2.95], scale: 0.3 }, box: { pos: [-0.75, 0.3, 3.4], scale: 0.2 }
            },
            contact: {
                label: 'Resting on floor',
                note: 'Same view as open floor, casters touching the floor: where bias (peter-panning) matters.',
                camera: [-0.6, 1.2, 1.6], focus: [-1.2, 0.0, 2.8], az: 30, el: 55,
                ball: { pos: [-1.15, 0.12, 2.95], scale: 0.3 }, box: { pos: [-0.75, 0.07, 3.4], scale: 0.2 }
            },
            table: {
                label: 'Ball over table',
                note: 'Receiver is the tabletop, not the floor. The catcher plane is 0.74 m too low.',
                camera: [-1.5, 1.5, 1.3], focus: [-2.6, 0.7, 1.85], az: 30, el: 55,
                ball: { pos: [-2.5, 0.95, 2.0], scale: 0.2 }, box: null
            }
        }
    },
    bicycle: {
        url: './assets/splats/bicycle.sog', position: [0, 0, 0], euler: [0, 0, 180], scale: 1,
        floorY: 0, anchor: [0, 0, 0],
        proxy: { table: null }, // segmented bike, no ground: no proxy truth
        presets: {
            overhead: {
                label: 'Ball over bike',
                note: 'Small Gaussians: per-Gaussian is close to per-pixel here.',
                camera: [-2.5, 1.6, -3], focus: [0, 0.3, 0], az: 30, el: 85,
                ball: { pos: [0, 1.6, 0], scale: 0.8 }, box: null
            }
        }
    }
};
const query = new URLSearchParams(location.search);
const sceneKey = SCENES[query.get('scene')] ? query.get('scene') : 'apartment';
const sceneCfg = SCENES[sceneKey];
const assets = { scene: new Asset('scene', 'gsplat', { url: sceneCfg.url }) };
await new Promise((resolve) => new AssetListLoader(Object.values(assets), app.assets).load(resolve));
app.start();

app.scene.ambientLight = new Color(0.35, 0.35, 0.4);

// ---------------------------------------------------------------------------------------------
// Splat scene. castShadows stays false: only virtual objects go into any shadow map.
// It is also on the SplatDepth layer, which only the splat depth camera (per-pixel mode) renders.
// ---------------------------------------------------------------------------------------------
const splatDepthLayer = new Layer({ name: 'SplatDepth' });
app.scene.layers.push(splatDepthLayer);
// The first-surface camera along the light gets a layer of its own. Sharing SplatDepth with the
// (perspective) splat depth camera cost ~16 ms per frame of extra GPU work before rendering
// whenever both were on (docs/dev-notes.md, GPU timing): one splat layer per camera.
const splatLightLayer = new Layer({ name: 'SplatLight' });
app.scene.layers.push(splatLightLayer);
const splat = new Entity('Splat');
splat.addComponent('gsplat', { asset: assets.scene, castShadows: false, layers: [LAYERID_WORLD, splatDepthLayer.id, splatLightLayer.id] });
splat.setLocalPosition(...sceneCfg.position);
splat.setLocalEulerAngles(...sceneCfg.euler);
splat.setLocalScale(sceneCfg.scale, sceneCfg.scale, sceneCfg.scale);
app.root.addChild(splat);

// ---------------------------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------------------------
const camera = new Entity('Camera');
camera.addComponent('camera', { fov: 50, toneMapping: TONEMAP_ACES, clearColor: new Color(0.1, 0.1, 0.1) });
camera.addComponent('script');
const firstPreset = Object.values(sceneCfg.presets)[0];
camera.setLocalPosition(...firstPreset.camera);
const cameraControls = camera.script.create(CameraControls, {
    properties: { enableFly: true, focusPoint: new Vec3(...firstPreset.focus), zoomRange: new Vec2(0.3, 15) }
});
app.root.addChild(camera);

// Splat depth camera (per-pixel mode only). A child of the main camera with the same projection,
// so it sees the same pixels and the engine gives it the same back-to-front sort. It renders only
// the SplatDepth layer into an RGBA16F target, with the splat shader switched to its depth output
// (uSplatPass = 1, set per camera below). Resized with the canvas in the update loop.
const makeSplatDepthTarget = (w, h) => new RenderTarget({
    name: 'SplatDepthRT',
    colorBuffer: new Texture(device, {
        name: 'SplatDepth', width: w, height: h, format: PIXELFORMAT_RGBA16F, mipmaps: false,
        minFilter: FILTER_NEAREST, magFilter: FILTER_NEAREST, addressU: ADDRESS_CLAMP_TO_EDGE, addressV: ADDRESS_CLAMP_TO_EDGE
    }),
    depth: false
});
const depthCam = new Entity('SplatDepthCamera');
depthCam.addComponent('camera', {
    fov: camera.camera.fov,
    nearClip: camera.camera.nearClip,
    farClip: camera.camera.farClip,
    layers: [splatDepthLayer.id],
    renderTarget: makeSplatDepthTarget(device.width, device.height),
    priority: -5, // after the light depth camera (-10), before the main camera (0)
    clearColor: new Color(0, 0, 0, 0),
    toneMapping: TONEMAP_LINEAR,
    gammaCorrection: GAMMA_NONE
});
depthCam.enabled = false;
camera.addChild(depthCam);
// uSplatPass tells the shared splat shader which camera is drawing. It goes through the device
// scope, not the material: material parameters would be the same for both cameras.
// 1 = splat depth camera, 2 = first-surface camera along the light (created below), 0 = any other.
const splatPassUniform = device.scope.resolve('uSplatPass');
splatPassUniform.setValue(0);
app.scene.on('prerender:layer', (cam) => {
    splatPassUniform.setValue(cam === depthCam.camera ? 1 : cam === fsCam.camera ? 2 : 0);
    // The first-surface camera's splat material copy would otherwise sample the very texture it
    // renders into (uFirstSurfaceMap comes from the shared material, re-copied every frame before
    // rendering). WebGL refuses that feedback loop and the draw writes nothing. The pass doesn't
    // need the map, so point this camera's copy at a dummy right before it draws.
    if (cam === fsCam.camera) splatMaterialOf(fsCam)?.setParameter('uFirstSurfaceMap', fsDummyTexture);
});
// Blend state of the depth camera's splat material. Each camera gets its own splat renderer, whose
// material copies parameters and chunks from app.scene.gsplat.material but keeps its own blend
// state, so this changes the depth pass only. 'front' should not depend on the per-camera CPU sort,
// which runs asynchronously on a worker and can lag the camera, so it uses MIN on colour (nearest
// ray distance wins, target cleared to FAR) and MAX on alpha (1 where anything was written).
// 'mean' needs the back-to-front sort and keeps premultiplied blending.
const DEPTH_FAR = 60000; // < RGBA16F max (65504)
const depthBlendFront = new BlendState(true, BLENDEQUATION_MIN, BLENDMODE_ONE, BLENDMODE_ONE, BLENDEQUATION_MAX, BLENDMODE_ONE, BLENDMODE_ONE);
const splatMaterialOf = (cameraEntity) => app.renderer.gsplatDirector?.camerasMap.get(cameraEntity.camera.camera)
    ?.layersMap.get(cameraEntity === fsCam ? splatLightLayer : splatDepthLayer)?.gsplatManager?.renderer?.material ?? null;
// front = MIN blend + clear to FAR; otherwise premultiplied + clear to 0. Applies to one camera.
const syncSplatPassBlend = (cameraEntity, front) => {
    const mat = splatMaterialOf(cameraEntity);
    if (!mat) return; // created on the first frame the camera renders
    if (front && mat.blendState.attachment0 !== depthBlendFront.attachment0) {
        mat.blendState = depthBlendFront;
    } else if (!front && mat.blendType !== BLEND_PREMULTIPLIED) {
        mat.blendType = BLEND_PREMULTIPLIED;
    }
    cameraEntity.camera.clearColor = front ? new Color(DEPTH_FAR, 0, 0, 0) : new Color(0, 0, 0, 0);
};

// ---------------------------------------------------------------------------------------------
// Light. The engine light drives the engine catcher (as-shipped baseline) and lights casters.
// LightDepth is our own depth map, used by per-Gaussian AND our catcher.
// Settings are matched where possible: 2048 maps, 3x3 PCF on both by default. The engine map is
// fitted to the view frustum up to shadowDistance; ours covers a fixed 8 m square around anchor.
// ---------------------------------------------------------------------------------------------
// ?res= changes both shadow maps (needs a reload, used by the resolution sweep)
const SHADOW_RES = [256, 512, 1024, 2048, 4096].includes(parseInt(query.get('res'), 10)) ? parseInt(query.get('res'), 10) : 2048;
const light = new Entity('Sun');
light.addComponent('light', {
    type: 'directional',
    color: Color.WHITE,
    intensity: 1,
    castShadows: true,
    numCascades: 1,
    shadowResolution: SHADOW_RES,
    shadowDistance: 8,
    shadowType: SHADOW_PCF3_32F,
    shadowBias: 0.1,
    normalOffsetBias: 0.05,
    shadowIntensity: 0.6
});
app.root.addChild(light);

const anchor = new Vec3(...sceneCfg.anchor);
const lightDepth = new LightDepth(app, { resolution: SHADOW_RES, halfExtent: 4, distance: 20 });
lightDepth.target.copy(anchor);

// First-surface camera (leak fix, issue A in docs/dev-notes.md). A child of the light depth camera
// with the same orthographic frustum, so its texels line up with the shadow map's uv. It renders the
// splat (SplatDepth layer) with uSplatPass = 2: per texel, where the light first hits the splat,
// i.e. the front-most Gaussian with alpha >= the light-side threshold (MIN blend, like 'front').
// lightVisibility() then ignores receivers more than a tolerance behind that surface.
// ?fsres= sets its size (default 1024: 7.8 mm texels over the 8 m frustum).
const FS_RES = [256, 512, 1024, 2048].includes(parseInt(query.get('fsres'), 10)) ? parseInt(query.get('fsres'), 10) : 1024;
const fsCam = new Entity('FirstSurfaceCamera');
fsCam.addComponent('camera', {
    projection: PROJECTION_ORTHOGRAPHIC,
    orthoHeight: lightDepth.halfExtent,
    aspectRatioMode: 1, // ASPECT_MANUAL
    aspectRatio: 1,
    nearClip: lightDepth.nearClip,
    farClip: lightDepth.farClip,
    layers: [splatLightLayer.id],
    renderTarget: makeSplatDepthTarget(FS_RES, FS_RES),
    priority: -8, // after the light depth camera (-10), before the splat depth camera (-5)
    clearColor: new Color(DEPTH_FAR, 0, 0, 0),
    toneMapping: TONEMAP_LINEAR,
    gammaCorrection: GAMMA_NONE
});
fsCam.enabled = false;
lightDepth.entity.addChild(fsCam);
const fsDummyTexture = new Texture(device, { name: 'FirstSurfaceDummy', width: 1, height: 1, format: PIXELFORMAT_RGBA16F, mipmaps: false });
const lightInvViewProj = new Mat4();

// ---------------------------------------------------------------------------------------------
// Virtual shadow casters (placed by presets; physics comes later).
// ---------------------------------------------------------------------------------------------
const casterLayers = [LAYERID_WORLD, lightDepth.layer.id];
const makeCaster = (name, type, color) => {
    const mat = new StandardMaterial();
    mat.diffuse = color;
    mat.update();
    const e = new Entity(name);
    e.addComponent('render', { type, material: mat, castShadows: true, receiveShadows: true, layers: casterLayers });
    app.root.addChild(e);
    return e;
};
const ball = makeCaster('Ball', 'sphere', new Color(0.9, 0.3, 0.2));
const box = makeCaster('Box', 'box', new Color(0.2, 0.5, 0.9));
const casters = [ball, box];
let casterBase = casters.map(() => new Vec3());

// ---------------------------------------------------------------------------------------------
// Catcher 1 (as shipped): PlayCanvas ShadowCatcher, reads the ENGINE shadow map.
// drawBucket 0 so it renders after the splat ground instead of being overwritten by it.
// ---------------------------------------------------------------------------------------------
const engineCatcher = new Entity('EngineShadowCatcher');
engineCatcher.addComponent('script');
engineCatcher.script.create(ShadowCatcher, { properties: { scale: new Vec3(10, 1, 10), drawBucket: 0 } });
app.root.addChild(engineCatcher);

// ---------------------------------------------------------------------------------------------
// Catcher 2 (controlled): same multiply-blended plane, but reads OUR light depth map through the
// same lightVisibility() as per-Gaussian. Differences vs. per-Gaussian are then due to the
// receiver geometry only.
// ---------------------------------------------------------------------------------------------
const ourCatcherMat = new ShaderMaterial({
    uniqueName: 'OurShadowCatcher',
    vertexGLSL: catcherVS,
    fragmentGLSL: `${shadowCommonGLSL}\n${catcherFS}`,
    attributes: { vertex_position: SEMANTIC_POSITION }
});
ourCatcherMat.blendType = BLEND_MULTIPLICATIVE;
ourCatcherMat.depthWrite = false;
ourCatcherMat.cull = CULLFACE_NONE;
ourCatcherMat.update();

const ourCatcher = new Entity('OurShadowCatcher');
ourCatcher.addComponent('render', { type: 'plane', material: ourCatcherMat, castShadows: false, receiveShadows: false });
ourCatcher.setLocalScale(10, 1, 10);
ourCatcher.render.meshInstances.forEach((mi) => { mi.drawBucket = 0; });
app.root.addChild(ourCatcher);

// ---------------------------------------------------------------------------------------------
// Per-pixel (estimate d): full-screen pass over the splat depth texture. Same multiply blend and
// draw bucket as our catcher; its "mesh" is the splat's own depth. Frustum culling is off because
// the vertex shader ignores the transform.
// ---------------------------------------------------------------------------------------------
const screenShadowMat = new ShaderMaterial({
    uniqueName: 'ScreenShadow',
    vertexGLSL: screenShadowVS,
    fragmentGLSL: `${shadowCommonGLSL}\n${proxySceneGLSL}\n${screenShadowFS}`,
    attributes: { vertex_position: SEMANTIC_POSITION }
});
screenShadowMat.blendType = BLEND_MULTIPLICATIVE;
screenShadowMat.depthWrite = false;
screenShadowMat.cull = CULLFACE_NONE;
screenShadowMat.update();
const screenShadow = new Entity('ScreenShadow');
screenShadow.addComponent('render', { type: 'plane', material: screenShadowMat, castShadows: false, receiveShadows: false });
screenShadow.render.meshInstances.forEach((mi) => { mi.drawBucket = 0; mi.cull = false; });
app.root.addChild(screenShadow);

// ---------------------------------------------------------------------------------------------
// Direct methods: custom gsplatModifyVS (per-Gaussian) and gsplatModifyPS (per-fragment) on the
// scene-wide splat material. The flat user varying `shadowCenter` carries each Gaussian's
// world-space center from the vertex to the fragment shader (setShadowCenter / getShadowCenter).
// ---------------------------------------------------------------------------------------------
app.scene.gsplat.varyings.add([
    { name: 'shadowCenter', type: TYPE_FLOAT32, components: 3 },
    { name: 'shadowNormal', type: TYPE_FLOAT32, components: 3 },
    { name: 'shadowRadius', type: TYPE_FLOAT32, components: 1 },
    { name: 'shadowFlag', type: TYPE_FLOAT32, components: 1 }
]);
const splatMat = app.scene.gsplat.material;
splatMat.getShaderChunks('glsl').set('gsplatModifyVS', `${shadowCommonGLSL}\n${splatShadowVS}`);
splatMat.getShaderChunks('glsl').set('gsplatModifyPS', `${shadowCommonGLSL}\n${proxySceneGLSL}\n${splatShadowPS}`);
splatMat.update();

// ---------------------------------------------------------------------------------------------
// Methods + UI
// ---------------------------------------------------------------------------------------------
const MODES = {
    none: { label: 'No shadows', shader: 0, catcher: null, legend: 'Splat unmodified.' },
    engineCatcher: { label: 'Catcher (engine)', shader: 0, catcher: 'engine', legend: 'As-shipped baseline: PlayCanvas ShadowCatcher plane, engine shadow map.' },
    ourCatcher: { label: 'Catcher (ours)', shader: 0, catcher: 'ours', legend: 'Same plane, but our shadow map and lookup: only the receiver differs from per-Gaussian.' },
    perGaussian: { label: 'Per-Gaussian', shader: 1, catcher: null, legend: 'Lookups on each Gaussian (center, or a 5/9-point stencil), averaged into one shadow value.' },
    perFragment: { label: 'Per-fragment', shader: 3, catcher: null, legend: 'Lookup at every pixel of every Gaussian, at a 3D point estimated on the camera ray (a: center depth, b: Gaussian plane).' },
    perPixel: { label: 'Per-pixel (depth)', shader: 4, catcher: null, legend: 'One lookup per screen pixel at the splat surface depth from a second camera pass (d).' },
    // stand-in ground truth (not methods): the shadow on the proxy floor + tabletop, with the tabletop
    // blocking the light, and the mask of pixels where the proxy is the visible surface
    truth: { label: 'Proxy truth', shader: 4, catcher: null, screen: 1, legend: 'Reference: shadow on the measured floor plane + tabletop rectangle, with the table blocking the light.' },
    truthMask: { label: 'Proxy mask', shader: 4, catcher: null, screen: 2, legend: 'Reference mask: white where the floor/tabletop proxy is the visible surface (no splats in front of it).' },
    debug: { label: 'Debug', shader: 2, catcher: null, legend: 'Per-Gaussian center visibility: green lit, red shadowed, blue outside light frustum.' }
};
// per-fragment position estimates (uPosEstimate); (c) not built. 9 is the validation check (ray
// hits the catcher plane), not a method.
const POS_ESTIMATES = { 0: 'a', 1: 'b', 9: 'checkPlane' };
// per-pixel surface depth (uDepthMode)
const DEPTH_MODES = { 0: 'front', 1: 'mean' };
const state = {
    // bias and maxDist are in metres along the light; converted to normalized light depth per frame
    mode: 'perGaussian', az: 30, el: 55, intensity: 0.6, bias: 0.08, maxDist: 0, groundY: sceneCfg.floorY,
    animate: false, samples: 1, sampleSigma: 1, stencil: 0, pcf: 1, posEstimate: 0, depthMode: 0, depthAlpha: 0.05, cull: 1,
    // first-surface map (leak fix): on/off, tolerance behind the surface (m), light-side alpha threshold
    firstSurface: 0, fsTol: 0.2, fsAlpha: 0.3,
    // per-pixel: splat depth pass resolution as a fraction of the canvas (1, 0.5, 0.25)
    depthScale: 1, visView: false
};

const modesEl = document.getElementById('modes');
for (const [key, m] of Object.entries(MODES)) {
    const b = document.createElement('button');
    b.textContent = m.label;
    b.dataset.mode = key;
    b.onclick = () => setMode(key);
    modesEl.appendChild(b);
}
function setMode(key) {
    state.mode = key;
    for (const b of modesEl.children) b.classList.toggle('active', b.dataset.mode === key);
    engineCatcher.enabled = MODES[key].catcher === 'engine';
    ourCatcher.enabled = MODES[key].catcher === 'ours';
    screenShadow.enabled = key === 'perPixel' || key === 'truth' || key === 'truthMask';
    depthCam.enabled = key === 'perPixel' || key === 'truthMask';
    document.getElementById('legend').textContent = MODES[key].legend;
}

const sliders = {};
const bindSlider = (id, key, fmt = (v) => v) => {
    const el = document.getElementById(id);
    const out = document.getElementById(`${id}v`);
    const read = () => { state[key] = parseFloat(el.value); out.textContent = fmt(state[key]); };
    el.addEventListener('input', read);
    sliders[key] = { el, set: (v) => { el.value = v; read(); } };
    read();
};
bindSlider('az', 'az', (v) => `${v}°`);
bindSlider('el', 'el', (v) => `${v}°`);
bindSlider('int', 'intensity', (v) => v.toFixed(2));
bindSlider('bias', 'bias', (v) => `${v.toFixed(3)} m`);
bindSlider('maxd', 'maxDist', (v) => (v > 0 ? `${v.toFixed(2)} m` : 'off'));
bindSlider('gy', 'groundY', (v) => v.toFixed(3));
bindSlider('sig', 'sampleSigma', (v) => `${v.toFixed(2)}σ`);
bindSlider('fsTol', 'fsTol', (v) => `${v.toFixed(2)} m`);
sliders.groundY.set(sceneCfg.floorY);

const animEl = document.getElementById('anim');
animEl.checked = state.animate;
animEl.addEventListener('change', (e) => { state.animate = e.target.checked; });
document.getElementById('samples').addEventListener('change', (e) => { state.samples = parseInt(e.target.value, 10); });
document.getElementById('pcf').addEventListener('change', (e) => { state.pcf = parseInt(e.target.value, 10); });
document.getElementById('stencil').addEventListener('change', (e) => { state.stencil = parseInt(e.target.value, 10); });
document.getElementById('posEstimate').addEventListener('change', (e) => { state.posEstimate = parseInt(e.target.value, 10); });
document.getElementById('depthMode').addEventListener('change', (e) => { state.depthMode = parseInt(e.target.value, 10); });
document.getElementById('depthAlpha').addEventListener('change', (e) => { state.depthAlpha = parseFloat(e.target.value); });
document.getElementById('cull').addEventListener('change', (e) => { state.cull = e.target.checked ? 1 : 0; });
document.getElementById('firstSurface').addEventListener('change', (e) => { state.firstSurface = e.target.checked ? 1 : 0; });
document.getElementById('fsAlpha').addEventListener('change', (e) => { state.fsAlpha = parseFloat(e.target.value); });
document.getElementById('depthScale').addEventListener('change', (e) => { state.depthScale = parseFloat(e.target.value); });
document.getElementById('vis').addEventListener('change', (e) => setVisView(e.target.checked));

// Presets
const presetsEl = document.getElementById('presets');
function applyPreset(key) {
    const p = sceneCfg.presets[key];
    for (const b of presetsEl.children) b.classList.toggle('active', b.dataset.preset === key);
    sliders.az.set(p.az);
    sliders.el.set(p.el);
    const place = (e, spec) => {
        e.enabled = !!spec;
        if (spec) {
            e.setLocalPosition(...spec.pos);
            e.setLocalScale(spec.scale, spec.scale, spec.scale);
        }
    };
    place(ball, p.ball);
    place(box, p.box);
    casterBase = casters.map((c) => c.getLocalPosition().clone());
    cameraControls.reset(new Vec3(...p.focus), new Vec3(...p.camera));
    document.getElementById('presetNote').textContent = p.note;
    state.preset = key;
}
for (const [key, p] of Object.entries(sceneCfg.presets)) {
    const b = document.createElement('button');
    b.textContent = p.label;
    b.dataset.preset = key;
    b.onclick = () => applyPreset(key);
    presetsEl.appendChild(b);
}

// Visibility view: splat colour replaced by its shadow factor at full intensity, linear tone
// mapping, white background. The framebuffer then holds per-pixel visibility, comparable across
// methods. Casters stay visible: removing them from the World layer would also drop them from the
// engine's shadow map (and break the engine catcher). They look the same in every method, so mask
// them out when computing error.
function setVisView(on) {
    state.visView = on;
    camera.camera.toneMapping = on ? TONEMAP_LINEAR : TONEMAP_ACES;
    camera.camera.clearColor = on ? new Color(1, 1, 1) : new Color(0.1, 0.1, 0.1);
}

// Save the current frame as a PNG (for error measurement against a reference).
let saveRequested = false;
let frameCount = 0;
const grabRequests = [];
const configName = () => [sceneKey, state.preset, state.mode,
    state.mode === 'perGaussian' ? `k${state.samples}-${state.stencil ? 'gh' : `s${state.sampleSigma}`}` : '',
    state.mode === 'perFragment' ? `pos${POS_ESTIMATES[state.posEstimate]}` : '',
    state.mode === 'perPixel' ? `depth${DEPTH_MODES[state.depthMode]}${state.depthMode ? '' : state.depthAlpha}-pos${POS_ESTIMATES[state.posEstimate]}` : '',
    state.cull ? '' : 'nocull',
    state.firstSurface ? `fs-t${state.fsTol}-a${state.fsAlpha}` : '',
    state.depthScale !== 1 && (state.mode === 'perPixel' || state.mode === 'truthMask') ? `ds${state.depthScale}` : '',
    `pcf${state.pcf}`, `b${state.bias}`, state.maxDist > 0 ? `md${state.maxDist}` : '', `res${SHADOW_RES}`,
    `gy${state.groundY}`, state.visView ? 'vis' : 'color', `az${state.az}-el${state.el}`].filter(Boolean).join('_');
document.getElementById('save').addEventListener('click', () => { saveRequested = true; });
app.on('frameend', () => {
    frameCount++;
    if (grabRequests.length) {
        // read in frameend, before the drawing buffer is cleared (no preserveDrawingBuffer needed)
        const url = canvas.toDataURL('image/png');
        grabRequests.splice(0).forEach((r) => r(url));
    }
    if (!saveRequested) return;
    const name = configName();
    saveRequested = false;
    canvas.toBlob((blob) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${name}.png`;
        a.click();
        URL.revokeObjectURL(a.href);
    }, 'image/png');
});

// Apply a settings object (used by URL parameters and by scripts/capture.mjs). Keys:
//   preset, mode, samples, sampleSigma, stencil, pcf, bias (m), maxDist (m), groundY, az, el,
//   intensity, vis. The preset goes first because it sets the camera, light and casters.
function applyConfig(cfg) {
    if (cfg.preset && sceneCfg.presets[cfg.preset]) applyPreset(cfg.preset);
    if (cfg.mode && MODES[cfg.mode]) setMode(cfg.mode);
    for (const key of ['az', 'el', 'intensity', 'bias', 'maxDist', 'groundY', 'sampleSigma', 'fsTol']) {
        if (cfg[key] !== undefined && cfg[key] !== null) sliders[key].set(Number(cfg[key]));
    }
    for (const key of ['samples', 'pcf', 'stencil', 'posEstimate', 'depthMode']) {
        if (cfg[key] === undefined || cfg[key] === null) continue;
        const el = document.getElementById(key);
        el.value = String(cfg[key]);
        state[key] = parseInt(el.value, 10);
    }
    if (cfg.depthAlpha !== undefined && cfg.depthAlpha !== null) {
        state.depthAlpha = Number(cfg.depthAlpha);
        document.getElementById('depthAlpha').value = String(state.depthAlpha);
    }
    if (cfg.firstSurface !== undefined && cfg.firstSurface !== null) {
        state.firstSurface = Number(cfg.firstSurface) ? 1 : 0;
        document.getElementById('firstSurface').checked = !!state.firstSurface;
    }
    if (cfg.depthScale !== undefined && cfg.depthScale !== null) {
        state.depthScale = Number(cfg.depthScale);
        document.getElementById('depthScale').value = String(state.depthScale);
    }
    if (cfg.fsAlpha !== undefined && cfg.fsAlpha !== null) {
        state.fsAlpha = Number(cfg.fsAlpha);
        document.getElementById('fsAlpha').value = String(state.fsAlpha);
    }
    if (cfg.cull !== undefined && cfg.cull !== null) {
        state.cull = Number(cfg.cull) ? 1 : 0;
        document.getElementById('cull').checked = !!state.cull;
    }
    // engine light's own bias settings (only the engine catcher reads them; used by the
    // engineBias sweep in scripts/capture.mjs to find why it differs from our catcher)
    if (cfg.engNormalOffset !== undefined && cfg.engNormalOffset !== null) light.light.normalOffsetBias = Number(cfg.engNormalOffset);
    if (cfg.engBias !== undefined && cfg.engBias !== null) light.light.shadowBias = Number(cfg.engBias);
    if (cfg.vis !== undefined && cfg.vis !== null) {
        const on = cfg.vis === true || cfg.vis === 1 || cfg.vis === '1' || cfg.vis === 'true';
        document.getElementById('vis').checked = on;
        setVisView(on);
    }
}
const QUERY_KEYS = { preset: 'preset', mode: 'mode', k: 'samples', sig: 'sampleSigma', stencil: 'stencil', pcf: 'pcf', pos: 'posEstimate', dm: 'depthMode', da: 'depthAlpha', cull: 'cull', fs: 'firstSurface', fst: 'fsTol', fsa: 'fsAlpha', ds: 'depthScale',
    bias: 'bias', maxd: 'maxDist', gy: 'groundY', az: 'az', el: 'el', int: 'intensity', vis: 'vis', eno: 'engNormalOffset', ebias: 'engBias' };
const queryConfig = {};
for (const [q, key] of Object.entries(QUERY_KEYS)) if (query.has(q)) queryConfig[key] = query.get(q);

setMode(state.mode);
applyPreset(Object.keys(sceneCfg.presets)[0]);
applyConfig(queryConfig);

// Hooks for scripts/capture.mjs: apply settings, wait some frames, grab the canvas as a PNG data URL.
window.__capture = {
    scene: sceneKey,
    res: SHADOW_RES,
    presets: Object.keys(sceneCfg.presets),
    frames: () => frameCount,
    name: () => configName(),
    set: (cfg, waitFrames = 30) => new Promise((resolve) => {
        applyConfig(cfg);
        const start = frameCount;
        const tick = () => (frameCount - start >= waitFrames ? resolve(configName()) : requestAnimationFrame(tick));
        tick();
    }),
    grab: () => new Promise((resolve) => grabRequests.push(resolve)),
    gpuAvailable: () => !!device.extDisjointTimerQuery,
    // n frames of { first, rest } GPU ms (see splitTimer); pauses the whole-frame timer
    splitTimes: (n = 120) => new Promise((resolve) => {
        if (gpuProfiler) gpuProfiler.enabled = false;
        splitTimer.samples = [];
        const tick = () => {
            if (splitTimer.samples.length >= n) {
                const out = splitTimer.samples;
                splitTimer.on = false;
                splitTimer.samples = null;
                if (gpuProfiler) gpuProfiler.enabled = true;
                resolve(out);
            } else {
                requestAnimationFrame(tick);
            }
        };
        requestAnimationFrame(() => requestAnimationFrame(() => { splitTimer.on = true; tick(); }));
    }),
    // n frames of { gpu: whole-frame GPU ms, cpuRender: CPU ms spent in app.render }
    frameSamples: (n = 120) => new Promise((resolve) => {
        frameSamples = [];
        const tick = () => (frameSamples.length >= n ? (resolve(frameSamples), frameSamples = null) : requestAnimationFrame(tick));
        tick();
    }),
    // n frames of per-camera GPU ms ({ cameraName: ms, ..., cpuRender }); pauses the whole-frame timer
    cameraTimes: (n = 120) => new Promise((resolve) => {
        if (gpuProfiler) gpuProfiler.enabled = false;
        camTimer.samples = [];
        const tick = () => {
            if (camTimer.samples.length >= n) {
                const out = camTimer.samples;
                camTimer.on = false;
                camTimer.samples = null;
                if (gpuProfiler) gpuProfiler.enabled = true;
                resolve(out);
            } else {
                requestAnimationFrame(tick);
            }
        };
        // the engine stops its whole-frame query at the next frame start; only then start ours
        requestAnimationFrame(() => requestAnimationFrame(() => { camTimer.on = true; tick(); }));
    }),
    // collect n GPU frame times (ms) with the current settings
    gpuTimes: (n = 120) => new Promise((resolve) => {
        gpuSamples = [];
        const tick = () => {
            if (gpuSamples.length >= n) {
                const out = gpuSamples;
                gpuSamples = null;
                resolve(out);
            } else {
                requestAnimationFrame(tick);
            }
        };
        tick();
    })
};
// Frame time. CPU frame deltas are capped by vsync and can't separate the methods. The GPU time
// comes from EXT_disjoint_timer_query_webgl2 through the engine's profiler. On WebGL the release
// engine times only the whole frame ("GpuFrame"), not single passes, so a method's cost is its
// GPU frame time minus the `none` frame's (scripts/timing.mjs). Results arrive a few frames late.
const frameTimes = [];
const gpuTimes = [];
const gpuProfiler = device.gpuProfiler;
if (gpuProfiler) gpuProfiler.enabled = true;
let gpuSamples = null; // collecting for __capture.gpuTimes
let frameSamples = null; // collecting for __capture.frameSamples: { gpu, cpuRender } per frame
app.on('frameend', () => {
    pollCamTimer();
    pollSplitTimer();
    const ms = gpuProfiler?.frameTime;
    if (ms === undefined || ms <= 0) return;
    gpuTimes.push(ms);
    if (gpuTimes.length > 240) gpuTimes.shift();
    if (gpuSamples) gpuSamples.push(ms);
    if (frameSamples) frameSamples.push({ gpu: ms, cpuRender: app.stats.frame.renderTime });
});
// Diagnostic: per-camera GPU timers (window.__capture.cameraTimes). A TIME_ELAPSED query around
// each camera's own rendering, from the scene's prerender/postrender events. WebGL allows one
// active query, so the engine's whole-frame timer is paused while this runs. Comparing the sum of
// cameras with the whole frame shows how much of the frame time is GPU idle between passes.
const camTimer = { on: false, ext: device.extDisjointTimerQuery, pending: [], current: null, frame: null, samples: null };
const camTimerName = (cam) => cam.entity.name;
app.scene.on('prerender', (cam) => {
    if (!camTimer.on || camTimer.current) return;
    const gl = device.gl;
    const q = gl.createQuery();
    gl.beginQuery(camTimer.ext.TIME_ELAPSED_EXT, q);
    camTimer.current = { q, name: camTimerName(cam) };
});
app.scene.on('postrender', () => {
    if (!camTimer.on || !camTimer.current) return;
    device.gl.endQuery(camTimer.ext.TIME_ELAPSED_EXT);
    (camTimer.frame ??= []).push(camTimer.current);
    camTimer.current = null;
});
const pollCamTimer = () => {
    if (!camTimer.on) return;
    const gl = device.gl;
    if (camTimer.frame) {
        camTimer.pending.push({ queries: camTimer.frame, cpuRender: app.stats.frame.renderTime });
        camTimer.frame = null;
    }
    while (camTimer.pending.length) {
        const f = camTimer.pending[0];
        if (!f.queries.every((x) => gl.getQueryParameter(x.q, gl.QUERY_RESULT_AVAILABLE))) break;
        camTimer.pending.shift();
        const disjoint = gl.getParameter(camTimer.ext.GPU_DISJOINT_EXT);
        const row = { cpuRender: f.cpuRender };
        for (const x of f.queries) {
            row[x.name] = (row[x.name] ?? 0) + gl.getQueryParameter(x.q, gl.QUERY_RESULT) / 1e6;
            gl.deleteQuery(x.q);
        }
        if (!disjoint && camTimer.samples) camTimer.samples.push(row);
    }
};
// Split timer (window.__capture.splitTimes), what scripts/timing.mjs uses. When a frame is over
// the 16.7 ms budget the GPU falls behind, and a whole-frame timer then also counts the wait for
// the previous frame: measured up to +18 ms, all of it on the frame's first pass (the light depth
// camera, ~0.15 ms of real work). Throttling the frame rate avoids the wait but lets the GPU clock
// down (no-shadow frames read 25 ms instead of 8.5). So the frame is timed as two back-to-back
// intervals: `first` = the first camera (it absorbs the wait), `rest` = from the end of that camera
// to the end of the frame (all the remaining work, no wait). Method cost = rest - rest(none).
const splitTimer = { on: false, ext: device.extDisjointTimerQuery, phase: 0, frame: null, pending: [], samples: null };
app.scene.on('prerender', () => {
    if (!splitTimer.on || splitTimer.phase !== 0) return;
    const gl = device.gl;
    splitTimer.frame = { first: gl.createQuery(), rest: gl.createQuery() };
    gl.beginQuery(splitTimer.ext.TIME_ELAPSED_EXT, splitTimer.frame.first);
    splitTimer.phase = 1;
});
app.scene.on('postrender', () => {
    if (!splitTimer.on || splitTimer.phase !== 1) return;
    const gl = device.gl;
    gl.endQuery(splitTimer.ext.TIME_ELAPSED_EXT);
    gl.beginQuery(splitTimer.ext.TIME_ELAPSED_EXT, splitTimer.frame.rest);
    splitTimer.phase = 2;
});
app.on('postrender', () => {
    if (splitTimer.phase !== 2) return;
    device.gl.endQuery(splitTimer.ext.TIME_ELAPSED_EXT);
    splitTimer.pending.push(splitTimer.frame);
    splitTimer.frame = null;
    splitTimer.phase = 0;
});
const pollSplitTimer = () => {
    const gl = device.gl;
    while (splitTimer.pending.length) {
        const f = splitTimer.pending[0];
        if (!gl.getQueryParameter(f.rest, gl.QUERY_RESULT_AVAILABLE)) break;
        splitTimer.pending.shift();
        const disjoint = gl.getParameter(splitTimer.ext.GPU_DISJOINT_EXT);
        const first = gl.getQueryParameter(f.first, gl.QUERY_RESULT) / 1e6;
        const rest = gl.getQueryParameter(f.rest, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(f.first);
        gl.deleteQuery(f.rest);
        if (!disjoint && splitTimer.samples) splitTimer.samples.push({ first, rest });
    }
};
const statsEl = document.getElementById('stats');
let statsTimer = 0;
// proxy truth: the floor is the measured floorY (not the catcher-shift slider)
const PROXY_MARGIN = 0.05; // mask: splat fragments this much (m) in front of the proxy count as occluders
const proxyTable = sceneCfg.proxy?.table;
const setProxyParams = (mat) => {
    mat.setParameter('uProxyFloorY', sceneCfg.floorY);
    mat.setParameter('uProxyTableY', proxyTable ? proxyTable.y : 0);
    mat.setParameter('uProxyTableRect', proxyTable ? [proxyTable.x[0], proxyTable.x[1], proxyTable.z[0], proxyTable.z[1]] : [1, -1, 1, -1]);
    mat.setParameter('uToLight', [-lightDir.x, -lightDir.y, -lightDir.z]);
};
const camView = new Mat4();
const camInvViewProj = new Mat4();
const tmpV = new Vec3();

// ---------------------------------------------------------------------------------------------
// Per frame
// ---------------------------------------------------------------------------------------------
const lightDir = new Vec3();
const setShadowParams = (mat, intensity) => {
    mat.setParameter('uLightViewProj', lightDepth.getViewProj().data);
    mat.setParameter('uLightDepth', lightDepth.depthTexture);
    mat.setParameter('uShadowBias', state.bias / lightDepth.depthRange);
    mat.setParameter('uShadowMaxDist', state.maxDist / lightDepth.depthRange);
    mat.setParameter('uPcfRadius', state.pcf);
    mat.setParameter('uLightTexel', 1 / SHADOW_RES);
    mat.setParameter('uShadowIntensity', intensity);
    mat.setParameter('uFirstSurface', state.firstSurface);
    mat.setParameter('uFirstSurfaceMap', fsCam.camera.renderTarget.colorBuffer);
    mat.setParameter('uFirstSurfaceTol', state.fsTol / lightDepth.depthRange);
    mat.setParameter('uLightDepthRange', lightDepth.depthRange);
};
let t = 0;
app.on('update', (dt) => {
    t += dt;

    // light: direction travelling from the sky toward the scene
    const az = (state.az * Math.PI) / 180;
    const el = (state.el * Math.PI) / 180;
    lightDir.set(-Math.cos(el) * Math.sin(az), -Math.sin(el), -Math.cos(el) * Math.cos(az)).normalize();
    light.setPosition(0, 0, 0);
    light.lookAt(lightDir.x, lightDir.y, lightDir.z); // -Z now points along lightDir (elevation capped at 85°)...
    light.rotateLocal(90, 0, 0); // ...directional lights shine along -Y; Rx(+90) maps local -Y onto old -Z
    lightDepth.setDirection(lightDir);

    // casters
    if (state.animate) {
        casters.forEach((c, i) => {
            const p = casterBase[i];
            c.setLocalPosition(p.x + 0.3 * Math.sin(t * 0.7 + i * 2), p.y + 0.15 * Math.sin(t * 1.3 + i), p.z);
        });
    }

    // both catchers sit at the same height (the slider is the shifted-mesh test)
    engineCatcher.setLocalPosition(anchor.x, state.groundY, anchor.z);
    ourCatcher.setLocalPosition(anchor.x, state.groundY, anchor.z);

    const intensity = state.visView ? 1 : state.intensity;
    light.light.shadowIntensity = intensity;
    light.light.shadowType = SHADOW_PCF3_32F;

    // our catcher
    setShadowParams(ourCatcherMat, intensity);

    // splat shader uniforms
    setShadowParams(splatMat, intensity);
    splatMat.setParameter('uShadowMode', MODES[state.mode].shader);
    splatMat.setParameter('uSamples', state.samples);
    splatMat.setParameter('uSampleSigma', state.sampleSigma);
    splatMat.setParameter('uStencil', state.stencil);
    splatMat.setParameter('uVisView', state.visView ? 1 : 0);
    splatMat.setParameter('uPosEstimate', state.posEstimate);
    splatMat.setParameter('uGroundY', state.groundY);
    const depthMode = state.mode === 'truthMask' ? 2 : state.depthMode;
    splatMat.setParameter('uDepthMode', depthMode);
    splatMat.setParameter('uProxyMargin', PROXY_MARGIN);
    // first-surface pass from the light (only rendered while the option is on)
    fsCam.enabled = !!state.firstSurface;
    lightInvViewProj.copy(lightDepth.getViewProj()).invert();
    splatMat.setParameter('uLightInvViewProj', lightInvViewProj.data);
    splatMat.setParameter('uLightViewport', [FS_RES, FS_RES]);
    splatMat.setParameter('uLightDepthAlpha', state.fsAlpha);
    setProxyParams(splatMat);
    splatMat.setParameter('uDepthAlpha', state.depthAlpha); // front: nearest Gaussian with alpha >= this
    // cull test: casters' bounding spheres in light space (uv rect + nearest depth)
    const lvp = lightDepth.getViewProj();
    const uvPerM = 0.5 / lightDepth.halfExtent;
    const zPerM = 1 / lightDepth.depthRange;
    const rect = [Infinity, Infinity, -Infinity, -Infinity];
    let minZ = Infinity;
    for (const c of casters) {
        if (!c.enabled) continue;
        const aabb = c.render.meshInstances[0].aabb;
        const r = aabb.halfExtents.length();
        lvp.transformPoint(aabb.center, tmpV); // orthographic: w = 1
        const u = tmpV.x * 0.5 + 0.5, v = tmpV.y * 0.5 + 0.5, z = tmpV.z * 0.5 + 0.5;
        rect[0] = Math.min(rect[0], u - r * uvPerM); rect[1] = Math.min(rect[1], v - r * uvPerM);
        rect[2] = Math.max(rect[2], u + r * uvPerM); rect[3] = Math.max(rect[3], v + r * uvPerM);
        minZ = Math.min(minZ, z - r * zPerM);
    }
    if (minZ === Infinity) { rect.splice(0, 4, 2, 2, -2, -2); minZ = 2; } // no casters: empty rect
    splatMat.setParameter('uCull', state.cull);
    splatMat.setParameter('uCasterRect', rect);
    splatMat.setParameter('uCasterMinZ', minZ);
    splatMat.setParameter('uLightUvPerM', uvPerM);
    splatMat.setParameter('uLightZPerM', zPerM);
    // main camera, for rebuilding each pixel's ray in the per-fragment shader. App 'update' fires
    // after script updates, so the camera controls have already moved the camera this frame.
    camView.copy(camera.getWorldTransform()).invert();
    camInvViewProj.mul2(camera.camera.projectionMatrix, camView).invert();
    const cp = camera.getPosition();
    const cf = camera.forward;
    splatMat.setParameter('uCamInvViewProj', camInvViewProj.data);
    splatMat.setParameter('uCamPos', [cp.x, cp.y, cp.z]);
    splatMat.setParameter('uCamFwd', [cf.x, cf.y, cf.z]);
    splatMat.setParameter('uViewport', [device.width, device.height]);
    // the renderer only re-copies material params when dirty (same as the engine's shadows example)
    splatMat.update();

    // per-pixel: keep the splat depth target at canvas size, and feed the full-screen pass
    if (depthCam.enabled) syncSplatPassBlend(depthCam, depthMode === 0);
    if (fsCam.enabled) syncSplatPassBlend(fsCam, true);
    // the depth pass may run below canvas resolution (depthScale); the full-screen pass samples it
    // with uv = gl_FragCoord / canvas size and upsamples a smaller target depth-aware (screenShadow.glsl.frag)
    const depthW = Math.max(1, Math.round(device.width * state.depthScale));
    const depthH = Math.max(1, Math.round(device.height * state.depthScale));
    splatMat.setParameter('uDepthViewport', [depthW, depthH]);
    const depthRT = depthCam.camera.renderTarget;
    if (depthRT.width !== depthW || depthRT.height !== depthH) {
        depthCam.camera.renderTarget = makeSplatDepthTarget(depthW, depthH);
        depthRT.colorBuffer.destroy();
        depthRT.destroy();
    }
    setShadowParams(screenShadowMat, intensity);
    screenShadowMat.setParameter('uSplatDepth', depthCam.camera.renderTarget.colorBuffer);
    screenShadowMat.setParameter('uDepthSize', [depthCam.camera.renderTarget.width, depthCam.camera.renderTarget.height]);
    screenShadowMat.setParameter('uCamInvViewProj', camInvViewProj.data);
    screenShadowMat.setParameter('uCamPos', [cp.x, cp.y, cp.z]);
    screenShadowMat.setParameter('uViewport', [device.width, device.height]);
    screenShadowMat.setParameter('uTruth', MODES[state.mode].screen ?? 0);
    setProxyParams(screenShadowMat);
    screenShadowMat.update();

    // stats
    frameTimes.push(dt * 1000);
    if (frameTimes.length > 240) frameTimes.shift();
    statsTimer += dt;
    if (statsTimer > 0.5) {
        statsTimer = 0;
        const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
        const cpu = `frame ${median(frameTimes).toFixed(2)} ms (vsync-capped)`;
        statsEl.textContent = gpuTimes.length ? `GPU ${median(gpuTimes).toFixed(2)} ms · ${cpu}` : cpu;
    }
});

window.app = app; // handy for poking at things in the devtools console
window.applyPreset = applyPreset;
