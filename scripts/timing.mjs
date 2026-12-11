// GPU timing of every method.
//
//   node scripts/timing.mjs                 # all scenes, ~3 min
//   node scripts/timing.mjs --rounds=5      # more rounds (default 3)
//   node scripts/timing.mjs --headful
//
// Uses EXT_disjoint_timer_query_webgl2 through window.__capture.splitTimes (src/main.js): each frame
// is timed as two back-to-back intervals, `first` = the first camera (the light depth pass, ~0.15 ms
// of real work) and `rest` = everything after it. A frame over the 16.7 ms budget makes the GPU fall
// behind, and the wait for the previous frame lands in `first` (measured up to +18 ms); `rest` holds
// the real work. Each method's cost is its `rest` minus the `none` frame's. That is the
// receiver-side cost: the light depth pass and the engine's shadow map are in every mode.
//
// Methods are interleaved (round 1: A B C ..., round 2: A B C ...) so slow drift such as GPU clock
// ramp-up does not favour one method. Writes docs/timing/timing.md and timing.json.
//
// Not used: throttling the frame rate (render every n-th frame) also avoids the wait, but over a
// long run the GPU clocks down in the idle gaps (no-shadow frames read 25 ms instead of 8.5).

import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'docs', 'timing');
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
}));
const ROUNDS = parseInt(args.rounds ?? 3, 10);
const WARMUP_FRAMES = 30;   // after each settings change
const SAMPLES = 60;         // GPU frame times per method per round
const VIEWPORT = { width: 1280, height: 800 };

const CHROME = process.env.CHROME_PATH ?? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
].find(existsSync);
if (!CHROME) throw new Error('Chrome not found; set CHROME_PATH');

const BASE = { samples: 1, sampleSigma: 1, stencil: 0, pcf: 1, bias: 0.08, maxDist: 0, intensity: 0.6, vis: 0,
    posEstimate: 0, depthMode: 0, depthAlpha: 0.05, cull: 1,
    firstSurface: 0, fsTol: 0.2, fsAlpha: 0.3, depthScale: 1 };
const METHODS = {
    none: { mode: 'none' },
    engineCatcher: { mode: 'engineCatcher' },
    ourCatcher: { mode: 'ourCatcher' },
    'perGaussian-k1': { mode: 'perGaussian' },
    'perGaussian-k9-gh': { mode: 'perGaussian', samples: 9, stencil: 1 },
    'perGaussian-k9-gh-nocull': { mode: 'perGaussian', samples: 9, stencil: 1, cull: 0 },
    'perFragment-a': { mode: 'perFragment', posEstimate: 0 },
    'perFragment-a-nocull': { mode: 'perFragment', posEstimate: 0, cull: 0 },
    'perFragment-a-pcf0': { mode: 'perFragment', posEstimate: 0, pcf: 0 },
    'perFragment-a-nocull-pcf0': { mode: 'perFragment', posEstimate: 0, cull: 0, pcf: 0 },
    'perFragment-b': { mode: 'perFragment', posEstimate: 1 },
    'perPixel-front-b': { mode: 'perPixel', depthMode: 0, posEstimate: 1 },
    'perPixel-front-b-pcf0': { mode: 'perPixel', depthMode: 0, posEstimate: 1, pcf: 0 },
    // leak fix: adds the first-surface splat pass from the light (1024²)
    'perPixel-front-b-fs': { mode: 'perPixel', depthMode: 0, posEstimate: 1, firstSurface: 1 },
    'perGaussian-k1-fs': { mode: 'perGaussian', firstSurface: 1 },
    // per-pixel depth pass below canvas resolution
    'perPixel-front-b-fs-ds0.5': { mode: 'perPixel', depthMode: 0, posEstimate: 1, firstSurface: 1, depthScale: 0.5 },
    'perPixel-front-b-fs-ds0.25': { mode: 'perPixel', depthMode: 0, posEstimate: 1, firstSurface: 1, depthScale: 0.25 }
};
const SCENES = { apartment: ['openFloor', 'table'], bicycle: ['overhead'] };

const pct = (sorted, f) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))];

const server = await createServer({ root, logLevel: 'error', server: { port: 5199, strictPort: false } });
await server.listen();
const base = server.resolvedUrls.local[0];
const results = [];
let renderer = '';

