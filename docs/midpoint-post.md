# Midpoint: can Gaussian splats receive shadows directly?

*15-674 final project, yangh3* · **[Live demo](https://katherinehu-2025.github.io/splat-shadows/)** (desktop Chrome, WebGL2) · [Code](https://github.com/KatherineHu-2025/splat-shadows)

Gaussian splats look photoreal, but they don't react to a game engine's lighting. Drop a virtual ball into a splat scene and its shadow doesn't land on the splat floor. Engines work around this with a **shadow catcher**: an invisible mesh under the splat that shows only shadows. I'm finding out whether splats can receive shadows directly, and whether that looks better than the workaround at a reasonable cost.

Based on my discoveries, yes, partly. Letting each Gaussian look itself up in a shadow map puts the shadow **in the right place**, including on tabletops and behind chair legs, where the standard workaround gets it badly wrong. But the shadow comes out **faint and patchy**, because one shadow value per Gaussian is too coarse when the Gaussians are large. It also **leaks through the scene**, which I didn't predict. The rest of the project is about fixing those two problems and measuring what it costs.

I'm comparing three methods in PlayCanvas:

- **Shadow catcher (baseline):** a hidden plane at floor height that darkens the image wherever the plane is in shadow.
- **Per-Gaussian (built):** every Gaussian looks up its 3D center in the shadow map and darkens its own color. This is the same idea as VR-GS and Deep Gaussian Shadow Maps (see Research).
- **Per-fragment (next):** every *pixel* of every Gaussian estimates its own 3D point and looks that up.

---

## 1. Research

### Where the idea comes from

Engines today don't let splats receive shadows. PlayCanvas's docs say splats "cannot directly receive shadows" and recommend a shadow catcher instead: an invisible mesh that approximates the splat. A catcher is only as good as its mesh. A splat scene already has 3D geometry, so I wanted to know **whether we still need the mesh at all**.

### Literature review

I focused on six papers.

The shadow catcher goes back to Debevec (SIGGRAPH 1998). He renders a rough model of the real scene with and without the new object, and uses the difference to darken the photo. That's what a shadow catcher does. LightHarmony3D (Huang et al., 2026) does the same for 3DGS, with a mesh extracted from the splats. It runs offline, and the authors say the shadow "depends on the accuracy of the reconstructed mesh."

Per-Gaussian shadows aren't new. VR-GS (Jiang et al., SIGGRAPH 2024) tests each Gaussian against a depth map from the light, but it gives few details and doesn't measure shadow quality. Deep Gaussian Shadow Maps (Mir et al., 2026) is the closest work to mine. Inserted objects cast shadows onto the scene's Gaussians, and each Gaussian samples a small area around its center. They also found that checking only the center is much worse (error 0.203 vs. 0.058), which matches what I measured. As far as I can tell, only the inserted objects block light there, so it would have the same leak I found.

ComGS (Gao et al., 2025) puts objects into splat scenes and computes the new object's shadow at each visible point from probes it precomputes, at about 28 fps. It scores the whole image, not the shadow by itself.

StopThePop (Radl et al., SIGGRAPH 2024) isn't about shadows. But it finds the point on each view ray where a Gaussian contributes most, and that's exactly the 3D point I need to look up per pixel. It costs about 4% extra in their renderer. 

### Where my project fits

Per-Gaussian shadows already exist, and my results agree with Deep Gaussian Shadow Maps. What I couldn't find is a measured, side-by-side comparison against the shadow catcher engines ship, or a per-fragment version. So this is an evaluation study.

---

## 2. Plan of action

### What changed since the proposal

The biggest change is the shadow map. In my proposal, I planned to read the engine's own shadow map in the splat shader. That turned out to mean fighting the engine. Splat materials are unlit, so the engine never passes them the shadow map, and it refits the map to the camera every frame. Instead, I render my own light-space depth map from a fixed camera that sees only the virtual objects. This was my biggest risk in week 1, and it works now. It also gives me direct control over resolution, bias and filtering, which are the settings I measure.

I also added a second shadow catcher. The first one is PlayCanvas's, as shipped. The second is my own copy, which reads my depth map through the same lookup as per-Gaussian. With it, the only difference between the catcher and per-Gaussian is the surface that receives the shadow, so the comparison is fair.

Physics slipped. I planned bouncing objects for week 1, but the shadow side was riskier and more interesting, so I spent my time there. Static and animated objects are enough to test the shadows, so physics has moved later in the plan.

Per-fragment got more specific. My proposal used one 3D point per pixel: the point on the view ray at the depth of the Gaussian's center. That point is wrong on surfaces seen at an angle, so I'll test two more. One is where the ray crosses the plane of a flat Gaussian. The other is where the Gaussian contributes most along the ray, from StopThePop.

One thing was not planned. While testing, I  found that shadows leak through the scene (see Mini Results), so fixing that is now part of the plan.


### What I'm tackling, in order

First, I'll build per-fragment shadows and test the three position estimates. Next, I'll fix the leak by rendering the splats from the light into an opacity map. Then I'll measure the GPU time of every method, since cost is half of my question. After that comes a real collider mesh, followed by physics. The last step is the final demo, talk and paper. Future Work has the details for each step.

---

## 3. Mini results

There's a working demo now! [Open it](https://katherinehu-2025.github.io/splat-shadows/), pick a scenario, and switch between methods. Every figure below has a link that opens the demo with the same settings.

### What's running

- A custom splat shader that reads a shadow map. 
- Both catchers are built. 
- Per-Gaussian, with 1, 5 or 9 samples per Gaussian. The 5- and 9-sample versions can weight the samples equally on a ring, or by the Gaussian's density (Gauss–Hermite points).
- Five test scenarios: open floor, resting on floor, behind a chair leg, ball over a table, and ball over a bike. Each one is a preset in the demo (the bike is its own scene: [`?scene=bicycle`](https://katherinehu-2025.github.io/splat-shadows/?scene=bicycle)).
- A way to measure error. A "visibility view" turns every pixel into its shadow factor (white = lit, black = fully shadowed). One script captures every setting in headless Chrome, and another scores the frames. So far that's **197 frames**, each with an error number.

### Baseline vs. per-Gaussian

In the chair-leg scene, the catcher paints a solid ellipse **over** the chair leg. Splats don't write depth, so the plane has no way to know the leg is in front of it. Per-Gaussian keeps the leg lit: in the visibility view, the leg cuts a white stripe through the shadow. ([catcher](https://katherinehu-2025.github.io/splat-shadows/?preset=occluded&mode=ourCatcher) · [per-Gaussian](https://katherinehu-2025.github.io/splat-shadows/?preset=occluded&mode=perGaussian&vis=1))

| Catcher | Per-Gaussian |
|---|---|
| ![Catcher: the shadow ellipse is drawn on top of the chair leg](figures/midpoint/leg-catcher.png) | ![Per-Gaussian: a fainter shadow, with the chair leg still lit in front of it](figures/midpoint/leg-pergaussian.png) |
| ![Catcher, visibility view: one solid black ellipse](figures/midpoint/leg-catcher-vis.png) | ![Per-Gaussian, visibility view: a gray, patchy shadow with a white stripe where the leg is](figures/midpoint/leg-pergaussian-vis.png) |

In the table scene, the catcher's plane is on the floor, 0.74 m below the tabletop. So the shadow lands at floor level, and from this camera it's drawn **over the chair cushion** in the front, completely in the wrong place. Per-Gaussian puts the shadow on the vases and the tabletop, where it belongs. It's subtle at this intensity, so compare it with the frame without shadows. ([try it](https://katherinehu-2025.github.io/splat-shadows/?preset=table&mode=perGaussian))

| No shadows | Catcher | Per-Gaussian |
|---|---|---|
| ![Ball over the table, no virtual shadow](figures/midpoint/table-none.png) | ![Catcher: a dark ellipse on the chair cushion in the foreground](figures/midpoint/table-catcher.png) | ![Per-Gaussian: darkening on the vases and tabletop behind the ball](figures/midpoint/table-pergaussian.png) |

Open floor is the catcher's best case, because its plane really is the floor. The catcher's shadows are clean and solid. Per-Gaussian's are in the right place but patchy, and you can see the outlines of individual floor tiles in them. ([try it](https://katherinehu-2025.github.io/splat-shadows/?preset=openFloor&mode=perGaussian&vis=1))

| Catcher (visibility) | Per-Gaussian (visibility) |
|---|---|
| ![Catcher: solid black shadows of the box and ball](approx/openFloor/methods__ourCatcher__vis.png) | ![Per-Gaussian: the same shadows, gray and broken up along the tile edges](approx/openFloor/methods__perGaussian-k1__vis.png) |

So far: **per-Gaussian is right about where the shadow goes, and the catcher is right about how dark it is**, but only where its plane is the true surface.

### Measured: more samples don't fix per-Gaussian

Here's how I score it. On open floor the catcher's plane *is* the floor, so I use my catcher at a 4096² shadow map as a stand-in for ground truth. *Error* is the mean absolute difference in the shadow factor (0 to 1) over the pixels where either frame is shadowed. *Missed* is the share of truly shadowed pixels that come out lit. *Spill* is the share of lit pixels that come out shadowed, as a percentage of the true shadow's size.

| Open floor, vs. stand-in truth | Error | Missed | Spill |
|---|---|---|---|
| Catcher (ours), 2048² map | 0.021 | 0.7% | 0.6% |
| Per-Gaussian, 1 sample | 0.263 | 46% | 14% |
| Per-Gaussian, 9 samples, Gauss–Hermite | 0.245 | 55% | 7.5% |
| Per-Gaussian, 9 samples, ring at 2σ (best) | 0.212 | 69% | 3.9% |

The problem is the size of the Gaussians, not the number of samples. A floor tile is a few large Gaussians. If a Gaussian's center is outside the shadow, the whole thing stays lit, and that leaves holes. Long, thin Gaussians do the opposite: their center is in shadow, so the whole needle goes dark and sticks out past the real shadow edge. More samples only trade spill for missed pixels, and **on open floor no setting gets below about 0.21**. The total darkness is about right (92% of the truth with 1 sample), but it's spread thin over the wrong pixels. One value per Gaussian can't be dark on one side and lit on the other. That's what per-fragment is for.

### Issue: the shadow leaks through the scene

This is a bug I didn't predict. Only the virtual objects are in my depth map. So a Gaussian under the table still counts as "behind the ball", because nothing tells it the tabletop is in the way, and the ball's shadow goes through the table onto the chair below. In an early screenshot (from a different camera) the shadow split into three pieces. The piece in the lower left sat exactly where the catcher's floor shadow was.

| Catcher | Per-Gaussian: the lower-left piece leaked through the table |
|---|---|
| ![Catcher, visibility view: one ellipse at floor level](scenarios/table-vis-ourcatcher.png) | ![Per-Gaussian, visibility view: three disconnected pieces of shadow](scenarios/table-vis-pergaussian.png) |

As a quick test I added a "max shadow distance": only Gaussians within that distance behind the object get shadowed. At 0.5 m the faint streaks on the chair below the table go away and the tabletop shadow stays. But the right distance depends on the scene: the same 0.5 m removes the real shadow of a ball floating 0.35 m above the floor. So it's a diagnostic, not a fix. Deep Gaussian Shadow Maps seems to have the same blind spot, since only the inserted objects block light there. ([try it](https://katherinehu-2025.github.io/splat-shadows/?preset=table&mode=perGaussian&vis=1&maxd=0.5))

| Per-Gaussian, no limit | Per-Gaussian, max distance 0.5 m |
|---|---|
| ![Per-Gaussian with no limit: faint streaks on the chair at the lower right](approx/table/methods__perGaussian-k1__vis.png) | ![Per-Gaussian with a 0.5 m limit: the streaks are gone and the tabletop shadow remains](approx/table/methods__perGaussian-k1-md0.5__vis.png) |

### Other things I measured

- The catcher is very sensitive to where its mesh is. Moving the plane 5 cm up or down puts about 30% of the shadow in the wrong place, and moving it 10 cm puts about 60% there. That's the "mesh a bit off" case from my proposal, now with a number on it.
- Shadow map resolution matters for the catcher: its error is 0.185 at 256² and 0.021 at 2048². Per-Gaussian is about 4× less sensitive, because its own error is much bigger.
- Depth bias does nothing while the objects float. There's no shadow acne to fix, because splats aren't in the depth map. Bias only matters when an object touches the floor, and even then 8 cm of bias misses less than 0.5% of the shadow. With its own default bias, the engine's catcher does visibly detach its shadow from a resting ball.


### How my guesses held up

In my proposal I guessed that "the shadow catcher is cheapest but leaks wherever the mesh is off, per-Gaussian follows the splat better but has blocky edges." The catcher part was right. Per-Gaussian is less "blocky" than **faint and patchy**, and it has a leak I didn't see coming.

---

## 4. Future work

1. Per-fragment shadows are clearly the main missing piece, because no per-Gaussian setting fixes the patchiness. I'll pass each Gaussian's center and shape from the vertex shader to the fragment shader and try three 3D points per pixel: (a) the view ray at the center's depth, (b) where the ray crosses the plane through the Gaussian's two longest axes, which suits flat floor Gaussians, and (c) the peak-density point on the ray (StopThePop). It plugs into the same capture and scoring scripts, so the comparison comes for free.
2. Next, I'll fix the leak. I'll render the splats from the light into an opacity map, and only shadow Gaussians at the first surface the light hits. Per-fragment will have the same leak, so this comes before comparing the two on the table scene.
3. Then I need GPU timing. "At a reasonable cost" is half of my question, and I don't have that half yet. The on-screen frame time is capped by vsync, so it can't separate the methods, and I need GPU timer queries. One thing I found already: the per-Gaussian lookup runs once per *corner* of each Gaussian's quad, so it does 4× more work than it needs to.
4. After that, I'll build a real collider mesh, then add physics. A mesh of the scene would give me a better catcher and a real ground-truth shadow for the table and chair scenes, not just the flat floor. Physics and bouncing objects come after.
5. Last, I'll make the final demo, talk and paper.

I expect to finish the core of the project, which is items 1–3. The harness is done, so each new method only needs a shader change before it gets the same figures and numbers.

My question is the same as in my proposal. What changed is how I describe the contribution. The literature review showed that per-Gaussian lookups already exist (VR-GS, Deep Gaussian Shadow Maps), so my project is a measured comparison of the three methods inside a stock engine, not a new shadow algorithm.

My biggest risk now is the per-fragment position estimate, same as in my proposal. If none of the three estimates works well, I'll keep the simplest one and measure its artifacts, not drop the method.

---

## Credits

Apartment scene: "SA3D_R&D_XP47" by Stephane Agullo ([sa3d.fr](https://sa3d.fr)), CC-BY-4.0. Bicycle scene: Mip-NeRF 360 "bicycle", from the PlayCanvas engine example assets. Engine: [PlayCanvas](https://playcanvas.com) 2.23.
