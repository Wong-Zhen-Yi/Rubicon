// Pure measuring geometry for the 3D tools: cross-section girth and mesh-to-mesh clearance on triangle soups.
// No three.js and no DOM, so it runs in the headless render page and in Node tests alike.
// A triangle soup is a Float32Array (or Float64Array) with 9 numbers per triangle: ax,ay,az, bx,by,bz, cx,cy,cz.

/** Axis-aligned bounds of a triangle soup: { min:[x,y,z], max:[x,y,z], diag }. */
export function soupBounds(tris) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = tris[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  if (!tris.length) return { min: [0, 0, 0], max: [0, 0, 0], diag: 0 };
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  return { min, max, diag };
}

function lexLess(ax, ay, az, bx, by, bz) {
  if (ax !== bx) return ax < bx;
  if (ay !== by) return ay < by;
  return az < bz;
}

/**
 * Cuts a triangle soup with the plane through `origin` with normal `normal`.
 * Returns a Float64Array of segments, 6 numbers each. Crossing points on an edge shared by two triangles come out
 * bit-identical, because each edge is always interpolated from its lexicographically smaller end.
 */
export function slicePlane(tris, origin, normal) {
  const nl = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const nx = normal[0] / nl, ny = normal[1] / nl, nz = normal[2] / nl;
  const ox = origin[0], oy = origin[1], oz = origin[2];
  const out = [];
  const d = [0, 0, 0];
  const hit = [0, 0, 0, 0, 0, 0];
  for (let t = 0; t < tris.length; t += 9) {
    for (let k = 0; k < 3; k++) {
      const s = (tris[t + k * 3] - ox) * nx + (tris[t + k * 3 + 1] - oy) * ny + (tris[t + k * 3 + 2] - oz) * nz;
      // A vertex exactly on the plane counts as just above it, so every crossing is a clean edge crossing.
      d[k] = s === 0 ? 1e-300 : s;
    }
    if ((d[0] > 0) === (d[1] > 0) && (d[1] > 0) === (d[2] > 0)) continue;
    let n = 0;
    for (let k = 0; k < 3 && n < 2; k++) {
      const j = (k + 1) % 3;
      if ((d[k] > 0) === (d[j] > 0)) continue;
      let a = t + k * 3, b = t + j * 3, da = d[k], db = d[j];
      if (!lexLess(tris[a], tris[a + 1], tris[a + 2], tris[b], tris[b + 1], tris[b + 2])) {
        const tmp = a; a = b; b = tmp;
        const td = da; da = db; db = td;
      }
      const f = da / (da - db);
      hit[n * 3] = tris[a] + (tris[b] - tris[a]) * f;
      hit[n * 3 + 1] = tris[a + 1] + (tris[b + 1] - tris[a + 1]) * f;
      hit[n * 3 + 2] = tris[a + 2] + (tris[b + 2] - tris[a + 2]) * f;
      n++;
    }
    if (n === 2) out.push(hit[0], hit[1], hit[2], hit[3], hit[4], hit[5]);
  }
  return Float64Array.from(out);
}

/** Perimeter of the convex hull of 2D points given as [[u, v], ...]. */
export function hullPerimeter(points) {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 2) return { perimeter: 0, hull: pts };
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  let perimeter = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    perimeter += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return { perimeter, hull };
}

function pointInConvex(hull, p) {
  if (hull.length < 3) return false;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) < 0) return false;
  }
  return true;
}

/**
 * Cross-section of a triangle soup on a plane, split into its separate outlines (torso, each arm, ...).
 * Each loop has: contour (length along the surface outline), tape (length of a tape pulled tight round it, the convex
 * hull), closed, gap (distance needed to close an open outline), segments, center [x,y,z], and extent (its two widths
 * in the plane). Loops are sorted longest first.
 */
