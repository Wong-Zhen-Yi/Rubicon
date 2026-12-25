import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { rigGlb, rigGlbFile, type RigSpec } from '../src/glb-rig.ts';
import { createMcpHandler } from '../src/mcp.ts';
import { ModelRenderSession } from '../src/model-render.ts';
import { cleanupStack } from './cleanup.ts';
import { glb } from './model-fixtures.ts';

type V3 = [number, number, number];

/** A square bar standing on `y0`, `rings` cuts along its length, as Bob writes one: flat corners, no index sharing. */
function bar(half: number, y0: number, y1: number, rings: number): number[] {
  const out: number[] = [];
  const corner = (k: number, y: number): V3 => [[-half, y, -half], [half, y, -half], [half, y, half], [-half, y, half]][k % 4] as V3;
  for (let r = 0; r < rings; r++) {
    const a = y0 + ((y1 - y0) * r) / rings;
    const b = y0 + ((y1 - y0) * (r + 1)) / rings;
    for (let k = 0; k < 4; k++) out.push(...corner(k, a), ...corner(k, b), ...corner(k + 1, b), ...corner(k, a), ...corner(k + 1, b), ...corner(k + 1, a));
  }
  return out;
}

interface Piece { name: string; points: number[]; node?: object; own?: number[]; material?: object }

/** Several made-up parts in one .glb. */
function model(pieces: Piece[], extra: object = {}): Buffer {
  const chunks: Buffer[] = [];
  const bufferViews: object[] = [];
  const accessors: object[] = [];
  let at = 0;
  const add = (values: number[], range: boolean) => {
    const raw = Buffer.from(Float32Array.from(values).buffer);
    bufferViews.push({ buffer: 0, byteOffset: at, byteLength: raw.length });
    chunks.push(raw);
    at += raw.length;
    const axis = (k: number) => values.filter((_, i) => i % 3 === k);
    accessors.push({
      bufferView: bufferViews.length - 1, componentType: 5126, count: values.length / 3, type: 'VEC3',
      ...(range ? { min: [0, 1, 2].map((k) => Math.min(...axis(k))), max: [0, 1, 2].map((k) => Math.max(...axis(k))) } : {}),
    });
    return accessors.length - 1;
  };
  const meshes = pieces.map((p) => ({ name: p.name, primitives: [{ attributes: { POSITION: add(p.points, true), ...(p.own ? { _BOB_OWN: add(p.own, false) } : {}) }, material: 0 }] }));
  return glb({
    asset: { version: '2.0' }, scene: 0,
    scenes: [{ nodes: pieces.map((_, i) => i) }],
    nodes: pieces.map((p, i) => ({ name: p.name, mesh: i, ...p.node })),
    meshes, materials: [pieces.find((p) => p.material)?.material ?? { doubleSided: true }],
    accessors, bufferViews, buffers: [{ byteLength: at }], ...extra,
  }, Buffer.concat(chunks));
}

const ARM = (): Buffer => model([
  { name: 'lower', points: bar(0.1, 0, 0.9, 1) },
  { name: 'sleeve', points: bar(0.08, 0.5, 1.5, 20) },
  // Stored a metre too low and lifted by its node, as many exporters do.
  { name: 'upper', points: bar(0.1, 0.1, 1, 1), node: { translation: [0, 1, 0] } },
]);

const RIG: RigSpec = {
  joints: [{ name: 'elbow', parent: 'shoulder', position: [0, 1, 0] }, { name: 'shoulder', position: [0, 0, 0] }],
  bind: [{ parts: 'sleeve', bones: ['shoulder', 'elbow'], blend: 0.4 }, { parts: 'upper', bone: 'elbow' }, { parts: '*', bone: 'shoulder' }],
  clips: [{ name: 'bend', tracks: { elbow: { rotation: [[0, 0, 0, 0], [1, 0, 0, 90]] } } }],
};

// ---------- A separate, small reader that poses the file, so the tool isn't checked with its own maths ----------

