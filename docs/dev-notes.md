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
node scripts/timing.mjs                 # GPU timing of every method, ~3 min -> docs/timing/timing.md
```

`timing.mjs` reads GPU frame times from `EXT_disjoint_timer_query_webgl2` through the engine's profiler (`window.__capture.gpuTimes(n)`). Checked on Nov 26: Chrome exposes it on the M2 Pro (ANGLE Metal), headless and headed, and the measured time scales with shader work. Caveats. The release engine on WebGL times only the **whole frame**, not single passes. The GPU clock ramps up (the same draw went from 7.1 to 3.4 ms on repeat), so the script warms up after every change and interleaves the methods over rounds. And **a frame over the 16.7 ms budget also counts the wait for the previous frame**, so `timing.mjs` uses the split timer (`window.__capture.splitTimes`) instead of the whole-frame one; see "GPU timing" below for why. The `--disable-gpu-vsync` flags don't lift Chrome's 60 fps rAF cap, so CPU frame time is no fallback. The demo's stats line now shows the median GPU frame time too.

`capture.mjs` starts Vite, drives your installed Chrome through `puppeteer-core` (set `CHROME_PATH` if Chrome isn't in /Applications), and applies each setting through `window.__capture`. It writes `docs/approx/<preset>/<sweep>__<setting>__<view>.png` plus `manifest.json`. The PNGs are git-ignored (rerun the capture to regenerate them); the numbers (`metrics.md`, `metrics.json`, `manifest.json`) stay tracked, and figures the write-ups use are copied into `docs/figures/`. `metrics.mjs` has no dependencies (its PNG decoder is built in). A visibility-view pixel holds the shadow factor directly (v = byte/255). The splat path decodes gamma, tone-maps linearly and re-encodes, which cancels out, and the catcher multiplies the framebuffer. Casters are masked using the `none` frame of the same preset.

## How it's wired

| Piece | File | Notes |
|---|---|---|
| Light-space depth map | `src/lightDepth.js` | Our own ortho camera that renders **only** the `ShadowCasters` layer into a depth texture. Splats are never in it, so they never shadow themselves. |
| Splat shader hook | `src/shaders/splatShadow.glsl.vert` | Replaces the engine's `gsplatModifyVS` chunk on `app.scene.gsplat.material`. Runs in the quad renderer's vertex shader, once per Gaussian per frame (the work buffer is not re-rendered). Call order: `modifySplatCenter` → `modifySplatRotationScale` → `modifySplatColor`. The shader stores rotation and scale from the second call for the k-sample stencil. With the unified renderer these values are in world space. |
| Per-fragment hook | `src/shaders/splatShadow.glsl.frag` | Replaces the engine's `gsplatModifyPS` chunk: `modifySplatColor(gaussianUV, color)` runs per covered pixel per Gaussian, before the premultiplied write. Per-Gaussian data comes from the vertex shader through flat user varyings (`app.scene.gsplat.varyings.add([...])` → `setX()` in VS, `getX()` in PS): `shadowCenter`, `shadowNormal` (shortest axis), `shadowRadius` (3σ max) and `shadowFlag` (cull test). The pixel's camera ray is rebuilt from `gl_FragCoord` with `uCamInvViewProj`, `uCamPos`, `uCamFwd`, `uViewport` (set in main.js each frame). `uPosEstimate` picks the 3D point: 0 = (a), 1 = (b), 9 = validation check (ray hits the catcher plane). |
| First-surface map (leak fix) | `main.js` (`fsCam`), `splatShadow.glsl.frag` (`uSplatPass = 2`), `shadowCommon.glsl` | An orthographic splat camera, a child of the light depth camera with the same frustum (1024², `?fsres=`), renders the splat into RGBA16F: per texel, the front-most Gaussian with α ≥ τ_light (`fsAlpha`, 0.3) **behind the caster in that texel** (fragments at or in front of the caster depth are discarded, and texels with no caster keep nothing). Each fragment's light depth is estimate (b) along the light ray (ray from the texel on the near plane, Gaussian plane, fallback: the center), stored as metres from the frustum's mid-depth for half-float precision. MIN blend on this camera's material copy. `lightVisibility()` then drops the shadow for receivers more than `fsTol` (0.2 m) behind that surface. The proxy truth opts out (`gFirstSurfaceOn = 0`). Because this camera's material copy would sample the map it is writing (a WebGL feedback loop, the draw silently wrote nothing), a `prerender:layer` handler points that copy's `uFirstSurfaceMap` at a 1×1 dummy just before it draws. Toggle: *First-surface map from the light* / `?fs=1&fst=0.2&fsa=0.3`. |
| Cull test | `splatShadow.glsl.vert` `maybeShadowed()` | Per Gaussian, in the vertex shader: is any point within 3.5σ of the center inside the casters' light-space bounds (uv rect grown by the radius + PCF kernel) and behind their nearest depth? If not, the per-Gaussian and per-fragment lookups are skipped. main.js sends the bounds each frame from the casters' AABB spheres (`uCasterRect`, `uCasterMinZ`). Conservative: the `cull` sweep shows MAE 0.000 against `cull=0` for every method and scene. It does not hold for the plane check (its point can be anywhere on the ray), so the check ignores the flag. Toggle: *Skip Gaussians no caster can shadow* / `?cull=0`. |
| Per-pixel (d) | `main.js` + `src/shaders/screenShadow.glsl.*` | A **splat depth camera** (child of the main camera, same projection, priority −5) renders only the `SplatDepth` layer (the splat is on World + SplatDepth) into an RGBA16F target. The same splat shader writes the ray distance of each fragment's point (`uPosEstimate`) instead of colour, selected by `uSplatPass`, which is set per camera through `device.scope` in a `prerender:layer` handler (material parameters are shared by both cameras). Each camera gets its own splat renderer and material copy, which copies parameters and chunks but **not** the blend state, so main.js gives the depth camera's copy MIN on colour / MAX on alpha for *front* (nearest fragment with α ≥ τ wins, whatever the sort; cleared to 60000) and premultiplied for *mean*. Then a full-screen quad (z = 1 with LESSEQUAL, so the casters that wrote depth are not darkened) rebuilds the point per pixel, does **one** lookup and multiplies the frame, like a catcher whose mesh is the splat's own depth. The depth pass can run below canvas resolution (`depthScale`, `?ds=0.5`; the shader then uses `uDepthViewport` for its ray rebuild), and the full-screen pass upsamples the depth **depth-aware**: bilinear over the 2×2 nearest texels, skipping empty texels and texels across a depth jump (> 5 cm + 2%). |
| Catcher (engine) | `main.js` + `playcanvas/scripts/esm/shadow-catcher.mjs` | As-shipped baseline. A plane at the measured floor height (y = −0.03), `drawBucket = 0` so it draws after the splat ground. Uses the engine's own directional shadow map (2048, PCF 3×3, `shadowDistance` 8). |
| Catcher (ours) | `src/shaders/catcher.glsl.*` | Same multiply-blended plane, but it reads **our** depth map through the **same** `lightVisibility()` as per-Gaussian. Differences from per-Gaussian are then due only to the receiving surface. |
| Shared lookup | `src/shaders/shadowCommon.glsl` | `lightVisibility()` with an optional PCF (1 tap / 3×3 / 5×5). Prepended to both the splat chunk and our catcher shader. |
| Casters | `main.js` | Render components on `[World, ShadowCasters]` layers. Physics comes later. |

**Why not sample the engine's shadow map?** (This was the week-1 risk.) Splat materials are unlit, so the engine never binds shadow uniforms for them. The directional shadow matrix is refitted to the view camera every frame and computed partway through rendering. The PCF depth texture also has compare mode on. Our own fixed ortho depth pass avoids all three. For a fair comparison, use **Catcher (ours)**: it shares the shadow map and filtering with per-Gaussian. Keep **Catcher (engine)** as the as-shipped reference. In every scenario tested, the two catchers look almost identical, which also checks that our depth map and lookup are correct.

**Why the engine catcher scores worse (Dec 11).** Its shadow has the right mass but sits a few cm toward the casters. The `engineBias` sweep in `capture.mjs` (URL `eno` / `ebias`) shows it is the light's `normalOffsetBias` (0.05): the shader moves the lookup point along the surface normal, which on the floor is like raising the plane. Truth err ‰ with offset 0: open floor 8.42 → 1.88, other side 6.60 → 1.28, resting 4.82 → 1.21, table 16.71 → 15.22. `shadowBias` (a polygon offset on the casters) changes nothing (≤ 0.07). The remaining gap to our catcher (0.76 / 0.52 / 0.47) is untested; likely the camera-fitted map and filtering.

### Per-Gaussian, k samples (the accuracy knob)

`k = 1` looks up visibility once at the center. `k = 5` adds ±`spread`·σ along the Gaussian's two largest axes, and `k = 9` adds the four diagonals at the same radius. The results are averaged into **one** value per Gaussian. This turns a hard 0/1 into "fraction of the footprint in shadow", but it **cannot vary across the footprint**: a large Gaussian that straddles a shadow edge comes out uniformly gray. Shadow detail inside a single Gaussian needs the per-fragment method.

### Visibility view (for measuring error)

The splat colour becomes its shadow factor at full intensity, tone mapping switches to linear, and the background turns white. Normal alpha blending then leaves Σᵢ Tᵢ αᵢ vᵢ in each pixel: the blended visibility. That's the quantity to compare against a reference. For the catcher, the splat is pure white and the catcher plane darkens it, so its visibility frames are directly comparable. The casters stay visible (hiding them would also remove them from the engine shadow map the catcher uses). They look the same in every method, so mask them out.

The device is forced to **WebGL2** so one GLSL chunk is enough. WebGPU would need a WGSL version of the chunk.

## Status (Nov 11, updated Nov 26)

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
- [x] Per-fragment method, estimates (a) and (b) + validation check (Nov 26). (c) not built.
- [x] Per-pixel method (d): splat depth camera + full-screen pass, front/mean depth, threshold τ (Nov 26)
- [x] Cull test for per-Gaussian and per-fragment (Nov 26)
- [x] GPU timing (`scripts/timing.mjs`, Nov 26)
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

**How to read the numbers.** There is no true ground truth. The stand-in (*truth*) is the **proxy truth** (Nov 26, see "Proxy truth" below) on open floor, open floor (other side), resting on floor and the table; it reproduces the earlier stand-in, Catcher (ours) at 4096², on the floor presets (MAE 0.000 / 0.001). Every other comparison is against the same method's most converged setting (*ref*).
- **MAE**: mean |v − v_ref| over pixels where either frame is shadowed (the *support*).
- **err ‰** (added Nov 26, use this one to rank): total |v − v_ref| over all scored pixels, per mille. MAE divides by the support, so it **flatters faint, spread-out shadows** (a large gray area divides a large error by a large count) and it can **rise when a fix removes a faint, low-error region** (the support shrinks). Example: per-Gaussian k9 on the table has MAE 0.150 but err 15.3 ‰, four times per-pixel with the fix (3.65 ‰). The τ choices below hold under both.
- **mass ratio**: total darkening relative to the reference. Below 1 is too faint, above 1 is too much.
- **false shadow / false lit**: pixels on the wrong side of v = 0.5, as a percentage of the reference's shadowed pixels.

| Approximation | Where | Error it causes | Knob | Measured (open floor unless noted) |
|---|---|---|---|---|
| Gaussian cut off at 3σ when rendered | engine | missing tails | (fixed by the engine) | not measured |
| One shadow value per Gaussian | per-Gaussian | holes where big Gaussians' centers are lit (**false lit**); bleed along needle Gaussians whose center is shadowed (**false shadow**) | k, stencil weights, spread | Versus truth: k1 MAE 0.263, false lit 46%, false shadow 14%, mass 0.92 (total darkening is about right, but spread thin and gray). k9 ring at 2σ: MAE 0.212, false shadow 3.9%, false lit 69%. k9 Gauss–Hermite: 0.245, 7.5% / 55%. **No stencil gets below about 0.21 MAE.** More samples trade bleed for grayness but can't fill the holes, which needs per-fragment. k5 GH ≈ k9 GH (MAE 0.004 apart). On the table, k1 has 24% false shadow vs k9 GH. |
| Receiver point = center / estimated surface point | per-Gaussian / per-fragment / per-pixel | shadow shifted or stretched, especially on large or tilted Gaussians | position estimate (a/b), per-pixel threshold τ | **Best: per-pixel (d), front-most Gaussian with α ≥ 0.05, estimate (b): 0.143 vs truth on open floor (mass 1.03), 0.155 resting on floor.** Per-fragment (b): 0.382 / 0.314, no better than (a). See "Where the receiver point goes wrong" below. **Per-fragment (a) is worse than per-Gaussian** vs truth on open floor: MAE 0.344 (false shadow 21%, false lit 41%, mass 0.90) vs 0.263. The needle spikes are gone, but the shadow is shifted toward the camera with a faint tail. **Validation:** the check estimate (ray hits the catcher plane) scores 0.025 / mass 1.00 (catcher: 0.021), so the ray rebuild and per-pixel lookup are right and all of (a)'s error is the position estimate. **Why:** a height-error view (temporary) shows (a)'s points sit a median **5 cm below** the catcher plane on tile faces (p10 −7.9, p90 −2.0 cm); the grout is near 0. That is the same error as the catcher moved 5 cm (≈30% of the shadow wrong). Resting on floor: (a) 0.283 vs per-Gaussian 0.215. Per-Gaussian's shadow is stretched along the light (mass 1.30, false shadow 27% vs truth), partly the leak below; see A.1. |
| Hard 0/1 depth test + bias | all direct methods | aliasing; peter-panning at contact (**no acne is possible**: splats aren't in the depth map) | bias, PCF taps | Bias does nothing while casters float (0.000 on open floor and table up to 0.2 m). Resting on floor: ≤ 0.08 m gives < 0.5% false lit; 0.2 m gives 6.7% (catcher) / 5.4% (per-Gaussian). The engine catcher (its own bias 0.1 + normal offset 0.05) is visibly detached: mass 0.82, false lit 21% vs truth. PCF only moves edges: catcher MAE vs hard taps 0.036 (3×3) / 0.058 (5×5); per-Gaussian 0.007 / 0.011, since its own blur dominates. |
| Shadow map resolution / fit | all | blocky edges | resolution, ortho extent | MAE vs 4096², catcher: 256 → 0.185, 512 → 0.110, 1024 → 0.055, 2048 → 0.021. Per-Gaussian: 0.045, 0.020, 0.012, 0.005, about 4× less sensitive, and its error vs truth stays 0.25–0.27 at every resolution. **Resolution is not per-Gaussian's bottleneck.** At 2048², 8 m extent: 3.9 mm/texel. |
| Proxy mesh offset from splat | catcher | floating or cut-off shadows; shadows drawn over occluding splats | mesh quality (height slider) | Open floor (ball 0.35 m up): ±5 cm → MAE 0.43–0.45, about 30% of shadow pixels wrong; ±10 cm → about 60%; −20 cm → 97% (shadow fully detached). Resting on floor: −5 cm grows the shadow to 1.37×, +5 cm shrinks it to 0.57×. Table: the plane is 0.74 m below the receiver, so the shadow is in the wrong place entirely (qualitative, `table/methods__ourCatcher__*`). |
| No receiver-to-receiver occlusion in light space (only casters are in the depth map) | per-Gaussian / per-fragment | shadow leaks through splat geometry onto hidden or already-shaded surfaces (double darkening) | max shadow distance, or a splat first-surface map | Table: a 0.5 m cut removes the leak onto the chair under the table (mass −17%) while keeping the tabletop shadow (false lit 1.6%); 0.3 m also cuts the tabletop (67% false lit). Resting on floor: 0.5 m brings mass vs truth from 1.30 to 1.04 and false shadow from 27% to 13%. Open floor (ball 0.35 m up) and bike: 0.5 m removes the real shadow. The cut is measured from the caster's light-facing surface, so it has to exceed caster thickness + gap. **A fixed cut is scene-dependent; the first-surface map is the real fix.** |

### Where the receiver point goes wrong, and per-pixel (d) (Nov 26)

**Per-fragment (a)** puts each pixel's point at the Gaussian center's view depth. A temporary height-error view showed its *blended* point a median 5 cm below the catcher plane on tile faces (p10 −7.9, p90 −2.0 cm), which pulls the shadow toward the camera. That is the same error as the catcher moved 5 cm (≈30% of the shadow wrong).

**The floor height is right.** A histogram of Gaussian centers in the open-floor patch (x −1.6…−0.4, z 2.4…3.8; 6,068 centers) has a sharp peak at y = −0.04 (62% between −5 and −3 cm; median −0.040), so `floorY = −0.03` is about 1 cm high and the truth stand-in holds. About 25% of the centers sit 6–25 cm **below** the floor: sub-surface Gaussians, which answers A.1.

**Why (b) doesn't help.** Reading back per-pixel depths showed the culprit. At some floor pixels the nearest Gaussian with α ≥ 0.3 crosses the ray 24–33 cm *past* the floor (e.g. 1.985 m vs 1.758 m to the plane). Its plane intersection (b) is just as deep (2.000 m). The surface there is drawn by a top layer of faint Gaussians, and the first opaque one is a deep sub-surface Gaussian. (b) fixes tilt, not that, so per-fragment (b) is no better than (a) (0.382 vs 0.344).

**Per-pixel (d)** keeps only the **front-most Gaussian with α ≥ τ** per pixel (MIN blend in the splat depth pass) and does one lookup at its point. The threshold τ decides whether that is the faint top layer or the deep opaque one:

| τ (estimate b) | open floor, vs truth | resting on floor, vs truth |
|---|---|---|
| 0.01 | 0.314 (mass 0.85) | 0.336 (0.75) |
| 0.02 | 0.151 (0.98) | 0.202 (0.95) |
| **0.05** | **0.143 (1.03)**, false shadow 9.4%, false lit 6.9% | **0.155 (1.16)**, 17.6% / 1.7% |
| 0.1 | 0.246 (1.02) | 0.275 (1.28) |
| 0.3 | 0.684 (0.70) | 0.651 (0.90) |
| 0.5 | 0.874 (0.18) | 0.835 (0.24) |

Too low and stray near-transparent Gaussians in front win; too high and the deep opaque layer wins. τ = 0.05 is the default. With (a) instead of (b) at τ = 0.05: 0.184 / 0.197, so for per-pixel the plane intersection does help. The opacity-weighted *mean* depth is bad (0.858 / 0.819) because it averages in the deep layer. Validation: the per-pixel plane check scores 0.023 (catcher 0.021).

Per-pixel is the first direct method that gives **solid, full-strength** shadows: per-Gaussian and per-fragment are gray and patchy (mass ≈ 0.9 but spread out), per-pixel is black where the catcher is black, with ragged edges and short spurs. On the table it puts a solid shadow on the vase and tabletop, but **it still leaks** onto the chair under the table (mass 14.0 vs the catcher's 6.3), as expected without the first-surface map. Caveat: τ was tuned on the same open-floor frames it is scored on; resting-on-floor agrees on the same τ, but a third floor view would make that stronger.

### Proxy truth: scoring the table, and a held-out floor view (Nov 26)

**Truth frame** (mode `truth`, `screenShadow.glsl.frag` with `uTruth = 1`, `proxyScene.glsl`): per pixel, the camera ray is intersected with hand-measured proxies, the floor plane at `floorY` and a tabletop rectangle, and the shadow is looked up at the nearest hit (4096² map). If the tabletop lies between that point and the light, the point gets **no** virtual shadow: it is already in the table's baked shadow. So the table is an occluder, and this truth scores the leak. The tabletop was measured from the splat centers: the top layer has median y 0.702, and its 0.5–99.5% extent is x −3.56…−1.77, z 1.55…2.44 (the old picked points, x −3.1…−2.1 / z 1.6…2.0, were a small part of it).

**Mask frame** (mode `truthMask`, `uTruth = 2`): the proxy is only right where it is the visible surface. The splat depth pass in `uDepthMode = 2` accumulates the opacity of fragments more than 5 cm (`PROXY_MARGIN`) in front of the proxy (premultiplied alpha composes it order-independently), and a pixel is scored only if that opacity is < 0.5. That removes vases, chairs and plants. The mask deliberately does **not** use per-pixel's front-most depth, which would hide per-pixel's own mistakes from its score. Scored share of the frame: 65.5% open floor, 57.1% other side, 66.0% resting, 44.0% table.

**Held-out floor view** (`openFloorB`, same floor and casters, camera from the opposite side): τ = 0.05 is again the best (0.039; 0.02 → 0.044, 0.1 → 0.062), so the floor threshold wasn't tuned to one frame. Every method does better from this steeper view; per-pixel (0.039) is close to the catcher (0.023), per-Gaussian 0.159, per-fragment (a) 0.156.

**Table, vs truth** (the first numbers there):

| | MAE | mass | false shadow | false lit |
|---|---|---|---|---|
| catchers (engine / ours) | 0.899 / 0.938 | 0.13 / 0.02 | | 100% (wrong place) |
| per-Gaussian k1 / k9 GH | 0.184 / 0.150 | 0.94 / 0.95 | 6.1% / 0.7% | 49% / 67% |
| per-fragment (a) / (b) | 0.243 / **0.103** | 0.91 / 1.01 | 17.4% / 2.7% | 34.8% / 6.3% |
| per-pixel front τ = 0.05 / 0.1 / 0.3 | 0.411 / 0.177 / **0.110** | 1.32 / 0.95 / 0.96 | 48.3% / 7.9% / 4.1% | 16.7% / 12.5% / 7.9% |

An error map (red = false shadow, blue = false lit) shows where per-pixel τ = 0.05 goes wrong: the tabletop shadow is nearly right, and most of the red is **the leak** onto the visible floor under the table. Split by image region (rows < 480 = tabletop, ≥ 480 = under the table; truth has no shadow there):

| | tabletop MAE | darkness under the table (px-equivalent) |
|---|---|---|
| per-pixel τ = 0.05 | 0.211 | 2725 |
| per-pixel τ = 0.1 | 0.147 | 279 |
| per-pixel τ = 0.3 | 0.109 | 9 |
| per-fragment (b) | 0.136 | 515 |
| per-Gaussian k1 | 0.270 | 1027 |
| our catcher | 0.954 | 156 |

Two separate findings:
1. **The leak dominates the table error**, and per-pixel leaks the most because its shadow is solid instead of gray. At τ = 0.3 the leak happens to vanish (the front-most α ≥ 0.3 Gaussian at those pixels is something the ball's column misses); that is an accident of the scene, not a fix. The light-side first-surface map is still needed.
2. **The best τ depends on the surface.** Even on the tabletop alone, τ = 0.3 beats 0.05. The tile floor is drawn by a faint top layer over opaque sub-surface Gaussians, so it needs a low τ; the wooden tabletop is opaque from its first Gaussian, and a low τ lets faint stray Gaussians above it win. A single global opacity threshold doesn't define "the surface" for every material. That is a limitation to report, and the light-side pass will face the same choice.

### Leak fix: first-surface map from the light (Nov 26)

**Only surfaces behind the caster count.** The first version took the front-most splat surface along the whole light ray. A readback showed that on open floor it found a surface **17 m** toward the light (roof or background Gaussians), which would have erased every floor shadow. Anything nearer the light than the caster would also hide the caster itself, and the baked lighting says the light reaches the scene, so the pass now discards fragments at or in front of the caster's depth in that texel. Readback along the ball's column in the table preset: the tabletop point is 7.5 cm in front of the first surface (stays shadowed), and the floor point on the same light ray is 0.815 m behind it (no longer shadowed).

Results vs the proxy truth, **total error ‰** (MAE in brackets):

| | open floor | other side | resting | table | mean |
|---|---|---|---|---|---|
| our catcher | 0.76 | 0.52 | 0.47 | 15.16 | 4.23 |
| per-Gaussian k1 | 28.76 | 11.35 | 19.94 | 13.98 | 18.51 |
| … + fix (tol 0.4) | 28.74 | 10.79 | 19.80 | 12.37 | 17.93 |
| per-fragment (b) | 28.02 | 6.54 | 19.07 | 4.12 | 14.44 |
| … + fix (tol 0.2) | 27.03 | 6.72 | 17.46 | 3.92 | 13.78 |
| per-pixel τ 0.05 | 5.55 | 0.89 | 3.71 | 9.62 (0.412) | 4.94 |
| **… + fix (tol 0.2)** | **5.54** | **0.89** | **3.71** | **3.65** (0.210) | **3.45** |

- **The leak is gone:** darkness under the table drops from 2725 to 33 px-equivalent for per-pixel (−99%) and from 515 to 26 for per-fragment (b), while their tabletop error doesn't change (0.211 and 0.136). On the floors per-pixel is unchanged at every tolerance from 0.02 to 0.4 m.
- **Per-pixel + fix is the best method on average** (3.45 ‰ vs the catcher's 4.23 ‰) and the only one without a failing scene: the catcher is 2–7× better on the floors, where its plane is the true surface, but 4× worse on the table.
- **Tolerance:** per-pixel needs ≥ 0.2 m on the table. Below that, part of the tabletop shadow is dropped (false lit 22% at 0.02–0.1 vs 16.7% at 0.2), because the light-side and camera-side estimates of the same tabletop disagree by up to ~10 cm. The leak distance here (~0.8 m along the light) is far larger, so 0.2–0.4 m separates them easily. A thin shelf over a floor would be harder.
- **The blending methods** (per-Gaussian, per-fragment) gain less: they also shade sub-surface Gaussians, which a tight tolerance un-shadows, so their shadow loses mass (per-Gaussian k1 on open floor: mass 0.91 → 0.76 at tol 0.1). By MAE the fix even looked harmful for them; by total error it helps slightly or is neutral. That was the metric artifact that prompted err ‰.
- **Cost** (split timer, see "GPU timing"): the light pass first rendered the whole splat from the light, walls and roof included (per-Gaussian k1 + fix was ~+30 ms on every scene, an inflated whole-frame number). It now drops, in the vertex shader, every Gaussian the cull test proves can't reach a caster's texels behind the caster (alpha → 0, which the engine discards before rasterization); images are unchanged (84 frames, largest change in err 0.004 ‰). The fix then adds **~2.3 ms** to per-pixel on the apartment (+6.4 → +8.8 open floor, +10.1 → +12.3 table) and ~7 ms on the bike, where the ball covers everything and nothing is culled. The "unexplained +18 ms" noted earlier was the frame-queueing artifact described under GPU timing.
- **The remaining per-pixel table error is the τ issue from step 2:** τ = 0.3 + fix scores 2.89 ‰ on the table (τ = 0.3 without the fix: 1.82 ‰, it had no leak to remove) but 30 ‰ on open floor.

### Per-pixel cost: a lower-resolution depth pass (Nov 26)

The per-pixel depth pass renders the whole splat a second time, so its resolution is the obvious knob. Total error vs truth (‰), per-pixel + leak fix:

| depth pass | open floor | other side | resting | table | mean | GPU ms over none (open floor / table / bike) |
|---|---|---|---|---|---|---|
| full (1280×800) | 5.55 | 0.89 | 3.71 | 3.65 | 3.45 | +8.8 / +11.8 / +11.0 |
| half, nearest upsample | 5.30 | 0.85 | 3.40 | 3.71 | 3.31 | |
| **half, depth-aware upsample** | 5.19 | 0.81 | 3.32 | 3.69 | **3.26** | **+4.6 / +5.8 / +11.2** |
| quarter, nearest | 4.73 | 0.80 | 2.83 | 3.70 | 3.01 | |
| quarter, depth-aware | 4.48 | 0.76 | 2.65 | 3.67 | 2.89 | +3.8 / +4.4 / +12.7 |

- **Lower resolution is slightly *more* accurate.** The needle spurs of the full-resolution shadow come from tiny stray Gaussians that win the front-most test at single pixels; at lower resolution fewer of them reach the opacity threshold, so the shape gets closer to the truth.
- **But it looks blocky with a nearest upsample**: 4×4 steps along the shadow edge at quarter resolution, which the error barely penalizes. The depth-aware upsample removes the steps (the lookup is per full-res pixel; only the depth was held constant per block), leaving isolated block-sized specks and holes where one low-res texel's front-most Gaussian is a stray one.
- **Half resolution is the sweet spot**: half the cost on the apartment (−4 to −6 ms), slightly better error, smooth edges, few specks. On the bike it saves nothing: the leak-fix light pass dominates there (nothing culled). It is not the default yet (`depthScale` 1) so the earlier numbers stay comparable.

**CPU sort cost** (orbiting the camera, worker-reported sort times): every splat camera that moves re-sorts all 661k Gaussians on its own worker thread, ~4.7 ms per sort. With per-pixel the depth camera sorts too (84 sorts/s at 54 fps vs 60/s with only the main camera), so per-pixel costs a second CPU core's worth of sorting while the camera moves. That sort is redundant (the depth camera has the main camera's pose, so the order is identical), but the engine gives each camera its own sort. The light camera is static, so the leak fix never re-sorts unless the light moves. While orbiting: 60.5 fps per-Gaussian, 54 per-pixel, 47.5 per-pixel + fix.

**Memory** (engine texture total): 104 MB with one splat camera, 145 MB with per-pixel (its camera keeps its own copy of the splat work buffer, ~41 MB), 177 MB with per-pixel + fix (+32 MB).

### GPU timing (Nov 26, `docs/timing/timing.md`)

**What was wrong with the first timings.** Several numbers didn't add up (per-pixel + fix 18 ms more than per-pixel, although the same light pass added 3–4 ms elsewhere; per-fragment (b) +5.6 in one run and +20 in the next, with a bimodal spread). Per-camera timer queries (`window.__capture.cameraTimes`) found the cause: the extra milliseconds all landed on the frame's **first pass**, the light depth camera, which draws only the two casters (~0.15 ms of real work) but read up to 17.7 ms. That happened with one splat camera as well as three (per-Gaussian k9 without culling), and it vanished at 640×400, where the frames fit the budget. So: when a frame needs more than the 16.7 ms display interval, the GPU falls behind and the next frame's first pass is timed from submission, **including the wait for the previous frame**. Every number over ~15 ms in the earlier tables was inflated by up to one frame interval, and frames near the budget flipped between the two states (the bimodal runs). Ruled out on the way: CPU stalls (CPU render time 0.2–1 ms), per-frame splat work-buffer copies or re-sorts (none), and two splat cameras sharing a layer (the first-surface camera got its own layer, `SplatLight`, anyway). Also: per-camera times overlap (the GPU runs passes concurrently; per-pixel's main + depth cameras sum to 10.9 ms within a 6.9 ms frame), so they can't simply be added.

**Fix: the split timer.** Throttling the frame rate avoids the wait, but over a long run the GPU clocks down in the idle gaps (no-shadow frames read 25 ms instead of 8.5), so it was dropped. Instead each frame is timed as two back-to-back intervals: `first` (the first camera, which absorbs any wait) and `rest` (everything after it). Under budget, `rest` matches the whole-frame time (none 9.1 vs 8.4, per-pixel + fix at 640×400 8.5 vs 8.8) and `first` stays at ~0.15 ms; over budget, `first` takes the whole wait (up to 27 ms) and `rest` stays tight (p10–p90 within ~1–3 ms). As a check, the wait appears exactly when `rest` passes ~15 ms. `timing.md` lists `first` next to each method.

**Results** (1280×800, M2 Pro, 2048² map, PCF 3×3, culling on unless noted; `rest` median over `none`, 3 interleaved rounds × 60 frames):

| | open floor | table | bike |
|---|---|---|---|
| none (absolute) | 8.5 | 12.9 | 7.1 |
| engine catcher / our catcher | −0.3 / −0.2 | +0.5 / +0.9 | −0.1 / +0.1 |
| per-Gaussian k1 | +0.3 | +1.1 | +2.9 |
| per-Gaussian k9 GH, no cull → cull | +18.8 → +9.0 | +12.4 → +6.6 | +37.4 → +37.1 |
| per-fragment (a), no cull → cull | +27.1 → **+6.3** | +32.2 → **+8.6** | +9.7 → +9.0 |
| per-fragment (a), PCF 1 tap | +5.4 | +5.8 | +6.7 |
| per-fragment (b) | +6.7 | +9.1 | +10.6 |
| per-pixel (d) | +6.4 | +10.1 | +5.4 |
| **per-pixel + leak fix** | **+8.8** | **+12.3** | +12.2 |
| per-Gaussian k1 + leak fix | +3.4 | +2.5 | +14.0 |

- **Culling** makes per-fragment 3.7–4.3× cheaper on the apartment (identical image). On the bike nearly everything is under the ball, so nothing is skipped.
- **PCF** 9 taps vs 1 costs 0.9–2.9 ms for per-fragment; the cost is mostly running the per-fragment shader over the overdraw.
- **Per-pixel** costs about one extra splat render (+5–10 ms) and is the cheapest direct method on the bike. **The leak fix** adds ~2.3 ms on the apartment (the light pass only draws Gaussians near a shadow) but ~7–11 ms on the bike, where it can't cull anything.
- The catchers and per-Gaussian k1 are within ~1 ms of `none` (treat < 1 ms as noise).
- Corrections to earlier numbers in these notes: per-pixel on the table is +10 ms, not +28–31; per-fragment (b) on the table +9, not +23–28; per-fragment (a) without culling +27 / +32, not +43.5 / +54.8.
- The first full run crashed Chrome's GPU process in round 3 ("Target closed") after minutes of the no-cull variants. Toggling per-pixel 14× in a row showed no leak (texture memory flat at 104 MB), so the script uses a fresh browser per preset and retries a preset up to twice.

Bicycle note: `bicycle.sog` is the segmented bike with no ground, so the bike is the only receiver. Per-Gaussian and the catcher can't be compared there; it only shows that per-Gaussian works on small Gaussians.

## Next steps, in order

1. ~~**Per-fragment.**~~ Done: (a), (b), plus per-pixel (d), which is the best direct method so far. (c), peak density t\* = (μ−o)ᵀΣ⁻¹d / (dᵀΣ⁻¹d), is not built; after (b) failed for the same reason (deep opaque Gaussians), it is unlikely to help per-fragment, but it could replace (b) inside per-pixel.
2. ~~**Splat first-surface map from the light**~~ Done (see "Leak fix"). Was: (fix for issue A). Per-pixel's table shadow is solid on the tabletop but still leaks onto the floor and chair under it; the proxy truth now scores that (see "Proxy truth"). The light-side version of the splat depth pass already exists: point a second depth camera along the light (orthographic, same frustum as `LightDepth`) with the same MIN-blend front-most pass and τ, and shadow only when `occ < ref <= firstSurface + tol`. The per-camera material and blend override carry over directly.
3. ~~**Per-pixel cost.**~~ Done (see "Per-pixel cost"): half-resolution depth pass with a depth-aware upsample halves the cost on the apartment; the second sort is ~4.7 ms of worker CPU per camera move.
4. ~~**Center-height histogram.**~~ Done for open floor (see "Where the receiver point goes wrong"): floor at −0.04, 25% sub-surface. Still worth repeating under the contact shadow.
5. ~~**GPU timing check.**~~ Done: `scripts/timing.mjs`. Remember the 4× per-corner cost (issue D) when reading the per-Gaussian numbers.
6. **Physics + a real collider.** Add a collider mesh for the scene (Marble scene, or one built from COLMAP) and use the same mesh as the catcher geometry.
7. **Better ground truth.** With a collider mesh, render the mesh's shadow per pixel (with the splat depth from the camera) as a reference that also covers the table and the chair leg, not just the flat floor.

## Asset credits

- `apartment.sog`: "SA3D_R&D_XP47" by Stephane Agullo (https://sa3d.fr), CC-BY-4.0. Credit is required in the paper and the talk.
- `bicycle.sog`: Mip-NeRF 360 "bicycle", from the PlayCanvas engine example assets.
