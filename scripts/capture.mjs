// Automated frame capture for the approximation table.
//
//   node scripts/capture.mjs                 # everything
//   node scripts/capture.mjs --only=table    # only jobs whose preset/sweep matches
//   node scripts/capture.mjs --headful       # show the browser (if headless WebGL misbehaves)
//
// Starts a Vite dev server, drives your installed Chrome via puppeteer-core, applies settings
// through window.__capture (src/main.js), and writes docs/approx/<preset>/<id>.png plus
// docs/approx/manifest.json. scripts/metrics.mjs then computes the numbers from those files.

import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'docs', 'approx');
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
}));

const CHROME = process.env.CHROME_PATH ?? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
].find(existsSync);
if (!CHROME) throw new Error('Chrome not found; set CHROME_PATH');

// ---------------------------------------------------------------------------------------------
// Experiment design. Every job is one frame. `ref` names the job its error is measured against.
// ---------------------------------------------------------------------------------------------
const FLOOR_Y = { apartment: -0.03, bicycle: 0 };
const BASE = { samples: 1, sampleSigma: 1, stencil: 0, pcf: 1, bias: 0.08, maxDist: 0, intensity: 0.6, posEstimate: 0, depthMode: 0, depthAlpha: 0.05, cull: 1,
    firstSurface: 0, fsTol: 0.2, fsAlpha: 0.3, depthScale: 1, engNormalOffset: 0.05, engBias: 0.1 };
const PRESETS = { apartment: ['occluded', 'openFloor', 'openFloorB', 'contact', 'table'], bicycle: ['overhead'] };
const SWEEP_PRESETS = ['openFloor', 'contact', 'table']; // knob sweeps run on these
// Presets with a proxy truth (floor plane + tabletop rectangle, see proxyScene.glsl). Every vis frame
// there is scored against truth__proxy, over the pixels truth__mask marks as proxy surface.
const TRUTH_PRESETS = ['openFloor', 'openFloorB', 'contact', 'table'];
const DEFAULT_RES = 2048;

const jobs = [];
const add = (scene, preset, sweep, label, cfg, { res = DEFAULT_RES, views = ['vis'], ref = null } = {}) => {
    for (const view of views) {
        const id = `${sweep}__${label}__${view}`;
        jobs.push({
            id, scene, preset, sweep, label, view, res,
            ref: ref && view === 'vis' ? `${ref}__vis` : null,
            cfg: { ...BASE, groundY: FLOOR_Y[scene], ...cfg, preset, vis: view === 'vis' }
        });
    }
};