function open(bytes: Buffer) {
  const size = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.subarray(20, 20 + size).toString('utf8'));
  const bin = bytes.subarray(28 + size);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const read = (i: number): number[][] => {
    const a = json.accessors[i];
    const v = json.bufferViews[a.bufferView];
    const n = { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 }[a.type as string]!;
    const w = a.componentType === 5126 ? 4 : 1;
    const from = v.byteOffset + (a.byteOffset ?? 0);
    assert.ok(from % 4 === 0 && from + a.count * n * w <= bin.length);
    return Array.from({ length: a.count }, (_, r) => Array.from({ length: n }, (_x, k) => (w === 4 ? bin.readFloatLE(from + (r * n + k) * 4) : bin[from + r * n + k])));
  };
  return { json, read };
}

const turn = ([x, y, z, w]: number[], p: number[]): V3 => {
  const t = [2 * (y * p[2] - z * p[1]), 2 * (z * p[0] - x * p[2]), 2 * (x * p[1] - y * p[0])];
  return [p[0] + w * t[0] + y * t[2] - z * t[1], p[1] + w * t[1] + z * t[0] - x * t[2], p[2] + w * t[2] + x * t[1] - y * t[0]];
};

/** Every vertex of `part` with `clip` at `time` (or at rest), from skin, weights and keys as the glTF standard defines them. */
function posed(bytes: Buffer, part: string, clip?: string, time = 0): V3[] {
  const { json, read } = open(bytes);
  const trs = json.nodes.map((n: any) => ({ t: n.translation ?? [0, 0, 0], r: n.rotation ?? [0, 0, 0, 1], s: n.scale ?? [1, 1, 1] }));
  if (clip) {
    const anim = json.animations.find((a: any) => a.name === clip);
    for (const c of anim.channels) {
      const s = anim.samplers[c.sampler];
      const times = read(s.input).map((x) => x[0]);
      const values = read(s.output);
      const next = times.findIndex((x) => x >= time);
      const i = next < 0 ? times.length - 1 : next;
      const f = i === 0 || next < 0 ? 1 : (time - times[i - 1]) / (times[i] - times[i - 1]);
      const from = values[Math.max(0, i - 1)];
      let v = values[i].map((x, k) => (s.interpolation === 'STEP' ? (f < 1 ? from[k] : x) : from[k] + (x - from[k]) * f));
      if (c.target.path === 'rotation') { const l = Math.hypot(...v); v = v.map((x) => x / l); }
      trs[c.target.node][{ rotation: 'r', translation: 't', scale: 's' }[c.target.path as string]!] = v;
    }
  }
  const parent = new Map<number, number>();
  json.nodes.forEach((n: any, i: number) => n.children?.forEach((c: number) => parent.set(c, i)));
  const toWorld = (node: number, p: number[]): V3 => {
    let q = p;
    for (let n: number | undefined = node; n !== undefined; n = parent.get(n)) {
      const { t, r, s } = trs[n];
      const m = turn(r, [q[0] * s[0], q[1] * s[1], q[2] * s[2]]);
      q = [m[0] + t[0], m[1] + t[1], m[2] + t[2]];
    }
    return q as V3;
  };
  const node = json.nodes.findIndex((n: any) => n.name === part);
  const prim = json.meshes[json.nodes[node].mesh].primitives[0];
  const points = read(prim.attributes.POSITION);
  if (json.nodes[node].skin === undefined) return points.map((p) => toWorld(node, p));
  const skin = json.skins[json.nodes[node].skin];
  const ibm = read(skin.inverseBindMatrices);
  const joints = read(prim.attributes.JOINTS_0);
  const weights = read(prim.attributes.WEIGHTS_0);
  return points.map((p, i) => {
    const out: V3 = [0, 0, 0];
    assert.ok(Math.abs(weights[i].reduce((a, b) => a + b, 0) - 1) < 1e-5, 'weights add up to 1');
    weights[i].forEach((w, k) => {
      if (!w) return;
      const m = ibm[joints[i][k]];
      const local = [0, 1, 2].map((a) => m[a] * p[0] + m[4 + a] * p[1] + m[8 + a] * p[2] + m[12 + a]);
      toWorld(skin.joints[joints[i][k]], local).forEach((v, a) => { out[a] += v * w; });
    });
    return out;
  });
}

