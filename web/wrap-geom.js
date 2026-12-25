// Pure maths for wrap_3d_plate: a shell of flat facets that lies tight round a limb. No Three.js, so the headless page
// and Node tests share it.
//
// Limb space: s runs along the limb, u points the way the plate faces, v to its side (u x v = s). Angles are degrees
// from u towards v. The shell has one row of facets per direction; along the limb each facet row is a chain of planes
// with a crease at every station. Directions stay the same all the way, so every facet is exactly flat, and moving
// each plane out along its own normal gives a second shell at exactly that distance.

const RAD = Math.PI / 180;

/** Directions of the facets: evenly round, or as given, with the open side filled so the shell can close. */
export function facetAngles({ facets = 12, angles } = {}) {
  const norm = (a) => ((a % 360) + 360) % 360;
  let list;
  if (Array.isArray(angles) && angles.length) {
    list = [...new Set(angles.map((a) => norm(Math.round(Number(a) * 1e6) / 1e6)))].sort((a, b) => a - b);
    if (list.some((a) => !Number.isFinite(a))) throw new Error('facet_angles must be numbers in degrees.');
    for (let i = 1; i < list.length; i++) if (list[i] - list[i - 1] < 3) throw new Error(`facet_angles ${list[i - 1]} and ${list[i]} are closer than 3 degrees.`);
  } else {
    const n = Math.round(facets);
    if (!(n >= 3 && n <= 48)) throw new Error('facets must be 3 to 48.');
    list = Array.from({ length: n }, (_, k) => (360 * k) / n);
  }
  const out = [];
  list.forEach((a, i) => {
    out.push(a);
    const next = i + 1 < list.length ? list[i + 1] : list[0] + 360;
    const extra = Math.ceil((next - a) / 90 - 1e-9) - 1;
    for (let j = 1; j <= extra; j++) out.push(norm(a + ((next - a) * j) / (extra + 1)));
  });
  return out.sort((a, b) => a - b);
}

/**
 * The body's points that matter between the first and last station: corners inside, and where edges cross a station.
 * With these on or below a chain of straight lines between stations, every point of every triangle is.
 * `tris` holds 9 numbers per triangle in limb space (u, v, s). What lies up to `beyond` past an end counts as if it
 * were at that end, so a limb that flares there keeps its distance too. Returns flat u, v, s.
 */
export function limbPoints(tris, stations, beyond = 0) {
  const lo = stations[0] - beyond;
  const hi = stations[stations.length - 1] + beyond;
  const levels = beyond > 0 ? [lo, ...stations, hi] : stations;
  const out = [];
  for (let t = 0; t + 8 < tris.length; t += 9) {
    const s = [tris[t + 2], tris[t + 5], tris[t + 8]];
    if (Math.max(...s) < lo || Math.min(...s) > hi) continue;
    for (let i = 0; i < 3; i++) {
      const a = t + i * 3;
      const b = t + ((i + 1) % 3) * 3;
      const sa = tris[a + 2];
      const sb = tris[b + 2];
      if (sa >= lo && sa <= hi) out.push(tris[a], tris[a + 1], sa);
      for (const c of levels) {
        if ((sa - c) * (sb - c) >= 0) continue;
        const f = (c - sa) / (sb - sa);
        out.push(tris[a] + (tris[b] - tris[a]) * f, tris[a + 1] + (tris[b + 1] - tris[a + 1]) * f, c);
      }
    }
  }
  for (let i = 2; i < out.length; i += 3) out[i] = Math.min(stations[stations.length - 1], Math.max(stations[0], out[i]));
  return Float64Array.from(out);
}

/**
 * The lowest chain of straight lines over the stations with every point (s, d) on or below it: least area under the
 * chain, heights at least `floor`. Solved exactly as a linear programme, adding the worst point in each round.
 */
