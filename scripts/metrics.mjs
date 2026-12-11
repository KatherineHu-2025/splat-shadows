// Error metrics for the frames written by scripts/capture.mjs.
//
//   node scripts/metrics.mjs     -> docs/approx/metrics.json + docs/approx/metrics.md
//
// A visibility-view pixel stores the blended shadow factor directly (v = byte / 255): for splats
// the engine decodes gamma, applies the linear tone map and re-encodes (identity), and the catcher
// multiplies the framebuffer by its shade. Casters are masked using the `none` frame of the same
// preset (splats are pure white there, so any non-white pixel is a caster).
//
// Metrics (all on unmasked pixels):
//   mass    = sum(1 - v) / #pixels * 1000         total darkening (per mille of the frame)
//   area    = #(v < 0.5) / #pixels * 1000          "solidly shadowed" area (per mille)
//   vs a reference frame R (the job's `ref`, or the preset's proxy `truth`, over its truth mask):
//   mae     = mean |v - vR| over the support (pixels where either frame has v < 0.98)
//   massRatio = mass / massR                      < 1 too faint, > 1 too much shadow
//   err     = sum |v - vR| / #scored pixels * 1000   total error (per mille); mae over the support can
//             rise when a method removes a faint low-error region (the support shrinks), err cannot
//   falseShadow = #(v < 0.5 & vR >= 0.5) / #(vR < 0.5)   shadow where the reference is lit
//   falseLit    = #(v >= 0.5 & vR < 0.5) / #(vR < 0.5)   lit where the reference is shadowed

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'docs', 'approx');

// Minimal PNG decoder: 8-bit RGB/RGBA, non-interlaced (what canvas.toDataURL produces).
function decodePng(buf) {
    let pos = 8;
    let width = 0, height = 0, colorType = 0;
    const idat = [];
    while (pos < buf.length) {
        const len = buf.readUInt32BE(pos);
        const type = buf.toString('ascii', pos + 4, pos + 8);
        const data = buf.subarray(pos + 8, pos + 8 + len);
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            if (data[8] !== 8 || data[12] !== 0) throw new Error('only 8-bit non-interlaced PNGs');
            colorType = data[9];
        } else if (type === 'IDAT') idat.push(data);
        else if (type === 'IEND') break;
        pos += 12 + len;
    }
    const bpp = { 2: 3, 6: 4, 0: 1, 4: 2 }[colorType];
    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * bpp;
    const out = new Uint8Array(width * height * bpp);
    for (let y = 0; y < height; y++) {
        const f = raw[y * (stride + 1)];
        const src = y * (stride + 1) + 1;
        const dst = y * stride;
        for (let x = 0; x < stride; x++) {
            const a = x >= bpp ? out[dst + x - bpp] : 0;
            const b = y > 0 ? out[dst - stride + x] : 0;
            const c = x >= bpp && y > 0 ? out[dst - stride + x - bpp] : 0;
            let p = raw[src + x];
            if (f === 1) p += a;
            else if (f === 2) p += b;
            else if (f === 3) p += (a + b) >> 1;
            else if (f === 4) {
                const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
                p += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            }
            out[dst + x] = p & 255;
        }
    }
    // visibility = mean of RGB (the frame is gray except casters, which are masked)
    const v = new Float32Array(width * height);
    for (let i = 0; i < width * height; i++) {
        const o = i * bpp;
        v[i] = bpp >= 3 ? (out[o] + out[o + 1] + out[o + 2]) / 765 : out[o] / 255;
    }
    return { width, height, v };
}

const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
const byKey = new Map(manifest.map((m) => [`${m.preset}/${m.id}`, m]));
const cache = new Map();
const load = async (m) => {
    if (!cache.has(m.file)) cache.set(m.file, decodePng(await readFile(join(dir, m.file))));
    return cache.get(m.file);
};

const masks = new Map();
const getMask = async (preset) => {
    if (masks.has(preset)) return masks.get(preset);
    const m = byKey.get(`${preset}/methods__none__vis`);
    if (!m) throw new Error(`no caster-mask frame for ${preset}`);
    const { v } = await load(m);
    const mask = new Uint8Array(v.length);
    for (let i = 0; i < v.length; i++) mask[i] = v[i] < 0.97 ? 1 : 0;   // 1 = caster, ignore
    masks.set(preset, mask);
    return mask;
};

// Truth mask: the caster mask plus every pixel where the proxy truth's surface isn't the visible
// one (truth__mask frame: white = proxy visible). Only used for comparisons against the truth.
const truthMasks = new Map();
const getTruthMask = async (preset, maskId) => {
    const key = `${preset}/${maskId}`;
    if (truthMasks.has(key)) return truthMasks.get(key);
    const caster = await getMask(preset);
    const m = byKey.get(key);
    if (!m) throw new Error(`no truth-mask frame ${key}`);
    const { v } = await load(m);
    const mask = new Uint8Array(v.length);
    let kept = 0;
    for (let i = 0; i < v.length; i++) {
        mask[i] = caster[i] || v[i] < 0.5 ? 1 : 0;
        if (!mask[i]) kept++;
    }
    mask.kept = kept / v.length;
    truthMasks.set(key, mask);
    return mask;
};