const near = (a: number[][], b: number[][], tol = 1e-5) => {
  assert.equal(a.length, b.length);
  a.forEach((p, i) => p.forEach((v, k) => assert.ok(Math.abs(v - b[i][k]) < tol, `point ${i}: ${p} is not ${b[i]}`)));
};

test('a rigged model looks the same at rest, and its clip turns each part about its joint', () => {
  const before = ARM();
  const { glb: after, report } = rigGlb(before, RIG);
  for (const part of ['lower', 'sleeve', 'upper']) near(posed(after, part), posed(before, part));
  // The upper bar turns a quarter round (0, 1, 0): x becomes 1 - y ... and the lower one stays.
  near(posed(after, 'upper', 'bend', 1), posed(before, 'upper').map(([x, y, z]) => [-(y - 1), x + 1, z]));
  near(posed(after, 'lower', 'bend', 1), posed(before, 'lower'));
  // The sleeve follows one joint at each end and changes over gradually between.
  const rest = posed(before, 'sleeve');
  const bent = posed(after, 'sleeve', 'bend', 1);
  rest.forEach(([x, y, z], i) => {
    if (y <= 0.8) near([bent[i]], [[x, y, z]]);
    if (y >= 1.2) near([bent[i]], [[-(y - 1), x + 1, z]]);
  });
  const middle = bent.filter((_, i) => Math.abs(rest[i][1] - 1) < 0.01);
  assert.ok(middle.length && middle.every((p) => p[0] < 0.09 && p[0] > -0.09));
  assert.deepEqual(report.joints, [{ name: 'shoulder', parent: null, position: [0, 0, 0] }, { name: 'elbow', parent: 'shoulder', position: [0, 1, 0] }]);
  assert.deepEqual(report.parts.map((p) => [p.name, p.bones.join()]), [['lower', 'shoulder'], ['sleeve', 'shoulder,elbow'], ['upper', 'elbow']]);
  assert.ok(report.parts[1].blendedVertices! > 0);
  assert.deepEqual(report.clips, [{ name: 'bend', duration: 1, joints: ['elbow'], status: 'added' }]);
  assert.deepEqual(report.warnings, []);
});

test('positions and turns can be given in the axes of a Bob script', () => {
  const { glb: out, report } = rigGlb(ARM(), {
    up: 'z',
    joints: [{ name: 'shoulder', position: [0, 0, 0] }, { name: 'elbow', parent: 'shoulder', position: [0, 0, 1] }],
    bind: [{ parts: ['upper'], bone: 'elbow' }, { parts: '*', bone: 'shoulder' }],
    // Bob: x stays, z is up. Turning +90 about y takes up (z) to +x; moving along y goes to -z in the file.
    clips: [{ name: 'go', tracks: { elbow: { rotation: [[0, 0, 90, 0]], move: [[0, 0, 2, 0]] } } }],
  });
  near(posed(out, 'upper', 'go'), posed(ARM(), 'upper').map(([x, y, z]) => [y - 1, 1 - x, z - 2]));
  assert.deepEqual(report.joints[1].position, [0, 0, 1]);
  assert.deepEqual(report.bounds, { min: [-0.1, -0.1, 0], max: [0.1, 0.1, 2] });
});

test('a key pair 360 degrees apart is one full turn, smooth clips ease, step clips jump', () => {
  const make = (ease: 'linear' | 'smooth' | 'step', to: number) => rigGlb(ARM(), { ...RIG, clips: [{ name: 'c', ease, tracks: { elbow: { rotation: [[0, 0, 0, 0], [4, 0, 0, to]] } } }] }).glb;
  const tip = (b: Buffer, t: number) => { const p = posed(b, 'upper', 'c', t)[1]; return Math.atan2(-(p[0] + 0.1 * 0), p[1] - 1); };
  const angle = (b: Buffer, t: number) => ((((tip(b, t) - tip(b, 0)) * 180) / Math.PI) + 720) % 360;
  const spin = make('linear', 360);
  for (const [t, deg] of [[1, 90], [2, 180], [3, 270]]) assert.ok(Math.abs(angle(spin, t) - deg) < 0.01, `${angle(spin, t)}`);
  const smooth = make('smooth', 90);
  assert.ok(Math.abs(angle(smooth, 2) - 45) < 0.1 && Math.abs(angle(smooth, 1) - 90 * 0.15625) < 0.1);
  const step = make('step', 90);
  assert.ok(angle(step, 3.9) < 0.01 && Math.abs(angle(step, 4) - 90) < 0.01);
});

