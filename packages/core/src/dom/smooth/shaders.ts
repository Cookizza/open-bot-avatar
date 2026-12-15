/**
 * The smooth shaders: the body as one solid, softly lit surface, like a vinyl toy, with the eyes
 * seated in it as glossy beads. It is the fluffy body without its pile, lit for a bare surface.
 */
import { SOCKET_PAD } from '../materials/socket.ts';

/** A number as a GLSL float literal. */
const float = (n: number) => (Number.isInteger(n) ? `${n}.` : `${n}`);

// Distance to the nearer eye's contour, viewBox units, from the eyes' distance tiles (see
// socket.ts). Coordinates stay on the avatar's front surface, so a socket turns with the head.
const socketField = `
uniform highp sampler2D eyeField;
uniform vec4 eyeRegion[2]; // face-plane center, square span, maximum host depth
uniform vec2 eyeSize[2];
const float FAR = ${float(SOCKET_PAD)};

float socketDistance(vec3 p, vec3 normal, out vec2 uv, out vec3 local) {
  uv = vec2(0.);
  local = vec3(0.);
  if (normal.z < .03 || p.z < -.05) return FAR;
  for (int i = 0; i < 2; i++) {
    vec4 e = eyeRegion[i];
    vec2 delta = p.xy - e.xy;
    if (e.z > 0. && p.z <= e.w && max(abs(delta.x), abs(delta.y)) < e.z * .49) {
      vec2 coords = delta / e.z;
      vec2 sampleUV = (coords + .5 + vec2(float(i), 0.)) * vec2(.5, 1.);
      float d = (textureLod(eyeField, sampleUV, 0.).r - .5) * ${float(2 * SOCKET_PAD)};
      if (d >= 3.77) continue;
      uv = sampleUV;
      local.xy = 2. * delta / max(eyeSize[i], vec2(.01));
      // As lids close, the bead flattens with the expression.
      local.z = smoothstep(.35, 1.5, eyeSize[i].y / max(.01, eyeSize[i].x));
      return d;
    }
  }
  return FAR;
}`;

export const vertexShader = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec3 position;
layout(location = 1) in vec3 normal;
uniform mat3 view;
uniform vec3 pivot, extent;
uniform float radius;
uniform float drawn; // 1 for the drawn finish: a flat face, no dimples
uniform float edge; // the outline's width in viewBox units while drawing its hull, else 0
out vec3 P, N, V;
${socketField}

void main() {
  vec3 n = normalize(normal), p = position;
  vec3 rounded = (position - pivot) / extent;
  // Broadly bend the lighting normals across flat front faces of inflated paths.
  vec3 shadingNormal = normalize(n + .32 * rounded);

  vec2 uv;
  vec3 local;
  float d = socketDistance(position, n, uv, local);
  // A shallow dimple, and the bead's cap rising out of it to just above the surface.
  float seat = min(1.2, max(0., position.z) * .30);
  float dome = sqrt(max(0., 1. - dot(local.xy, local.xy)));
  float cap = mix(smoothstep(0., 1.3, -d), dome, local.z) * smoothstep(-.15, .38, -d);
  float dimple = 1. - smoothstep(-.15, 1.4, d);
  p.z += (1. - drawn) * seat * (.75 * cap - .50 * dimple);

  vec3 projected = view * (p - pivot);
  if (edge > 0.) {
    // The outline is the body's back faces pushed outwards, which show as a rim around the front.
    vec2 out2 = (view * n).xy;
    projected.xy += out2 / max(length(out2), .3) * edge;
    projected.z -= edge;
  }
  P = vec3(p.xy, position.z);
  N = view * shadingNormal;
  V = normal;
  gl_Position = vec4(projected.x, -projected.y, -projected.z, radius) / radius;
}`;

export const fragmentShader = `#version 300 es
precision highp float;
precision highp int;
uniform vec3 color, ink;
uniform mat3 view;
uniform float sheen; // 1 satin, 0 matte and grained
uniform float drawn, edge;
uniform vec3 pivot, extent;
in vec3 P, N, V;
out vec4 result;