export function crossSection(tris, origin, normal) {
  const segs = slicePlane(tris, origin, normal);
  const nl = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const n = [normal[0] / nl, normal[1] / nl, normal[2] / nl];
  // In-plane axes. For a level cut (normal = +Y) they are world X and world Z.
  const ref = Math.abs(n[1]) > 0.9 ? [0, 0, 1] : [0, 1, 0];
  let u = [ref[1] * n[2] - ref[2] * n[1], ref[2] * n[0] - ref[0] * n[2], ref[0] * n[1] - ref[1] * n[0]];
  const ul = Math.hypot(u[0], u[1], u[2]) || 1;
  u = [u[0] / ul, u[1] / ul, u[2] / ul];
  const v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];

  const nodeOf = new Map();
  const nodes = [];
  const parent = [];
  const degree = [];
  const find = (i) => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const node = (x, y, z) => {
    const key = `${x},${y},${z}`;
    let id = nodeOf.get(key);
    if (id === undefined) {
      id = nodes.length;
      nodeOf.set(key, id);
      nodes.push([x, y, z]);
      parent.push(id);
      degree.push(0);
    }
    return id;
  };
  const edges = [];
  for (let i = 0; i < segs.length; i += 6) {
    const a = node(segs[i], segs[i + 1], segs[i + 2]);
    const b = node(segs[i + 3], segs[i + 4], segs[i + 5]);
    if (a === b) continue;
    degree[a]++;
    degree[b]++;
    parent[find(a)] = find(b);
    edges.push([a, b, Math.hypot(segs[i] - segs[i + 3], segs[i + 1] - segs[i + 4], segs[i + 2] - segs[i + 5])]);
  }
  // Weld loose ends that almost touch (seams whose two sides were skinned or rounded a hair apart), so an outline
  // that is closed to the eye is not reported as open.
  const loose = [];
  for (let i = 0; i < nodes.length; i++) if (degree[i] === 1) loose.push(i);
  if (loose.length >= 2 && loose.length <= 4000) {
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of nodes) for (let k = 0; k < 3; k++) { if (p[k] < lo[k]) lo[k] = p[k]; if (p[k] > hi[k]) hi[k] = p[k]; }
    const weld = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 1e-4;
    for (let i = 0; i < loose.length; i++) {
      const a = loose[i];
      if (degree[a] !== 1) continue;
      let best = -1, bestD = weld;
      for (let j = i + 1; j < loose.length; j++) {
        const b = loose[j];
        if (degree[b] !== 1) continue;
        const d = Math.hypot(nodes[a][0] - nodes[b][0], nodes[a][1] - nodes[b][1], nodes[a][2] - nodes[b][2]);
        if (d <= bestD) { bestD = d; best = b; }
      }
      if (best >= 0) {
        degree[a]++;
        degree[best]++;
        parent[find(a)] = find(best);
        edges.push([a, best, bestD]);
      }
    }
  }
  const groups = new Map();
  const group = (root) => {
    let g = groups.get(root);
    if (!g) { g = { contour: 0, segments: 0, ids: [] }; groups.set(root, g); }
    return g;
  };
  for (const [a, , len] of edges) {
    const g = group(find(a));
    g.contour += len;
    g.segments++;
  }
  for (let i = 0; i < nodes.length; i++) if (degree[i] > 0) group(find(i)).ids.push(i);

  const loops = [];
  for (const g of groups.values()) {
    const ends = g.ids.filter((i) => degree[i] === 1);
    const closed = g.ids.every((i) => degree[i] === 2);
    const pts2 = g.ids.map((i) => {
      const p = nodes[i];
      const rx = p[0] - origin[0], ry = p[1] - origin[1], rz = p[2] - origin[2];
      return [rx * u[0] + ry * u[1] + rz * u[2], rx * v[0] + ry * v[1] + rz * v[2]];
    });
    const { perimeter, hull } = hullPerimeter(pts2);
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of pts2) {
      if (p[0] < minU) minU = p[0];
      if (p[0] > maxU) maxU = p[0];
      if (p[1] < minV) minV = p[1];
      if (p[1] > maxV) maxV = p[1];
    }
    const cu = (minU + maxU) / 2, cv = (minV + maxV) / 2;
    let gap = 0;
    if (!closed && ends.length === 2) {
      const a = nodes[ends[0]], b = nodes[ends[1]];
      gap = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    }
    loops.push({
      contour: g.contour,
      tape: perimeter,
      closed,
      gap,
      openEnds: ends.length,
      segments: g.segments,
      center: [origin[0] + u[0] * cu + v[0] * cv, origin[1] + u[1] * cu + v[1] * cv, origin[2] + u[2] * cu + v[2] * cv],
      extent: [maxU - minU, maxV - minV],
      hull,
      center2: [cu, cv],
    });
  }
  loops.sort((a, b) => b.contour - a.contour);
  return { loops, axes: { u, v }, segments: segs.length / 6 };
}

