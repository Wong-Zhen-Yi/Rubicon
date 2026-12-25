// Bending a flat-modelled plate so that it follows a body at a set distance. Pure maths on triangle soups
// (9 numbers per triangle), shared by the headless render page and Node tests. See fitPlate().
import { buildTriBvh } from './measure-geom.js';

/** Joins corners that share a position, giving { positions: Float64Array, indices: Uint32Array }. */
export function weldSoup(tris, tolerance = 0) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < tris.length; i++) { if (tris[i] < lo) lo = tris[i]; if (tris[i] > hi) hi = tris[i]; }
  const q = tolerance > 0 ? tolerance : Math.max((hi - lo) * 1e-6, 1e-9);
  const ids = new Map();
  const positions = [];
  const indices = new Uint32Array(tris.length / 3);
  for (let i = 0; i < tris.length; i += 3) {
    const key = `${Math.round(tris[i] / q)},${Math.round(tris[i + 1] / q)},${Math.round(tris[i + 2] / q)}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = positions.length / 3;
      ids.set(key, id);
      positions.push(tris[i], tris[i + 1], tris[i + 2]);
    }
    indices[i / 3] = id;
  }
  // Drop triangles that collapsed to a line or a point.
  const kept = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i], b = indices[i + 1], c = indices[i + 2];
    if (a !== b && b !== c && a !== c) kept.push(a, b, c);
  }
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(kept) };
}

/** Counts open and over-shared edges of an indexed mesh: watertight means every edge is used by exactly two faces. */
export function manifoldReport(indices) {
  const uses = new Map();
  for (let i = 0; i < indices.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = indices[i + k], b = indices[i + ((k + 1) % 3)];
      const key = a < b ? a * 4294967296 + b : b * 4294967296 + a;
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }
  }
  let boundaryEdges = 0, nonManifoldEdges = 0;
  for (const n of uses.values()) {
    if (n === 1) boundaryEdges++;
    else if (n > 2) nonManifoldEdges++;
  }
  return { watertight: boundaryEdges === 0 && nonManifoldEdges === 0, boundaryEdges, nonManifoldEdges };
}

/**
 * Splits every edge longer than `maxEdge` at its middle until none is left. An edge is split for both faces that
 * share it, so a closed mesh stays closed.
 */
export function subdivideLongEdges(mesh, maxEdge, maxTriangles = 400_000) {
  let positions = Array.from(mesh.positions);
  let indices = Array.from(mesh.indices);
  const limit2 = maxEdge * maxEdge;
  for (let pass = 0; pass < 16; pass++) {
    const mids = new Map();
    const mid = (a, b) => {
      const dx = positions[a * 3] - positions[b * 3], dy = positions[a * 3 + 1] - positions[b * 3 + 1], dz = positions[a * 3 + 2] - positions[b * 3 + 2];
      if (dx * dx + dy * dy + dz * dz <= limit2) return -1;
      const key = a < b ? a * 4294967296 + b : b * 4294967296 + a;
      let id = mids.get(key);
      if (id === undefined) {
        id = positions.length / 3;
        mids.set(key, id);
        positions.push((positions[a * 3] + positions[b * 3]) / 2, (positions[a * 3 + 1] + positions[b * 3 + 1]) / 2, (positions[a * 3 + 2] + positions[b * 3 + 2]) / 2);
      }
      return id;
    };
    const next = [];
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      const n = (ab >= 0) + (bc >= 0) + (ca >= 0);
      if (n === 0) next.push(a, b, c);
      else if (n === 3) next.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
      else if (n === 1) {
        if (ab >= 0) next.push(a, ab, c, ab, b, c);
        else if (bc >= 0) next.push(a, b, bc, a, bc, c);
        else next.push(a, b, ca, ca, b, c);
      } else if (ab < 0) next.push(a, b, bc, a, bc, ca, ca, bc, c);
      else if (bc < 0) next.push(a, ab, ca, ab, b, ca, b, c, ca);
      else next.push(a, ab, c, ab, bc, c, ab, b, bc);
    }
    indices = next;
    if (!mids.size || indices.length / 3 > maxTriangles) break;
  }
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices) };
}

/** Solves the small dense system A x = b in place (Gauss with pivoting); returns null when it is singular. */
function solve(A, b) {
  const n = b.length;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-14) return null;
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
    x[r] = s / A[r][r];
  }
  return x;
}

const normalize = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * Bends `plate` (a closed solid modelled flat, already placed where it should sit) so that its inner face follows
 * `body` at `offset`. `outward` is the unit direction from the body out through the plate.
 *
 * How: the body is read as a height map seen along `outward` over the plate's footprint. One smooth surface is fitted
 * to it (`curve`: "plane", "quadratic" = one even bend each way, or "smooth" = a blurred copy of the body) and lifted
 * until it clears every sampled body point by `offset`. Each plate vertex keeps its place over the footprint and its
 * height above the inner face, now measured along the surface's normal, so the thickness stays what it was. Only
 * vertices move, so a closed plate stays closed.
 *
 * Returns { mesh: { positions, indices }, stats } with positions in the same space as the input.
 */
export function fitPlate(plate, body, opts = {}) {
  const d = normalize(opts.outward ?? [0, 0, 1]);
  const offset = Number.isFinite(opts.offset) ? Math.max(0, opts.offset) : 0.005;
  const curve = opts.curve === 'plane' || opts.curve === 'smooth' ? opts.curve : 'quadratic';
  const G = Math.max(8, Math.min(96, Math.round(opts.grid ?? 40)));
  const ref = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = normalize(cross(ref, d));
  const v = cross(d, u);
  const welded = weldSoup(plate);
  if (!welded.indices.length) throw new Error('The plate has no triangles.');
  const before = manifoldReport(welded.indices);

  // Plate coordinates: (a, b) over the footprint and h along `outward`.
  const P = welded.positions;
  let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity, h0 = Infinity, h1 = -Infinity;
  for (let i = 0; i < P.length; i += 3) {
    const a = P[i] * u[0] + P[i + 1] * u[1] + P[i + 2] * u[2];
    const b = P[i] * v[0] + P[i + 1] * v[1] + P[i + 2] * v[2];
    const h = P[i] * d[0] + P[i + 1] * d[1] + P[i + 2] * d[2];
    if (a < a0) a0 = a; if (a > a1) a1 = a;
    if (b < b0) b0 = b; if (b > b1) b1 = b;
    if (h < h0) h0 = h; if (h > h1) h1 = h;
  }
  const spanA = a1 - a0, spanB = b1 - b0;
  const span = Math.max(spanA, spanB);
  if (!(span > 0)) throw new Error('The plate has no width across the body.');
  const thickness = h1 - h0;
  const reach = Number.isFinite(opts.reach) && opts.reach > 0 ? opts.reach : Math.max(span * 0.75, thickness * 4);

  // Height map of the body over the footprint, read by rays coming in from outside.
  const bvh = opts.bvh ?? buildTriBvh(body);
  const N = G + 1;
  const z = new Float64Array(N * N).fill(NaN);
  let hits = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const a = a0 + (spanA * i) / G, b = b0 + (spanB * j) / G, h = h0 + reach;
      const t = bvh.raycast(
        a * u[0] + b * v[0] + h * d[0], a * u[1] + b * v[1] + h * d[1], a * u[2] + b * v[2] + h * d[2],
        -d[0], -d[1], -d[2], 2 * reach,
      );
      if (t >= 0) { z[j * N + i] = h - t; hits++; }
    }
  }
  const cover = hits / (N * N);
  if (cover < 0.15) {
    throw new Error(`Only ${Math.round(cover * 100)}% of the plate lies over the body along "outward" (within ${reach.toFixed(3)} of it). Check the plate's position, "outward" and the pose.`);
  }
  const hit = new Uint8Array(N * N);
  for (let k = 0; k < z.length; k++) hit[k] = Number.isFinite(z[k]) ? 1 : 0;

  // Normalised footprint coordinates (-1..1) keep the fit well conditioned.
  const ca = (a0 + a1) / 2, cb = (b0 + b1) / 2, half = span / 2;
  let surface; // (a, b) -> [height, dh/da, dh/db]
  let coeffs = null;
  if (curve === 'smooth') {
    // Fill the places the rays missed from their neighbours, then blur.
    const filled = z.slice();
    let mean = 0;
    for (let k = 0; k < z.length; k++) if (hit[k]) mean += z[k];
    mean /= hits;
    for (let k = 0; k < z.length; k++) if (!hit[k]) filled[k] = mean;
    for (let it = 0; it < 200; it++) {
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const k = j * N + i;
          if (hit[k]) continue;
          let s = 0, n = 0;
          if (i > 0) { s += filled[k - 1]; n++; }
          if (i < G) { s += filled[k + 1]; n++; }
          if (j > 0) { s += filled[k - N]; n++; }
          if (j < G) { s += filled[k + N]; n++; }
          filled[k] = s / n;
        }
      }
    }
    const frac = Number.isFinite(opts.smooth) ? Math.max(0.05, Math.min(1, opts.smooth)) : 0.3;
    const sigma = Math.max(1, frac * G * 0.5);
    const radius = Math.ceil(sigma * 2.5);
    const kernel = [];
    for (let k = -radius; k <= radius; k++) kernel.push(Math.exp(-(k * k) / (2 * sigma * sigma)));
    const blur = (src, stride, count, lines, lineStride) => {
      const out = new Float64Array(src.length);
      for (let l = 0; l < lines; l++) {
        for (let i = 0; i < count; i++) {
          let s = 0, w = 0;
          for (let k = -radius; k <= radius; k++) {
            const ii = Math.max(0, Math.min(count - 1, i + k));
            s += src[l * lineStride + ii * stride] * kernel[k + radius];
            w += kernel[k + radius];
          }
          out[l * lineStride + i * stride] = s / w;
        }
      }
      return out;
    };
    const sm = blur(blur(filled, 1, N, N, N), N, N, N, 1);
    const at = (i, j) => sm[Math.max(0, Math.min(G, j)) * N + Math.max(0, Math.min(G, i))];
    surface = (a, b) => {
      const x = Math.max(0, Math.min(G, ((a - a0) / (spanA || 1)) * G));
      const y = Math.max(0, Math.min(G, ((b - b0) / (spanB || 1)) * G));
      const i = Math.min(G - 1, Math.floor(x)), j = Math.min(G - 1, Math.floor(y));
      const fx = x - i, fy = y - j;
      // Catmull-Rom in both directions, so the surface and its slope are continuous across cells.
      const cr = (p0, p1, p2, p3, t) => 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
      const dcr = (p0, p1, p2, p3, t) => 0.5 * ((-p0 + p2) + 2 * (2 * p0 - 5 * p1 + 4 * p2 - p3) * t + 3 * (-p0 + 3 * p1 - 3 * p2 + p3) * t * t);
      const rows = [], drows = [];
      for (let r = -1; r <= 2; r++) {
        rows.push(cr(at(i - 1, j + r), at(i, j + r), at(i + 1, j + r), at(i + 2, j + r), fx));
        drows.push(dcr(at(i - 1, j + r), at(i, j + r), at(i + 1, j + r), at(i + 2, j + r), fx));
      }
      return [
        cr(rows[0], rows[1], rows[2], rows[3], fy),
        (cr(drows[0], drows[1], drows[2], drows[3], fy) * G) / (spanA || 1),
        (dcr(rows[0], rows[1], rows[2], rows[3], fy) * G) / (spanB || 1),
      ];
    };
  } else {
    const terms = curve === 'plane'
      ? (x, y) => [1, x, y]
      : (x, y) => [1, x, y, x * x, x * y, y * y];
    const n = curve === 'plane' ? 3 : 6;
    const A = Array.from({ length: n }, () => new Array(n).fill(0));
    const rhs = new Array(n).fill(0);
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const k = j * N + i;
        if (!hit[k]) continue;
        const t = terms((a0 + (spanA * i) / G - ca) / half, (b0 + (spanB * j) / G - cb) / half);
        for (let r = 0; r < n; r++) {
          rhs[r] += t[r] * z[k];
          for (let c = 0; c < n; c++) A[r][c] += t[r] * t[c];
        }
      }
    }
    for (let r = 1; r < n; r++) A[r][r] += 1e-9 * hits;
    coeffs = solve(A, rhs);
    if (!coeffs) throw new Error('Could not fit a surface to the body under the plate.');
    while (coeffs.length < 6) coeffs.push(0);
    const c = coeffs;
    surface = (a, b) => {
      const x = (a - ca) / half, y = (b - cb) / half;
      return [
        c[0] + c[1] * x + c[2] * y + c[3] * x * x + c[4] * x * y + c[5] * y * y,
        (c[1] + 2 * c[3] * x + c[4] * y) / half,
        (c[2] + c[4] * x + 2 * c[5] * y) / half,
      ];
    };
  }

  // Lift the surface until it clears every body point that was read, by `offset`.
  let lift = -Infinity;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const k = j * N + i;
      if (!hit[k]) continue;
      const s = surface(a0 + (spanA * i) / G, b0 + (spanB * j) / G)[0];
      if (z[k] - s > lift) lift = z[k] - s;
    }
  }
  lift += offset;
  let gapSum = 0, gapMax = 0, slopeMax = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const k = j * N + i;
      const s = surface(a0 + (spanA * i) / G, b0 + (spanB * j) / G);
      const slope = Math.hypot(s[1], s[2]);
      if (slope > slopeMax) slopeMax = slope;
      if (!hit[k]) continue;
      const gap = s[0] + lift - z[k];
      gapSum += gap;
      if (gap > gapMax) gapMax = gap;
    }
  }

  // Tightest bend of the surface, from second differences, to warn when the plate is too thick to bend that far.
  let bend = 0;
  const step = span / G;
  for (let j = 1; j < G; j++) {
    for (let i = 1; i < G; i++) {
      const a = a0 + (spanA * i) / G, b = b0 + (spanB * j) / G;
      const s = surface(a, b)[0];
      const kA = Math.abs(surface(a + step, b)[0] + surface(a - step, b)[0] - 2 * s) / (step * step);
      const kB = Math.abs(surface(a, b + step)[0] + surface(a, b - step)[0] - 2 * s) / (step * step);
      bend = Math.max(bend, kA, kB);
    }
  }

  // Bending must not stretch the plate. A vertex that was `dist` from the footprint's middle is put where the
  // distance walked along the curved surface is `dist`, first across (a), then up (b).
  const keepSize = opts.keepSize !== false;
  const walk = (from, dist, slopeAt) => {
    const stepLen = span / 96;
    const dir = dist < 0 ? -1 : 1;
    let left = Math.abs(dist);
    let pos = from;
    for (let n = 0; n < 4000 && left > 0; n++) {
      const sl = slopeAt(pos + dir * stepLen * 0.5);
      const ds = stepLen * Math.sqrt(1 + sl * sl);
      if (ds >= left) { pos += dir * stepLen * (left / ds); break; }
      left -= ds;
      pos += dir * stepLen;
    }
    return pos;
  };
  const place = (a, b) => {
    if (!keepSize) return [a, b];
    const na = walk(ca, a - ca, (x) => surface(x, cb)[1]);
    const nb = walk(cb, b - cb, (y) => surface(na, y)[2]);
    return [na, nb];
  };

  const maxEdge = Number.isFinite(opts.maxEdge) && opts.maxEdge > 0 ? opts.maxEdge : span / 24;
  const fine = subdivideLongEdges(welded, maxEdge);
  const Q = fine.positions;
  const out = new Float64Array(Q.length);
  for (let i = 0; i < Q.length; i += 3) {
    const [a, b] = place(
      Q[i] * u[0] + Q[i + 1] * u[1] + Q[i + 2] * u[2],
      Q[i] * v[0] + Q[i + 1] * v[1] + Q[i + 2] * v[2],
    );
    const h = Q[i] * d[0] + Q[i + 1] * d[1] + Q[i + 2] * d[2] - h0;
    const s = surface(a, b);
    const nl = Math.hypot(s[1], s[2], 1);
    // Surface point, then up its normal by the vertex's height above the inner face.
    const na = a - (s[1] / nl) * h, nb = b - (s[2] / nl) * h, nh = s[0] + lift + h / nl;
    out[i] = na * u[0] + nb * v[0] + nh * d[0];
    out[i + 1] = na * u[1] + nb * v[1] + nh * d[1];
    out[i + 2] = na * u[2] + nb * v[2] + nh * d[2];
  }
  const after = manifoldReport(fine.indices);
  return {
    mesh: { positions: out, indices: fine.indices },
    stats: {
      curve,
      offset,
      thickness,
      footprint: [spanA, spanB],
      coverage: cover,
      standOff: { mean: gapSum / hits, max: gapMax },
      steepest: Math.atan(slopeMax) * (180 / Math.PI),
      sizeKept: keepSize,
      stretch: keepSize ? 1 : Math.sqrt(1 + slopeMax * slopeMax),
      tightestRadius: bend > 1e-9 ? 1 / bend : null,
      selfOverlapRisk: bend * thickness > 0.9,
      triangles: fine.indices.length / 3,
      vertices: out.length / 3,
      watertightBefore: before.watertight,
      watertight: after.watertight,
      boundaryEdges: after.boundaryEdges,
      nonManifoldEdges: after.nonManifoldEdges,
      grid: G,
      reach,
    },
  };
}

