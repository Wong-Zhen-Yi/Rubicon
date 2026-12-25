import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readGlbParts } from '../src/glb-join.ts';
import { rigGlbFile } from '../src/glb-rig.ts';
import { createMcpHandler } from '../src/mcp.ts';
import { ModelRenderSession } from '../src/model-render.ts';
import { bobHasPartLimits, evalBobPipe } from '../src/studio3d/engine.ts';
import { checkScriptFree, readOutlines, wrapPlateScript } from '../src/wrap-plate.ts';

const geom = () => import('../web/wrap-geom.js' as string);
const hasBob = await bobHasPartLimits();

/** Triangles of a lumpy tube along s, 9 numbers each: radius changes along it and round it. */
function lumpyTube(rings = 24, sides = 36): Float64Array {
  const at = (i: number, k: number) => {
    const s = i / rings;
    const a = (2 * Math.PI * k) / sides;
    const r = 0.1 + 0.03 * Math.sin(3 * s) + 0.012 * Math.cos(3 * a + s) + 0.01 * Math.sin(9 * s + 2 * a);
    return [r * Math.cos(a) + 0.02, r * Math.sin(a) - 0.01, s];
  };
  const out: number[] = [];
  for (let i = 0; i < rings; i++) {
    for (let k = 0; k < sides; k++) out.push(...at(i, k), ...at(i, k + 1), ...at(i + 1, k + 1), ...at(i, k), ...at(i + 1, k + 1), ...at(i + 1, k));
  }
  return Float64Array.from(out);
}

test('a wrapped shell clears every point of the body, touches it on every facet, and keeps an exact distance', async () => {
  const { fitShell, limbPoints, shellRings } = await geom();
  const stations = [0.1, 0.35, 0.6, 0.9];
  const body = lumpyTube();
  const fit = fitShell(body, { stations, facets: 10 });
  assert.equal(fit.angles.length, 10);
  const pts = limbPoints(body, stations);
  const rad = Math.PI / 180;
  fit.angles.forEach((a: number, k: number) => {
    let nearest = Infinity;
    for (let i = 0; i < pts.length; i += 3) {
      const s = pts[i + 2];
      let j = 0;
      while (j < stations.length - 2 && s > stations[j + 1]) j++;
      const f = (s - stations[j]) / (stations[j + 1] - stations[j]);
      const wall = fit.rows[j][k] * (1 - f) + fit.rows[j + 1][k] * f;
      nearest = Math.min(nearest, wall - ((pts[i] - fit.centre[0]) * Math.cos(a * rad) + (pts[i + 1] - fit.centre[1]) * Math.sin(a * rad)));
    }
    assert.ok(nearest > -1e-9, `facet ${a}: the body sticks out by ${-nearest}`);
    assert.ok(nearest < 1e-6, `facet ${a}: stands off by ${nearest}`);
  });
  // Every corner of the moved shell lies at the asked distance from the planes of its two facets.
  const by = 0.006;
  const rings = shellRings(fit.angles, stations, fit.rows, by, 0);
  for (const ring of rings) {
    let j = 0;
    while (j < stations.length - 2 && ring.s > stations[j + 1] + 1e-3) j++;
    ring.points.forEach(([u, v]: [number, number], k: number) => {
      for (const n of [k, (k + 1) % 10]) {
        const c = u * Math.cos(fit.angles[n] * rad) + v * Math.sin(fit.angles[n] * rad);
        const off = [j - 1, j, j + 1].filter((i) => i >= 0 && i < stations.length - 1).map((i) => {
          const m = (fit.rows[i + 1][n] - fit.rows[i][n]) / (stations[i + 1] - stations[i]);
          return Math.abs((c - fit.rows[i][n] - m * (ring.s - stations[i])) / Math.hypot(1, m) - by);
        });
        assert.ok(Math.min(...off) < 1e-9, `corner is ${Math.min(...off)} off`);
      }
    });
  }
  assert.equal(shellRings(fit.angles, stations, fit.rows, 40, 0), null, 'creases that would cross give no shell');
  assert.throws(() => fitShell(body, { stations: [3, 4], facets: 8 }), /No body surface/);
});

test('facet directions: even, own, and filled up where the shell would stay open', async () => {
  const { facetAngles } = await geom();
  assert.deepEqual(facetAngles({ facets: 4 }), [0, 90, 180, 270]);
  assert.deepEqual(facetAngles({ angles: [-45, 0, 45] }), [0, 45, 135, 225, 315]);
  assert.deepEqual(facetAngles({ angles: [0, 90, 180, 270, 359.99999999] }), [0, 90, 180, 270]);
  assert.throws(() => facetAngles({ angles: [0, 1, 90] }), /closer than 3/);
  assert.throws(() => facetAngles({ facets: 2 }), /3 to 48/);
});

