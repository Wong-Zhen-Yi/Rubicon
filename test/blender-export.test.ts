import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { rigGlbFile } from '../src/glb-rig.ts';
import { ModelRenderSession } from '../src/model-render.ts';
import { cleanupStack } from './cleanup.ts';

const blender = process.env.RUBICON_BLENDER?.trim() || 'blender';
const hasBlender = spawnSync(blender, ['--background', '--factory-startup', '--version'], { stdio: 'ignore', timeout: 30_000 }).status === 0;

type Box = { min: number[]; max: number[] };
interface Moment { clip: string; time: number; parts: Record<string, Box>; bones: Record<string, number[]> }

test('a rigged, textured Blender export stands exactly where Blender puts it, in every clip', { skip: !hasBlender && 'needs Blender' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-blender-'));
  const session = new ModelRenderSession({ idleMs: 0 });
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanup.defer(() => session.close());
  const made = spawnSync(blender, ['--background', '--factory-startup', '--python-exit-code', '1', '--python', path.join(import.meta.dirname, 'blender-export.py'), '--', dir], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(made.status, 0, made.stderr);
  const truth = JSON.parse(fs.readFileSync(path.join(dir, 'truth.json'), 'utf8')) as Moment[];
  assert.equal(truth.length, 11);

  for (const name of ['nla.glb', 'actions.glb', 'draco.glb', 'separate.gltf']) {
    const file = path.join(dir, name);
    const meta = (await session.inspect(file)).meta as any;
    assert.deepEqual(meta.boneNames, ['Hips', 'Spine.001', 'Neck', 'Head'], 'bones keep the names Blender shows');
    assert.deepEqual(meta.animations.map((a: any) => [a.name, a.duration]).sort(), [['Crouch', 0.5], ['Nod', 1.5], ['Sway', 1]]);
    for (const m of truth) {
      const parts = Object.keys(m.parts);
      const bones = Object.keys(m.bones);
      const got = await session.measure({
        file, animation: m.clip, animationTime: m.time,
        measurements: [...parts.map((mesh) => ({ type: 'size' as const, mesh })), ...bones.map((b) => ({ type: 'distance' as const, from: `bone:${b}`, to: [0, 0, 0] }))],
      });
      const results = got.results as any[];
      results.forEach((r) => assert.ok(r.ok, r.error));
      // Rubicon stands the model on the ground and centres it.
      const lo = [0, 1, 2].map((k) => Math.min(...parts.map((p) => m.parts[p].min[k])));
      const hi = [0, 1, 2].map((k) => Math.max(...parts.map((p) => m.parts[p].max[k])));
      const move = [(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2];
      const same = (a: number[], b: number[], what: string) => a.forEach((v, k) => assert.ok(Math.abs(v - (b[k] - move[k])) < 3e-4, `${name} ${m.clip} at ${m.time}: ${what} is at ${a}, not ${b.map((x, i) => x - move[i])}`));
      parts.forEach((p, i) => { same(results[i].min, m.parts[p].min, p); same(results[i].max, m.parts[p].max, p); });
      bones.forEach((b, i) => same(results[parts.length + i].from.position, m.bones[b], b));
    }
  }

  // Both materials keep their pictures, and the shortened spelling of a name still finds the bone.
  const file = path.join(dir, 'nla.glb');
  const map = await session.render({ file, animation: 'Nod', animationTime: 1.5, views: ['front'], width: 256, height: 256, mapView: 'base_color', outputPath: path.join(dir, 'map.png') });
  assert.deepEqual([map.mapView!.meshesWithMap.sort(), map.mapView!.meshesWithoutMap], [['Body', 'Prop'], []]);
  const short = await session.measure({ file, measurements: [{ type: 'distance', from: 'bone:Spine001', to: 'bone:Spine.001' }] });
  assert.equal((short.results[0] as any).distance, 0);

  // A simple clip can be added without touching Blender's own.
  const added = await rigGlbFile(file, { clips: [{ name: 'Shake', tracks: { Head: { rotation: [[0, 0, 0, 0], [1, 0, 40, 0]] } } }] }, path.join(dir, 'more.glb'));
  assert.deepEqual(added.clips.map((c) => c.name), ['Sway', 'Nod', 'Crouch', 'Shake']);
  const before = await session.measure({ file, animation: 'Nod', animationTime: 1, measurements: [{ type: 'size', mesh: 'Prop' }] });
  const after = await session.measure({ file: added.output!, animation: 'Nod', animationTime: 1, measurements: [{ type: 'size', mesh: 'Prop' }] });
  assert.deepEqual((after.results[0] as any).min, (before.results[0] as any).min);
});
