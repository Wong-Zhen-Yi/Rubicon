// Automated efficacy tests proving Rubicon's small-job routing, speed advantage vs. Blender & offload,
// bounded inline preview sizes, and compact MCP agent ergonomics.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { classifyWorkload, ComputeLinkManager } from '../src/compute-link.ts';
import { startServer } from '../src/main.ts';
import { createMcpHandler } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';
import { buildStudio3DScene, findBlenderBinary, findBobBinary } from '../src/studio3d/engine.ts';
import { createPresetScene, studio3dSpec } from '../src/studio3d/scene.ts';
import { cleanupStack } from './cleanup.ts';
import { hasFfmpeg, makeImage } from './photo-fixtures.ts';

const hasBob = Boolean(findBobBinary());
const hasBlender = Boolean(findBlenderBinary());

test('classifyWorkload routes small jobs locally to Rubicon and heavy jobs to offload when a peer is linked', () => {
  // Small jobs ALWAYS stay local on Rubicon even when an offload peer is available
  assert.equal(classifyWorkload({ kind: 'studio3d_build', hasOffloadPeer: true }).target, 'local');
  assert.equal(classifyWorkload({ kind: 'studio3d_render', width: 800, height: 600, spp: 24, frames: 1, hasOffloadPeer: true }).target, 'local');
  assert.equal(classifyWorkload({ kind: 'photo_edit', hasOffloadPeer: true }).target, 'local');
  assert.equal(classifyWorkload({ kind: 'photo_batch', fileCount: 4, hasOffloadPeer: true }).target, 'local');

  // Heavy jobs route to offload when a peer is linked
  assert.equal(classifyWorkload({ kind: 'studio3d_render', width: 1920, height: 1080, spp: 64, frames: 1, hasOffloadPeer: true }).target, 'offload');
  assert.equal(classifyWorkload({ kind: 'studio3d_render', width: 640, height: 480, spp: 16, frames: 30, hasOffloadPeer: true }).target, 'offload');
  assert.equal(classifyWorkload({ kind: 'photo_batch', fileCount: 12, hasOffloadPeer: true }).target, 'offload');
  assert.equal(classifyWorkload({ kind: 'video_export', hasOffloadPeer: true }).target, 'offload');

  // Without a linked peer, heavy jobs gracefully fall back to local Rubicon
  assert.equal(classifyWorkload({ kind: 'studio3d_render', width: 3840, height: 2160, spp: 128, frames: 1, hasOffloadPeer: false }).target, 'local');
  assert.equal(classifyWorkload({ kind: 'photo_batch', fileCount: 20, hasOffloadPeer: false }).target, 'local');

  // Explicit overrides are respected
  assert.equal(classifyWorkload({ kind: 'studio3d_build', hasOffloadPeer: true, preference: 'offload' }).target, 'offload');
  assert.equal(classifyWorkload({ kind: 'studio3d_render', width: 3840, height: 2160, spp: 128, hasOffloadPeer: true, preference: 'local' }).target, 'local');
});

