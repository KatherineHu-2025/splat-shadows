attribute vec3 vertex_position;
uniform mat4 matrix_model;
uniform mat4 matrix_viewProjection;
varying vec3 vWorldPos;

void main(void) {
    vec4 world = matrix_model * vec4(vertex_position, 1.0);
    vWorldPos = world.xyz;
    gl_Position = matrix_viewProjection * world;
}