// One preset in a fresh browser. Long runs of the heaviest variants (per-fragment without culling,
// ~55 ms frames) have crashed Chrome's GPU process mid-run ("Target closed"), so each preset gets
// its own browser and is retried from scratch if that happens.
async function timePreset(scene, preset) {
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: !args.headful,
        defaultViewport: { ...VIEWPORT, deviceScaleFactor: 1 },
        args: ['--ignore-gpu-blocklist', '--enable-gpu-rasterization', '--use-angle=metal', '--window-size=1280,880']
    });
    try {
        const page = await browser.newPage();
        page.on('pageerror', (e) => console.error('[page]', e.message));
        await page.goto(`${base}?scene=${scene}`, { waitUntil: 'load' });
        await page.waitForFunction(() => window.__capture && window.__capture.frames() > 30, { timeout: 180000 });
        if (!(await page.evaluate(() => window.__capture.gpuAvailable()))) throw new Error('EXT_disjoint_timer_query_webgl2 not available');
        renderer ||= await page.evaluate(() => {
            const gl = window.app.graphicsDevice.gl;
            const dbg = gl.getExtension('WEBGL_debug_renderer_info');
            return dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        });
        const samples = Object.fromEntries(Object.keys(METHODS).map((m) => [m, []]));
        for (let r = 0; r < ROUNDS; r++) {
            for (const [label, cfg] of Object.entries(METHODS)) {
                await page.evaluate((c, n) => window.__capture.set(c, n), { ...BASE, ...cfg, preset }, WARMUP_FRAMES);
                samples[label].push(...await page.evaluate((n) => window.__capture.splitTimes(n), SAMPLES));
                process.stdout.write(`\r${scene}/${preset} round ${r + 1}/${ROUNDS} ${label}`.padEnd(80));
            }
        }
        return samples;
    } finally {
        await browser.close();
    }
}

try {
    for (const [scene, presets] of Object.entries(SCENES)) {
        for (const preset of presets) {
            let samples = null;
            for (let attempt = 1; !samples; attempt++) {
                try {
                    samples = await timePreset(scene, preset);
                } catch (e) {
                    if (attempt >= 3) throw e;
                    console.error(`\n${scene}/${preset}: ${e.message}; retrying (attempt ${attempt + 1}/3)`);
                }
            }
            const sorted = (list, key) => list.map((x) => x[key]).sort((a, b) => a - b);
            const noneMedian = pct(sorted(samples.none, 'rest'), 0.5);
            for (const [label, list] of Object.entries(samples)) {
                const s = sorted(list, 'rest');
                const median = pct(s, 0.5);
                results.push({
                    scene, preset, method: label, n: s.length, median, p10: pct(s, 0.1), p90: pct(s, 0.9), overNone: median - noneMedian,
                    firstMedian: pct(sorted(list, 'first'), 0.5)
                });
            }
        }
    }
} finally {
    await server.close();
}

await mkdir(outDir, { recursive: true });
const meta = { date: new Date().toISOString().slice(0, 10), renderer, viewport: VIEWPORT, rounds: ROUNDS, samplesPerRound: SAMPLES, timer: 'split: rest after first pass' };
await writeFile(join(outDir, 'timing.json'), JSON.stringify({ meta, results }, null, 2));

let md = '# GPU timing\n\nGenerated by `scripts/timing.mjs`. GPU frame time from `EXT_disjoint_timer_query_webgl2` ' +
    `, ${VIEWPORT.width}×${VIEWPORT.height}, ${meta.renderer}, ${ROUNDS} interleaved rounds × ${SAMPLES} frames per method. ` +
    'Times are the frame after its first pass ("rest"; the wait for a previous over-budget frame lands in the first pass, ' +
    'shown as "first pass" for reference: ~0.15 ms when the GPU keeps up). ' +
    '"Over none" is the receiver-side cost: the light depth pass and the engine shadow map are in every frame. ' +
    'Default settings: 2048² map, PCF 3×3.\n';
for (const key of [...new Set(results.map((r) => `${r.scene}/${r.preset}`))]) {
    md += `\n## ${key}\n\n| method | median ms | p10 | p90 | over none | first pass (wait) |\n|---|---|---|---|---|---|\n`;
    for (const r of results.filter((x) => `${x.scene}/${x.preset}` === key)) {
        md += `| ${r.method} | ${r.median.toFixed(2)} | ${r.p10.toFixed(2)} | ${r.p90.toFixed(2)} | ${r.method === 'none' ? '' : `${r.overNone >= 0 ? '+' : ''}${r.overNone.toFixed(2)}`} | ${r.firstMedian.toFixed(2)} |\n`;
    }
}
await writeFile(join(outDir, 'timing.md'), md);
console.log(`\n-> ${join(outDir, 'timing.md')}`);
