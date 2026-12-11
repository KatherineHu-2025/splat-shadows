// Full-screen pass for per-pixel shadows. Drawn with the engine's 'plane' mesh, whose vertices are
// (+-0.5, 0, +-0.5), mapped straight to clip space. z = 1 (far plane) with a LESSEQUAL depth test
// means it only draws where nothing wrote depth: splats don't, the virtual casters do, so the casters
// are never darkened by the splat surface behind them.
attribute vec3 vertex_position;

void main(void) {
    gl_Position = vec4(vertex_position.x * 2.0, vertex_position.z * 2.0, 1.0, 1.0);
}