test('clips can be added, read, merged, replaced and removed without the file growing', () => {
  const first = rigGlb(ARM(), RIG).glb;
  const walk = { name: 'walk', tracks: { shoulder: { rotation: [[0, 10, 20, 30], [1, -40, 5, 60]], move: [[0, 0, 0, 0], [1, 0, 0.5, 0]] }, elbow: { scale: [[0, 1], [1, 2]] } } };
  const second = rigGlb(first, { clips: [walk], read_clips: ['walk'] });
  assert.deepEqual(second.report.clips.map((c) => [c.name, c.status]), [['bend', undefined], ['walk', 'added']]);
  // What comes back can be sent again and gives the same motion.
  const read = second.report.readClips![0];
  assert.deepEqual(read.tracks.elbow.scale, [[0, 1, 1, 1], [1, 2, 2, 2]]);
  assert.deepEqual(read.tracks.shoulder.rotation![0], [0, 10, 20, 30]);
  assert.deepEqual(read.tracks.shoulder.rotation!.at(-1), [1, -40, 5, 60]);
  const again = rigGlb(second.glb, { clips: [read] });
  assert.equal(again.report.clips[1].status, 'replaced');
  near(posed(again.glb, 'upper', 'walk', 0.4), posed(second.glb, 'upper', 'walk', 0.4), 1e-4);

  const merged = rigGlb(second.glb, { clips: [{ name: 'walk', mode: 'merge', tracks: { elbow: { scale: [[0, 3]] } } }], read_clips: ['walk'] });
  assert.equal(merged.report.clips[1].status, 'merged');
  assert.deepEqual(merged.report.readClips![0].tracks.elbow.scale, [[0, 3, 3, 3]]);
  assert.deepEqual(merged.report.readClips![0].tracks.shoulder, read.tracks.shoulder);

  let file = second.glb;
  for (let i = 0; i < 5; i++) file = rigGlb(file, { clips: [walk] }).glb;
  assert.equal(file.length, second.glb.length);
  const removed = rigGlb(file, { remove_clips: ['walk'] });
  assert.deepEqual(removed.report.removedClips, ['walk']);
  assert.equal(removed.glb.length, first.length);
});

test('a file can be rigged again from scratch, and shared or moved meshes keep their place', () => {
  const once = rigGlb(ARM(), RIG).glb;
  const twice = rigGlb(once, { ...RIG, replace_rig: true });
  assert.equal(twice.glb.length, once.length);
  for (const part of ['lower', 'sleeve', 'upper']) near(posed(twice.glb, part, 'bend', 1), posed(once, part, 'bend', 1));

  // Two parts drawn from one mesh, one of them turned and doubled in size.
  const pair = model([{ name: 'left', points: bar(0.1, 0, 1, 1) }]);
  const { json } = open(pair);
  json.nodes.push({ name: 'right', mesh: 0, translation: [2, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], scale: [2, 2, 2] });
  json.scenes[0].nodes.push(1);
  const both = glb(json, pair.subarray(28 + pair.readUInt32LE(12)));
  const rigged = rigGlb(both, { joints: [{ name: 'a', position: [0, 0, 0] }, { name: 'b', position: 'part:right' }], bind: [{ parts: 'left', bone: 'a' }, { parts: 'right', bone: 'b' }], clips: [{ name: 'c', tracks: { b: { move: [[0, 1, 0, 0]] } } }] });
  near(posed(rigged.glb, 'left', 'c'), posed(both, 'left'));
  near(posed(rigged.glb, 'right', 'c'), posed(both, 'right').map(([x, y, z]) => [x + 1, y, z]));
  assert.deepEqual(rigged.report.joints[1].position, [1, 0, 0]);
});

