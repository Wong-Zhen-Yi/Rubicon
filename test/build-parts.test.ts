import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { joinGlbs, readGlbParts } from '../src/glb-join.ts';
import { buildGlb } from '../src/glb-write.ts';
import { sampleSystemMemory } from '../src/system-memory.ts';
import { bobHasPartLimits, findBobBinary } from '../src/studio3d/engine.ts';
import { buildParts, PARTS_MANIFEST, shortPartsResult } from '../src/studio3d/parts.ts';
import { cleanupStack } from './cleanup.ts';

const skip = findBobBinary() ? false : 'Bob is not installed';
const tooOld = skip || ((await bobHasPartLimits()) ? false : 'the installed Bob has no limits per part');

function scratch(cleanup: ReturnType<typeof cleanupStack>, files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-parts-test-'));
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return { dir, src: path.join(dir, 'src'), out: path.join(dir, 'out') };
}

const FILES = {
  'src/_kit.pipe': 'WALL = 0.02\n',
  'src/lid.pipe': 'include("_kit.pipe")\nlid = box(1,1,WALL)|mat("lid",color=(1,0,0))',
  'src/post.pipe': 'post = cyl(0.1,2)',
  'src/tray.pipe': 'include("_kit.pipe")\ntray = box(1,1,0.3) - box(1-2*WALL,1-2*WALL,0.3,at=(0,0,WALL))',
  'src/two.pipe': 'left = box(1,1,1)\nright = box(1,1,1)|move(3,0,0)',
};
const statuses = (r: Awaited<ReturnType<typeof buildParts>>) => Object.fromEntries(r.parts.map((p) => [p.name, p.status]));

test('many parts are built in one call and only changed ones are built again', { skip }, async (t) => {
  const cleanup = cleanupStack(t);
  const { src, out } = scratch(cleanup, FILES);
  const combined = path.join(out, 'all', 'set.glb');
  const first = await buildParts({ folder: src, outDir: out, combined });
  assert.equal(first.ok, true, JSON.stringify(first.parts));
  assert.deepEqual(statuses(first), { lid: 'built', post: 'built', tray: 'built', two: 'built' });
  assert.ok(Math.abs(first.parts[0].volume! - 0.02) < 1e-9);
  assert.deepEqual(first.parts[3].size, [4, 1, 1]);
  const names = readGlbParts(fs.readFileSync(combined)).json.nodes.map((n: any) => n.name).sort();
  assert.deepEqual(names, ['left', 'lid', 'post', 'right', 'tray']);

  const second = await buildParts({ folder: src, outDir: out });
  assert.deepEqual([second.built, second.unchanged], [0, 4]);
  assert.equal(second.parts[0].volume, first.parts[0].volume);

  // A shared file reaches exactly the parts that include it; a lost or altered result is made again.
  fs.writeFileSync(path.join(src, '_kit.pipe'), 'WALL = 0.03\n');
  fs.writeFileSync(path.join(out, 'post.glb'), 'damaged');
  const third = await buildParts({ folder: src, outDir: out });
  assert.deepEqual(statuses(third), { lid: 'built', post: 'built', tray: 'built', two: 'unchanged' });
  fs.rmSync(path.join(out, 'two.glb'));
  assert.deepEqual(statuses(await buildParts({ folder: src, outDir: out, only: ['T*'] })), { tray: 'unchanged', two: 'built' });
  assert.equal((await buildParts({ folder: src, outDir: out, force: true })).built, 4);
});

test('one bad part leaves the others and its own last good file alone', { skip }, async (t) => {
  const cleanup = cleanupStack(t);
  const { dir, src, out } = scratch(cleanup, FILES);
  await buildParts({ folder: src, outDir: out });
  const good = fs.readFileSync(path.join(out, 'post.glb'));
  fs.writeFileSync(path.join(src, 'post.pipe'), 'post = cyl(0.1,');
  fs.writeFileSync(path.join(src, 'lid.pipe'), 'lid = box(2,1,1)');
  const combined = path.join(dir, 'set.glb');
  const parts = [{ name: 'new', pipe: 'new = nosuchshape(1)' }, { name: 'gone', path: 'missing.pipe' }];
  const r = await buildParts({ folder: src, outDir: out, combined, parts });
  assert.equal(r.ok, false);
  assert.deepEqual(statuses(r), { lid: 'built', post: 'failed', tray: 'unchanged', two: 'unchanged', new: 'failed', gone: 'failed' });
  const post = r.parts.find((p) => p.name === 'post')!;
  assert.equal(post.outdated, true);
  assert.ok(post.error);
  assert.deepEqual(fs.readFileSync(path.join(out, 'post.glb')), good);
  assert.deepEqual([r.combined!.missing, r.combined!.outdated], [['new', 'gone'], ['post']]);
  assert.deepEqual(fs.readdirSync(out).filter((f) => /building|tmp/.test(f)), []);
  const short = shortPartsResult(r) as any;
  assert.deepEqual(short.attention.map((p: any) => p.name).sort(), ['gone', 'new', 'post']);
  assert.deepEqual(short.builtFine, ['lid']);
  // Back to the old script: the part is built again although an equal file was there before.
  fs.writeFileSync(path.join(src, 'post.pipe'), FILES['src/post.pipe']);
  assert.equal(statuses(await buildParts({ folder: src, outDir: out })).post, 'built');
});

