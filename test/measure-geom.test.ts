import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore Plain browser module shared with the headless render page.
import { buildTriBvh, crossSection, meshClearance, pickLoop, sampleSurface } from '../web/measure-geom.js';

/** Closed cylinder standing on y = y0, faces pointing outward. */
function cylinder(r: number, h: number, n: number, cx = 0, cz = 0, y0 = 0): number[] {
  const t: number[] = [];
  const ring = Array.from({ length: n }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / n), cz + r * Math.sin((2 * Math.PI * i) / n)]);
  for (let i = 0; i < n; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % n];
    t.push(x0, y0, z0, x0, y0 + h, z0, x1, y0, z1, x1, y0, z1, x0, y0 + h, z0, x1, y0 + h, z1);
    t.push(cx, y0 + h, cz, x1, y0 + h, z1, x0, y0 + h, z0, cx, y0, cz, x0, y0, z0, x1, y0, z1);
  }
  return t;
}

/** Closed box, faces pointing outward. */
function box(min: number[], max: number[]): number[] {
  const [a, b, c] = min;
  const [d, e, f] = max;
  const v = [[a, b, c], [d, b, c], [d, e, c], [a, e, c], [a, b, f], [d, b, f], [d, e, f], [a, e, f]];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]];
  const t: number[] = [];
  for (const [i, j, k, l] of quads) t.push(...v[i], ...v[j], ...v[k], ...v[i], ...v[k], ...v[l]);
  return t;
}

test('girth of a cylinder is its circumference, on level and tilted cuts', () => {
  const tris = new Float32Array(cylinder(0.5, 2, 256));
  const level = crossSection(tris, [0, 1, 0], [0, 1, 0]);
  assert.equal(level.loops.length, 1);
  const loop = pickLoop(level, [0, 1, 0]);
  assert.equal(loop.closed, true);
  assert.ok(Math.abs(loop.contour - Math.PI) < 1e-3, `girth ${loop.contour}`);
  assert.ok(Math.abs(loop.tape - Math.PI) < 1e-3, `tape ${loop.tape}`);
  assert.ok(Math.abs(loop.extent[0] - 1) < 1e-3 && Math.abs(loop.extent[1] - 1) < 1e-3);

  // A cut tilted 45 degrees through a cylinder is an ellipse with half-axes r and r * sqrt(2).
  const tilted = pickLoop(crossSection(tris, [0, 1, 0], [0, 1, 1]), [0, 1, 0]);
  const a = 0.5 * Math.SQRT2, b = 0.5;
  const ramanujan = Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
  assert.equal(tilted.closed, true);
  assert.ok(Math.abs(tilted.contour - ramanujan) < 2e-3, `ellipse ${tilted.contour} vs ${ramanujan}`);
});

test('a cut through several parts gives one outline each, and "around" picks the one meant', () => {
  const tris = new Float32Array([...cylinder(0.5, 2, 128), ...cylinder(0.1, 2, 64, 1, 0)]);
  const section = crossSection(tris, [0, 1, 0], [0, 1, 0]);
  assert.equal(section.loops.length, 2);
  assert.ok(Math.abs(pickLoop(section, [0, 1, 0]).contour - Math.PI) < 2e-3);
  const arm = pickLoop(section, [0, 1, 0], [1.02, 1, 0.01]);
  assert.ok(Math.abs(arm.contour - 2 * Math.PI * 0.1) < 1e-3, `arm ${arm.contour}`);
  assert.ok(Math.abs(arm.center[0] - 1) < 1e-3);
  assert.equal(crossSection(tris, [0, 5, 0], [0, 1, 0]).loops.length, 0);
});

test('a dented outline has a longer girth than tape, and an open one reports its gap', () => {
  // L-shaped prism: the surface outline is 8, a tight tape round it is 4 + 2 * sqrt(2).
  const tris = new Float32Array([...box([0, 0, 0], [2, 1, 1]), ...box([0, 0, 1], [1, 1, 2])]);
  const outer = crossSection(tris, [0, 0.5, 0], [0, 1, 0]);
  const tape = Math.max(...outer.loops.map((l: { tape: number }) => l.tape));
  assert.ok(tape < 8);

  // Half a tube (open at the back): outline is half a circle plus the closing gap across.
  const half: number[] = [];
  const n = 64;
  for (let i = 0; i < n; i++) {
    const a0 = (Math.PI * i) / n, a1 = (Math.PI * (i + 1)) / n;
    const x0 = Math.cos(a0), z0 = Math.sin(a0), x1 = Math.cos(a1), z1 = Math.sin(a1);
    half.push(x0, 0, z0, x0, 2, z0, x1, 0, z1, x1, 0, z1, x0, 2, z0, x1, 2, z1);
  }
  const open = pickLoop(crossSection(new Float32Array(half), [0, 1, 0], [0, 1, 0]), [0, 1, 0]);
  assert.equal(open.closed, false);
  assert.equal(open.openEnds, 2);
  assert.ok(Math.abs(open.gap - 2) < 1e-3);
  assert.ok(Math.abs(open.contour - Math.PI) < 2e-3);
});

