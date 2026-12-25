// Draws Bob's procedural patterns (checker, noise, wood, ...) on .glb parts whose material was made with
// `mat(space=part)`. Bob stores, for every corner, where it sits in the part's own coordinates (`_BOB_OWN`), so the
// pattern stays on the surface however a skeleton moves or bends it. Same formulas as Bob's renderer; only the random
// numbers behind the noise differ, so spots have the same size and look but not the same place.
import * as T from './vendor/three.js';

const KINDS = { checker: 1, stripes: 2, gradient: 3, noise: 4, brick: 5, voronoi: 6, wave: 7, marble: 8, wood: 9 };

const GLSL = `
varying vec3 vBobOwn;
uniform vec3 bobColor, bobColor2, bobMid;
uniform float bobScale, bobHalf, bobPlank, bobWear;
float bobHash(ivec3 c) {
  uvec3 v = uvec3(c) * uvec3(1597334677u, 3812015801u, 2798796415u);
  uint h = v.x ^ v.y ^ v.z;
  h = (h ^ (h >> 15)) * 2246822519u;
  h = (h ^ (h >> 13)) * 3266489917u;
  return float((h ^ (h >> 16)) & 0xffffffu) / 16777216.0;
}
float bobNoise(vec3 p) {
  ivec3 i = ivec3(floor(p));
  vec3 f = smoothstep(0.0, 1.0, fract(p));
  vec4 a = vec4(bobHash(i), bobHash(i + ivec3(1, 0, 0)), bobHash(i + ivec3(0, 1, 0)), bobHash(i + ivec3(1, 1, 0)));
  vec4 b = vec4(bobHash(i + ivec3(0, 0, 1)), bobHash(i + ivec3(1, 0, 1)), bobHash(i + ivec3(0, 1, 1)), bobHash(i + ivec3(1, 1, 1)));
  vec4 z = mix(a, b, f.z);
  vec2 y = mix(z.xy, z.zw, f.y);
  return mix(y.x, y.y, f.x);
}
float bobFbm(vec3 q, int oct) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < oct; i++) {
    s += a * bobNoise(q);
    q = q * 2.03 + vec3(1.7, 9.2, 3.1);
    a *= 0.5;
  }
  return s / (1.0 - 2.0 * a);
}
float bobOdd(float n) { return mod(n, 2.0) < 0.5 ? 0.0 : 1.0; }
float bobPattern(vec3 p) {
  vec3 q = p * bobScale + 1.234e-4;
#if BOB_KIND == 1
  vec3 c = floor(q);
  return bobOdd(c.x + c.y + c.z);
#elif BOB_KIND == 2
  return bobOdd(floor(q.z));
#elif BOB_KIND == 3
  return clamp(0.5 + 0.5 * p.z / max(bobHalf, 1e-9), 0.0, 1.0);
#elif BOB_KIND == 4
  return bobFbm(q, 5);
#elif BOB_KIND == 5
  float off = bobOdd(floor(q.z)) * 0.5;
  bool mortar = fract(q.x * 0.5 + off) < 0.06 || fract(q.z) < 0.12 || fract(q.y * 0.5 + off) < 0.06;
  return mortar ? 1.0 : 0.15 * bobFbm(q * 3.0, 3);
#elif BOB_KIND == 6
  ivec3 i = ivec3(floor(q));
  float best = 1.0;
  for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) for (int z = -1; z <= 1; z++) {
    ivec3 c = i + ivec3(x, y, z);
    best = min(best, distance(q, vec3(c) + vec3(bobHash(c), bobHash(c.yzx + ivec3(0, 0, 7)), bobHash(c.zxy + ivec3(0, 0, 13)))));
  }
  return best;
#elif BOB_KIND == 7
  return 0.5 + 0.5 * sin(q.x * 2.0 + 2.0 * bobFbm(q * 0.5, 3));
#elif BOB_KIND == 8
  float t = q.x * 0.6 + q.z * 0.4 + 6.0 * bobFbm(q * 0.8, 6);
  return pow(1.0 - abs(sin(t)), 6.0) * 0.85 + 0.15 * bobFbm(q * 3.0, 3);
#elif BOB_KIND == 9
  float r = length(vec2(q.y + 3.7, q.z * 1.6 + 2.3)) + 0.5 * bobFbm(q * vec3(0.15, 0.8, 0.8), 4) + 0.1 * bobFbm(q * 0.6, 2);
  float late = clamp(1.0 - abs(fract(r * 3.0) - 0.82) / 0.1, 0.0, 1.0);
  return late * late * 0.75 + 0.25 * bobFbm(q * vec3(0.4, 12.0, 12.0), 3);
#else
  return 0.0;
#endif
}
float bobSmudge() { return bobFbm((vBobOwn - bobMid) * 25.0 + vec3(3.1, 7.7, 1.3), 4); }
`;