test('a part in two pieces fails unless that is allowed, and pictures count as changes', { skip }, async (t) => {
  const cleanup = cleanupStack(t);
  const { dir, src, out } = scratch(cleanup, { 'src/pair.pipe': 'pair = box(1,1,1)|add(box(1,1,1,at=(3,0,0)))' });
  const strict = await buildParts({ folder: src, outDir: out });
  assert.equal(strict.parts[0].status, 'failed');
  const loose = await buildParts({ folder: src, outDir: out, solid: false });
  assert.deepEqual([loose.parts[0].status, loose.parts[0].closed], ['built', true]);

  const hdr = (v: number) => Buffer.concat([Buffer.from('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 2\n'), Buffer.from([v, v, v, 128, v, v, v, 128])]);
  fs.writeFileSync(path.join(dir, 'tone.hdr'), hdr(90));
  const parts = [{ name: 'tile', pipe: 'tile = box(1,1,1)|mat("m",texture="tone.hdr")' }];
  const run = () => buildParts({ parts, cwd: dir, outDir: out });
  const a = await run();
  assert.equal(a.parts[0].status, 'built', a.parts[0].error);
  assert.equal((await run()).parts[0].status, 'unchanged');
  fs.writeFileSync(path.join(dir, 'tone.hdr'), hdr(120));
  assert.equal((await run()).parts[0].status, 'built');
});

test('a part that never ends is stopped alone and named', { skip: tooOld, timeout: 60_000 }, async (t) => {
  const cleanup = cleanupStack(t);
  const { src, out } = scratch(cleanup, {
    ...FILES,
    // Far more cuts than fit into a second.
    'src/endless.pipe': 'def drill(i) = cyl(0.02,3,segs=64,at=(i%40*0.05-1,(i//40)*0.05-1,0))\nendless = box(2.2,2.2,1)' + Array.from({ length: 1600 }, (_, i) => `|cut(drill(${i}))`).join(''),
  });
  const parts = [{ name: 'hungry', pipe: 'hungry = sphere(1,segs=3000,rings=3000)|bevel(all,0.0001,segs=2)', memoryMb: 200, seconds: 30 }];
  const r = await buildParts({ folder: src, outDir: out, parts, seconds: 1, workers: 3 });
  const by = Object.fromEntries(r.parts.map((p) => [p.name, p]));
  assert.equal(by.endless.status, 'failed');
  assert.match(by.endless.error!, /endless: stopped while .*longer than 1 s/);
  assert.equal(by.hungry.status, 'failed');
  assert.match(by.hungry.error!, /hungry: stopped while .*more than 200 MB/);
  assert.equal(r.built, 4);
});

test('a part gets a second try alone when it only needed more than its share of memory', { skip: tooOld, timeout: 60_000 }, async (t) => {
  const cleanup = cleanupStack(t);
  const { src, out } = scratch(cleanup, FILES);
  const real = sampleSystemMemory();
  let calls = 0;
  // Little memory while the parts share it, plenty afterwards.
  const memorySampler = () => ({ ...real, hasSwap: false, cpus: 8, availableMb: calls++ < 1 ? 2048 + 512 : 8192 });
  const parts = [{ name: 'big', pipe: 'big = sphere(1,segs=700,rings=700)' }];
  const r = await buildParts({ folder: src, outDir: out, parts, memorySampler, seconds: 30, memoryMb: 4000 });
  assert.equal(r.workers, 2);
  assert.equal(r.ok, true, JSON.stringify(shortPartsResult(r)));
});

test('names that would collide or leave the folder are refused before anything is built', { skip }, async (t) => {
  const cleanup = cleanupStack(t);
  const { src, out } = scratch(cleanup, FILES);
  const box = 'a = box(1,1,1)';
  for (const [name, why] of [['../up', /file name/], ['nul', /file name/], ['Lid', /Two parts/]] as const) {
    await assert.rejects(buildParts({ folder: src, outDir: out, parts: [{ name, pipe: box }] }), why);
  }
  await assert.rejects(buildParts({ folder: src, outDir: out, only: ['nothing'] }), /No part matches/);
  await assert.rejects(buildParts({ folder: src, outDir: out, combined: path.join(out, 'lid.glb') }), /same name as a part/);
  assert.equal(fs.existsSync(path.join(out, PARTS_MANIFEST)), false);
});

