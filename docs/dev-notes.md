# Development notes (internal)

Working notes for the splat-shadows project: how it's wired, how to run the capture and metrics scripts, design decisions, open issues, and the raw approximation table. The public overview is the [README](../README.md); the midpoint write-up is [midpoint-post.md](midpoint-post.md); related work is [literature-review.md](literature-review.md).

**Live demo:** https://katherinehu-2025.github.io/splat-shadows/ (WebGL2, desktop Chrome recommended; downloads ~23 MB of splats). It is rebuilt from `main` on every push by `.github/workflows/pages.yml`.

## Run

```bash
npm install
npm run fetch-assets     # downloads the test splats (~23 MB) into public/assets/splats
npm run dev              # http://localhost:5173  (?scene=apartment | ?scene=bicycle)
```

Controls: left-drag orbits, right-drag pans, wheel zooms, WASD flies. Pick a **scenario** preset (it sets the camera, light and objects), then switch methods, move the light, change the shadow intensity, the depth bias (in metres) and the max shadow distance, and move the catcher plane (for the shifted-mesh test). For per-Gaussian, pick the number of samples (1/5/9), the stencil weights (ring or Gauss–Hermite) and the ring spread. Tick **Visibility view** to get a frame for error measurement, and use **Save frame as PNG** to download it (the filename records the settings).

Every setting can also come from the URL, e.g. `?scene=apartment&preset=table&mode=perGaussian&k=9&stencil=1&vis=1&res=1024`. The keys are `preset mode k sig stencil pcf bias maxd gy az el int vis res`, with bias, maxd and gy in metres, and `res` setting the shadow map size.

### Automated captures and metrics

```bash
node scripts/capture.mjs                # all sweeps, ~4 min; or --only=table / --only=bias / --headful
node scripts/metrics.mjs                # -> docs/approx/metrics.md (+ metrics.json)
```