for (const [scene, presets] of Object.entries(PRESETS)) {
    for (const preset of presets) {
        // 1. Method overview, color + visibility. `none` in vis view is the caster mask.
        const methods = {
            none: { mode: 'none' },
            engineCatcher: { mode: 'engineCatcher' },
            ourCatcher: { mode: 'ourCatcher' },
            'perGaussian-k1': { mode: 'perGaussian' },
            'perGaussian-k9-gh': { mode: 'perGaussian', samples: 9, stencil: 1 },
            'perGaussian-k1-md0.5': { mode: 'perGaussian', maxDist: 0.5 },
            'perFragment-a': { mode: 'perFragment', posEstimate: 0 },
            'perFragment-a-md0.5': { mode: 'perFragment', posEstimate: 0, maxDist: 0.5 },
            'perFragment-b': { mode: 'perFragment', posEstimate: 1 },
            'perPixel-front-a': { mode: 'perPixel', depthMode: 0, depthAlpha: 0.05, posEstimate: 0 },
            'perPixel-front-b': { mode: 'perPixel', depthMode: 0, depthAlpha: 0.05, posEstimate: 1 },
            'perPixel-mean-b': { mode: 'perPixel', depthMode: 1, posEstimate: 1 },
            // validation only: the ray hits the catcher plane; must match ourCatcher on open floor
            'perFragment-checkPlane': { mode: 'perFragment', posEstimate: 9 },
            'perPixel-checkPlane': { mode: 'perPixel', depthMode: 0, posEstimate: 9 }
        };
        for (const [label, cfg] of Object.entries(methods)) add(scene, preset, 'methods', label, cfg, { views: ['color', 'vis'] });
        add(scene, preset, 'methods', 'debug', { mode: 'debug' }, { views: ['color'] });

        if (TRUTH_PRESETS.includes(preset)) {
            // Proxy truth at full shadow-map resolution, and its mask. On the floor presets the
            // proxy truth is checked against the catcher at 4096 (the previous truth): same plane,
            // so they must agree.
            add(scene, preset, 'truth', 'proxy', { mode: 'truth' }, {
                res: 4096, views: ['color', 'vis'], ref: SWEEP_PRESETS.includes(preset) && preset !== 'table' ? 'res__ourCatcher-res4096' : null
            });
            add(scene, preset, 'truth', 'mask', { mode: 'truthMask', posEstimate: 1 });

            // 10. First-surface map from the light (the leak fix). Each method with the fix on, vs the
            // same method without it (ref), plus the tolerance and the light-side threshold.
            for (const [label, cfg] of Object.entries({
                ourCatcher: { mode: 'ourCatcher' },
                'perGaussian-k1': { mode: 'perGaussian' },
                'perGaussian-k9-gh': { mode: 'perGaussian', samples: 9, stencil: 1 },
                'perFragment-a': { mode: 'perFragment', posEstimate: 0 },
                'perFragment-b': { mode: 'perFragment', posEstimate: 1 },
                'perPixel-front-b': { mode: 'perPixel', depthMode: 0, posEstimate: 1 }
            })) add(scene, preset, 'firstSurface', label, { ...cfg, firstSurface: 1 }, { ref: `methods__${label}` });
            for (const tol of [0.02, 0.05, 0.1, 0.4]) {
                add(scene, preset, 'firstSurface', `perPixel-front-b-tol${tol}`, { mode: 'perPixel', depthMode: 0, posEstimate: 1, firstSurface: 1, fsTol: tol },
                    { ref: 'firstSurface__perPixel-front-b' });
            }
            for (const fa of [0.05, 0.1, 0.5]) {
                add(scene, preset, 'firstSurface', `perPixel-front-b-fsa${fa}`, { mode: 'perPixel', depthMode: 0, posEstimate: 1, firstSurface: 1, fsAlpha: fa },
                    { ref: 'firstSurface__perPixel-front-b' });
            }
            // the blending methods also shade sub-surface Gaussians, which a tight tolerance un-shadows
            for (const [label, cfg] of Object.entries({ 'perGaussian-k1': { mode: 'perGaussian' }, 'perFragment-b': { mode: 'perFragment', posEstimate: 1 } })) {
                for (const tol of [0.1, 0.4, 0.8]) {
                    add(scene, preset, 'firstSurface', `${label}-tol${tol}`, { ...cfg, firstSurface: 1, fsTol: tol }, { ref: `methods__${label}` });
                }
            }
            add(scene, preset, 'firstSurface', 'perPixel-front-b-da0.3', { mode: 'perPixel', depthMode: 0, posEstimate: 1, depthAlpha: 0.3, firstSurface: 1 },
                { ref: 'depthAlpha__front-b-da0.3' });

            // 11. Per-pixel depth pass below canvas resolution (cost knob), with and without the fix.
            for (const ds of [0.5, 0.25]) {
                add(scene, preset, 'depthScale', `perPixel-front-b-ds${ds}`, { mode: 'perPixel', depthMode: 0, posEstimate: 1, depthScale: ds },
                    { ref: 'methods__perPixel-front-b' });
                add(scene, preset, 'depthScale', `perPixel-front-b-fs-ds${ds}`, { mode: 'perPixel', depthMode: 0, posEstimate: 1, firstSurface: 1, depthScale: ds },
                    { ref: 'firstSurface__perPixel-front-b' });
            }

            // 12. Engine catcher with its light's normal offset and bias turned off, one at a time and
            // together, to find why it differs from our catcher. Reference: our catcher.
            for (const [label, cfg] of Object.entries({
                'no0.05-b0.1': { engNormalOffset: 0.05, engBias: 0.1 },
                'no0-b0.1': { engNormalOffset: 0, engBias: 0.1 },
                'no0.05-b0': { engNormalOffset: 0.05, engBias: 0 },
                'no0-b0': { engNormalOffset: 0, engBias: 0 }
            })) add(scene, preset, 'engineBias', label, { mode: 'engineCatcher', ...cfg }, { ref: 'methods__ourCatcher' });

            // 8. Per-pixel front-most threshold tau. Reference: tau = 0.05, the best vs truth.
            for (const da of [0.01, 0.02, 0.05, 0.1, 0.3, 0.5]) {
                add(scene, preset, 'depthAlpha', `front-b-da${da}`, { mode: 'perPixel', depthMode: 0, posEstimate: 1, depthAlpha: da },
                    { ref: da !== 0.05 ? 'depthAlpha__front-b-da0.05' : null });
            }
        }

        if (!SWEEP_PRESETS.includes(preset)) continue;

        // 2. Per-Gaussian stencil: k, spread, weights. Reference: the most converged stencil.
        const stencilRef = 'stencil__k9-gh';
        add(scene, preset, 'stencil', 'k9-gh', { mode: 'perGaussian', samples: 9, stencil: 1 });
        for (const [label, cfg] of Object.entries({
            k1: { samples: 1 },
            'k5-s1': { samples: 5, sampleSigma: 1 },
            'k9-s0.5': { samples: 9, sampleSigma: 0.5 },
            'k9-s1': { samples: 9, sampleSigma: 1 },
            'k9-s2': { samples: 9, sampleSigma: 2 },
            'k5-gh': { samples: 5, stencil: 1 }
        })) add(scene, preset, 'stencil', label, { mode: 'perGaussian', ...cfg }, { ref: stencilRef });

        // 3. PCF taps, both methods. Reference: hard 1-tap of the same method.
        for (const mode of ['ourCatcher', 'perGaussian']) {
            for (const pcf of [0, 1, 2]) {
                add(scene, preset, 'pcf', `${mode}-pcf${pcf}`, { mode, pcf }, { ref: pcf ? `pcf__${mode}-pcf0` : null });
            }
        }

        // 4. Depth bias (metres). Reference: smallest bias of the same method.
        for (const mode of ['ourCatcher', 'perGaussian']) {
            for (const bias of [0.005, 0.02, 0.05, 0.08, 0.2]) {
                add(scene, preset, 'bias', `${mode}-b${bias}`, { mode, bias }, { ref: bias !== 0.005 ? `bias__${mode}-b0.005` : null });
            }
        }

        // 5. Shadow map resolution (page reload per value). Reference: 4096 of the same method.
        for (const mode of ['ourCatcher', 'perGaussian']) {
            for (const res of [256, 512, 1024, 2048, 4096]) {
                add(scene, preset, 'res', `${mode}-res${res}`, { mode }, { res, ref: res !== 4096 ? `res__${mode}-res4096` : null });
            }
        }

        // 6. Catcher plane shifted from the measured floor. Reference: unshifted plane.
        for (const dy of [-0.2, -0.1, -0.05, 0, 0.05, 0.1]) {
            const gy = Math.round((FLOOR_Y[scene] + dy) * 1000) / 1000;
            add(scene, preset, 'catcherShift', `dy${dy}`, { mode: 'ourCatcher', groundY: gy }, { ref: dy !== 0 ? 'catcherShift__dy0' : null });
        }

        // 9. Culling must not change the image: each nocull frame vs the same setting with culling.
        for (const [label, cfg] of Object.entries({
            'perGaussian-k9-gh': { mode: 'perGaussian', samples: 9, stencil: 1 },
            'perFragment-a': { mode: 'perFragment', posEstimate: 0 },
            'perFragment-b': { mode: 'perFragment', posEstimate: 1 }
        })) {
            add(scene, preset, 'cull', label, { ...cfg, cull: 1 });
            add(scene, preset, 'cull', `${label}-nocull`, { ...cfg, cull: 0 }, { ref: `cull__${label}` });
        }

        // 7. Max shadow distance (receiver-occlusion stand-in). Reference: unbounded column.
        for (const md of [0, 1, 0.5, 0.3, 0.15]) {
            add(scene, preset, 'maxDist', `md${md}`, { mode: 'perGaussian', maxDist: md }, { ref: md ? 'maxDist__md0' : null });
        }
    }
}