export function lowestChain(stations, s, d, floor) {
  const n = stations.length;
  const w = stations.map((x, i) => ((stations[i + 1] ?? x) - (stations[i - 1] ?? x)) / 2);
  const row = (j) => {
    let i = 0;
    while (i < n - 2 && s[j] > stations[i + 1]) i++;
    const f = Math.min(1, Math.max(0, (s[j] - stations[i]) / (stations[i + 1] - stations[i])));
    return [i, 1 - f, f];
  };
  // Simplex on the dual: `inv` is the inverse of the basis, `x` the basic values, `h` the heights above the floor.
  const inv = w.map((_, i) => w.map((_, k) => (i === k ? 1 : 0)));
  const x = [...w];
  const cost = w.map(() => 0);
  const rows = Array.from({ length: s.length }, (_, j) => row(j));
  const h = w.map(() => 0);
  let scale = 1e-12;
  for (let j = 0; j < d.length; j++) scale = Math.max(scale, Math.abs(d[j] - floor));
  const tol = scale * 1e-11;
  for (let round = 0; round < 2000; round++) {
    for (let k = 0; k < n; k++) h[k] = Math.max(0, cost.reduce((sum, c, i) => sum + c * inv[i][k], 0));
    let worst = tol;
    let enter = -1;
    for (let j = 0; j < rows.length; j++) {
      const [i, a, b] = rows[j];
      const short = d[j] - floor - h[i] * a - h[i + 1] * b;
      if (short > worst) { worst = short; enter = j; if (round > 1000) break; }
    }
    if (enter < 0) return h.map((v) => v + floor);
    const [i, a, b] = rows[enter];
    const col = inv.map((r) => r[i] * a + r[i + 1] * b);
    let leave = -1;
    let step = Infinity;
    for (let k = 0; k < n; k++) {
      if (col[k] <= 1e-12) continue;
      const q = Math.max(0, x[k]) / col[k];
      if (q < step) { step = q; leave = k; }
    }
    if (leave < 0) break;
    const p = col[leave];
    for (let k = 0; k < n; k++) inv[leave][k] /= p;
    x[leave] = step;
    cost[leave] = d[enter] - floor;
    for (let r = 0; r < n; r++) {
      if (r === leave) continue;
      const f = col[r];
      for (let k = 0; k < n; k++) inv[r][k] -= f * inv[leave][k];
      x[r] -= f * step;
    }
  }
  // Not reached with sane input; a level chain over everything is always right.
  let top = floor;
  for (let j = 0; j < d.length; j++) top = Math.max(top, d[j]);
  return stations.map(() => top);
}

/** Length of facet k's edge in a cross-section with the given distances; negative when its neighbours cut it off. */
function edgeLength(angles, h, k) {
  const n = angles.length;
  const before = (k + n - 1) % n;
  const after = (k + 1) % n;
  const a = ((angles[k] - angles[before] + 360) % 360) * RAD;
  const b = ((angles[after] - angles[k] + 360) % 360) * RAD;
  return h[before] / Math.sin(a) + h[after] / Math.sin(b) - h[k] * (1 / Math.tan(a) + 1 / Math.tan(b));
}

/** Moves facets out just enough that every facet still shows at every station (`rows[station][facet]`). */
export function openFacets(angles, rows, least) {
  const n = angles.length;
  const turn = (a, b) => ((angles[b] - angles[a] + 360) % 360) * RAD;
  const worst = (h) => {
    let k = 0;
    let len = Infinity;
    for (let i = 0; i < n; i++) {
      const e = edgeLength(angles, h, i);
      if (e < len) { len = e; k = i; }
    }
    return [k, len];
  };
  return rows.map((row) => {
    // One narrow facet after the other: push its two neighbours out. That keeps the shell tight, but on an angular
    // limb with many facets the neighbours only take turns.
    const h = [...row];
    for (let round = 0; round < 20 * n; round++) {
      const [k, len] = worst(h);
      if (len >= least * 0.999) return h;
      const before = (k + n - 1) % n;
      const after = (k + 1) % n;
      const lift = (least - len) / (1 / Math.sin(turn(before, k)) + 1 / Math.sin(turn(k, after)));
      h[before] += lift;
      h[after] += lift;
    }
    // Then all of them move out by the same amount, which widens every facet.
    let more = 0;
    for (let i = 0; i < n; i++) {
      const wide = Math.tan(turn((i + n - 1) % n, i) / 2) + Math.tan(turn(i, (i + 1) % n) / 2);
      more = Math.max(more, (least - edgeLength(angles, row, i)) / wide);
    }
    return row.map((x) => x + more);
  });
}

/**
 * One facet row's chain moved out by `by`, measured square to each of its planes. Creases move along the line where
 * the two moved planes meet, so the distance is exact on both sides. `over` carries the ends on past the last station.
 */