`capture.mjs` starts Vite, drives your installed Chrome through `puppeteer-core` (set `CHROME_PATH` if Chrome isn't in /Applications), and applies each setting through `window.__capture`. It writes `docs/approx/<preset>/<sweep>__<setting>__<view>.png` plus `manifest.json`. `metrics.mjs` has no dependencies (its PNG decoder is built in). A visibility-view pixel holds the shadow factor directly (v = byte/255). The splat path decodes gamma, tone-maps linearly and re-encodes, which cancels out, and the catcher multiplies the framebuffer. Casters are masked using the `none` frame of the same preset.

## How it's wired

| Piece | File | Notes |
|---|---|---|
| Light-space depth map | `src/lightDepth.js` | Our own ortho camera that renders **only** the `ShadowCasters` layer into a depth texture. Splats are never in it, so they never shadow themselves. |
| Splat shader hook | `src/shaders/splatShadow.glsl.vert` | Replaces the engine's `gsplatModifyVS` chunk on `app.scene.gsplat.material`. Runs in the quad renderer's vertex shader, once per Gaussian per frame (the work buffer is not re-rendered). Call order: `modifySplatCenter` → `modifySplatRotationScale` → `modifySplatColor`. The shader stores rotation and scale from the second call for the k-sample stencil. With the unified renderer these values are in world space. |
| Catcher (engine) | `main.js` + `playcanvas/scripts/esm/shadow-catcher.mjs` | As-shipped baseline. A plane at the measured floor height (y = −0.03), `drawBucket = 0` so it draws after the splat ground. Uses the engine's own directional shadow map (2048, PCF 3×3, `shadowDistance` 8). |
| Catcher (ours) | `src/shaders/catcher.glsl.*` | Same multiply-blended plane, but it reads **our** depth map through the **same** `lightVisibility()` as per-Gaussian. Differences from per-Gaussian are then due only to the receiving surface. |
| Shared lookup | `src/shaders/shadowCommon.glsl` | `lightVisibility()` with an optional PCF (1 tap / 3×3 / 5×5). Prepended to both the splat chunk and our catcher shader. |
| Casters | `main.js` | Render components on `[World, ShadowCasters]` layers. Physics comes later. |

**Why not sample the engine's shadow map?** (This was the week-1 risk.) Splat materials are unlit, so the engine never binds shadow uniforms for them. The directional shadow matrix is refitted to the view camera every frame and computed partway through rendering. The PCF depth texture also has compare mode on. Our own fixed ortho depth pass avoids all three. For a fair comparison, use **Catcher (ours)**: it shares the shadow map and filtering with per-Gaussian. Keep **Catcher (engine)** as the as-shipped reference. In every scenario tested, the two catchers look almost identical, which also checks that our depth map and lookup are correct.

### Per-Gaussian, k samples (the accuracy knob)

`k = 1` looks up visibility once at the center. `k = 5` adds ±`spread`·σ along the Gaussian's two largest axes, and `k = 9` adds the four diagonals at the same radius. The results are averaged into **one** value per Gaussian. This turns a hard 0/1 into "fraction of the footprint in shadow", but it **cannot vary across the footprint**: a large Gaussian that straddles a shadow edge comes out uniformly gray. Shadow detail inside a single Gaussian needs the per-fragment method.

### Visibility view (for measuring error)

The splat colour becomes its shadow factor at full intensity, tone mapping switches to linear, and the background turns white. Normal alpha blending then leaves Σᵢ Tᵢ αᵢ vᵢ in each pixel: the blended visibility. That's the quantity to compare against a reference. For the catcher, the splat is pure white and the catcher plane darkens it, so its visibility frames are directly comparable. The casters stay visible (hiding them would also remove them from the engine shadow map the catcher uses). They look the same in every method, so mask them out.

The device is forced to **WebGL2** so one GLSL chunk is enough. WebGPU would need a WGSL version of the chunk.

## Status (Nov 11)

- [x] Custom splat shader reads a light depth map (debug mode: green lit / red shadowed / blue outside the frustum)
- [x] Per-Gaussian method (`uShadowMode = 1`), with 1/5/9-sample stencil
- [x] Visibility view + PNG export
- [x] Error metrics script (`scripts/metrics.mjs`). The reference is a stand-in: our catcher on flat floor. A true reference needs per-fragment or a mesh.
- [x] Approximation table, first pass with numbers (see below)
- [x] Automated capture of all sweeps (`scripts/capture.mjs`, URL/`window.__capture` settings)
- [x] Gauss–Hermite stencil, max-shadow-distance knob, bias in metres, resting-on-floor preset
- [x] Shadow catcher baseline (engine) + controlled catcher (ours)
- [x] PCF in our lookup (matches the engine's 3×3 by default)
- [x] Scenario presets: behind chair leg / open floor / ball over table (apartment), ball over bike (bicycle)
- [ ] Physics: collider + bouncing objects (`rigidbody` / `collision` components + ammo.js)
- [ ] Per-fragment method
- [ ] GPU timing
- [ ] Real collider mesh instead of the flat plane

Screenshots from the first run are in `docs/spike/`. In `02-catcher.png` the box's shadow lands **on top of the table**. That's the catcher plane under the table showing through, because splats don't write depth, and it's a good example of the catcher's failure mode. Per-Gaussian (`03`) correctly leaves the tabletop lit, but its floor shadow is faint and patchy. That patchiness is the per-Gaussian granularity the proposal predicts.

Visibility-view frames (`06`–`08`): the catcher gives clean, solid shadows, including the wrong one over the table. Per-Gaussian puts the ball's shadow in the same place, but it is patchy and much weaker, because large floor Gaussians that are only partly in shadow average it out. k = 9 softens the edges compared with k = 1. There's also a faint gray streak below the ball's shadow in per-Gaussian. It is most likely the shadow leaking through the scene (issue A in the per-Gaussian review below).

### Scenario results (Nov 7, `docs/scenarios/`)

| Scenario | Catcher | Per-Gaussian |
|---|---|---|
| **Open floor** (catcher's best case) | Clean, solid shadows in the right place | Right place, but patchy. Debug view: only **grout lines and small detail Gaussians** go red, while the **tile faces stay lit**. A tile face is a few large Gaussians whose centers fall outside the shadow. k=9 with 2σ spread softens it but doesn't fill it in. |
| **Behind chair leg** | Solid ellipse painted **over** the leg (splats don't write depth) | Leg correctly stays lit and cuts through the shadow, but the shadow is again faint |
| **Ball over table** | Shadow lands on its floor-level plane and is drawn **over the chair** in the foreground: completely wrong place | Shadow correctly on the **vase and tabletop** behind the ball |

So far: per-Gaussian is **right about where** the shadow goes, and the catcher is **right about how dark** it is, but only where the plane is the true surface. Per-Gaussian's darkness problem is a Gaussian-size problem. It should get worse with larger Gaussians, and per-fragment is the method that should fix it.

### Per-Gaussian review: why the table shadow splits (Nov 11)

Frames: `docs/scenarios/table-vis-ourcatcher.png` vs `table-vis-pergaussian.png` (ball over table, visibility view), plus `table-color-pergaussian.png`. The catcher gives one clean ellipse, but at floor level in the lower left, under and in front of the table. Per-Gaussian gives three disconnected pieces: a dark blob on the vases and tabletop, a thin vertical sliver, and a spiky streak in the lower left. Some splitting is physically expected, because one shadow falling across surfaces at different depths projects to separate places on screen. But most of what we see comes from the four issues below. A and B are the significant ones.

**A. Bug: the shadow column has no end (no receiver-to-receiver occlusion).** `lightVisibility()` tests `ref > occ`, so a splat counts as shadowed if it is *anywhere* behind the caster along the light. Only casters are in the depth map, so the tabletop never stops the ball's shadow. It carries on through the table and darkens floor-level splats (chair wicker, floor) underneath. Evidence: per-Gaussian's lower-left streak sits **exactly where the catcher's floor ellipse is**. Those splats are already in the table's real shadow, which is baked into their colour, so this darkens them twice. This is probably also the "faint gray streak below the ball's shadow" from the spike frames.
- Quick fix / diagnostic: only shadow receivers within a max distance behind the occluder (`ref - occ < uShadowMaxDist`, as a slider). Cheap, but scene-dependent.
- Proper fix: a **first-surface map of the splats from the light**. Render the splats from the light camera and keep, per texel, the depth where accumulated opacity crosses about 0.5. Apply the virtual shadow only when `occ < ref <= firstSurface + tol`. This costs an extra splat pass, with its own sort, from the light. Splats don't write depth, so it needs an alpha-threshold pass with depth writes or a MIN-blend colour target.

**B. Approximation: one value per Gaussian errs in both directions.** Large tabletop Gaussians whose center (and stencil points) fall outside the shadow stay lit. That's the pale gap between the blob and the sliver: **false lit**. Long, needle-shaped Gaussians whose center falls inside go dark along their *whole* length. That's the spikes that reach well outside the true footprint in the lower left: **false shadow**. The error metric has to count both, not just "too faint". Per-fragment is the real fix.

**C. Improvement: stencil weights and placement.** The k = 5/9 stencil weights every sample equally (the center counts the same as a ±1σ point). The diagonals sit on the same circle, at radius = spread, not at the corners. And the default spread of 1σ only covers the core of a footprint that is rendered out to 3σ. A density-weighted stencil fixes all three at the same cost: 3-point Gauss–Hermite per axis, with nodes 0, ±√3σ and weights 2/3, 1/6, 1/6; for k = 9 use the tensor product, i.e. center 4/9, axis points 1/9 each, corners (±√3σ, ±√3σ) 1/36 each. Then the averaged value estimates the Gaussian-weighted shadow fraction, not a ring average. *Done:* this is the **Stencil weights → Gauss–Hermite** option (`uStencil = 1`), and k = 5 uses center 1/3 and axis points 1/6. It converges at k = 5: the k = 5 and k = 9 Gauss–Hermite frames differ by MAE 0.004. See the table below for how it compares.

**A.1 More evidence (resting-on-floor preset).** With the casters touching the floor, per-Gaussian's shadow is *bigger* than the catcher's: total darkening is 1.30× the reference, and 27% of its shadowed pixels fall outside the reference shadow. The shadow is stretched along the light direction. Gaussian centers sit at several depths in and under the visible floor surface, and the unbounded column darkens all of them. Cutting the column at 0.5 m brings total darkening back to 1.04×. The other explanation is that the measured `floorY` is slightly too high, which would make the catcher reference too small. Lowering the catcher 5 cm gives 1.37×, about the same as per-Gaussian. A histogram of center heights inside the shadow would tell the two apart.

**D. Small issues.**
- **Bias units.** `uShadowBias` is in normalized ortho depth, and the depth range is 0.1–40 m. So the old default of 0.002 was about **8 cm** in world space, and the slider maximum (0.02) was 80 cm. *Done:* the slider is now in metres (default 0.08 m, so the behaviour is unchanged), and main.js divides by `LightDepth.depthRange`. Tightening the frustum depth is still worth doing.
- **Cost.** `modifySplatColor` runs in the vertex shader once per quad *corner* (`gsplat.js`: 4 vertices per Gaussian). So at k = 9 with PCF 3×3, that is 9 × 9 × 4 = 324 depth fetches per Gaussian per frame. It doesn't change the result, but it matters for the GPU-timing comparison. Mention it when reporting cost, and consider caching per Gaussian if it shows up.
- **Debug mode shows only the center sample**, even when k = 5/9 is selected. It shows which Gaussians are hit, not the final per-Gaussian value.

## Approximations to document (professor's feedback)

Measured on Nov 11 with `scripts/capture.mjs` + `scripts/metrics.mjs`. The frames are in `docs/approx/<preset>/` and every number is in `docs/approx/metrics.md`. The default settings are k = 1, PCF 3×3, bias 0.08 m, 2048² map, no max distance.

**How to read the numbers.** There is no true ground truth yet. On **open floor** and **resting on floor**, the stand-in for ground truth (*truth*) is Catcher (ours) at a 4096² shadow map: there, its plane *is* the receiving surface and nothing stands in front of it. Every other comparison is against the same method's most converged setting (*ref*).
- **MAE**: mean |v − v_ref| over pixels where either frame is shadowed.
- **mass ratio**: total darkening relative to the reference. Below 1 is too faint, above 1 is too much.
- **false shadow / false lit**: pixels on the wrong side of v = 0.5, as a percentage of the reference's shadowed pixels.

| Approximation | Where | Error it causes | Knob | Measured (open floor unless noted) |
|---|---|---|---|---|
| Gaussian cut off at 3σ when rendered | engine | missing tails | (fixed by the engine) | not measured |
| One shadow value per Gaussian | per-Gaussian | holes where big Gaussians' centers are lit (**false lit**); bleed along needle Gaussians whose center is shadowed (**false shadow**) | k, stencil weights, spread | Versus truth: k1 MAE 0.263, false lit 46%, false shadow 14%, mass 0.92 (total darkening is about right, but spread thin and gray). k9 ring at 2σ: MAE 0.212, false shadow 3.9%, false lit 69%. k9 Gauss–Hermite: 0.245, 7.5% / 55%. **No stencil gets below about 0.21 MAE.** More samples trade bleed for grayness but can't fill the holes, which needs per-fragment. k5 GH ≈ k9 GH (MAE 0.004 apart). On the table, k1 has 24% false shadow vs k9 GH. |
| Receiver point = center / estimated surface point | per-Gaussian / per-fragment | shadow shifted or stretched, especially on large or tilted Gaussians | position estimate (a/b/c) | Per-fragment not built yet. Resting on floor: per-Gaussian's shadow is stretched along the light (mass 1.30, false shadow 27% vs truth). This is partly the leak below; see A.1. |
| Hard 0/1 depth test + bias | all direct methods | aliasing; peter-panning at contact (**no acne is possible**: splats aren't in the depth map) | bias, PCF taps | Bias does nothing while casters float (0.000 on open floor and table up to 0.2 m). Resting on floor: ≤ 0.08 m gives < 0.5% false lit; 0.2 m gives 6.7% (catcher) / 5.4% (per-Gaussian). The engine catcher (its own bias 0.1 + normal offset 0.05) is visibly detached: mass 0.82, false lit 21% vs truth. PCF only moves edges: catcher MAE vs hard taps 0.036 (3×3) / 0.058 (5×5); per-Gaussian 0.007 / 0.011, since its own blur dominates. |
| Shadow map resolution / fit | all | blocky edges | resolution, ortho extent | MAE vs 4096², catcher: 256 → 0.185, 512 → 0.110, 1024 → 0.055, 2048 → 0.021. Per-Gaussian: 0.045, 0.020, 0.012, 0.005, about 4× less sensitive, and its error vs truth stays 0.25–0.27 at every resolution. **Resolution is not per-Gaussian's bottleneck.** At 2048², 8 m extent: 3.9 mm/texel. |
| Proxy mesh offset from splat | catcher | floating or cut-off shadows; shadows drawn over occluding splats | mesh quality (height slider) | Open floor (ball 0.35 m up): ±5 cm → MAE 0.43–0.45, about 30% of shadow pixels wrong; ±10 cm → about 60%; −20 cm → 97% (shadow fully detached). Resting on floor: −5 cm grows the shadow to 1.37×, +5 cm shrinks it to 0.57×. Table: the plane is 0.74 m below the receiver, so the shadow is in the wrong place entirely (qualitative, `table/methods__ourCatcher__*`). |
| No receiver-to-receiver occlusion in light space (only casters are in the depth map) | per-Gaussian / per-fragment | shadow leaks through splat geometry onto hidden or already-shaded surfaces (double darkening) | max shadow distance, or a splat first-surface map | Table: a 0.5 m cut removes the leak onto the chair under the table (mass −17%) while keeping the tabletop shadow (false lit 1.6%); 0.3 m also cuts the tabletop (67% false lit). Resting on floor: 0.5 m brings mass vs truth from 1.30 to 1.04 and false shadow from 27% to 13%. Open floor (ball 0.35 m up) and bike: 0.5 m removes the real shadow. The cut is measured from the caster's light-facing surface, so it has to exceed caster thickness + gap. **A fixed cut is scene-dependent; the first-surface map is the real fix.** |

Bicycle note: `bicycle.sog` is the segmented bike with no ground, so the bike is the only receiver. Per-Gaussian and the catcher can't be compared there; it only shows that per-Gaussian works on small Gaussians.

## Next steps, in order

1. **Per-fragment.** This is now clearly the main missing piece. No per-Gaussian setting gets below about 0.21 MAE vs truth on the floor (approximation table, row 2). Pass per-splat data (center, plus the shortest axis / normal) from `gsplatModifyVS` to `gsplatModifyPS` through `app.scene.gsplat.varyings.add([...])`. In the fragment shader, rebuild a 3D point and do the lookup there. Try three position estimates and compare them:
   - (a) the point on the view ray at the center's depth (what the proposal describes; it fails on surfaces seen at an angle),
   - (b) the ray–disk intersection with the Gaussian's plane (flat floor Gaussians),
   - (c) the ray's peak density point, t\* = (μ−o)ᵀΣ⁻¹d / (dᵀΣ⁻¹d).
   Add it to `MODES` and to the sweeps in `capture.mjs`; the metrics then come for free.
2. **Splat first-surface map from the light** (fix for issue A). The max-distance knob shows the leak is real, but a fixed cut is scene-dependent. Per-fragment will have the same leak, so build this before comparing the two on the table scene.
3. **Center-height histogram under the contact shadow** (and the largest-scale histogram from before). This settles A.1, i.e. sub-surface Gaussians vs. `floorY` being slightly off, and turns "the Gaussians are big" into a number.
4. **GPU timing check.** The on-screen frame time is capped by vsync and won't separate the methods. Check `EXT_disjoint_timer_query_webgl2` in Chrome on macOS; `capture.mjs` can be extended to log it. Remember the 4× per-corner cost (issue D).
5. **Physics + a real collider.** Add a collider mesh for the scene (Marble scene, or one built from COLMAP) and use the same mesh as the catcher geometry.
6. **Better ground truth.** With a collider mesh, render the mesh's shadow per pixel (with the splat depth from the camera) as a reference that also covers the table and the chair leg, not just the flat floor.

## Asset credits

- `apartment.sog`: "SA3D_R&D_XP47" by Stephane Agullo (https://sa3d.fr), CC-BY-4.0. Credit is required in the paper and the talk.
- `bicycle.sog`: Mip-NeRF 360 "bicycle", from the PlayCanvas engine example assets.
