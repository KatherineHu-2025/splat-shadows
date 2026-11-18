# Splat Shadows

Can Gaussian splats receive shadows directly?

**[Try the live demo](https://katherinehu-2025.github.io/splat-shadows/)** (desktop Chrome, WebGL2)

This is my final project for 15-674 at CMU. It's still in progress.

## The problem

Gaussian splats can capture a real room so it looks photoreal, but they don't react to a game engine's lighting. If you drop a virtual ball into a splat scene, its shadow doesn't show up on the splat floor. Engines work around this with a shadow catcher: an invisible mesh under the splats that only shows shadows. That works when the mesh matches the scene, and breaks when it doesn't.

I'm testing whether the splats themselves can receive the shadow, and how that compares to the catcher.

## What I'm comparing

All three methods run in [PlayCanvas](https://playcanvas.com) and read the same shadow map, so the only thing that changes is where the shadow lands.

- **Shadow catcher:** a hidden plane at floor height that darkens the image where it's in shadow. This is what engines ship today.
- **Per-Gaussian:** each Gaussian checks its own center against the shadow map and darkens its own color.
- **Per-fragment (in progress):** each pixel of each Gaussian finds its own 3D point and checks that.

## What I've found so far

| Catcher | Per-Gaussian |
|---|---|
| ![The catcher draws the shadow on top of the chair leg](docs/figures/midpoint/leg-catcher.png) | ![Per-Gaussian keeps the chair leg lit in front of the shadow](docs/figures/midpoint/leg-pergaussian.png) |
| ![Catcher, shadow only: one solid ellipse](docs/figures/midpoint/leg-catcher-vis.png) | ![Per-Gaussian, shadow only: patchy, with a lit stripe where the leg is](docs/figures/midpoint/leg-pergaussian-vis.png) |

*A ball's shadow behind a chair leg. The bottom row shows only the shadow (white = lit, black = shadow).*

- Per-Gaussian puts the shadow **in the right place**. It goes behind the chair leg and lands on the tabletop. The catcher paints it over the leg and drops it to the floor under the table.
- The catcher gets **how dark** the shadow is right, but only where its plane really is the surface.
- Per-Gaussian's shadow is **faint and patchy**, because big Gaussians get one shadow value each. More samples per Gaussian didn't fix it, which is why I'm building per-fragment next.
- Per-Gaussian also lets the shadow **leak through** the scene, for example through a table onto the chair below. Fixing that is on my list.

The full write-up, with numbers, is in my [midpoint post](docs/midpoint-post.md).

## Try it

In the [demo](https://katherinehu-2025.github.io/splat-shadows/), pick a scenario on the left, then switch between methods. Left-drag orbits, right-drag pans, and the wheel zooms. Tick **Visibility view** to see only the shadow.

To run it locally:

```bash
npm install
npm run fetch-assets   # downloads the test splats (~23 MB)
npm run dev            # http://localhost:5173
```

## More

- [Midpoint post](docs/midpoint-post.md): research, plan, results so far, and what's left

## Credits

- Apartment scene: "SA3D_R&D_XP47" by Stephane Agullo ([sa3d.fr](https://sa3d.fr)), CC-BY-4.0
- Bicycle scene: Mip-NeRF 360 "bicycle", from the PlayCanvas engine example assets
- Engine: [PlayCanvas](https://playcanvas.com) 2.23