export function offsetChain(stations, heights, by, over = 0) {
  const lines = [];
  for (let i = 0; i + 1 < stations.length; i++) {
    const m = (heights[i + 1] - heights[i]) / (stations[i + 1] - stations[i]);
    const g = Math.hypot(1, m);
    lines.push({ m, g, at: (s) => heights[i] + m * (s - stations[i]) + by * g });
  }
  const s = [stations[0] - over];
  for (let i = 1; i < lines.length; i++) {
    const [a, b] = [lines[i - 1], lines[i]];
    // (g2 - g1) / (m2 - m1), written so that nearly equal slopes lose no digits.
    s.push(stations[i] - (by * (a.m + b.m)) / (a.g + b.g));
  }
  s.push(stations[stations.length - 1] + over);
  for (let i = 1; i < s.length; i++) if (!(s[i] > s[i - 1])) return null;
  return { s, h: s.map((x, i) => lines[Math.min(i, lines.length - 1)].at(x)) };
}

function chainAt(chain, x) {
  let i = 0;
  while (i < chain.s.length - 2 && x > chain.s[i + 1]) i++;
  const f = (x - chain.s[i]) / (chain.s[i + 1] - chain.s[i]);
  return chain.h[i] * (1 - f) + chain.h[i + 1] * f;
}

/** Corners [u, v] of the cross-section whose facets lie at distances h. */
export function sectionCorners(angles, h) {
  return angles.map((a0, k) => {
    const n = (k + 1) % angles.length;
    const a = a0 * RAD;
    const b = angles[n] * RAD;
    const det = Math.sin(b - a);
    return [(h[k] * Math.sin(b) - h[n] * Math.sin(a)) / det, (h[n] * Math.cos(a) - h[k] * Math.cos(b)) / det];
  });
}

/**
 * The shell at distance `by` from the tight one, as outlines [{ s, points: [[u, v], ...] }] from end to end.
 * Null when the creases of the moved shell would cross (stations too close together for that distance).
 */
export function shellRings(angles, stations, rows, by, over) {
  const chains = angles.map((_, k) => offsetChain(stations, rows.map((r) => r[k]), by, over));
  if (chains.some((c) => !c)) return null;
  const span = stations[stations.length - 1] - stations[0];
  const cuts = [...new Set(chains.flatMap((c) => c.s))].sort((a, b) => a - b);
  // Creases closer than a few millionths of the length are one crease: far below what anyone can make or see, and it
  // keeps slivers out of the solid.
  const at = [];
  for (const c of cuts) if (!at.length || c - at[at.length - 1] > span * 3e-6) at.push(c);
  at[at.length - 1] = cuts[cuts.length - 1];
  const rings = [];
  for (const s of at) {
    const h = chains.map((c) => chainAt(c, s));
    for (let k = 0; k < angles.length; k++) if (!(edgeLength(angles, h, k) > 0)) return null;
    rings.push({ s, points: sectionCorners(angles, h) });
  }
  return rings;
}

/**
 * Fits the shell. `tris`: the body near the limb in limb space. Returns the facet directions, the tight shell
 * (`rows[station][facet]` distances from the centre line) and where the centre line had to move to (u, v).
 * No facet gets narrower than `open` of the limb's width, so none disappears between its neighbours.
 */