// Stand-in ground truth: the proxy truth frame (it replaced "our catcher at 4096" on the floor
// presets, which it reproduces) and the mask of pixels where its proxy is the visible surface.
const TRUTH = Object.fromEntries(TRUTH_PRESETS.map((p) => [p, { truth: 'truth__proxy__vis', mask: 'truth__mask__vis' }]));

const only = typeof args.only === 'string' ? args.only : null;
const todo = jobs.filter((j) => !only || [j.preset, j.sweep, j.scene].includes(only) || j.id.includes(only));

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------
const server = await createServer({ root, logLevel: 'error', server: { port: 5199, strictPort: false } });
await server.listen();
const base = server.resolvedUrls.local[0];

const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: !args.headful,
    defaultViewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    args: ['--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--use-angle=metal', '--window-size=1280,880']
});

const manifest = [];
const groups = new Map();
for (const j of todo) {
    const key = `${j.scene}|${j.res}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(j);
}

let done = 0;
const t0 = Date.now();
try {
    for (const [key, list] of groups) {
        const [scene, res] = key.split('|');
        const page = await browser.newPage();
        page.on('pageerror', (e) => console.error('[page]', e.message));
        page.on('console', (m) => { if (m.type() === 'error') console.error('[console]', m.text()); });
        await page.goto(`${base}?scene=${scene}&res=${res}`, { waitUntil: 'load' });
        await page.waitForFunction(() => window.__capture && window.__capture.frames() > 30, { timeout: 180000 });
        const info = await page.evaluate(() => ({ res: window.__capture.res, scene: window.__capture.scene }));
        if (String(info.res) !== res || info.scene !== scene) throw new Error(`page reports ${JSON.stringify(info)}, wanted ${key}`);

        for (const j of list) {
            // apply, let the camera settle and the splat sort catch up, apply again, then grab
            await page.evaluate((cfg) => window.__capture.set(cfg, 40), j.cfg);
            await new Promise((r) => setTimeout(r, 300));
            const name = await page.evaluate(() => window.__capture.set({}, 5));
            const url = await page.evaluate(() => window.__capture.grab());
            const file = join(j.preset, `${j.id}.png`);
            await mkdir(join(outDir, j.preset), { recursive: true });
            await writeFile(join(outDir, file), Buffer.from(url.split(',')[1], 'base64'));
            manifest.push({
                ...j,
                file,
                appName: name,
                mask: `methods__none__vis`,
                truth: j.view === 'vis' ? (TRUTH[j.preset]?.truth ?? null) : null,
                truthMask: j.view === 'vis' ? (TRUTH[j.preset]?.mask ?? null) : null
            });
            done++;
            process.stdout.write(`\r${done}/${todo.length}  ${j.scene}/${j.preset}/${j.id}`.padEnd(100));
        }
        await page.close();
    }
} finally {
    await browser.close();
    await server.close();
}

// merge with an existing manifest so --only runs update in place
const manifestPath = join(outDir, 'manifest.json');
let merged = manifest;
if (existsSync(manifestPath)) {
    const { readFile } = await import('node:fs/promises');
    const old = JSON.parse(await readFile(manifestPath, 'utf8'));
    const fresh = new Set(manifest.map((m) => `${m.preset}/${m.id}`));
    merged = [...old.filter((m) => !fresh.has(`${m.preset}/${m.id}`)), ...manifest];
}
await writeFile(manifestPath, JSON.stringify(merged, null, 2));
console.log(`\n${done} frames in ${((Date.now() - t0) / 1000).toFixed(0)} s -> ${outDir}`);