float hash(vec3 p) {
  p = fract(p * .3183099 + vec3(.71, .113, .419));
  p *= 17.;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
// Smooth noise over the surface, 0..1.
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(
    mix(mix(hash(i), hash(i + vec3(1., 0., 0.)), f.x), mix(hash(i + vec3(0., 1., 0.)), hash(i + vec3(1., 1., 0.)), f.x), f.y),
    mix(mix(hash(i + vec3(0., 0., 1.)), hash(i + vec3(1., 0., 1.)), f.x), mix(hash(i + vec3(0., 1., 1.)), hash(i + vec3(1., 1., 1.)), f.x), f.y),
    f.z);
}
// The matte surface's grain: a fine tooth over broader, softer mottling, around 0.
float grain(vec3 p) {
  return .55 * (noise(p * 2.6) - .5) + .30 * (noise(p * 1.1 + 7.) - .5) + .25 * (noise(p * .34 + 19.) - .5);
}
${socketField}

// The drawn finish, like a flat illustration: a pale fill, a darker line of the same hue around
// the edge, one hard-edged shade low on the body and one small highlight. Colors stay in sRGB.
vec3 lineColor() {
  vec3 line = color * color;
  // A touch greyer than the fill's hue squared, so the line reads as ink, not neon.
  return mix(line, vec3(dot(line, vec3(.30, .59, .11))), .28) * .82;
}
vec3 drawnBody(vec3 n) {
  vec2 q = (P.xy - pivot.xy) / extent.xy;
  // Paler toward the upper left, as the fill's gradient runs in the drawings.
  float slope = clamp(.5 + .5 * dot(q, vec2(.35, .75)), 0., 1.);
  vec3 fill = mix(color, vec3(1.), mix(.66, .44, slope));
  float shade = smoothstep(0., .025, dot(n, normalize(vec3(.30, .85, .25))) - .44);
  fill = mix(fill, color, .30 * shade);
  float toLight = dot(n, normalize(vec3(-.55, -.62, .56)));
  float glint = smoothstep(0., .02, toLight - .80) * (1. - smoothstep(0., .02, toLight - .86));
  // One short streak on the upper left shoulder, not a ring around the whole edge.
  glint *= smoothstep(.80, .93, dot(normalize(q + vec2(1e-4)), normalize(vec2(-.62, -.78)))) * step(.35, length(q));
  fill = mix(fill, vec3(1.), .62 * glint);

  vec2 uv;
  vec3 local;
  float d = socketDistance(P, normalize(V), uv, local);
  if (d < 3.7) {
    // The eye is drawn in the line's color, with a dot of light while it is open.
    vec3 eye = lineColor() * .92;
    float dotOfLight = 1. - smoothstep(.20, .27, length(local.xy - vec2(-.22, -.46)));
    eye = mix(eye, vec3(1.), dotOfLight * step(.5, local.z) * smoothstep(.5, .9, -d));
    float aa = max(.15, fwidth(d));
    fill = mix(eye, fill, smoothstep(-aa * .5, aa * .5, d));
  }
  return fill;
}