/**
 * Picks the outline a girth is about: the smallest one whose hull holds `around` (a 3D point), else the one whose
 * centre is nearest to it; with no `around`, the longest one.
 */
export function pickLoop(section, origin, around = null) {
  const { loops, axes } = section;
  if (!loops.length) return null;
  if (!around) return loops[0];
  const rx = around[0] - origin[0], ry = around[1] - origin[1], rz = around[2] - origin[2];
  const p = [rx * axes.u[0] + ry * axes.u[1] + rz * axes.u[2], rx * axes.v[0] + ry * axes.v[1] + rz * axes.v[2]];
  let best = null;
  for (const l of loops) {
    if (pointInConvex(l.hull, p) && (!best || l.tape < best.tape)) best = l;
  }
  if (best) return best;
  let bestD = Infinity;
  for (const l of loops) {
    const d = Math.hypot(l.center2[0] - p[0], l.center2[1] - p[1]);
    if (d < bestD) { bestD = d; best = l; }
  }
  return best;
}

// Three slightly tilted axes, both ways, so that rays do not run exactly along the faces of box-shaped parts.
const ENCLOSED_DIRS = [[0.98, 0.15, 0.13], [0.14, 0.98, 0.16], [0.13, 0.17, 0.977]].flatMap(([x, y, z]) => {
  const l = Math.hypot(x, y, z);
  return [[x / l, y / l, z / l], [-x / l, -y / l, -z / l]];
});

/**
 * Bounding-volume tree over a triangle soup for nearest-surface queries; a query costs about the same whether the
 * point is touching the surface or far from it.
 * `closest(x, y, z, limit)` returns { d, tri, q:[x,y,z] } or null when nothing lies within `limit`.
 * `side(x, y, z, hit)` returns +1 when the point is on the front (outward) side of the nearest surface, -1 behind it.
 */