/**
 * Checks a fitted plate against the body: does any body surface lie in front of it along `outward` (then the body
 * pokes through or covers the plate), and how close does the body come? Works for thin single-sided cloth too,
 * because it never asks which way the body's faces point. `spacing` is the largest distance between test points.
 */
export function checkFit(mesh, outward, bvh, { spacing, reach, near = Infinity }) {
  const d = normalize(outward);
  const pts = subdivideLongEdges(mesh, spacing).positions;
  let overlapDepth = 0;
  let minGap = near;
  for (let i = 0; i < pts.length; i += 3) {
    const x = pts[i], y = pts[i + 1], z = pts[i + 2];
    const t = bvh.raycast(x + d[0] * reach, y + d[1] * reach, z + d[2] * reach, -d[0], -d[1], -d[2], reach);
    if (t >= 0) { if (reach - t > overlapDepth) overlapDepth = reach - t; continue; }
    const hit = bvh.closest(x, y, z, minGap);
    if (hit && hit.d < minGap) minGap = hit.d;
  }
  const overlapping = overlapDepth > 0;
  return {
    overlapping,
    minGap: overlapping ? 0 : Number.isFinite(minGap) ? minGap : null,
    overlapDepth,
    tolerance: spacing * 0.58,
    points: pts.length / 3,
  };
}

