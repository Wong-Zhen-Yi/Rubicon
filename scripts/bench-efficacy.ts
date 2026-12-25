// Quantitative efficacy benchmark for AI agents using Rubicon on small local jobs
// vs. heavyweight Blender startup and remote peer offload.
// Uses only synthetic scratch files; never touches port 8420 or any user library.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyWorkload,
  ComputeLinkManager,
} from '../src/compute-link.ts';
import { startServer } from '../src/main.ts';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';
import { comparePhotoFiles, editPhotoFile, inspectPhotoFile } from '../src/photo-edit.ts';
import { buildStudio3DScene, evalBobPipe, findBlenderBinary, findBobBinary } from '../src/studio3d/engine.ts';
import { createPresetScene, studio3dSpec } from '../src/studio3d/scene.ts';

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function r1(n: number): number {
  return Number(n.toFixed(1));
}

async function run() {
  const jsonMode = process.argv.includes('--json');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-efficacy-'));
  const bob = findBobBinary();
  const blender = findBlenderBinary();

  try {
    // 1. Small 3D solid build: Rubicon (Bob) vs Blender headless bpy
    const bracket = createPresetScene('mechanical_bracket');
    const rubicon3dTimes: number[] = [];
    let rubiconWatertight = false;
    let rubiconTris = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const res = await buildStudio3DScene(bracket, { solid: true, outGlb: path.join(tmp, `rubicon-${i}.glb`) });
      rubicon3dTimes.push(performance.now() - t0);
      if (res.ok) {
        const parts = Object.values(res.parts);
        rubiconWatertight = parts.length > 0 && parts.every((p) => p.watertight && p.non_manifold_edges === 0);
        rubiconTris = parts.reduce((acc, p) => acc + p.tris, 0);
      }
    }
    const rubicon3dMs = r1(median(rubicon3dTimes));

    let blender3dMs: number | null = null;
    if (blender) {
      const bpyScript = [
        'import bpy, sys',
        'out = sys.argv[sys.argv.index("--") + 1]',
        'bpy.ops.wm.read_factory_settings(use_empty=True)',
        'bpy.ops.mesh.primitive_cube_add(size=0.2, scale=(1.2, 0.8, 0.11))',
        'plate = bpy.context.active_object',
        'bev = plate.modifiers.new("Bevel", "BEVEL"); bev.width = 0.015; bev.segments = 4',
        'bpy.ops.mesh.primitive_cylinder_add(radius=0.024, depth=0.05, vertices=32)',
        'hole = bpy.context.active_object',
        'b = plate.modifiers.new("Cut", "BOOLEAN"); b.operation = "DIFFERENCE"; b.object = hole',
        'bpy.context.view_layer.objects.active = plate',
        'bpy.ops.object.modifier_apply(modifier="Bevel")',
        'bpy.ops.object.modifier_apply(modifier="Cut")',
        'bpy.data.objects.remove(hole, do_unlink=True)',
        'bpy.ops.export_scene.gltf(filepath=out, export_format="GLB")',
      ].join('\n');
      const pyFile = path.join(tmp, 'bench.py');
      fs.writeFileSync(pyFile, bpyScript, 'utf8');
      const times: number[] = [];
      for (let i = 0; i < 2; i++) {
        const t0 = performance.now();
        const r = spawnSync(blender, ['-b', '--factory-startup', '-noaudio', '--python-exit-code', '1', '-P', pyFile, '--', path.join(tmp, `blender-${i}.glb`)], { timeout: 60_000 });
        if (r.status === 0) times.push(performance.now() - t0);
      }
      if (times.length) blender3dMs = r1(median(times));
    }

    // 2. Quick 3D path-trace preview locally on Rubicon
    let quickPreviewMs: number | null = null;
    let quickPreviewBytes = 0;
    if (bob) {
      const t0 = performance.now();
      const pngPath = path.join(tmp, 'quick-preview.png');
      const res = await evalBobPipe({
        pipe: 'plate = box(0.2, 0.14, 0.02) | bevel(vertical, 0.015, segs=4) | cut(cyl(0.025, 0.05, segs=32)) | mat("brushed_steel")\ncamera((0.32, -0.36, 0.24), (0, 0, 0), fov=34)\nrender(size=(480, 360), spp=12, tonemap="agx")',
        solid: true,
        renderPath: pngPath,
        size: [480, 360],
        spp: 12,
      });
      if (res.ok && fs.existsSync(pngPath)) {
        quickPreviewMs = r1(performance.now() - t0);
        quickPreviewBytes = fs.statSync(pngPath).size;
      }
    }

    // 3. Small photo edit efficacy (inspect + edit + inline preview + compare)
    const samplePhoto = path.join(tmp, 'sample.png');
    spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x480:duration=1',
      '-frames:v', '1', samplePhoto,
    ]);
    const tInspect = performance.now();
    await inspectPhotoFile(samplePhoto);
    const photoInspectMs = r1(performance.now() - tInspect);

    const editedPhoto = path.join(tmp, 'edited.jpg');
    const tEdit = performance.now();
    const editRes = await editPhotoFile({
      inputPath: samplePhoto,
      outputPath: editedPhoto,
      crop: { left: 0.05, top: 0.05, width: 0.9, height: 0.9, normalized: true },
      rotate: 90,
      preset: 'cinematic',
      contrast: 12,
      sharpen: 20,
      resize: { width: 480 },
      includePreview: true,
      previewMaxSize: 512,
    });
    const photoEditMs = r1(performance.now() - tEdit);

    const tCmp = performance.now();
    await comparePhotoFiles({ beforePath: samplePhoto, afterPath: editedPhoto, outputPath: path.join(tmp, 'cmp.jpg'), height: 240 });
    const photoCompareMs = r1(performance.now() - tCmp);

    // 4. Local Rubicon vs. Peer HTTP Offload latency on the EXACT same small 3D build
    const smallPipe = 'part = box(0.12, 0.08, 0.02) | bevel(all, 0.004, segs=2) | mat("brass")';
    const localSmallTimes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const tl = performance.now();
      await evalBobPipe({ pipe: smallPipe, solid: true, outGlb: path.join(tmp, `local-small-${i}.glb`) });
      localSmallTimes.push(performance.now() - tl);
    }
    const localSmall3dMs = r1(median(localSmallTimes));

    const worker = await startServer({ dataDir: path.join(tmp, 'worker'), port: 0, host: '127.0.0.1', quiet: true });
    let offloadSmall3dMs: number | null = null;
    try {
      const mgr = new ComputeLinkManager(path.join(tmp, 'client'));
      const peer = mgr.upsertPeer({ name: 'Loopback-Worker', host: '127.0.0.1', rubiconPort: worker.port, transport: 'rubicon-http', via: 'auto' });
      const offTimes: number[] = [];
      for (let i = 0; i < 3; i++) {
        const tOff = performance.now();
        const job = await mgr.runJob({ peerId: peer.id, kind: 'studio3d_pipe', pipe: smallPipe, solid: true, format: 'glb' });
        if (job.status === 'done') offTimes.push(performance.now() - tOff);
      }
      if (offTimes.length) offloadSmall3dMs = r1(median(offTimes));
    } finally {
      await worker.close();
    }

    // 5. MCP handler ergonomics & routing classification
    const handle = createMcpHandler({} as unknown as ModelRenderSession);
    const tMcp = performance.now();
    await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'studio3d_pipe',
        arguments: { pipe: 'p = box(0.1, 0.1, 0.1) | mat("steel")', solid: true, out_glb: path.join(tmp, 'mcp.glb') },
      },
    });
    const mcpSmall3dMs = r1(performance.now() - tMcp);

    const specChars = studio3dSpec().length;
    const routingChecks = {
      small3dBuild: classifyWorkload({ kind: 'studio3d_build', hasOffloadPeer: true }).target,
      small3dPreview: classifyWorkload({ kind: 'studio3d_render', width: 800, height: 600, spp: 24, frames: 1, hasOffloadPeer: true }).target,
      heavy3dRender: classifyWorkload({ kind: 'studio3d_render', width: 1920, height: 1080, spp: 128, frames: 1, hasOffloadPeer: true }).target,
      animated3d: classifyWorkload({ kind: 'studio3d_render', width: 640, height: 480, spp: 16, frames: 48, hasOffloadPeer: true }).target,
      singlePhoto: classifyWorkload({ kind: 'photo_edit', hasOffloadPeer: true }).target,
      smallPhotoBatch: classifyWorkload({ kind: 'photo_batch', fileCount: 3, hasOffloadPeer: true }).target,
      largePhotoBatch: classifyWorkload({ kind: 'photo_batch', fileCount: 25, hasOffloadPeer: true }).target,
    };

    const report = {
      engines: { bob: Boolean(bob), blender: Boolean(blender) },
      small3dBuild: {
        rubiconBracketMs: rubicon3dMs,
        blenderMs: blender3dMs,
        speedupVsBlender: blender3dMs && rubicon3dMs > 0 ? r1(blender3dMs / rubicon3dMs) : null,
        localSmallPartMs: localSmall3dMs,
        offloadLoopbackMs: offloadSmall3dMs,
        speedupVsOffload: offloadSmall3dMs && localSmall3dMs > 0 ? r1(offloadSmall3dMs / localSmall3dMs) : null,
        watertight: rubiconWatertight,
        tris: rubiconTris,
      },
      quick3dPreview: { ms: quickPreviewMs, bytes: quickPreviewBytes },
      smallPhoto: {
        inspectMs: photoInspectMs,
        editMs: photoEditMs,
        compareMs: photoCompareMs,
        inlinePreviewBytes: editRes.preview?.bytes ?? 0,
      },
      mcp: {
        toolCount: MCP_TOOLS.length,
        specChars,
        estimatedSpecTokens: Math.ceil(specChars / 4),
        small3dCallMs: mcpSmall3dMs,
      },
      routing: routingChecks,
    };

    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('=== Rubicon Small-Job Efficacy Benchmark ===');
      console.log(`3D Bracket Solid Build (Rubicon/Bob): ${report.small3dBuild.rubiconBracketMs} ms (watertight=${report.small3dBuild.watertight}, ${report.small3dBuild.tris} tris)`);
      if (report.small3dBuild.blenderMs != null) {
        console.log(`3D Bracket Solid Build (Blender bpy): ${report.small3dBuild.blenderMs} ms -> Rubicon is ${report.small3dBuild.speedupVsBlender}x faster`);
      }
      if (report.small3dBuild.offloadLoopbackMs != null) {
        console.log(`3D Small Part (Local vs HTTP Offload): ${report.small3dBuild.localSmallPartMs} ms local vs ${report.small3dBuild.offloadLoopbackMs} ms offload -> Local Rubicon is ${report.small3dBuild.speedupVsOffload}x faster`);
      }
      if (report.quick3dPreview.ms != null) {
        console.log(`3D Quick Path-Trace (480x360@12):   ${report.quick3dPreview.ms} ms (${report.quick3dPreview.bytes} bytes)`);
      }
      console.log(`Photo Small Job (inspect/edit/cmp): ${photoInspectMs} ms / ${photoEditMs} ms / ${photoCompareMs} ms (inline preview ${report.smallPhoto.inlinePreviewBytes} bytes)`);
      console.log(`MCP Small 3D Call & Spec Budget:    ${mcpSmall3dMs} ms | ${MCP_TOOLS.length} tools | spec ~${report.mcp.estimatedSpecTokens} tokens`);
      console.log(`Auto-Routing Decisions:             ${JSON.stringify(routingChecks)}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
