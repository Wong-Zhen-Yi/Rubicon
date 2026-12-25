// Pure maths for storyboard cameras: turns "a close-up of the hero from the front left, from below" into a place, a
// point to look at and an angle of view. No three.js, so it is tested without a browser.

const RAD = Math.PI / 180;
/** Width of the picture on the film, in mm: a 35 mm lens here is a 35 mm lens in Blender (sensor fit "auto"). */
export const FILM = 36;
/** How the camera looks at a figure for each named height, in degrees above level. */
export const ELEVATION = { ground: -28, low: -16, eye: 4, high: 28, top: 72 };
/** What each framing shows (in heads or figures) and the lens it uses unless the shot names one. */
const FRAMING = {
  extreme_wide: { whole: true, room: 5, lens: 28 },
  wide: { whole: true, room: 2.1, lens: 30 },
  full: { whole: true, room: 1.1, lens: 40 },
  medium: { above: -0.04, room: 1.08, lens: 50 },
  close_up: { heads: 1.35, room: 1.05, lens: 65 },
  extreme_close_up: { heads: 0.72, room: 1, lens: 85 },
};

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Half the picture's width and height per metre of distance, for a lens in mm. The longer side is 36 mm of film. */
export function lensTangents(lens, aspect) {
  const long = FILM / 2 / lens;
  return aspect >= 1 ? [long, long / aspect] : [long * aspect, long];
}

/** The camera's own axes: right, up, and back towards the camera. */
export function cameraAxes(from, at, roll = 0) {
  const back = unit(sub(from, at));
  let right = cross([0, 1, 0], back);
  // Straight up or down: keep the picture's top towards -Z, as on a map.
  if (Math.hypot(...right) < 1e-4) right = [1, 0, 0];
  right = unit(right);
  const up = cross(back, right);
  // A positive roll leans the camera clockwise, so the picture turns the other way.
  const c = Math.cos(roll * RAD);
  const s = Math.sin(roll * RAD);
  return { back, right: add([right[0] * c, right[1] * c, right[2] * c], up, -s), up: add([up[0] * c, up[1] * c, up[2] * c], right, s) };
}

/** Where a point lands in the picture as fractions (0,0 is the top left), and how far in front of the camera it is. */
export function project(camera, p) {
  const { back, right, up } = cameraAxes(camera.from, camera.at, camera.roll);
  const d = sub(p, camera.from);
  const depth = -dot(d, back);
  const near = Math.max(depth, 1e-6);
  return { x: 0.5 + dot(d, right) / near / camera.tan[0] / 2, y: 0.5 - dot(d, up) / near / camera.tan[1] / 2, depth };
}

/** The nearest place along `back` from which every point fits, looking straight ahead. */
export function fitPoints(points, axes, tan, room = 1) {
  const span = { u0: Infinity, u1: -Infinity, v0: Infinity, v1: -Infinity, w: -Infinity };
  const seen = points.map((p) => [dot(p, axes.right), dot(p, axes.up), dot(p, axes.back)]);
  for (const [u, v, w] of seen) {
    span.u0 = Math.min(span.u0, u); span.u1 = Math.max(span.u1, u);
    span.v0 = Math.min(span.v0, v); span.v1 = Math.max(span.v1, v);
    span.w = Math.max(span.w, w);
  }
  let cu = (span.u0 + span.u1) / 2;
  let cv = (span.v0 + span.v1) / 2;
  let far = 0;
  // Near points spread wider than far ones, so the middle is moved a few times until both sides are equally tight.
  for (let i = 0; i < 12; i++) {
    const need = [-Infinity, -Infinity, -Infinity, -Infinity];
    for (const [u, v, w] of seen) {
      need[0] = Math.max(need[0], (u - cu) * room / tan[0] + w);
      need[1] = Math.max(need[1], (cu - u) * room / tan[0] + w);
      need[2] = Math.max(need[2], (v - cv) * room / tan[1] + w);
      need[3] = Math.max(need[3], (cv - v) * room / tan[1] + w);
    }
    far = Math.max(...need);
    cu += ((need[0] - need[1]) * tan[0]) / room / 2;
    cv += ((need[2] - need[3]) * tan[1]) / room / 2;
  }
  const wMid = seen.reduce((n, p) => n + p[2], 0) / seen.length;
  const place = (w) => add(add([axes.right[0] * cu, axes.right[1] * cu, axes.right[2] * cu], axes.up, cv), axes.back, w);
  return { from: place(Math.max(far, span.w + 1e-3)), at: place(Math.min(wMid, far - 1e-3)) };
}