test('mistakes get a reason that says what to change', () => {
  const j = RIG.joints!;
  const bad: [RigSpec, RegExp][] = [
    [{ joints: j }, /"joints" needs "bind" too/],
    [{ bind: RIG.bind }, /"bind" needs "joints"/],
    [{ ...RIG, joints: [...j, { name: 'elbow', position: [0, 0, 0] }] }, /Two joints are called "elbow"/],
    [{ ...RIG, joints: [{ name: 'a b', position: [0, 0, 0] }] }, /letters, digits/],
    [{ ...RIG, joints: [{ name: 'upper', position: [0, 0, 0] }] }, /already the name of a part.*upper_joint/],
    [{ ...RIG, joints: [{ name: 'elbow', parent: 'hip', position: [0, 1, 0] }] }, /hangs from "hip", which is not in the list/],
    [{ ...RIG, joints: [{ name: 'a', parent: 'b', position: [0, 0, 0] }, { name: 'b', parent: 'a', position: [0, 0, 0] }] }, /in a circle: a -> b -> a/],
    [{ ...RIG, joints: [{ name: 'shoulder', position: [0, 0] as never }] }, /three numbers/],
    [{ ...RIG, bind: [{ parts: 'uper', bone: 'elbow' }] }, /no part is called "uper"\. Parts: lower, sleeve, upper/],
    [{ ...RIG, bind: [{ parts: 'upper', bone: 'wrist' }] }, /"wrist", which is not in "joints"/],
    [{ ...RIG, bind: [{ parts: 'upper', bone: 'elbow' }] }, /not bound to any joint: lower, sleeve/],
    [{ ...RIG, bind: [{ parts: '*', bone: 'elbow', bones: ['elbow', 'shoulder'] }] }, /either "bone" .* or "bones"/],
    [{ ...RIG, bind: [{ parts: '*', bones: ['shoulder', 'elbow'], blend: 0 }] }, /"blend" must be a width above 0/],
    [{ ...RIG, bind: [{ parts: '*', bones: ['elbow', 'shoulder'], by: 'joint' }] }, /needs "bones" to be a chain/],
    [{ ...RIG, clips: [{ name: 'c', tracks: { knee: { rotation: [[0, 0, 0, 0]] } } }] }, /moves "knee", which is not a joint.*shoulder, elbow/],
    [{ ...RIG, clips: [{ name: 'c', tracks: { elbow: { rotation: [[0, 0, 0]] } } }] }, /key 1 must be \[time, x, y, z\]/],
    [{ ...RIG, clips: [{ name: 'c', tracks: { elbow: { rotation: [[1, 0, 0, 0], [0.5, 0, 0, 9]] } } }] }, /key 2 is at 0\.5 s, not later/],
    [{ ...RIG, clips: [{ name: 'c', tracks: { upper: { move: [[0, 0, 0, 0]] } } }] }, /held by a skeleton; move one of its joints instead: elbow/],
    [{ ...RIG, clips: [{ name: 'c', mode: 'merge', tracks: { elbow: { move: [[0, 0, 0, 0]] } } }] }, /nothing to merge into/],
    [{ ...RIG, clips: [{ name: 'c', easing: 'x', tracks: {} } as never] }, /unknown field "easing"/],
    [{ remove_clips: ['x'] }, /no clip "x" to remove/],
    [{ skeleton: [] } as never, /unknown field "skeleton"/],
  ];
  for (const [spec, reason] of bad) assert.throws(() => rigGlb(ARM(), spec), reason);
  assert.throws(() => rigGlb(rigGlb(ARM(), RIG).glb, RIG), /already has a skeleton or clips.*replace_rig/);
  assert.throws(() => rigGlb(Buffer.from('solid not a glb at all'), RIG), /Not a \.glb file/);
  assert.throws(() => rigGlb(ARM().subarray(0, 300), RIG), /cut short/);

  const far = rigGlb(ARM(), { ...RIG, joints: [{ name: 'shoulder', position: [0, 0, 0] }, { name: 'elbow', parent: 'shoulder', position: [0, 0, 1] }] });
  assert.match(far.report.warnings[0], /"elbow" lies outside the model.*"up": "z"/);
  const stiff = rigGlb(ARM(), { ...RIG, bind: [{ parts: '*', bones: ['shoulder', 'elbow'], blend: 0.05 }] });
  assert.match(stiff.report.warnings.join(), /"lower" has no points within the soft zone/);
});

