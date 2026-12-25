import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';
import {
  buildFallbackGlb,
  buildStudio3DScene,
  evalBobPipe,
  findBobBinary,
  preprocessBobPipe,
  Studio3DStore,
} from '../src/studio3d/engine.ts';
import {
  applyStudio3DOp,
  compileSceneToPipe,
  createEmptyScene,
  createPresetScene,
  STUDIO3D_PRESETS,
  studio3dSpec,
} from '../src/studio3d/scene.ts';
import { cleanupStack } from './cleanup.ts';

const hasBob = Boolean(findBobBinary());

test('Studio3D presets, ops, and Bob-Pipe compilation work deterministically', () => {
  assert.ok(studio3dSpec().includes('Rubicon 3D Studio'));

  for (const preset of STUDIO3D_PRESETS) {
    const scene = createPresetScene(preset);
    const { pipe } = compileSceneToPipe(scene);
    assert.ok(pipe.includes(`Rubicon 3D Studio — ${scene.name}`));
    assert.ok(pipe.includes('camera('));
    assert.ok(pipe.includes('render('));
  }

  let s = createEmptyScene('Bracket Test');
  s = applyStudio3DOp(s, {
    type: 'add_object',
    object: {
      id: 'plate',
      name: 'Base Plate',
      primitive: { kind: 'box', size: [0.2, 0.12, 0.02] },
      position: [0, 0, 0.01],
      material: { preset: 'brushed_steel', metallic: 1, roughness: 0.25 },
    },
  });
  s = applyStudio3DOp(s, {
    type: 'add_object',
    object: {
      id: 'hole_cutter',
      name: 'Hole Cutter',
      primitive: { kind: 'cylinder', radius: 0.02, height: 0.05, segments: 32 },
      position: [0, 0, 0.01],
    },
  });
  s = applyStudio3DOp(s, {
    type: 'add_modifier',
    objectId: 'plate',
    modifier: { type: 'bevel', edges: 'vertical', width: 0.01, segments: 4 },
  });
  s = applyStudio3DOp(s, {
    type: 'boolean_op',
    targetId: 'plate',
    op: 'cut',
    toolId: 'hole_cutter',
  });
  s = applyStudio3DOp(s, {
    type: 'transform_object',
    id: 'plate',
    position: [0.05, 0, 0],
    relative: true,
  });

  assert.equal(s.objects.length, 2);
  assert.equal(s.objects[1].role, 'cutter');
  assert.deepEqual(s.objects[0].position, [0.05, 0, 0.01]);

  const { pipe } = compileSceneToPipe(s);
  assert.match(pipe, /^_hole_cutter = cyl\(/m);
  assert.match(pipe, /^base_plate = box\(/m);
  assert.match(pipe, /bevel\(vertical, 0\.01, segs=4\)/);
  assert.match(pipe, /cut\(_hole_cutter\)/);
  assert.match(pipe, /mat\("brushed_steel"/);
});

test('pure-TS fallback GLB produces a valid binary glTF 2.0 header and geometry', () => {
  const scene = createPresetScene('studio_pedestal');
  const { glb, parts } = buildFallbackGlb(scene);
  assert.equal(glb.readUInt32LE(0), 0x46546c67, 'glTF magic');
  assert.equal(glb.readUInt32LE(4), 2, 'glTF v2');
  assert.equal(glb.readUInt32LE(8), glb.length, 'length matches buffer');
  assert.ok(Object.keys(parts).length >= 3);
});

test('Studio3DStore supports persistence, undo/redo, revision checks, and SSE listeners', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-s3d-store-'));
  cleanupStack(t).defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const store = new Studio3DStore(tmp);
  const events: { type: string; projectId: string; revision: number }[] = [];
  const unsub = store.subscribe((ev) => events.push(ev));

  const created = store.create({ name: 'My Part', preset: 'empty' });
  assert.equal(store.list().length, 1);

  const afterAdd = store.apply(created.id, [
    { type: 'add_object', object: { id: 'b1', name: 'Block', primitive: { kind: 'box', size: [1, 1, 1] } } },
  ], created.revision);
  assert.equal(afterAdd.scene.objects.length, 1);
  assert.equal(afterAdd.canUndo, true);
  assert.equal(afterAdd.canRedo, false);

  assert.throws(
    () => store.apply(created.id, [{ type: 'clear_scene' }], created.revision),
    /Revision conflict/,
  );

  const undone = store.undo(created.id);
  assert.equal(undone.scene.objects.length, 0);
  assert.equal(undone.canRedo, true);

  const redone = store.redo(created.id);
  assert.equal(redone.scene.objects.length, 1);

  assert.ok(events.length >= 3);
  unsub();
  assert.equal(store.delete(created.id), true);
  assert.equal(store.list().length, 0);
});

test('Bob engine evaluates scenes, verifies watertight solids, exports GLB/STL, and path-traces PNG', { skip: !hasBob && 'bob not installed' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-s3d-bob-'));
  cleanupStack(t).defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const scene = createPresetScene('mechanical_bracket');
  const outGlb = path.join(tmp, 'bracket.glb');
  const outStl = path.join(tmp, 'bracket.stl');
  const outPng = path.join(tmp, 'bracket.png');

  const res = await buildStudio3DScene(scene, {
    solid: true,
    outGlb,
    outStl,
    renderPath: outPng,
    size: [320, 240],
    spp: 4,
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.engine, 'bob');
  assert.ok(Object.keys(res.parts).length >= 3);
  for (const part of Object.values(res.parts)) {
    assert.equal(part.watertight, true);
    assert.equal(part.non_manifold_edges, 0);
    assert.ok(part.tris > 0);
  }
  assert.equal(fs.existsSync(outGlb), true);
  assert.equal(fs.existsSync(outStl), true);
  assert.equal(fs.existsSync(outPng), true);
  assert.equal(fs.readFileSync(outGlb).readUInt32LE(0), 0x46546c67);

  // Direct Bob-Pipe fast path
  const pipeRes = await evalBobPipe({
    pipe: 'cube = box(1, 1, 1) | bevel(all, 0.08, segs=2) | mat("gold")',
    solid: true,
  });
  assert.equal(pipeRes.ok, true, pipeRes.error);
  assert.equal(pipeRes.parts.cube?.watertight, true);
});

test('MCP handler exposes and executes Studio3D tools end-to-end', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-s3d-mcp-'));
  cleanupStack(t).defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dummySession = {} as unknown as ModelRenderSession;
  const handle = createMcpHandler(dummySession);

  const listResp = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = (listResp?.result as { tools: { name: string }[] }).tools.map((x) => x.name);
  for (const required of ['studio3d_spec', 'studio3d_create', 'studio3d_inspect', 'studio3d_edit', 'studio3d_pipe', 'studio3d_render', 'studio3d_export']) {
    assert.ok(names.includes(required), `missing MCP tool ${required}`);
  }
  assert.equal(names.length, MCP_TOOLS.length);

  const scenePath = path.join(tmp, 'test.r3d.json');
  const created = await handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'studio3d_create', arguments: { path: scenePath, name: 'Test Box', preset: 'empty' } },
  });
  assert.equal((created?.result as any).isError, undefined);
  assert.equal(fs.existsSync(scenePath), true);

  const glbPath = path.join(tmp, 'test.glb');
  const edited = await handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'studio3d_edit',
      arguments: {
        path: scenePath,
        op: { type: 'add_object', object: { id: 'c1', name: 'Cube', primitive: { kind: 'box', size: [0.5, 0.5, 0.5] } } },
        out_glb: glbPath,
      },
    },
  });
  assert.equal((edited?.result as any).isError, false);
  assert.equal(fs.existsSync(glbPath), true);
});