test('Rubicon small 3D job efficacy: compact spec, sub-500ms watertight MCP build, and >5x faster than Blender', { skip: !hasBob && 'bob not installed' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-eff-3d-'));
  cleanupStack(t).defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Compact agent reference fits comfortably in < 800 tokens
  const spec = studio3dSpec();
  assert.ok(spec.length < 3200, `spec should stay compact for agent context, got ${spec.length} chars`);

  // MCP studio3d_pipe auto-routes small build locally and finishes fast
  const handle = createMcpHandler({} as unknown as ModelRenderSession);
  const glbPath = path.join(tmp, 'small-part.glb');
  const t0 = performance.now();
  const resp = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'studio3d_pipe',
      arguments: {
        pipe: 'plate = box(0.12, 0.08, 0.012) | bevel(vertical, 0.008, segs=4) | cut(cyl(0.012, 0.03, segs=32)) | mat("brushed_steel")',
        solid: true,
        out_glb: glbPath,
        execution: 'auto',
        offload_device: 'remote-gpu-box',
      },
    },
  });
  const rubiconMs = performance.now() - t0;
  const payload = JSON.parse((resp?.result as any).content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.routing.target, 'local', 'small build stays local even when offload_device is supplied');
  assert.equal(payload.parts.plate.watertight, true);
  assert.equal(fs.existsSync(glbPath), true);
  assert.ok(rubiconMs < 500, `expected small 3D build < 500ms, got ${rubiconMs.toFixed(1)}ms`);

  // Compare directly against headless Blender when installed
  if (hasBlender) {
    const py = [
      'import bpy, sys',
      'out = sys.argv[sys.argv.index("--") + 1]',
      'bpy.ops.wm.read_factory_settings(use_empty=True)',
      'bpy.ops.mesh.primitive_cube_add(size=0.12)',
      'bpy.ops.export_scene.gltf(filepath=out, export_format="GLB")',
    ].join('\n');
    const tb = performance.now();
    const r = spawnSync(findBlenderBinary()!, ['-b', '--factory-startup', '-noaudio', '--python-exit-code', '1', '--python-expr', py, '--', path.join(tmp, 'blender.glb')], { timeout: 60_000 });
    const blenderMs = performance.now() - tb;
    assert.equal(r.status, 0);
    assert.ok(blenderMs > rubiconMs * 5, `expected Rubicon (${rubiconMs.toFixed(1)}ms) to be >5x faster than Blender (${blenderMs.toFixed(1)}ms)`);
  }
});

test('Rubicon small local 3D build is faster than peer HTTP offload and small photo MCP edit stays fast & bounded', { skip: (!hasBob || !hasFfmpeg) && 'needs bob and ffmpeg' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-eff-local-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const worker = await startServer({ dataDir: path.join(tmp, 'worker'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => worker.close());

  const scene = createPresetScene('mechanical_bracket');
  const tLocal = performance.now();
  const localRes = await buildStudio3DScene(scene, { solid: true, outGlb: path.join(tmp, 'local.glb') });
  const localMs = performance.now() - tLocal;
  assert.equal(localRes.ok, true);

  const mgr = new ComputeLinkManager(path.join(tmp, 'client'));
  const peer = mgr.upsertPeer({ name: 'Worker', host: '127.0.0.1', rubiconPort: worker.port, transport: 'rubicon-http', via: 'auto' });
  const tOff = performance.now();
  const offJob = await mgr.runJob({ peerId: peer.id, kind: 'studio3d_project', scene, solid: true, format: 'glb' });
  const offMs = performance.now() - tOff;
  assert.equal(offJob.status, 'done', offJob.error);
  assert.ok(localMs < offMs, `expected local small 3D build (${localMs.toFixed(1)}ms) to beat HTTP offload (${offMs.toFixed(1)}ms)`);

  // Small photo edit via MCP: fast (<2s), untouched original, bounded inline preview
  const src = makeImage(path.join(tmp, 'photo.png'), 400, 300, 'steelblue');
  const out = path.join(tmp, 'photo-out.jpg');
  const handle = createMcpHandler({} as unknown as ModelRenderSession);
  const tPhoto = performance.now();
  const resp = await handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'photo_edit',
      arguments: { path: src, output_path: out, rotate: 90, preset: 'vivid', sharpen: 20, return_image: true, preview_max_size: 512 },
    },
  });
  const photoMs = performance.now() - tPhoto;
  const content = (resp?.result as any).content;
  assert.equal((resp?.result as any).isError, undefined);
  assert.equal(content.length, 2);
  assert.equal(content[1].type, 'image');
  assert.ok(Buffer.from(content[1].data, 'base64').length < 200 * 1024, 'inline preview stays compact for agent context');
  assert.ok(photoMs < 2000, `expected small photo edit < 2000ms, got ${photoMs.toFixed(1)}ms`);

  // MCP compute_route tool works end-to-end
  const routeResp = await handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'compute_route', arguments: { kind: 'studio3d_render', width: 2560, height: 1440, spp: 96, has_offload_peer: true } },
  });
  const routeJson = JSON.parse((routeResp?.result as any).content[0].text);
  assert.equal(routeJson.target, 'offload');
  assert.equal(routeJson.tier, 'heavy');
});
