# Midpoint: can Gaussian splats receive shadows directly?

*15-674 final project, yangh3*

## Recap

Gaussian splats look photoreal, but they don't react to a game engine's lighting. Drop a virtual ball into a splat scene and its shadow doesn't land on the splat floor. Engines work around this with a **shadow catcher**: an invisible mesh under the splat that shows only shadows. I want to find out whether splats can receive shadows directly, and whether that looks better than the workaround at a reasonable cost.

I'm comparing three methods in PlayCanvas:

- **Shadow catcher (baseline):** a hidden plane at the floor height that darkens the image wherever it's in shadow.
- **Per-Gaussian (mine):** every Gaussian looks itself up in the shadow map at its 3D center and darkens its own color.
- **Per-fragment (mine, next):** every *pixel* of every Gaussian estimates a 3D point and looks that up.

## What's done

- **A custom splat shader that reads a shadow map.** This was the biggest risk in my proposal, and it works. It turned out I couldn't use the engine's own shadow map: splat materials are unlit, so the engine never binds shadow uniforms for them, and its shadow camera is refitted to the view every frame. So I render my own light-space depth map that contains **only** the virtual objects.
- **Two catchers.** One is PlayCanvas's as-shipped `ShadowCatcher`. The other is my own copy that reads **my** depth map through the **same** lookup function as per-Gaussian. With the second one, the only difference from per-Gaussian is the receiving surface, which makes the comparison fair. The two catchers look almost identical, which also checks that my depth map is right.
- **Per-Gaussian**, with 1, 5 or 9 samples per Gaussian. The 5- and 9-sample versions can be weighted in two ways: equally on a ring, or by the Gaussian's density (Gauss–Hermite points).
- **Test scenarios:** open floor, resting on floor, behind a chair leg, ball over a table, and ball over a bike.
- **A "visibility view"** that turns every pixel into its shadow factor, plus a script that captures every setting automatically and another that scores the frames. That gave me 157 frames and an error number for each one.

## Baseline vs. per-Gaussian

**Behind a chair leg.** The catcher paints a solid ellipse **over** the chair leg, because splats don't write depth and the plane has no idea the leg is in front of it. Per-Gaussian leaves the leg lit and the shadow goes behind it, but the shadow is faint.

| Catcher | Per-Gaussian |
|---|---|
| ![](approx/occluded/methods__ourCatcher__color.png) | ![](approx/occluded/methods__perGaussian-k1__color.png) |

**Ball over a table.** The catcher's plane is on the floor, 0.74 m below the tabletop. So the shadow lands on the floor, and from this camera it's drawn **over the chair cushion** in the front. That's in the wrong place completely. Per-Gaussian puts the shadow on the vases and the tabletop, where it belongs.

| Catcher | Per-Gaussian |
|---|---|
| ![](approx/table/methods__ourCatcher__color.png) | ![](approx/table/methods__perGaussian-k1__color.png) |

**Open floor.** This is the catcher's best case, because its plane really is the floor. The visibility view shows the difference clearly: the catcher gives clean, solid shadows, and per-Gaussian gives the right place but a patchy shadow.

| Catcher (visibility) | Per-Gaussian (visibility) |
|---|---|
| ![](approx/openFloor/res__ourCatcher-res4096__vis.png) | ![](approx/openFloor/methods__perGaussian-k1__vis.png) |

So far: **per-Gaussian is right about where the shadow goes, and the catcher is right about how dark it is**, but only where its plane is the true surface.

## What I learned

**Per-Gaussian's problem is the size of the Gaussians, not the number of samples.** A floor tile is a few large Gaussians. If a Gaussian's center is outside the shadow, the whole thing stays lit, and that leaves holes. Long, thin Gaussians do the opposite: their center is in shadow, so the whole needle goes dark and sticks out past the real shadow edge. Against the catcher on open floor, which I use as my stand-in for ground truth:

- 1 sample: error 0.26, and 46% of the pixels that should be shadowed come out lit.
- The best of 9 samples: error 0.21. That's better, but more samples only trade the needles for gray. **No setting gets below about 0.21.** One value per Gaussian can't be dark on one side and lit on the other. That's what per-fragment is for.

**Per-Gaussian has a bug I didn't predict: the shadow leaks through the scene.** Only the virtual objects are in my depth map. So a Gaussian under the table still counts as "behind the ball", because nothing tells it the tabletop is in the way. The ball's shadow goes through the table onto the chair below. In my own screenshot, the shadow split into three pieces, and the piece in the lower left sat exactly where the catcher's floor shadow was.