// The part's own colours, or their light and dark on whatever colour a preview tinted the part with.
const COLOR = `
{
  vec3 bobP = vBobOwn - bobMid;
  float bobTone = 1.0;
#if BOB_KIND == 9
  if (bobPlank > 0.0) {
    float w = bobPlank, l = w * 7.0;
    float j = floor(bobP.y / w);
    float u = bobP.x / l + bobHash(ivec3(int(j), 3, 11));
    float h = bobHash(ivec3(int(floor(u)), int(j), 5));
    vec2 f = vec2((bobP.y / w - j) * w, fract(u) * l);
    float e = min(min(f.x, w - f.x), min(f.y, l - f.y));
    bobP += vec3(h * 40.0, fract(h * 7.0) * 4.0, h);
    bobTone = (0.8 + 0.35 * h) * (0.2 + 0.8 * smoothstep(0.0008, 0.0009 + fwidth(bobP.y) , e));
  }
#endif
  vec3 bobC = mix(bobColor, bobColor2, bobPattern(bobP)) * bobTone;
  if (bobWear > 0.0) bobC *= 1.0 - 0.12 * bobWear * bobSmudge();
  vec3 bobMean = BOB_KIND == 0 ? bobColor : 0.5 * (bobColor + bobColor2);
  const vec3 lum = vec3(0.2126, 0.7152, 0.0722);
  if (distance(diffuse, bobMean) < 2e-3) diffuseColor.rgb = bobC;
  else diffuseColor.rgb *= dot(bobC, lum) / max(dot(bobMean, lum), 1e-3);
}`;

const ROUGH = `
if (bobWear > 0.0) roughnessFactor = clamp(roughnessFactor + bobWear * 0.25 * smoothstep(0.4, 0.8, bobSmudge()), 0.02, 1.0);`;

const isColor = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);

function patch(mat, extras) {
  const kind = KINDS[extras.bob_shader] ?? 0;
  const vec = (v, fallback) => new T.Vector3(...(isColor(v) ? v : fallback));
  const num = (v) => (Number.isFinite(v) ? v : 0);
  const uniforms = {
    bobColor: { value: vec(extras.bob_color, [0.8, 0.8, 0.8]) },
    bobColor2: { value: vec(extras.bob_color2, [0.2, 0.2, 0.2]) },
    bobMid: { value: vec(extras.bob_mid, [0, 0, 0]) },
    bobScale: { value: num(extras.bob_scale) },
    bobHalf: { value: num(extras.bob_half) },
    bobPlank: { value: num(extras.bob_plank) },
    bobWear: { value: num(extras.bob_wear) },
  };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 _bob_own;\nvarying vec3 vBobOwn;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBobOwn = _bob_own;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n#define BOB_KIND ${kind}\n${GLSL}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${COLOR}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${ROUGH}`);
  };
  mat.customProgramCacheKey = () => `bob-pattern:${kind}`;
  // Previews copy materials to tint or dim them, and three.js leaves a changed shader out of the copy.
  const clone = Object.getPrototypeOf(mat).clone;
  mat.clone = function cloneWithPattern() {
    return patch(clone.call(this), extras);
  };
  return mat;
}

/** Turns on the patterns of every part under `root` that carries its own pattern coordinates. */
export function applyBobPatterns(root) {
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry?.hasAttribute('_bob_own')) return;
    const one = (mat) => {
      const x = mat?.userData;
      if (x?.bob_space !== 'part' || !mat.isMeshStandardMaterial) return mat;
      // Patterns this viewer has no formula for (landscapes, windows, water) keep their mean colour.
      if (x.bob_shader && !KINDS[x.bob_shader]) return mat;
      return patch(mat, x);
    };
    o.material = Array.isArray(o.material) ? o.material.map(one) : one(o.material);
  });
}
