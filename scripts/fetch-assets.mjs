// Downloads the test splats used by the spike into public/assets/splats.
// Source: PlayCanvas engine example assets (Mip-NeRF 360 "bicycle" scene, SOG format).
import { mkdir, stat, writeFile } from 'node:fs/promises';

const TAG = 'v2.23.3';
const files = [
    {
        url: `https://raw.githubusercontent.com/playcanvas/engine/${TAG}/examples/assets/splats/bicycle.sog`,
        out: 'public/assets/splats/bicycle.sog'
    },
    {
        // "SA3D_R&D_XP47" by Stephane Agullo (https://sa3d.fr), CC-BY-4.0 - credit required
        url: `https://raw.githubusercontent.com/playcanvas/engine/${TAG}/examples/assets/splats/apartment.sog`,
        out: 'public/assets/splats/apartment.sog'
    }
];

await mkdir('public/assets/splats', { recursive: true });

for (const { url, out } of files) {
    try {
        await stat(out);
        console.log(`exists, skipping: ${out}`);
        continue;
    } catch { /* not there yet */ }

    console.log(`downloading ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
    await writeFile(out, Buffer.from(await res.arrayBuffer()));
    console.log(`saved ${out}`);
}