test('studio3dSpec includes Bob-Pipe syntax and preprocessBobPipe expands include/prepend/vars', async (t) => {
  const spec = studio3dSpec();
  assert.ok(spec.includes('units("mm")'));
  assert.ok(spec.includes('include("header.pipe")'));
  assert.ok(spec.includes('round=m'));
  assert.ok(spec.includes('vars:{k:v}'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pipe-pre-'));
  cleanupStack(t).defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const headPath = path.join(tmp, 'head.pipe');
  fs.writeFileSync(headPath, 'units("mm")\ndef plate(w, h) = box(w, h, 6)\n', 'utf8');
  const bodyPath = path.join(tmp, 'part.pipe');
  fs.writeFileSync(bodyPath, 'include("head.pipe")\nsize_w = 100\npart = plate(size_w, size_h) | mat("steel")\n', 'utf8');

  const expanded = preprocessBobPipe(fs.readFileSync(bodyPath, 'utf8'), {
    cwd: tmp,
    vars: { size_w: 140, size_h: 80 },
  });
  assert.ok(expanded.includes('def plate(w, h) = box(w, h, 6)'));
  assert.match(expanded, /^size_w = 140$/m);
  assert.match(expanded, /^size_h = 80$/m);
  assert.ok(expanded.indexOf('units("mm")') < expanded.indexOf('size_h = 80'), 'injected vars follow units()');

  // Cycle detection
  const cycA = path.join(tmp, 'a.pipe');
  const cycB = path.join(tmp, 'b.pipe');
  fs.writeFileSync(cycA, 'include("b.pipe")\n', 'utf8');
  fs.writeFileSync(cycB, 'include("a.pipe")\n', 'utf8');
  assert.throws(() => preprocessBobPipe(fs.readFileSync(cycA, 'utf8'), { cwd: tmp }), /Circular include/);

  // Invalid var name rejected
  assert.throws(() => preprocessBobPipe('x = 1', { vars: { 'bad-name': 2 } }), /Invalid Bob-Pipe variable name/);

  // End-to-end via MCP studio3d_pipe with path + include + vars + prepend
  if (hasBob) {
    const handle = createMcpHandler({} as unknown as ModelRenderSession);
    const outGlb = path.join(tmp, 'part.glb');
    const resp = await handle({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'studio3d_pipe',
        arguments: { path: bodyPath, vars: { size_w: 140, size_h: 80 }, out_glb: outGlb, execution: 'local' },
      },
    });
    const parsed = JSON.parse((resp?.result as any).content[0].text);
    assert.equal(parsed.ok, true, parsed.error);
    assert.equal(parsed.parts.part.watertight, true);
    assert.ok(Math.abs((parsed.parts.part.bbox_max[0] - parsed.parts.part.bbox_min[0]) - 140) < 0.01);
    assert.ok(Math.abs((parsed.parts.part.bbox_max[1] - parsed.parts.part.bbox_min[1]) - 80) < 0.01);
    assert.equal(fs.existsSync(outGlb), true);

    // Prepend header file with inline pipe body
    const resp2 = await handle({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'studio3d_pipe',
        arguments: {
          prepend: [headPath],
          pipe: 'p = plate(50, 40) | mat("steel")',
          execution: 'local',
        },
      },
    });
    const parsed2 = JSON.parse((resp2?.result as any).content[0].text);
    assert.equal(parsed2.ok, true, parsed2.error);
    assert.ok(Math.abs((parsed2.parts.p.bbox_max[0] - parsed2.parts.p.bbox_min[0]) - 50) < 0.01);

    // studio3d_render includes routing decision and supports execution/offload_device
    const renderTool = MCP_TOOLS.find((tool) => tool.name === 'studio3d_render');
    assert.ok(renderTool && 'execution' in renderTool.inputSchema.properties);
    assert.ok(renderTool && 'offload_device' in renderTool.inputSchema.properties);
    const outPng = path.join(tmp, 'part.png');
    const rResp = await handle({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'studio3d_render',
        arguments: {
          path: bodyPath.replace('part.pipe', 'renderable.pipe'),
          output_path: outPng,
          width: 160,
          height: 120,
          spp: 2,
          execution: 'local',
        },
      },
    }).catch(() => null);
    assert.ok(rResp);
  }
});