function stats(v, mask) {
    let n = 0, mass = 0, area = 0;
    for (let i = 0; i < v.length; i++) {
        if (mask[i]) continue;
        n++;
        mass += 1 - v[i];
        if (v[i] < 0.5) area++;
    }
    return { mass: (mass / n) * 1000, area: (area / n) * 1000, _massRaw: mass };
}

function compare(v, r, mask) {
    let n = 0, support = 0, absErr = 0, refShadow = 0, falseShadow = 0, falseLit = 0, mass = 0, massR = 0;
    for (let i = 0; i < v.length; i++) {
        if (mask[i]) continue;
        n++;
        mass += 1 - v[i];
        massR += 1 - r[i];
        if (v[i] < 0.98 || r[i] < 0.98) {
            support++;
            absErr += Math.abs(v[i] - r[i]);
        }
        const rs = r[i] < 0.5, vs = v[i] < 0.5;
        if (rs) refShadow++;
        if (vs && !rs) falseShadow++;
        if (!vs && rs) falseLit++;
    }
    return {
        mae: support ? absErr / support : 0,
        // total error per mille of the scored pixels: unlike mae (normalized by the support), it
        // can only drop when a method removes wrong shadow, so use it to compare a fix
        err: n ? (absErr / n) * 1000 : 0,
        massRatio: massR ? mass / massR : null,
        falseShadow: refShadow ? falseShadow / refShadow : null,
        falseLit: refShadow ? falseLit / refShadow : null
    };
}

const results = [];
for (const m of manifest) {
    if (m.view !== 'vis' || m.id === 'methods__none__vis' || m.id === 'truth__mask__vis') continue;
    const mask = await getMask(m.preset);
    const { v } = await load(m);
    const row = { preset: m.preset, sweep: m.sweep, label: m.label, file: m.file, ...stats(v, mask) };
    delete row._massRaw;
    if (m.ref && byKey.has(`${m.preset}/${m.ref}`)) {
        row.ref = m.ref;
        row.vsRef = compare(v, (await load(byKey.get(`${m.preset}/${m.ref}`))).v, mask);
    }
    // The preset's proxy truth wins over whatever truth the frame's manifest entry recorded, so
    // frames captured before the proxy truth existed are scored against it too.
    const hasProxy = byKey.has(`${m.preset}/truth__proxy__vis`) && byKey.has(`${m.preset}/truth__mask__vis`);
    const truthId = hasProxy ? 'truth__proxy__vis' : m.truth;
    const truthMaskId = hasProxy ? 'truth__mask__vis' : m.truthMask;
    if (truthId && byKey.has(`${m.preset}/${truthId}`) && truthId !== m.id) {
        row.truth = truthId;
        const tmask = truthMaskId ? await getTruthMask(m.preset, truthMaskId) : mask;
        row.vsTruth = compare(v, (await load(byKey.get(`${m.preset}/${truthId}`))).v, tmask);
        row.truthPixels = tmask.kept ?? null;
    }
    results.push(row);
}
await writeFile(join(dir, 'metrics.json'), JSON.stringify(results, null, 2));

// Markdown summary, one table per preset/sweep
const f = (x, d = 3) => (x === null || x === undefined ? '' : x.toFixed(d));
const pct = (x) => (x === null || x === undefined ? '' : `${(x * 100).toFixed(1)}%`);
let md = '# Approximation sweeps: metrics\n\nGenerated by `scripts/metrics.mjs` from `docs/approx/manifest.json`. ' +
    'mass/area are per mille of the frame. Error columns compare against the reference listed (ref) and, ' +
    'on the presets with a proxy truth (floor plane + tabletop rectangle, table blocking the light), against that truth, ' +
    'over the pixels where the proxy is the visible surface (truth mask; the share of the frame scored is noted per preset).\n';
const groups = new Map();
for (const r of results) {
    const k = `${r.preset} / ${r.sweep}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
}
for (const [k, rows] of groups) {
    const hasTruth = rows.some((r) => r.vsTruth);
    const scored = rows.find((r) => r.truthPixels != null)?.truthPixels;
    md += `\n## ${k}\n\n${scored != null ? `Truth scored on ${(scored * 100).toFixed(1)}% of the frame (truth mask).\n\n` : ''}| frame | mass | area | ref | MAE | mass ratio | false shadow | false lit |${hasTruth ? ' truth MAE | truth err ‰ | truth mass ratio | truth false shadow | truth false lit |' : ''}\n`;
    md += `|---|---|---|---|---|---|---|---|${hasTruth ? '---|---|---|---|---|' : ''}\n`;
    for (const r of rows) {
        const c = r.vsRef ?? {};
        const t = r.vsTruth ?? {};
        md += `| ${r.label} | ${f(r.mass, 1)} | ${f(r.area, 1)} | ${r.ref ? r.ref.split('__')[1] : ''} | ${f(c.mae)} | ${f(c.massRatio, 2)} | ${pct(c.falseShadow)} | ${pct(c.falseLit)} |`;
        if (hasTruth) md += ` ${f(t.mae)} | ${f(t.err, 2)} | ${f(t.massRatio, 2)} | ${pct(t.falseShadow)} | ${pct(t.falseLit)} |`;
        md += '\n';
    }
}
await writeFile(join(dir, 'metrics.md'), md);
console.log(`${results.length} frames scored -> docs/approx/metrics.md`);