test('nearest-surface tree agrees with a brute-force search and knows inside from outside', () => {
  const tris = new Float32Array(cylinder(0.5, 2, 48));
  const bvh = buildTriBvh(tris);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 4 - 2;
  for (let i = 0; i < 200; i++) {
    const p = [rnd(), rnd() + 1, rnd()];
    const hit = bvh.closest(p[0], p[1], p[2]);
    // Exact distance to a closed cylinder of radius 0.5 between y = 0 and y = 2 (48 flat sides: allow their sag).
    const rad = Math.hypot(p[0], p[2]);
    const dr = rad - 0.5, dy = Math.max(-p[1], p[1] - 2);
    const exact = dr <= 0 && dy <= 0 ? Math.min(-dr, -dy) : Math.hypot(Math.max(dr, 0), Math.max(dy, 0));
    assert.ok(Math.abs(hit.d - exact) < 0.004, `point ${p} got ${hit.d}, expected ${exact}`);
    if (exact > 0.01) assert.equal(bvh.side(p[0], p[1], p[2], hit), dr <= 0 && dy <= 0 ? -1 : 1, `side of ${p}`);
  }
  assert.equal(bvh.closest(5, 5, 5, 0.5), null);
});

test('clearance reports a known gap, a known overlap, and an honest tolerance', () => {
  const body = new Float32Array(box([-0.5, 0, -0.5], [0.5, 2, 0.5]));
  const clear = meshClearance(new Float32Array(box([-0.2, 1, 0.51], [0.2, 1.3, 0.55])), body);
  assert.equal(clear.overlapping, false);
  assert.ok(Math.abs(clear.minGap - 0.01) < 1e-5, `gap ${clear.minGap}`);
  assert.ok(Math.abs(clear.gapPoints.b[2] - 0.5) < 1e-6);
  assert.ok(clear.tolerance > 0 && clear.tolerance < 0.005);

  const sunk = meshClearance(new Float32Array(box([-0.2, 1, 0.48], [0.2, 1.3, 0.55])), body);
  assert.equal(sunk.overlapping, true);
  assert.equal(sunk.minGap, 0);
  assert.ok(Math.abs(sunk.overlapDepth - 0.02) < 1e-5, `depth ${sunk.overlapDepth}`);
  assert.ok(sunk.insideFraction > 0.2 && sunk.insideFraction < 0.6);

  // A body saved inside-out (every face wound the other way) gives the same answers.
  const flipped = body.slice();
  for (let o = 0; o < flipped.length; o += 9) {
    for (let k = 0; k < 3; k++) { const t = flipped[o + 3 + k]; flipped[o + 3 + k] = flipped[o + 6 + k]; flipped[o + 6 + k] = t; }
  }
  const flippedClear = meshClearance(new Float32Array(box([-0.2, 1, 0.51], [0.2, 1.3, 0.55])), flipped);
  assert.equal(flippedClear.overlapping, false);
  assert.equal(flippedClear.insideOut.b, true);
  assert.ok(Math.abs(flippedClear.minGap - 0.01) < 1e-5);

  // A plate facing a round body: the true gap is at the middle of a big flat face, where the plate has no corner.
  const round = new Float32Array(cylinder(0.5, 2, 256));
  const facing = meshClearance(new Float32Array(box([-0.3, 0.8, 0.53], [0.3, 1.2, 0.56])), round);
  assert.equal(facing.overlapping, false);
  assert.ok(facing.minGap >= 0.03 - 1e-4 && facing.minGap <= 0.03 + facing.tolerance, `gap ${facing.minGap}`);

  // Far apart: still answers, and quickly.
  const far = meshClearance(new Float32Array(box([3, 0, 0], [3.2, 0.2, 0.2])), body);
  assert.ok(Math.abs(far.minGap - 2.5) < 1e-4);
});

test('surface samples are never further apart than the spacing reported', () => {
  const tris = new Float32Array(box([0, 0, 0], [1, 1, 1]));
  const fine = sampleSurface(tris, 0.05);
  assert.ok(fine.spacing <= 0.05 + 1e-9);
  assert.ok(fine.points.length / 3 > 2000);
  const capped = sampleSurface(tris, 0.0001, 5000);
  assert.ok(capped.points.length / 3 <= 5000 * 1.6);
  assert.ok(capped.spacing > 0.0001);
});