test('rigGlbFile keeps the source, writes in place only when told to, and writes nothing for a look', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-rig-'));
  cleanupStack(t).defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'arm.glb');
  fs.writeFileSync(file, ARM());
  const look = await rigGlbFile(file, {});
  assert.deepEqual([look.output, look.parts.length, look.clips.length], [undefined, 3, 0]);
  await assert.rejects(rigGlbFile(file, RIG), /Give "output_path"/);
  await assert.rejects(rigGlbFile(file, RIG, path.join(dir, 'arm.gltf')), /must end in \.glb/);
  await assert.rejects(rigGlbFile(path.join(dir, 'gone.glb'), RIG), /Model file not found/);
  await rigGlbFile(file, RIG, path.join(dir, 'new', 'moving.glb'));
  assert.deepEqual(fs.readFileSync(file), ARM());
  await rigGlbFile(file, RIG, file);
  assert.equal((await rigGlbFile(file, {})).clips[0].name, 'bend');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['arm.glb', 'new']);
});

/** The pixels of an 8-bit RGB or RGBA PNG. */
function pixels(file: string): { width: number; height: number; at: (x: number, y: number) => number[] } {
  const b = fs.readFileSync(file);
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  const n = b[25] === 6 ? 4 : 3;
  const parts: Buffer[] = [];
  for (let p = 8; p < b.length; p += 12 + b.readUInt32BE(p)) if (b.toString('latin1', p + 4, p + 8) === 'IDAT') parts.push(b.subarray(p + 8, p + 8 + b.readUInt32BE(p)));
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const row = width * n;
  const out = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    const kind = raw[y * (row + 1)];
    for (let i = 0; i < row; i++) {
      const left = i >= n ? out[y * row + i - n] : 0;
      const top = y ? out[(y - 1) * row + i] : 0;
      const corner = y && i >= n ? out[(y - 1) * row + i - n] : 0;
      const e = left + top - corner;
      const paeth = Math.abs(e - left) <= Math.abs(e - top) && Math.abs(e - left) <= Math.abs(e - corner) ? left : Math.abs(e - top) <= Math.abs(e - corner) ? top : corner;
      out[y * row + i] = raw[y * (row + 1) + 1 + i] + [0, left, top, (left + top) >> 1, paeth][kind];
    }
  }
  return { width, height, at: (x, y) => [...out.subarray((y * width + x) * n, (y * width + x) * n + 3)] };
}