export function buildTriBvh(tris, leafSize = 6) {
  const count = Math.floor(tris.length / 9);
  const order = new Int32Array(count);
  const cen = new Float32Array(count * 3);
  for (let t = 0; t < count; t++) {
    order[t] = t;
    const o = t * 9;
    cen[t * 3] = (tris[o] + tris[o + 3] + tris[o + 6]) / 3;
    cen[t * 3 + 1] = (tris[o + 1] + tris[o + 4] + tris[o + 7]) / 3;
    cen[t * 3 + 2] = (tris[o + 2] + tris[o + 5] + tris[o + 8]) / 3;
  }
  const maxNodes = Math.max(1, 2 * count);
  const box = new Float32Array(maxNodes * 6);
  // For an inner node a = left child and b = right child; for a leaf a = first slot in `order` and b = -(count).
  const na = new Int32Array(maxNodes);
  const nb = new Int32Array(maxNodes);
  let nodes = 0;
  if (count) {
    const stack = [[0, count, nodes++]];
    while (stack.length) {
      const [lo, hi, id] = stack.pop();
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
      for (let i = lo; i < hi; i++) {
        const t = order[i];
        const o = t * 9;
        for (let k = 0; k < 9; k += 3) {
          const x = tris[o + k], y = tris[o + k + 1], z = tris[o + k + 2];
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
          if (z < z0) z0 = z; if (z > z1) z1 = z;
        }
        const cx = cen[t * 3], cy = cen[t * 3 + 1], cz = cen[t * 3 + 2];
        if (cx < cx0) cx0 = cx; if (cx > cx1) cx1 = cx;
        if (cy < cy0) cy0 = cy; if (cy > cy1) cy1 = cy;
        if (cz < cz0) cz0 = cz; if (cz > cz1) cz1 = cz;
      }
      box.set([x0, y0, z0, x1, y1, z1], id * 6);
      const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
      const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
      const span = Math.max(ex, ey, ez);
      if (hi - lo <= leafSize || !(span > 0)) {
        na[id] = lo;
        nb[id] = -(hi - lo);
        continue;
      }
      const mid = [cx0 + ex / 2, cy0 + ey / 2, cz0 + ez / 2][axis];
      let i = lo, j = hi - 1;
      while (i <= j) {
        if (cen[order[i] * 3 + axis] < mid) i++;
        else { const tmp = order[i]; order[i] = order[j]; order[j] = tmp; j--; }
      }
      if (i === lo || i === hi) i = (lo + hi) >> 1;
      const left = nodes++;
      const right = nodes++;
      na[id] = left;
      nb[id] = right;
      stack.push([lo, i, left], [i, hi, right]);
    }
  }
  const q = [0, 0, 0];

  // Closest point on triangle `t` to p (Ericson, Real-Time Collision Detection 5.1.5). Writes q, returns squared distance.
  const closestOnTri = (t, px, py, pz) => {
    const o = t * 9;
    const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
    const abx = tris[o + 3] - ax, aby = tris[o + 4] - ay, abz = tris[o + 5] - az;
    const acx = tris[o + 6] - ax, acy = tris[o + 7] - ay, acz = tris[o + 8] - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    let v = 0, w = 0;
    if (d1 <= 0 && d2 <= 0) { v = 0; w = 0; } else {
      const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
      const d3 = abx * bpx + aby * bpy + abz * bpz;
      const d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0 && d4 <= d3) { v = 1; w = 0; } else {
        const vc = d1 * d4 - d3 * d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) { v = d1 / (d1 - d3 || 1); w = 0; } else {
          const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
          const d5 = abx * cpx + aby * cpy + abz * cpz;
          const d6 = acx * cpx + acy * cpy + acz * cpz;
          if (d6 >= 0 && d5 <= d6) { v = 0; w = 1; } else {
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) { v = 0; w = d2 / (d2 - d6 || 1); } else {
              const va = d3 * d6 - d5 * d4;
              if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                w = (d4 - d3) / ((d4 - d3) + (d5 - d6) || 1);
                v = 1 - w;
              } else {
                const denom = 1 / (va + vb + vc || 1);
                v = vb * denom;
                w = vc * denom;
              }
            }
          }
        }
      }
    }
    q[0] = ax + abx * v + acx * w;
    q[1] = ay + aby * v + acy * w;
    q[2] = az + abz * v + acz * w;
    const dx = px - q[0], dy = py - q[1], dz = pz - q[2];
    return dx * dx + dy * dy + dz * dz;
  };

  const boxDist2 = (id, px, py, pz) => {
    const o = id * 6;
    const dx = px < box[o] ? box[o] - px : px > box[o + 3] ? px - box[o + 3] : 0;
    const dy = py < box[o + 1] ? box[o + 1] - py : py > box[o + 4] ? py - box[o + 4] : 0;
    const dz = pz < box[o + 2] ? box[o + 2] - pz : pz > box[o + 5] ? pz - box[o + 5] : 0;
    return dx * dx + dy * dy + dz * dz;
  };

  const todo = new Int32Array(128);
  let rayFacing = 0;
  const closest = (px, py, pz, limit = Infinity) => {
    if (!count) return null;
    let best = limit === Infinity ? Infinity : limit * limit;
    let bestTri = -1;
    const bq = [0, 0, 0];
    let top = 0;
    todo[top++] = 0;
    while (top) {
      const id = todo[--top];
      if (boxDist2(id, px, py, pz) > best) continue;
      if (nb[id] < 0) {
        for (let i = na[id], end = na[id] - nb[id]; i < end; i++) {
          const d2 = closestOnTri(order[i], px, py, pz);
          if (d2 <= best) { best = d2; bestTri = order[i]; bq[0] = q[0]; bq[1] = q[1]; bq[2] = q[2]; }
        }
        continue;
      }
      // Go into the nearer child first, so the further one is usually pruned when it comes off the stack.
      const dl = boxDist2(na[id], px, py, pz), dr = boxDist2(nb[id], px, py, pz);
      if (dl < dr) { todo[top++] = nb[id]; todo[top++] = na[id]; } else { todo[top++] = na[id]; todo[top++] = nb[id]; }
    }
    return bestTri < 0 ? null : { d: Math.sqrt(best), tri: bestTri, q: bq };
  };

  const side = (px, py, pz, hit) => {
    // Add up the normals of every face that ties for nearest, so a point nearest to an edge or a corner is judged
    // by all the faces that meet there and not by whichever one was found first.
    const tol = hit.d * 1.002 + 1e-9;
    const tol2 = tol * tol;
    let sx = 0, sy = 0, sz = 0;
    let top = 0;
    todo[top++] = 0;
    while (top) {
      const id = todo[--top];
      if (boxDist2(id, px, py, pz) > tol2) continue;
      if (nb[id] >= 0) { todo[top++] = na[id]; todo[top++] = nb[id]; continue; }
      for (let i = na[id], end = na[id] - nb[id]; i < end; i++) {
        const t = order[i];
        if (closestOnTri(t, px, py, pz) > tol2) continue;
        const o = t * 9;
        const abx = tris[o + 3] - tris[o], aby = tris[o + 4] - tris[o + 1], abz = tris[o + 5] - tris[o + 2];
        const acx = tris[o + 6] - tris[o], acy = tris[o + 7] - tris[o + 1], acz = tris[o + 8] - tris[o + 2];
        const fx = aby * acz - abz * acy, fy = abz * acx - abx * acz, fz = abx * acy - aby * acx;
        const fl = Math.hypot(fx, fy, fz);
        if (!fl) continue;
        sx += fx / fl; sy += fy / fl; sz += fz / fl;
      }
    }
    const dot = (px - hit.q[0]) * sx + (py - hit.q[1]) * sy + (pz - hit.q[2]) * sz;
    return dot >= 0 ? 1 : -1;
  };

  /**
   * First hit of the ray from (ox, oy, oz) along unit direction (dx, dy, dz), both face sides counted.
   * Returns the distance along the ray, or -1 when nothing is hit within `tMax`.
   */
  const raycast = (ox, oy, oz, dx, dy, dz, tMax = Infinity) => {
    if (!count) return -1;
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    let best = tMax;
    let found = false;
    rayFacing = 0;
    let top = 0;
    todo[top++] = 0;
    while (top) {
      const id = todo[--top];
      const o = id * 6;
      let t0 = 0, t1 = best;
      let a = (box[o] - ox) * ix, b = (box[o + 3] - ox) * ix;
      if (a > b) { const t = a; a = b; b = t; }
      if (a > t0) t0 = a; if (b < t1) t1 = b;
      a = (box[o + 1] - oy) * iy; b = (box[o + 4] - oy) * iy;
      if (a > b) { const t = a; a = b; b = t; }
      if (a > t0) t0 = a; if (b < t1) t1 = b;
      a = (box[o + 2] - oz) * iz; b = (box[o + 5] - oz) * iz;
      if (a > b) { const t = a; a = b; b = t; }
      if (a > t0) t0 = a; if (b < t1) t1 = b;
      // NaN from 0 * Infinity (ray lying in a box face) compares false and so keeps the box, which is the safe side.
      if (t0 > t1) continue;
      if (nb[id] >= 0) { todo[top++] = na[id]; todo[top++] = nb[id]; continue; }
      for (let i = na[id], end = na[id] - nb[id]; i < end; i++) {
        const p = order[i] * 9;
        const e1x = tris[p + 3] - tris[p], e1y = tris[p + 4] - tris[p + 1], e1z = tris[p + 5] - tris[p + 2];
        const e2x = tris[p + 6] - tris[p], e2y = tris[p + 7] - tris[p + 1], e2z = tris[p + 8] - tris[p + 2];
        const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
        const det = e1x * hx + e1y * hy + e1z * hz;
        if (det > -1e-14 && det < 1e-14) continue;
        const f = 1 / det;
        const sx = ox - tris[p], sy = oy - tris[p + 1], sz = oz - tris[p + 2];
        const u = f * (sx * hx + sy * hy + sz * hz);
        if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = f * (dx * qx + dy * qy + dz * qz);
        if (v < 0 || u + v > 1) continue;
        const t = f * (e2x * qx + e2y * qy + e2z * qz);
        // det > 0 means the ray meets the front of the face, det < 0 its back.
        if (t >= 0 && t < best) { best = t; found = true; rayFacing = det > 0 ? 1 : -1; }
      }
    }
    return found ? best : -1;
  };

  /**
   * True when a point really lies within the surface: in at least 4 of 6 directions the first face met is seen from
   * its back. Tells a point inside a body from one that is only behind the edge of an open sheet (hem, cape, hair).
   */
  const enclosed = (px, py, pz, flip = 1) => {
    let yes = 0;
    for (let k = 0; k < 6; k++) {
      const r = ENCLOSED_DIRS[k];
      raycast(px, py, pz, r[0], r[1], r[2]);
      if (rayFacing * flip < 0) yes++;
      if (yes >= 4) return true;
      if (yes + (5 - k) < 4) return false;
    }
    return false;
  };

  return { closest, side, raycast, enclosed, count, nodes };
}