test('many facets still close round an angular limb', async () => {
  const { fitShell, shellRings } = await geom();
  const box: number[] = [];
  const at = (k: number, s: number) => [0.2 * Math.cos((k * Math.PI) / 2 + 0.3) * (1 + 0.2 * s), 0.14 * Math.sin((k * Math.PI) / 2 + 0.3) * (1 + 0.2 * s), s];
  for (let k = 0; k < 4; k++) box.push(...at(k, 0), ...at(k + 1, 0), ...at(k + 1, 1), ...at(k, 0), ...at(k + 1, 1), ...at(k, 1));
  for (const facets of [8, 16, 24, 48]) {
    for (const rows of [1, 3]) {
      const stations = Array.from({ length: rows + 1 }, (_, i) => 0.1 + (0.8 * i) / rows);
      const fit = fitShell(box, { stations, facets, beyond: 0.01 });
      for (const by of [0.01, 0.02]) assert.ok(shellRings(fit.angles, stations, fit.rows, by, 0.001), `${facets} facets, ${rows} rows`);
      assert.ok(Math.max(...fit.rows.flat()) < 0.36, `${facets} facets stand off too far`);
    }
  }
});

test('without bones the limb is what runs round the line, and what is worn on it', async () => {
  const { aroundLine } = await geom();
  const tube = (r: number, u: number, sides = 6) => {
    const at = (k: number, s: number) => [u + r * Math.cos((2 * Math.PI * k) / sides), r * Math.sin((2 * Math.PI * k) / sides), s];
    return Array.from({ length: sides }, (_, k) => [...at(k, 0), ...at(k + 1, 0), ...at(k + 1, 1), ...at(k, 0), ...at(k + 1, 1), ...at(k, 1)]).flat();
  };
  const [arm, buckle, torso] = [tube(0.1, 0), tube(0.01, 0.08), tube(0.2, 0.35)];
  assert.equal(aroundLine([...arm, ...buckle, ...torso], 0.1, 0.9).length, arm.length + buckle.length);
  assert.equal(aroundLine(torso, 0.1, 0.9), null);
});