/** Triangles of a soup whose bounding box touches the box min..max. */
export function cropSoup(tris, min, max) {
  const keep = [];
  for (let o = 0; o < tris.length; o += 9) {
    let out = false;
    for (let k = 0; k < 3 && !out; k++) {
      const a = tris[o + k], b = tris[o + 3 + k], c = tris[o + 6 + k];
      out = Math.max(a, b, c) < min[k] || Math.min(a, b, c) > max[k];
    }
    if (!out) keep.push(o);
  }
  const res = new Float32Array(keep.length * 9);
  for (let i = 0; i < keep.length; i++) res.set(tris.subarray(keep[i], keep[i] + 9), i * 9);
  return res;
}

/** Indexed mesh back to a triangle soup. */
export function meshToSoup(mesh) {
  const out = new Float32Array(mesh.indices.length * 3);
  for (let i = 0; i < mesh.indices.length; i++) {
    const p = mesh.indices[i] * 3;
    out[i * 3] = mesh.positions[p];
    out[i * 3 + 1] = mesh.positions[p + 1];
    out[i * 3 + 2] = mesh.positions[p + 2];
  }
  return out;
}

/** Shifts a fitted mesh along `outward` by `amount`, in place. */
export function liftMesh(mesh, outward, amount) {
  const d = normalize(outward);
  for (let i = 0; i < mesh.positions.length; i += 3) {
    mesh.positions[i] += d[0] * amount;
    mesh.positions[i + 1] += d[1] * amount;
    mesh.positions[i + 2] += d[2] * amount;
  }
}