export function fitShell(tris, { stations, facets, angles, open = 0.01, beyond = 0 }) {
  if (stations.length < 2) throw new Error('At least 2 stations are needed.');
  const dirs = facetAngles({ facets, angles });
  const pts = limbPoints(tris, stations, beyond);
  if (pts.length < 9) throw new Error('No body surface lies between start and end near this line.');
  const n = pts.length / 3;
  let [u0, u1, v0, v1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (let i = 0; i < pts.length; i += 3) {
    u0 = Math.min(u0, pts[i]); u1 = Math.max(u1, pts[i]);
    v0 = Math.min(v0, pts[i + 1]); v1 = Math.max(v1, pts[i + 1]);
  }
  const centre = [(u0 + u1) / 2, (v0 + v1) / 2];
  const size = Math.max(u1 - u0, v1 - v0);
  if (!(size > 0)) throw new Error('The body has no width here.');
  const s = new Float64Array(n);
  const d = new Float64Array(n);
  for (let i = 0; i < n; i++) s[i] = pts[i * 3 + 2];
  const columns = dirs.map((a) => {
    const c = Math.cos(a * RAD);
    const e = Math.sin(a * RAD);
    for (let i = 0; i < n; i++) d[i] = (pts[i * 3] - centre[0]) * c + (pts[i * 3 + 1] - centre[1]) * e;
    return lowestChain(stations, s, d, size * 0.02);
  });
  const rows = openFacets(dirs, stations.map((_, i) => columns.map((c) => c[i])), size * Math.min(open, 0.8 / dirs.length));
  return { angles: dirs, rows, centre, size, points: n };
}

/**
 * Without bones: which triangles are the limb round the line u = v = 0 between lo and hi? Connected surfaces that run
 * round the line, and whatever lies no further out than those (buckles, straps). Null when nothing runs round it.
 */
export function aroundLine(tris, lo, hi) {
  let size = 0;
  for (let i = 0; i < tris.length; i++) size = Math.max(size, Math.abs(tris[i]));
  const near = [];
  for (let t = 0; t + 8 < tris.length; t += 9) {
    if (Math.max(tris[t + 2], tris[t + 5], tris[t + 8]) >= lo && Math.min(tris[t + 2], tris[t + 5], tris[t + 8]) <= hi) near.push(t);
  }
  // Triangles that share a corner belong together.
  const up = near.map((_, i) => i);
  const root = (i) => {
    while (up[i] !== i) { up[i] = up[up[i]]; i = up[i]; }
    return i;
  };
  const at = new Map();
  const grid = size * 1e-6 || 1;
  near.forEach((t, i) => {
    for (let k = 0; k < 9; k += 3) {
      const key = `${Math.round(tris[t + k] / grid)},${Math.round(tris[t + k + 1] / grid)},${Math.round(tris[t + k + 2] / grid)}`;
      const j = at.get(key);
      if (j === undefined) at.set(key, i);
      else up[root(i)] = root(j);
    }
  });
  const BINS = 72;
  const groups = new Map();
  near.forEach((t, i) => {
    const r = root(i);
    let g = groups.get(r);
    if (!g) groups.set(r, (g = { far: 0, seen: new Uint8Array(BINS), list: [] }));
    g.list.push(t);
    for (let k = 0; k < 9; k += 3) {
      const [u, v] = [tris[t + k], tris[t + k + 1]];
      const m = (k + 3) % 9;
      g.far = Math.max(g.far, Math.hypot(u, v));
      const a = Math.atan2(v, u);
      let d = Math.atan2(tris[t + m + 1], tris[t + m]) - a;
      if (d > Math.PI) d -= 2 * Math.PI;
      if (d < -Math.PI) d += 2 * Math.PI;
      const steps = Math.ceil((Math.abs(d) / (2 * Math.PI)) * BINS * 2) + 1;
      for (let j = 0; j <= steps; j++) g.seen[Math.floor((((a + (d * j) / steps) / (2 * Math.PI) + 2) % 1) * BINS) % BINS] = 1;
    }
  });
  const all = [...groups.values()];
  const round = all.filter((g) => g.seen.reduce((n, x) => n + x, 0) >= BINS * 0.85);
  if (!round.length) return null;
  const far = Math.max(...round.map((g) => g.far));
  const out = [];
  for (const g of all) if (g.far <= far) for (const t of g.list) for (let k = 0; k < 9; k++) out.push(tris[t + k]);
  return out;
}

/** Points spread over the shell at distance `by`, between two angles, for checking its distance to the body. */
export function shellSamples(angles, stations, rows, by, arc, along = 24) {
  const rings = shellRings(angles, stations, rows, by, 0);
  if (!rings) return new Float64Array(0);
  const [lo, hi] = [stations[0], stations[stations.length - 1]];
  const chains = angles.map((_, k) => offsetChain(stations, rows.map((r) => r[k]), by, 0));
  const out = [];
  const inside = (u, v) => {
    if (arc[1] - arc[0] >= 360) return true;
    const a = Math.atan2(v, u) / RAD;
    return [a - 360, a, a + 360].some((x) => x >= arc[0] - 1e-6 && x <= arc[1] + 1e-6);
  };
  for (let i = 0; i <= along; i++) {
    const s = lo + ((hi - lo) * i) / along;
    const pts = sectionCorners(angles, chains.map((c) => chainAt(c, s)));
    pts.forEach((p, k) => {
      const q = pts[(k + 1) % pts.length];
      for (let j = 0; j < 4; j++) {
        const u = p[0] + ((q[0] - p[0]) * j) / 4;
        const v = p[1] + ((q[1] - p[1]) * j) / 4;
        if (inside(u, v)) out.push(u, v, s);
      }
    });
  }
  return Float64Array.from(out);
}