| Catcher | Per-Gaussian: the shadow splits, and the lower-left piece leaked through the table |
|---|---|
| ![](scenarios/table-vis-ourcatcher.png) | ![](scenarios/table-vis-pergaussian.png) |

As a quick test I added a "max shadow distance": only shadow Gaussians within that distance behind the object. At 0.5 m the leak onto the chair goes away and the tabletop shadow stays. But the right distance depends on the scene: the same 0.5 m removes the real shadow of a ball floating 0.35 m above the floor. So it's a diagnostic, not a fix.

| Per-Gaussian, no limit | Per-Gaussian, max distance 0.5 m |
|---|---|
| ![](approx/table/methods__perGaussian-k1__vis.png) | ![](approx/table/methods__perGaussian-k1-md0.5__vis.png) |

**The catcher is very sensitive to where its mesh is.** Shifting the plane by 5 cm puts about 30% of the shadow in the wrong place, and 10 cm about 60%. That's the "mesh a bit off" case from my proposal, now with a number on it.

**Some knobs matter less than I thought:**
- **Shadow map resolution** matters for the catcher (error 0.185 at 256², 0.021 at 2048²). For per-Gaussian it's about 4× less important, because its own error is much bigger.
- **Depth bias** does nothing while the objects float. There's no shadow acne to fix, since splats aren't in the depth map. Bias only shows up when an object touches the floor. Even then, 8 cm costs less than 0.5% of the shadow. The engine's catcher, with its own default bias, does visibly detach its shadow from a resting ball.

**How my guesses held up.** In my proposal I guessed "the shadow catcher is cheapest but leaks wherever the mesh is off, per-Gaussian follows the splat better but has blocky edges." The catcher part was right. For per-Gaussian, it's less "blocky" than **faint and patchy**, plus a leak I didn't see coming.

The full table of approximations, with numbers, is in the [README](../README.md#approximations-to-document-professors-feedback).

## Related work

The full write-up is in [literature-review.md](literature-review.md). The short version:

- **The catcher is old.** It's a real-time version of Debevec's differential rendering (1998): put a rough proxy of the real scene under the image and apply the virtual object's shadow through it. It's only as good as the proxy, which is what my shift test measures.
- **The leak is a known problem with a known fix.** Deep shadow maps (Lokovic & Veach 2000) and opacity shadow maps store how much light gets through at each depth, made for hair and smoke, where there's no single surface. Splats seen from the light are exactly that. GS³ (Bi et al. 2024) splats the Gaussians toward the light to get shadows, and a 2026 preprint, Deep Gaussian Shadow Maps, applies the deep-shadow-map idea to Gaussians directly. That's the direction I'll take to fix the leak.
- **Per-fragment has good starting points.** StopThePop (Radl et al. 2024) finds the point on each view ray where a Gaussian contributes most. 2DGS (Huang et al. 2024) intersects the ray with a flat Gaussian disk. These are two of my three position estimates.
- **The closest work is recent.** ComGS (2025) puts objects into splat scenes and casts their shadows using occlusion probes it precomputes. My project doesn't add a new algorithm. It's a **controlled comparison** inside a stock engine: all three methods read the same shadow map through the same lookup, with a measured cost for each approximation. I couldn't find that anywhere.

## What's left

The deadline moved, so here's the plan in order, not by date:

1. **Per-fragment.** This is clearly the main missing piece. I'll pass each Gaussian's center and shape from the vertex shader to the fragment shader and try three 3D points per pixel: (a) the view ray at the center's depth, (b) the ray–disk hit (2DGS), and (c) the peak-density point on the ray (StopThePop). It plugs into the same capture and metrics scripts, so the comparison comes for free.
2. **Fix the leak.** Render the splats from the light into an opacity map and only shadow Gaussians at the first surface. Per-fragment will have the same leak, so this comes before comparing the two on the table scene.
3. **GPU timing.** The on-screen frame time is capped by vsync and doesn't separate the methods. I need timer queries. One thing I found already: the per-Gaussian lookup runs once per *corner* of each Gaussian's quad, so 4× more work than it needs.
4. **Physics and a real collider.** This slipped from week 1. The shadow side turned out to be the more interesting problem, so I spent the time there. A collider mesh would give me bouncing objects, a better catcher, and a real ground-truth shadow for the table and chair scenes, not just the flat floor.
5. **Demo, talk, paper.**

**Biggest risk now:** the per-fragment position estimate, same as in my proposal. If none of the three estimates works well, I'll keep the simplest one and measure its artifacts, not drop the method.