/**
 * Points spread over the surface of a triangle soup so that no surface point is further than about 0.58 x spacing
 * from one of them. Returns { points: Float32Array, spacing } where spacing may be larger than asked for when the
 * request would exceed `maxSamples`.
 */
export function sampleSurface(tris, spacing, maxSamples = 120_000) {
  const count = Math.floor(tris.length / 9);
  const edge = new Float32Array(count);
  for (let t = 0; t < count; t++) {
    const o = t * 9;
    edge[t] = Math.max(
      Math.hypot(tris[o + 3] - tris[o], tris[o + 4] - tris[o + 1], tris[o + 5] - tris[o + 2]),
      Math.hypot(tris[o + 6] - tris[o + 3], tris[o + 7] - tris[o + 4], tris[o + 8] - tris[o + 5]),
      Math.hypot(tris[o] - tris[o + 6], tris[o + 1] - tris[o + 7], tris[o + 2] - tris[o + 8]),
    );
  }
  const total = (s) => {
    let n = 0;
    for (let t = 0; t < count; t++) {
      const k = Math.max(1, Math.ceil(edge[t] / s));
      n += ((k + 1) * (k + 2)) / 2;
    }
    return n;
  };
  let s = Math.max(spacing, 1e-9);
  let coarsest = 0;
  for (let t = 0; t < count; t++) if (edge[t] > coarsest) coarsest = edge[t];
  for (let i = 0; i < 40 && total(s) > maxSamples && s < coarsest; i++) s *= 1.25;
  // When even one point per corner is too many, the real spacing is the longest edge, not what was asked for.
  const points = new Float32Array(total(s) * 3);
  let n = 0;
  let worst = 0;
  for (let t = 0; t < count; t++) {
    const o = t * 9;
    const k = Math.max(1, Math.ceil(edge[t] / s));
    if (edge[t] / k > worst) worst = edge[t] / k;
    for (let i = 0; i <= k; i++) {
      for (let j = 0; j <= k - i; j++) {
        const b = i / k, c = j / k, a = 1 - b - c;
        points[n++] = tris[o] * a + tris[o + 3] * b + tris[o + 6] * c;
        points[n++] = tris[o + 1] * a + tris[o + 4] * b + tris[o + 7] * c;
        points[n++] = tris[o + 2] * a + tris[o + 5] * b + tris[o + 8] * c;
      }
    }
  }
  return { points, spacing: worst };
}

