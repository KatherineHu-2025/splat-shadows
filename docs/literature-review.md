# Related work: shadows on Gaussian splat scenes

**The question this project asks:** a virtual, dynamic object is placed in a captured 3D Gaussian Splatting (3DGS) scene. Can the splats *receive* its shadow directly, in real time inside an engine? Or do we still need a proxy "shadow catcher" mesh?

Five lines of work bear on this:
1. how splats are rendered,
2. how mixed reality has traditionally put shadows on captured scenes,
3. shadow maps and the approximations they bring,
4. shadows and visibility *inside* Gaussian representations,
5. recent work on putting objects into splat scenes.

---

## 1. The representation: Gaussian splatting

**Kerbl et al., "3D Gaussian Splatting for Real-Time Radiance Field Rendering," SIGGRAPH 2023 (ACM TOG 42(4)).** A scene is a set of anisotropic 3D Gaussians, each with an opacity and view-dependent color (spherical harmonics). Each Gaussian is projected to a 2D ellipse, sorted by depth, and alpha-blended. The details that matter for shadows:
- each Gaussian is cut off at about 3σ;
- the whole Gaussian is sorted by **one depth value**;
- splats **write no depth**;
- lighting is **baked into the colors**.

The last point means any virtual shadow has to *darken* what is already there, without being able to relight it.

**Zwicker et al., "EWA Volume Splatting," IEEE Visualization 2001** (and "Surface Splatting," SIGGRAPH 2001). The original math for projecting a 3D Gaussian to a screen-space ellipse. 3DGS reuses this projection.

**Radl et al., "StopThePop: Sorted Gaussian Splatting for View-Consistent Real-time Rendering," SIGGRAPH 2024 (ACM TOG 43(4)).** Shows that one depth per Gaussian causes popping, and fixes it by sorting per pixel. To sort per pixel, it evaluates each Gaussian at its point of **maximum contribution along the view ray**. That point is a good estimate of "where on the ray this Gaussian is", which is exactly what a per-fragment shadow lookup needs (our estimate (c)).

**Huang et al., "2D Gaussian Splatting for Geometrically Accurate Radiance Fields," SIGGRAPH 2024.** Replaces 3D blobs with flat 2D disks and computes an **exact ray–disk intersection** for each pixel. This is our estimate (b). It also shows that flat, surface-aligned Gaussians give much better geometry, which matters for anything that needs a surface point (shadows included).

*What this means for us:* splats have no single surface point and no depth buffer. Every shadow method has to guess where the receiving surface is. The catcher uses a mesh, per-Gaussian uses the Gaussian's center, and per-fragment uses a point on the view ray.

## 2. The classic mixed-reality answer: proxy geometry

**Debevec, "Rendering Synthetic Objects into Real Scenes," SIGGRAPH 1998.** Introduced *differential rendering*. Model the nearby real scene roughly, render it with and without the virtual object, and apply the difference to the photograph. Shadow catchers in today's engines (including PlayCanvas's `ShadowCatcher`, our baseline) are the real-time descendant of this idea: a proxy plane that receives the shadow and multiplies it over the image.

The method is only as good as its proxy. Our table and chair-leg scenarios show its two failure modes:
- the proxy sits on the wrong surface (the floor under a table);
- the proxy is drawn over real geometry that should hide it, because splats write no depth.

The shifted-catcher sweep quantifies the first: ±5 cm of proxy error already misplaces about 30% of the shadow.

## 3. Shadow maps and their knobs

**Williams, "Casting Curved Shadows on Curved Surfaces," SIGGRAPH 1978.** The shadow map: render depth from the light, then compare each receiver's light-space depth against it. All our methods use this test. Its known errors are aliasing, acne and peter-panning, plus the bias that trades acne against peter-panning.

**Reeves, Salesin & Cook, "Rendering Antialiased Shadows with Depth Maps," SIGGRAPH 1987.** Percentage-closer filtering (PCF): filter the *results* of the depth test, not the depths themselves. This is our 1 / 3×3 / 5×5 knob.

**Donnelly & Lauritzen, "Variance Shadow Maps," I3D 2006;** **Peters & Klein, "Moment Shadow Mapping," I3D 2015.** Shadow maps that can be filtered directly, with soft edges at fixed cost. We don't use them, but they're the standard alternative to PCF if edge quality becomes the bottleneck. Our resolution sweep suggests it isn't the bottleneck for per-Gaussian.

**Lokovic & Veach, "Deep Shadow Maps," SIGGRAPH 2000.** Each texel stores a *transmittance function* of depth instead of a single depth. They were designed for hair, smoke and fur: semi-transparent geometry where "the first surface" is not well defined. Splats seen from the light are that kind of geometry.

**Kim & Neumann, "Opacity Shadow Maps," EGWR 2001;** **Salvi et al., "Adaptive Volumetric Shadow Maps," EGSR 2010;** **Jansen & Bavoil, "Fourier Opacity Mapping," I3D 2010.** Real-time GPU versions of the same idea, each with a different way of compressing the transmittance curve.

*What this means for us:* our biggest per-Gaussian bug is that the shadow column passes through the scene. The ball's shadow goes through the tabletop onto the chair below. That is exactly the problem these maps solve. Only the casters are in our depth map, so nothing tells a splat that another splat is between it and the occluder. An opacity or deep shadow map of the *splats*, rendered from the light, is the principled fix. Our "max shadow distance" knob is a crude stand-in for it.