test('outlines are read in three forms, and a script changed by hand is never written over', () => {
  const tri = [[0, 0], [1, 0], [0, 1]];
  assert.deepEqual(readOutlines(undefined), []);
  assert.deepEqual(readOutlines(tri), [{ view: 'facing', points: tri, cut: false }]);
  assert.deepEqual(readOutlines({ view: 'side', points: tri, cut: true }), [{ view: 'side', points: tri, cut: true }]);
  assert.equal(readOutlines([{ points: tri }, { view: 'end', points: tri }]).length, 2);
  assert.throws(() => readOutlines([[0, 0], [1, 0]]), /at least 3 points/);
  assert.throws(() => readOutlines([{ points: tri, cut: 'true' }]), /true or false/);
  assert.throws(() => readOutlines([{ points: tri, hole: true }]), /unknown "hole"/);
  assert.throws(() => readOutlines([{ view: 'top', points: tri }]), /outline 1.*facing/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-wrap-script-'));
  try {
    const file = path.join(dir, 'plate.pipe');
    checkScriptFree(file);
    const ring = (s: number, r: number) => ({ s, points: [[r, -r], [r, r], [-r, r], [-r, -r]] as [number, number][] });
    const text = wrapPlateScript({ start: 0, end: 1, arc: [-90, 90], inner: [ring(-0.1, 1), ring(1.1, 1)], outer: [ring(-0.1, 1.1), ring(1.1, 1.1)], radius: 1.6 }, { name: 'plate', color: [0.5, 0.5, 0.5], outlines: [], about: [] });
    fs.writeFileSync(file, text);
    checkScriptFree(file);
    fs.writeFileSync(file, text.replace('0.55', '0.2'));
    assert.throws(() => checkScriptFree(file), /changed by hand/);
    fs.writeFileSync(file, 'a = box(1,1,1)\n');
    assert.throws(() => checkScriptFree(file), /something else/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wrap_3d_plate makes a faceted plate of even thickness round a bent limb', { skip: hasBob ? false : 'needs a Bob with loft(...)' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-wrap-'));
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    // "FootPlate": a body part with "plate" in its name must not be mistaken for the new plate.
    // A made-up leg: an oval that swells towards the back, with hip, knee, a twist bone and an ankle.
    const sections = [[0.08, 0.04, 0.045, 0], [0.18, 0.046, 0.054, 0.006], [0.3, 0.062, 0.076, 0.018], [0.4, 0.058, 0.066, 0.01], [0.48, 0.056, 0.062, 0], [0.7, 0.076, 0.082, 0], [0.9, 0.088, 0.094, 0]];
    const oval = ([, a, b, y]: number[]) => `[${Array.from({ length: 32 }, (_, i) => `(${(a * Math.cos((i * Math.PI) / 16)).toFixed(5)},${(b * Math.sin((i * Math.PI) / 16) + y).toFixed(5)})`).join(',')}]`;
    const raw = path.join(dir, 'raw.glb');
    const leg = path.join(dir, 'leg.glb');
    const built = await evalBobPipe({
      pipe: `Leg = loft([${sections.map(oval).join(',')}], z=[${sections.map((s) => s[0]).join(',')}])\nFootPlate = box(0.08,0.24,0.07,at=(0,-0.05,0.035))\n`,
      solid: true,
      outGlb: raw,
    });
    assert.ok(built.ok, built.error);
    await rigGlbFile(raw, {
      up: 'z',
      joints: [
        { name: 'Hip', position: [0, 0, 0.9] }, { name: 'Knee', parent: 'Hip', position: [0, 0, 0.48] },
        { name: 'ShinTwist', parent: 'Knee', position: [0, 0, 0.3] }, { name: 'Ankle', parent: 'Knee', position: [0, 0, 0.08] },
      ],
      bind: [{ parts: 'FootPlate', bone: 'Ankle' }, { parts: 'Leg', bones: ['Hip', 'Knee', 'ShinTwist'], blend: 0.06 }],
      clips: [{ name: 'Bent', tracks: { Hip: { rotation: [[0, -35, 0, 0], [1, -35, 0, 0]] }, Knee: { rotation: [[0, 60, 0, 0], [1, 60, 0, 0]] } } }],
    } as Parameters<typeof rigGlbFile>[1], leg);

    const handle = createMcpHandler(session);
    const call = async (args: Record<string, unknown>) => {
      const res = (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wrap_3d_plate', arguments: { path: leg, preview: false, ...args } } }))?.result as any;
      return { error: res.isError ? String(res.content[0].text) : null, out: res.isError ? null : JSON.parse(res.content[0].text), content: res.content };
    };

    const plate = path.join(dir, 'out', 'shin.glb');
    const first = await call({ output_path: plate, bone: 'Knee', animation: 'Bent', facets: 8, rows: 3, gap: 0.006, thickness: 0.004, preview: true });
    assert.equal(first.error, null);
    assert.equal(first.content[1].type, 'image');
    assert.ok(fs.existsSync(first.out.preview));
    assert.deepEqual(first.out.limb.bones, ['Knee', 'ShinTwist']);
    assert.equal(first.out.limb.toBone, 'Ankle');
    assert.equal(first.out.check.overlapping, false);
    assert.ok(Math.abs(first.out.check.minGap - 0.006) < 3e-4, `gap ${first.out.check.minGap}`);
    assert.match(first.out.quality, /Clears the body everywhere/);
    assert.equal(first.out.attachment.bone, 'Knee');

    // Each facet has its twin exactly one thickness behind it. y is along the limb, z the way the plate faces.
    const { json, bin } = readGlbParts(fs.readFileSync(plate));
    assert.equal(json.meshes.length, 1, 'only the plate is in the file, no helper shapes');
    const numbers = (index: number) => {
      const a = json.accessors[index];
      const start = (json.bufferViews[a.bufferView].byteOffset ?? 0) + (a.byteOffset ?? 0);
      const size = a.componentType === 5123 ? 2 : 4;
      return Array.from({ length: a.count * (a.type === 'VEC3' ? 3 : 1) }, (_, i) => {
        const o = start + i * size;
        return a.componentType === 5126 ? bin.readFloatLE(o) : size === 2 ? bin.readUInt16LE(o) : bin.readUInt32LE(o);
      });
    };
    const prim = json.meshes[0].primitives[0];
    const pos = numbers(prim.attributes.POSITION);
    const t = numbers(prim.indices).flatMap((i) => pos.slice(i * 3, i * 3 + 3));
    const planes: { n: number[]; d: number }[] = [];
    for (let i = 0; i < t.length; i += 9) {
      const e = [t[i + 3] - t[i], t[i + 4] - t[i + 1], t[i + 5] - t[i + 2]];
      const f = [t[i + 6] - t[i], t[i + 7] - t[i + 1], t[i + 8] - t[i + 2]];
      const c = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]];
      const area = Math.hypot(...c);
      if (area < 1e-5) continue;
      const n = c.map((x) => x / area);
      const cutFace = Math.abs(n[1]) > 0.9 || n[2] < -0.999;
      if (!cutFace) planes.push({ n, d: n[0] * t[i] + n[1] * t[i + 1] + n[2] * t[i + 2] });
    }
    assert.ok(planes.length > 20);
    for (const p of planes) {
      const twin = planes.filter((q) => q.n.every((x, k) => Math.abs(x + p.n[k]) < 1e-3)).map((q) => Math.abs(p.d + q.d));
      assert.ok(twin.some((d) => Math.abs(d - 0.004) < 5e-6), `thickness ${twin.join(', ')} at ${p.n.join(' ')}`);
    }

    // A closed sleeve with a slanted top and a notch, in the rest pose; the same file name may be written again.
    const sleeve = await call({
      output_path: plate, bone: 'Knee', animation: 'none', arc: 360, facets: 6,
      outline: [{ view: 'side', points: [[-0.2, 0.05], [0.2, 0.1], [0.2, 0.33], [-0.2, 0.33]] }, { view: 'facing', cut: true, points: [[-0.02, 0.15], [0.02, 0.15], [0, 0.22]] }],
    });
    assert.equal(sleeve.error, null);
    assert.equal(sleeve.out.check.overlapping, false);
    assert.ok(Math.abs(sleeve.out.size.along[1] - 0.33) < 1e-4);
    assert.ok(sleeve.out.size.out[0] < -0.06 && sleeve.out.size.out[1] > 0.05);

    // An outline that misses the plate leaves the last good file as it was.
    const before = fs.readFileSync(plate);
    const missed = await call({ output_path: plate, bone: 'Knee', outline: [[5, 5], [6, 5], [5, 6]] });
    assert.match(missed.error!, /Nothing of the plate|could not be built/);
    assert.ok(fs.readFileSync(plate).equals(before));
    assert.deepEqual(fs.readdirSync(path.dirname(plate)).filter((f) => f.includes('.tmp.')), []);

    // Two points instead of bones, and clear answers to wrong names.
    const free = await call({ output_path: path.join(dir, 'free.glb'), from: [0, 0.85, 0], to: [0, 0.5, 0], animation: 'none', facing: 'left' });
    assert.equal(free.error, null);
    assert.equal(free.out.attachment.bone, undefined);
    assert.equal(free.out.check.overlapping, false);
    assert.match((await call({ output_path: plate, bone: 'Elbow' })).error!, /"bone".*Elbow.*Knee/);
    assert.match((await call({ output_path: plate })).error!, /Give "bone"/);
    assert.match((await call({ output_path: plate, bone: 'Knee', gap: '0.02' })).error!, /"gap" must be a number/);
    const body = fs.readFileSync(leg);
    assert.match((await call({ output_path: leg, bone: 'Knee' })).error!, /one of the input files/);
    assert.ok(fs.readFileSync(leg).equals(body));
    fs.writeFileSync(path.join(dir, 'mine.glb'), 'mine');
    assert.match((await call({ output_path: path.join(dir, 'mine.glb'), bone: 'Knee' })).error!, /not made by this tool/);
    // A gap of nothing touches, which is what was asked for. A thigh is thicker than this stretch of it is long.
    const tight = await call({ output_path: path.join(dir, 'tight.glb'), bone: 'Hip', animation: 'none', gap: 0, start: 0.3, end: 0.5, arc: 360 });
    assert.equal(tight.error, null);
    assert.doesNotMatch(tight.out.quality, /NOT GOOD/);
    fs.appendFileSync(plate.replace('.glb', '.pipe'), 'extra = box(1,1,1)\n');
    assert.match((await call({ output_path: plate, bone: 'Knee' })).error!, /changed by hand/);
  } finally {
    await session.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a .pipe script can be inspected and measured like any model, with what Bob said about it', { skip: hasBob ? false : 'needs Bob' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pipe-model-'));
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    const file = path.join(dir, 'part.pipe');
    fs.writeFileSync(file, 'block = box(0.4,0.2,0.1) - cyl(0.03,1)\n');
    const seen = await session.inspect(file);
    assert.equal(seen.format, 'pipe');
    assert.deepEqual(seen.build?.open, []);
    assert.equal(seen.meta?.meshNames?.includes('block'), true);
    const { results } = await session.measure({ file, measurements: [{ type: 'size', mesh: 'block' }] }) as any;
    assert.ok(Math.abs(results[0].width - 0.4) < 1e-5 && Math.abs(results[0].height - 0.1) < 1e-5);
    fs.writeFileSync(file, 'block = box(0.4,\n');
    await assert.rejects(session.inspect(file), /line|error|expected/i);
    assert.deepEqual(fs.readdirSync(dir), ['part.pipe'], 'nothing is left beside the script');
  } finally {
    await session.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