/**
 * Smallest gap or deepest overlap between soup A (the part, e.g. an armour plate) and soup B (the body).
 * A's surface is sampled every `spacing` and each sample is measured to B's exact triangles; B's corners near A are
 * then measured to A's exact triangles. A sample counts as inside B when it lies behind B's nearest faces and most
 * directions from it meet B from within, so the loose edge of a single-sided sheet does not read as overlap.
 */
/** Six times the signed volume of a soup: negative when its faces point inward (inside-out winding). */
export function signedVolume6(tris) {
  let v = 0;
  for (let o = 0; o < tris.length; o += 9) {
    v += tris[o] * (tris[o + 4] * tris[o + 8] - tris[o + 5] * tris[o + 7])
      - tris[o + 1] * (tris[o + 3] * tris[o + 8] - tris[o + 5] * tris[o + 6])
      + tris[o + 2] * (tris[o + 3] * tris[o + 7] - tris[o + 4] * tris[o + 6]);
  }
  return v;
}

export function meshClearance(a, b, { spacing = 0, maxSamples = 120_000, maxOverlap = 0 } = {}) {
  // A mesh saved inside-out would read as "everything overlaps", so its sense of inside is turned round.
  const flipA = signedVolume6(a) < 0 ? -1 : 1;
  const flipB = signedVolume6(b) < 0 ? -1 : 1;
  const ba = soupBounds(a);
  const bb = soupBounds(b);
  if (!a.length || !b.length) throw new Error('Both meshes need triangles.');
  const wantSpacing = spacing > 0 ? spacing : ba.diag / 150;
  const { points, spacing: usedSpacing } = sampleSurface(a, wantSpacing, maxSamples);
  const depthLimit = maxOverlap > 0 ? maxOverlap : 0.5 * Math.min(ba.diag, bb.diag);
  const gridB = buildTriBvh(b);
  let minGap = Infinity;
  let gapA = null, gapB = null;
  let depth = 0;
  let deepA = null, deepB = null;
  let inside = 0;
  let tooDeep = 0;
  const samples = points.length / 3;
  for (let i = 0; i < points.length; i += 3) {
    const px = points[i], py = points[i + 1], pz = points[i + 2];
    const hit = gridB.closest(px, py, pz, Math.max(minGap, depthLimit));
    if (!hit) continue;
    if (gridB.side(px, py, pz, hit) * flipB < 0 && gridB.enclosed(px, py, pz, flipB)) {
      if (hit.d > depthLimit) { tooDeep++; continue; }
      inside++;
      if (hit.d > depth) { depth = hit.d; deepA = [px, py, pz]; deepB = hit.q.slice(); }
    } else if (hit.d < minGap) {
      minGap = hit.d;
      gapA = [px, py, pz];
      gapB = hit.q.slice();
    }
  }
  // Second pass, the other way round: B's corners close to A against A's exact faces.
  const gridA = buildTriBvh(a);
  let bInside = 0;
  let bDepth = 0;
  let bChecked = 0;
  const reach = Number.isFinite(minGap) ? minGap : depthLimit;
  for (let i = 0; i < b.length; i += 3) {
    const px = b[i], py = b[i + 1], pz = b[i + 2];
    if (px < ba.min[0] - reach || px > ba.max[0] + reach || py < ba.min[1] - reach || py > ba.max[1] + reach
      || pz < ba.min[2] - reach || pz > ba.max[2] + reach) continue;
    bChecked++;
    const hit = gridA.closest(px, py, pz, reach);
    if (!hit) continue;
    if (gridA.side(px, py, pz, hit) * flipA < 0 && gridA.enclosed(px, py, pz, flipA)) {
      bInside++;
      if (hit.d > bDepth) bDepth = hit.d;
    } else if (hit.d < minGap) {
      minGap = hit.d;
      gapA = hit.q.slice();
      gapB = [px, py, pz];
    }
  }
  const overlapping = inside > 0 || bInside > 0;
  return {
    overlapping,
    minGap: overlapping ? 0 : (Number.isFinite(minGap) ? minGap : null),
    gapPoints: !overlapping && gapA ? { a: gapA, b: gapB } : null,
    overlapDepth: depth,
    overlapPoints: deepA ? { a: deepA, b: deepB } : null,
    insideFraction: samples ? inside / samples : 0,
    bCornersInsideA: bInside,
    bCornerDepth: bDepth,
    samples,
    bCornersChecked: bChecked,
    spacing: usedSpacing,
    tolerance: usedSpacing * 0.58,
    depthLimit,
    ignoredDeepSamples: tooDeep,
    insideOut: { a: flipA < 0, b: flipB < 0 },
  };
}