void main() {
  vec3 n = normalize(N);
  if (edge > 0.) {
    result = vec4(lineColor(), 1.);
    return;
  }
  if (drawn > 0.) {
    result = vec4(drawnBody(n), 1.);
    return;
  }
  float matte = 1. - sheen;
  // The grain tilts the surface a little, so it catches the light as a rough solid does.
  if (matte > 0.) {
    float g = grain(P), e = .35;
    vec3 slope = vec3(grain(P + vec3(e, 0., 0.)), grain(P + vec3(0., e, 0.)), grain(P + vec3(0., 0., e))) - g;
    n = normalize(n - matte * .55 * (view * slope) / e);
  }
  // The key light sits up and to the left of the viewer, as it does for the other materials.
  vec3 light = normalize(vec3(-.52, -.83, .62));
  float diffuse = dot(n, light);
  float wrap = clamp((diffuse + .60) / 1.60, 0., 1.);
  float lit = wrap * wrap * (3. - 2. * wrap);

  vec2 uv;
  vec3 local;
  float d = socketDistance(P, normalize(V), uv, local);

  // Light in linear color. The shaded side keeps its hue and deepens, as a soft, slightly
  // translucent solid does, where plain black shading would turn it grey.
  vec3 tint = pow(color, vec3(2.2));
  vec3 deep = pow(tint, vec3(1.22)) * .50;
  vec3 body = mix(deep, tint * 1.04, lit);
  // Sky fill from above, and a little bounce from below.
  body += tint * (.07 * clamp(-n.y, 0., 1.) + .035 * clamp(n.y, 0., 1.));

  // A soft light behind the right shoulder catches the silhouette.
  float fresnel = pow(1. - clamp(n.z, 0., 1.), 2.6);
  float backlit = smoothstep(-.25, .80, dot(n.xy, vec2(.66, -.75)));
  body += mix(tint, vec3(1.), .30) * .34 * fresnel * backlit;
  // The far edge falls off, which rounds the form.
  body *= 1. - .22 * fresnel * (1. - backlit);

  // A satin finish: one broad, soft highlight with a small brighter core.
  float ndh = max(0., dot(n, normalize(light + vec3(0., 0., 1.))));
  float highlight = sheen * (.15 * pow(ndh, 14.) + .11 * pow(ndh, 64.)) + matte * .05 * pow(ndh, 5.);
  // A matte surface is a touch chalkier, and its grain shows as light and dark flecks.
  body = mix(body, body * (1. + .16 * grain(P * 1.7 + 3.)) + tint * .02, matte);

  // The dimple around an eye is shaded, most where it meets the bead.
  float crease = 1. - smoothstep(-.10, 1.7, d);
  float contact = 1. - smoothstep(-.04, .42, d);
  body *= (1. - .30 * crease) * (1. - .26 * contact);
  highlight *= 1. - crease;

  vec3 base = pow(clamp(body + highlight, 0., 1.), vec3(1. / 2.2));

  if (d < 3.7) {
    // The eye: a glossy bead in the dimple.
    vec2 curve = local.xy * .94;
    vec3 dome = normalize(vec3(curve, sqrt(max(.02, 1. - dot(curve, curve)))));
    vec3 beadNormal = normalize(view * dome);
    // The high strip reflects mostly the light source. The softer side fill picks up more of the
    // body's color as the bead turns.
    vec2 key = beadNormal.xy - vec2(.59, -.865);
    key = vec2(key.x - .76 * key.y, key.y) / vec2(.55, .70);
    vec2 fill = beadNormal.xy - vec2(.61, -.195);
    fill = vec2(fill.x - .37 * fill.y, fill.y) / vec2(.47, 1.01);
    float stripLight = .42 * exp(-dot(key, key));
    float sideLight = .13 * exp(-dot(fill, fill));
    float bounce = .003 + .018 * pow(1. - clamp(beadNormal.z, 0., 1.), 1.6);
    float inkValue = max(ink.r, max(ink.g, ink.b));
    vec3 bead = ink * sqrt(inkValue) * (.40 + .24 * beadNormal.z + .24 * inkValue) + color * bounce;
    vec3 reflection = mix(vec3(1.), color, .28) * stripLight + mix(vec3(1.), color, .72) * sideLight;
    bead += reflection * smoothstep(-.12, .55, -d);
    float aa = max(.15, fwidth(d));
    base = mix(bead, base, smoothstep(-aa * .5, aa * .5, d));
  }
  result = vec4(base, 1.);
}`;
