import {
    ADDRESS_CLAMP_TO_EDGE,
    Entity,
    FILTER_NEAREST,
    Layer,
    Mat4,
    PIXELFORMAT_DEPTH,
    PIXELFORMAT_RGBA8,
    PROJECTION_ORTHOGRAPHIC,
    RENDERTARGET_ORIGIN_BOTTOM,
    RenderTarget,
    Texture,
    Vec3
} from 'playcanvas';

/**
 * Our own light-space depth map for a directional light.
 *
 * Why not reuse the engine's shadow map? Splat materials are unlit, so the engine never binds
 * shadow uniforms for them; the engine's directional shadow matrix is refitted to the view
 * camera every frame (and computed mid-frame); and its PCF depth texture has compare mode on,
 * which a plain sampler2D can't read. A fixed orthographic camera that renders only the
 * "ShadowCasters" layer avoids all three, and gives one shadow map shared by every method.
 *
 * Casters must have the casters layer in their render component's `layers` (as well as World).
 */
export class LightDepth {
    /**
     * @param {import('playcanvas').AppBase} app
     * @param {object} opts
     * @param {number} [opts.resolution] - shadow map size in texels
     * @param {number} [opts.halfExtent] - half-size of the ortho frustum in world units
     * @param {number} [opts.distance] - how far back the camera sits from the target
     */
    constructor(app, { resolution = 2048, halfExtent = 4, distance = 20 } = {}) {
        this.app = app;
        this.distance = distance;
        this.halfExtent = halfExtent;
        this.nearClip = 0.1;
        this.farClip = distance * 2;
        /** world-space length of the [0,1] depth range (ortho, so depth is linear) */
        this.depthRange = this.farClip - this.nearClip;
        this.target = new Vec3(0, 0, 0);
        this.viewProj = new Mat4();

        this.layer = new Layer({ name: 'ShadowCasters' });
        app.scene.layers.push(this.layer);

        const device = app.graphicsDevice;
        const texOpts = {
            width: resolution,
            height: resolution,
            mipmaps: false,
            minFilter: FILTER_NEAREST,
            magFilter: FILTER_NEAREST,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE
        };
        this.depthTexture = new Texture(device, { ...texOpts, name: 'LightDepth', format: PIXELFORMAT_DEPTH });
        this.colorTexture = new Texture(device, { ...texOpts, name: 'LightDepthColor', format: PIXELFORMAT_RGBA8 });

        this.renderTarget = new RenderTarget({
            name: 'LightDepthRT',
            colorBuffer: this.colorTexture,
            depthBuffer: this.depthTexture,
            // uv = ndc * 0.5 + 0.5 then samples the right texel on any API
            origin: RENDERTARGET_ORIGIN_BOTTOM
        });

        this.entity = new Entity('LightDepthCamera');
        this.entity.addComponent('camera', {
            projection: PROJECTION_ORTHOGRAPHIC,
            orthoHeight: halfExtent,
            aspectRatioMode: 1, // ASPECT_MANUAL
            aspectRatio: 1,
            nearClip: this.nearClip,
            farClip: this.farClip,
            layers: [this.layer.id],
            renderTarget: this.renderTarget,
            priority: -10, // render before the main camera
            clearColorBuffer: true,
            clearDepthBuffer: true
        });
        app.root.addChild(this.entity);
    }

    /**
     * Point the depth camera along the light direction.
     * @param {Vec3} dir - normalized direction the light travels (from light toward scene)
     */
    setDirection(dir) {
        const pos = new Vec3().copy(dir).mulScalar(-this.distance).add(this.target);
        this.entity.setPosition(pos);
        const up = Math.abs(dir.y) > 0.99 ? Vec3.FORWARD : Vec3.UP;
        this.entity.lookAt(this.target, up);
    }

    /** Light view-projection matrix for this frame. Call after setDirection. */
    getViewProj() {
        // compute the view matrix ourselves: the camera's cached one may only refresh at render time
        this._view = this._view || new Mat4();
        this._view.copy(this.entity.getWorldTransform()).invert();
        this.viewProj.mul2(this.entity.camera.camera.projectionMatrix, this._view);
        return this.viewProj;
    }

    destroy() {
        this.entity.destroy();
        this.renderTarget.destroy();
        this.depthTexture.destroy();
        this.colorTexture.destroy();
    }
}
