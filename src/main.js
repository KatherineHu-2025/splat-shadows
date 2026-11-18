import {
    Application,
    Asset,
    AssetListLoader,
    BLEND_MULTIPLICATIVE,
    CULLFACE_NONE,
    Color,
    Entity,
    FILLMODE_FILL_WINDOW,
    LAYERID_WORLD,
    Mouse,
    RESOLUTION_AUTO,
    SEMANTIC_POSITION,
    SHADOW_PCF3_32F,
    ShaderMaterial,
    StandardMaterial,
    TONEMAP_ACES,
    TONEMAP_LINEAR,
    TouchDevice,
    Vec2,
    Vec3,
    createGraphicsDevice
} from 'playcanvas';
import { CameraControls } from 'playcanvas/scripts/esm/camera-controls.mjs';
import { ShadowCatcher } from 'playcanvas/scripts/esm/shadow-catcher.mjs';

import { LightDepth } from './lightDepth.js';
import shadowCommonGLSL from './shaders/shadowCommon.glsl?raw';
import splatShadowVS from './shaders/splatShadow.glsl.vert?raw';
import catcherVS from './shaders/catcher.glsl.vert?raw';
import catcherFS from './shaders/catcher.glsl.frag?raw';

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
//   presets: test scenarios, positions in world space. Picked points in this scene:
//            open floor y ~ -0.03 around (-1.4, 2.6); tabletop y ~ 0.71, x -2.1..-3.1, z 1.6..2.0
// ---------------------------------------------------------------------------------------------
const SCENES = {
    apartment: {
        url: './assets/splats/apartment.sog', position: [0, 0.1, 0], euler: [180, 0, 0], scale: 1,
        floorY: -0.03, anchor: [-2.0, 0, 2.8],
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
// ---------------------------------------------------------------------------------------------
const splat = new Entity('Splat');
splat.addComponent('gsplat', { asset: assets.scene, castShadows: false });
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
// Direct methods: custom gsplatModifyVS on the scene-wide splat material.
// ---------------------------------------------------------------------------------------------
const splatMat = app.scene.gsplat.material;
splatMat.getShaderChunks('glsl').set('gsplatModifyVS', `${shadowCommonGLSL}\n${splatShadowVS}`);
splatMat.update();

// ---------------------------------------------------------------------------------------------
// Methods + UI
// ---------------------------------------------------------------------------------------------
const MODES = {
    none: { label: 'No shadows', shader: 0, catcher: null, legend: 'Splat unmodified.' },
    engineCatcher: { label: 'Catcher (engine)', shader: 0, catcher: 'engine', legend: 'As-shipped baseline: PlayCanvas ShadowCatcher plane, engine shadow map.' },
    ourCatcher: { label: 'Catcher (ours)', shader: 0, catcher: 'ours', legend: 'Same plane, but our shadow map and lookup: only the receiver differs from per-Gaussian.' },
    perGaussian: { label: 'Per-Gaussian', shader: 1, catcher: null, legend: 'Lookups on each Gaussian (center, or a 5/9-point stencil), averaged into one shadow value.' },
    debug: { label: 'Debug', shader: 2, catcher: null, legend: 'Per-Gaussian center visibility: green lit, red shadowed, blue outside light frustum.' }
    // perFragment: TODO (week 3)
};
const state = {
    // bias and maxDist are in metres along the light; converted to normalized light depth per frame
    mode: 'perGaussian', az: 30, el: 55, intensity: 0.6, bias: 0.08, maxDist: 0, groundY: sceneCfg.floorY,
    animate: false, samples: 1, sampleSigma: 1, stencil: 0, pcf: 1, visView: false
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
sliders.groundY.set(sceneCfg.floorY);

const animEl = document.getElementById('anim');
animEl.checked = state.animate;
animEl.addEventListener('change', (e) => { state.animate = e.target.checked; });
document.getElementById('samples').addEventListener('change', (e) => { state.samples = parseInt(e.target.value, 10); });
document.getElementById('pcf').addEventListener('change', (e) => { state.pcf = parseInt(e.target.value, 10); });
document.getElementById('stencil').addEventListener('change', (e) => { state.stencil = parseInt(e.target.value, 10); });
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
    for (const key of ['az', 'el', 'intensity', 'bias', 'maxDist', 'groundY', 'sampleSigma']) {
        if (cfg[key] !== undefined && cfg[key] !== null) sliders[key].set(Number(cfg[key]));
    }
    for (const key of ['samples', 'pcf', 'stencil']) {
        if (cfg[key] === undefined || cfg[key] === null) continue;
        const el = document.getElementById(key);
        el.value = String(cfg[key]);
        state[key] = parseInt(el.value, 10);
    }
    if (cfg.vis !== undefined && cfg.vis !== null) {
        const on = cfg.vis === true || cfg.vis === 1 || cfg.vis === '1' || cfg.vis === 'true';
        document.getElementById('vis').checked = on;
        setVisView(on);
    }
}
const QUERY_KEYS = { preset: 'preset', mode: 'mode', k: 'samples', sig: 'sampleSigma', stencil: 'stencil', pcf: 'pcf',
    bias: 'bias', maxd: 'maxDist', gy: 'groundY', az: 'az', el: 'el', int: 'intensity', vis: 'vis' };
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
    grab: () => new Promise((resolve) => grabRequests.push(resolve))
};
// Frame time: median of CPU-side frame deltas. NOTE: this is capped by vsync, so it will not
// separate the methods yet. Replace with GPU timer queries (see docs/dev-notes.md).
const frameTimes = [];
const statsEl = document.getElementById('stats');
let statsTimer = 0;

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
    // the renderer only re-copies material params when dirty (same as the engine's shadows example)
    splatMat.update();

    // stats
    frameTimes.push(dt * 1000);
    if (frameTimes.length > 240) frameTimes.shift();
    statsTimer += dt;
    if (statsTimer > 0.5) {
        statsTimer = 0;
        const sorted = [...frameTimes].sort((a, b) => a - b);
        statsEl.textContent = `median frame ${sorted[sorted.length >> 1].toFixed(2)} ms (vsync-capped)`;
    }
});

window.app = app; // handy for poking at things in the devtools console
window.applyPreset = applyPreset;