test('a moving part carries its pattern, and inspect, compare, measure and turntable read the rigged file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-rig-'));
  const session = new ModelRenderSession({ idleMs: 0 });
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanup.defer(() => session.close());
  // A square plate facing the viewer, checkered black and white in its own coordinates (Bob's axes: z up).
  const plate = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0];
  const own = plate.flatMap((_, i) => (i % 3 ? [] : [plate[i], 0, plate[i + 1]]));
  const material = {
    doubleSided: true,
    pbrMetallicRoughness: { baseColorFactor: [0.5, 0.5, 0.5, 1], metallicFactor: 0, roughnessFactor: 1 },
    extras: { bob_shader: 'checker', bob_color: [0, 0, 0], bob_color2: [1, 1, 1], bob_scale: 2, bob_space: 'part', bob_mid: [0, 0, 0], bob_half: 1, bob_plank: 0, bob_wear: 0 },
  };
  const file = path.join(dir, 'plate.glb');
  await fs.promises.writeFile(file, rigGlb(model([{ name: 'plate', points: plate, own, material }]), {
    joints: [{ name: 'hub', position: [0, 0, 0] }],
    bind: [{ parts: '*', bone: 'hub' }],
    clips: [{ name: 'turn', tracks: { hub: { rotation: [[0, 0, 0, 0], [1, 0, 0, 90]], move: [[0, 0, 0, 0], [1, 0.7, 0.3, 0]] } } }],
  }).glb);

  const shot = async (time: number) => {
    const out = path.join(dir, `t${time}.png`);
    await session.render({ file, animation: 'turn', animationTime: time, views: ['front'], ortho: true, width: 256, height: 256, outputPath: out });
    return pixels(out);
  };
  const rest = await shot(0);
  const turned = await shot(1);
  // Middles of the 4 x 4 fields; the picture frames the plate alike both times.
  const light = (img: typeof rest, x: number, y: number) => {
    const p = (v: number) => Math.round(128 + v * 256 * 0.45);
    return img.at(p(x), p(-y))[1] > 110;
  };
  let whites = 0;
  for (const x of [-0.75, -0.25, 0.25, 0.75]) {
    for (const y of [-0.75, -0.25, 0.25, 0.75]) {
      if (light(rest, x, y)) whites++;
      assert.equal(light(turned, -y, x), light(rest, x, y), `the field at ${x}, ${y} moved with the plate`);
    }
  }
  assert.equal(whites, 8, 'the picture shows a checkerboard');

  const handle = createMcpHandler(session);
  const call = async (name: string, args: object) => {
    const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const result = res?.result as { isError?: boolean; content: { text?: string }[] };
    assert.ok(!result?.isError, result?.content?.[0]?.text);
    return JSON.parse(result.content[0].text!);
  };
  const seen = await call('inspect_3d_model', { path: file });
  assert.deepEqual([seen.meta.boneNames, seen.meta.animations[0].name], [['hub'], 'turn']);
  const size = await call('measure_3d_model', { path: file, animation: 'turn', animation_time: 0.5, measurements: [{ type: 'size', mesh: 'plate' }] });
  assert.ok(Math.abs(size.results[0].width - 2 * Math.SQRT2) < 1e-3);
  const poses = await call('compare_3d_models', { models: [{ path: file, animation: 'turn' }, { path: file, animation: 'turn', animation_time: 1 }], output_path: path.join(dir, 'c.png'), return_image: false });
  assert.deepEqual(poses.models.map((m: any) => m.animationTime), [0, 1]);
  const loop = await call('render_3d_turntable', { path: file, animation: 'turn', frames: 8, size: 128, output_path: path.join(dir, 'l.gif') });
  assert.ok(loop.bytes > 1000);
  const listed = await call('rig_3d_model', { path: file, read_clips: ['turn'] });
  assert.deepEqual(listed.readClips[0].tracks.hub.move, [[0, 0, 0, 0], [1, 0.7, 0.3, 0]]);
  assert.deepEqual(listed.parts, [{ name: 'plate', bones: ['hub'], vertices: 6 }]);
});

test('names with dots, turned models and the bind pose are read as the file has them', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-rig-'));
  const session = new ModelRenderSession({ idleMs: 0 });
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanup.defer(() => session.close());
  const c = Math.cos(Math.PI / 8);
  const s = Math.sin(Math.PI / 8);
  // A square bar turned an eighth round: its corners reach out by the square root of 2.
  const file = path.join(dir, 'turned.glb');
  fs.writeFileSync(file, model([{ name: 'Plate.001', points: bar(0.1, 0, 1, 1), node: { rotation: [0, s, 0, c], translation: [3, 0, 0] } }, { name: 'Plate.L', points: bar(0.05, 0, 1, 1), node: { translation: [3, 0, 0] } }]));
  const meta = (await session.inspect(file)).meta as any;
  assert.deepEqual(meta.meshNames, ['Plate.001', 'Plate.L']);
  const got = await session.measure({ file, measurements: [{ type: 'size', mesh: 'Plate.001' }, { type: 'size', mesh: 'Plate001' }, { type: 'size', mesh: 'Plate.L' }] });
  assert.ok(Math.abs(got.bounds.width - 0.2 * Math.SQRT2) < 1e-4, `${got.bounds.width}`);
  assert.deepEqual((got.results as any[]).map((r) => r.width), [0.28284, 0.28284, 0.1]);

  // Parts stored away from the origin stay together in the bind pose.
  const rigged = path.join(dir, 'arm.glb');
  fs.writeFileSync(rigged, rigGlb(ARM(), RIG).glb);
  for (const animation of ['bind', 'bend']) assert.equal(((await session.inspect(rigged, { animation })).meta as any).bounds.height, 2);
});