## 4. Shadows and visibility inside Gaussian representations

Several papers compute shadows within Gaussian scenes, mostly for relighting a capture, not for receiving shadows from an inserted dynamic object.

**Gao et al., "Relightable 3D Gaussians: Realistic Point Cloud Relighting with BRDF Decomposition and Ray Tracing," ECCV 2024.** Adds a normal and BRDF to each Gaussian, and **precomputes visibility per Gaussian** by ray tracing the point set with a BVH. The result is one visibility value per Gaussian: the same granularity as our per-Gaussian method, computed offline and exactly. That makes it a good reference for what per-Gaussian visibility can and cannot represent.

**Bi et al., "GS³: Efficient Relighting with Triple Gaussian Splatting," SIGGRAPH Asia 2024.** Computes shadows by **splatting all the Gaussians toward the light**, then refines the shadow values with a small MLP. It runs at about 90 fps. It is the closest existing example of the "render the splats from the light" pass we need to stop the shadow leak.

**Bolanos, Su & Rhodin, "Gaussian Shadow Casting for Neural Characters," CVPR 2024.** Approximates a neural character with a Gaussian density proxy so shadow rays can be computed **analytically**, with no ray marching. It shows that Gaussians make visibility along a ray cheap to integrate, which is relevant if we ever compute transmittance to the light per fragment.

**Moënne-Loccoz et al., "3D Gaussian Ray Tracing," SIGGRAPH Asia 2024.** Ray tracing of Gaussian particles with a BVH, supporting secondary rays such as shadows and reflections. This is the "correct but expensive" end of the design space, the opposite of our rasterization-only methods.

**Liang et al., "GS-IR," CVPR 2024;** **Jiang et al., "GaussianShader," CVPR 2024.** Inverse rendering on Gaussians: estimating normals, materials and baked occlusion. Useful for getting per-Gaussian normals, which our estimate (b) needs.

## 5. Inserting objects into splat scenes (most recent)

*These three were found in a November 2026 search and checked only against their abstracts. Read the full papers before citing details.*

**ComGS: "Efficient 3D Object-Scene Composition via Surface Octahedral Probes," arXiv 2510.07729 (2025).** Puts relightable objects into Gaussian scenes and casts their shadows onto the scene, caching occlusion in probes placed on the surface. It runs at interactive rates (roughly 26–28 fps reported). This is the closest work in goal to ours. It precomputes occlusion structures, whereas we test what a plain shadow-map lookup inside the splat shader can do at engine frame rates.

**"Deep Gaussian Shadow Maps," arXiv 2601.01660 (2026).** Stores transmittance through Gaussians in octahedral atlases so shadows can be looked up in real time, for animated avatars and dynamic objects. In effect it applies Lokovic & Veach's deep shadow map to Gaussians, which supports our proposed fix.

**LightHarmony3D, arXiv 2603.29209 (2026).** Puts meshes into 3DGS scenes, estimates the lighting, and composites shadows as a per-channel ratio between renders with and without the object. It is Debevec-style differential rendering applied to splats, and it reports that results depend on the quality of the extracted mesh, the same dependency our catcher-shift sweep measures.

**Mesh extraction:** **Guédon & Lepetit, "SuGaR," CVPR 2024** and **"Gaussian Frosting," ECCV 2024.** These give a mesh aligned with the splats: a better proxy or collider than a flat plane, and possibly a source of ground truth.

---

## Where this project sits

| | Receives shadow from a dynamic inserted object | Real time, inside a stock engine | No precomputation per scene | Measures what each approximation costs |
|---|---|---|---|---|
| Proxy catcher (Debevec 1998 → engine `ShadowCatcher`) | yes | yes | needs a proxy mesh | — |
| R3DG, GS-IR (relighting the capture) | no (static visibility) | partly | no (baked) | — |
| GS³ (shadow splatting) | relighting, not insertion | yes (~90 fps) | trained per scene | — |
| 3D Gaussian Ray Tracing | yes | interactive, custom renderer | BVH build | — |
| ComGS, Deep Gaussian Shadow Maps | yes | interactive / real time | probes / atlases | partly |
| **This project** | **yes** | **yes (PlayCanvas, one shader chunk)** | **yes** | **yes: sample count, bias, PCF, resolution, proxy offset, leak** |

The gap we fill is not a new shadow algorithm. It is a **controlled comparison**: catcher, per-Gaussian and per-fragment shadows, all reading the *same* shadow map through the *same* lookup, inside a production engine. It comes with a measured table of which approximation causes which error. Our results so far:
- per-Gaussian gets the shadow's *location* right where the catcher gets it wrong;
- per-Gaussian can't get *darkness* right on large Gaussians (no stencil goes below about 0.21 MAE against the flat-floor reference);
- without receiver-to-receiver occlusion, any direct method leaks shadow through the scene.

The literature points to the two fixes we plan next: a per-fragment surface point (StopThePop, 2DGS) and an opacity or deep shadow map of the splats (Lokovic & Veach; GS³; Deep Gaussian Shadow Maps).

---

### Citation check

The venues and authors for Kerbl, StopThePop, R3DG, GS³ and Gaussian Shadow Casting were checked online (November 2026). The classic papers (Williams, Reeves, Lokovic & Veach, Debevec, Zwicker, PCF/VSM/MSM, opacity shadow maps) are well known but were cited from memory. Check the page numbers and venues when making the BibTeX file. The three 2025–2026 papers in §5 were checked only against their abstracts.