test('two calls at once on one folder never mix up their parts', { skip }, async (t) => {
  const cleanup = cleanupStack(t);
  const { src, out } = scratch(cleanup, { 'src/a.pipe': 'a = box(s,1,1)', 'src/b.pipe': 'b = box(s,1,1)', 'src/c d.pipe': 'c = box(s,1,1)' });
  const run = (s: number) => buildParts({ folder: src, outDir: out, vars: { s } });
  for (let i = 0; i < 4; i++) {
    const both = await Promise.all([run(1), run(2)]);
    assert.ok(both.every((r) => r.ok));
    const r = await run(1);
    assert.deepEqual(r.parts.map((p) => [p.status, p.volume]), [['built', 1], ['built', 1], ['built', 1]]);
  }
});

test("files the tool didn't make are left alone, and old parts in the combined file are named", { skip }, async (t) => {
  const cleanup = cleanupStack(t);
  const { dir, src, out } = scratch(cleanup, { 'src/a.pipe': 'p = box(1,1,1)', 'src/b.pipe': 'p = box(1,1,2)', 'out/a.glb': 'mine', 'set.glb': 'mine' });
  const combined = path.join(dir, 'set.glb');
  const r = await buildParts({ folder: src, outDir: out, combined });
  assert.match(r.parts[0].error!, /not made by this tool/);
  assert.match(r.combined!.error!, /not made by this tool/);
  assert.equal(r.parts[1].status, 'built');
  assert.equal(fs.readFileSync(path.join(out, 'a.glb'), 'utf8'), 'mine');
  assert.equal(fs.readFileSync(combined, 'utf8'), 'mine');
  const forced = await buildParts({ folder: src, outDir: out, combined, force: true });
  assert.equal(forced.ok, true);
  // Both scripts call their solid "p": in the combined file the part names tell them apart.
  assert.deepEqual(readGlbParts(fs.readFileSync(combined)).json.nodes.map((n: any) => n.name), ['a', 'b']);
  fs.writeFileSync(path.join(src, 'b.pipe'), 'p = box(1,1,3)');
  const some = await buildParts({ folder: src, outDir: out, combined, only: ['a'] });
  assert.deepEqual([some.ok, some.combined!.outdated], [true, ['b']]);
  await assert.rejects(buildParts({ folder: src, outDir: out, only: ['a', 'bb'] }), /No part matches "bb"/);
  const empty = await buildParts({ parts: [{ name: 'none', pipe: 'none = box(1,1,1)-box(2,2,2)' }], outDir: out, solid: false });
  assert.match(empty.parts[0].error!, /Nothing is left/);
});

test('a cancelled call stops at once and leaves no half-written files', { skip }, async (t) => {
  const cleanup = cleanupStack(t);
  const { src, out } = scratch(cleanup, FILES);
  const stop = new AbortController();
  stop.abort();
  const r = await buildParts({ folder: src, outDir: out, signal: stop.signal });
  assert.equal(r.ok, false);
  assert.ok(r.parts.every((p) => p.status === 'cancelled'));
  assert.deepEqual(fs.readdirSync(out), [PARTS_MANIFEST]);
});

test('joining keeps every part where it was and writes equal materials once', () => {
  const tri = (x: number) => new Float32Array([x, 0, 0, x + 1, 0, 0, x, 1, 0]);
  const idx = new Uint32Array([0, 1, 2]);
  const glb = joinGlbs([
    { name: 'a', glb: buildGlb(tri(0), idx, { name: 'a' }) },
    { name: 'b', glb: buildGlb(tri(5), idx, { name: 'b' }) },
    { name: 'c', glb: buildGlb(tri(9), idx, { name: 'c', color: [1, 0, 0] }) },
  ]);
  const { json, bin } = readGlbParts(glb);
  assert.equal(glb.readUInt32LE(8), glb.length);
  assert.equal(json.buffers[0].byteLength, bin.length);
  assert.equal(json.scenes[0].nodes.length, 3);
  const at = (mesh: number) => {
    const acc = json.accessors[json.meshes[mesh].primitives[0].attributes.POSITION];
    const view = json.bufferViews[acc.bufferView];
    return bin.readFloatLE((view.byteOffset ?? 0) + (acc.byteOffset ?? 0));
  };
  assert.deepEqual([at(0), at(1), at(2)], [0, 5, 9]);
  assert.throws(() => joinGlbs([{ name: 'x', glb: Buffer.from('not a glb, but long enough') }]), /x is not a \.glb/);
});