const headBall = (f, k) => {
  const out = [];
  for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) if (x || y || z) out.push(add(f.head.center, unit([x, y, z]), f.head.radius * k));
  return out;
};

/** The part of a figure that a framing shows, as points in the scene. */
function partOf(f, rule) {
  if (rule.whole) return f.points;
  if (rule.heads) return headBall(f, rule.heads);
  // Medium: from the hips up, along the body wherever it leans, without arms or weapons held far out.
  const axis = unit(sub(f.head.center, f.hips));
  const kept = f.points.filter((p) => {
    const d = sub(p, f.hips);
    const along = dot(d, axis);
    return along > rule.above * f.height && Math.hypot(...sub(d, [axis[0] * along, axis[1] * along, axis[2] * along])) < 0.22 * f.height;
  });
  return kept.length > 20 ? [...kept, ...headBall(f, 1.1)] : f.points;
}

/**
 * The camera of a shot. `figures`: by name, { points, head: { center, radius }, hips, height, yaw } in the scene.
 * `anchor(aim)` gives the point of an aim (a point, a figure or a bone). `floor` keeps low cameras above the ground.
 * @param {any} camera
 * @param {Record<string, any>} figures
 * @param {number} aspect
 * @param {(aim: any) => number[]} anchor
 * @param {number | null} [floor]
 */
export function placeCamera(camera, figures, aspect, anchor, floor = null) {
  const rule = FRAMING[camera.framing] ?? FRAMING.full;
  if (camera.from) {
    const lens = (camera.lens ?? 35) * camera.zoom;
    const at = add(anchor(camera.at), camera.offset);
    if (Math.hypot(...sub(at, camera.from)) < 1e-4) throw new Error('The camera stands on the point it looks at. Move "from" or "at".');
    return { from: camera.from, at, roll: camera.roll, lens, tan: lensTangents(lens, aspect) };
  }
  const on = camera.on.map((n) => figures[n]);
  const lens = camera.lens ?? (camera.framing === 'over_shoulder' ? 40 : rule.lens);
  const tan = lensTangents(lens, aspect);
  let from;
  let at;
  if (camera.framing === 'over_shoulder') {
    const over = figures[camera.over];
    const to = on[0];
    const flat = sub(to.head.center, over.head.center);
    const ahead = unit([flat[0], 0, flat[2]]);
    // Which shoulder: the right one, unless "side" points to the left.
    const left = camera.side !== undefined && ((camera.side % 360) + 360) % 360 > 0 && ((camera.side % 360) + 360) % 360 < 180;
    const out = [-ahead[2] * (left ? -1 : 1), 0, ahead[0] * (left ? -1 : 1)];
    const r = over.head.radius;
    const lift = typeof camera.height === 'number' ? camera.height : { ground: -25, low: -14, eye: 8, high: 22, top: 45 }[camera.height ?? 'eye'];
    const back = 5.4 * r / camera.zoom;
    from = add(add(over.head.center, ahead, -back), out, 2.5 * r);
    from[1] += Math.tan(lift * RAD) * back;
    // The other's head sits a little above the middle, on the side that the shoulder leaves free.
    const gap = Math.hypot(...sub(to.head.center, from));
    at = add(to.head.center, out, -0.10 * gap * tan[0] * 2);
    at[1] -= 0.08 * gap * tan[1] * 2;
  } else {
    const first = on[0];
    const side = (camera.side ?? (on.length > 1 ? 0 : 32)) + first.yaw;
    const lift = (typeof camera.height === 'number' ? camera.height : ELEVATION[camera.height ?? 'eye']) * RAD;
    const back = [Math.sin(side * RAD) * Math.cos(lift), Math.sin(lift), Math.cos(side * RAD) * Math.cos(lift)];
    const axes = cameraAxes(back, [0, 0, 0], camera.roll);
    ({ from, at } = fitPoints(on.flatMap((f) => partOf(f, rule)), axes, tan, rule.room / camera.zoom));
  }
  from = add(from, camera.offset);
  at = add(at, camera.offset);
  // A camera under the ground sees nothing: lift it, and keep looking at the same place.
  if (floor !== null && at[1] > floor && from[1] < floor + 0.08) from = [from[0], floor + 0.08, from[2]];
  return { from, at, roll: camera.roll, lens, tan };
}
