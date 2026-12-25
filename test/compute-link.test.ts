import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ComputeLinkManager,
  executeWorkerPayload,
  findComputerLinkBinary,
  isTailnetLinkingEnabled,
} from '../src/compute-link.ts';
import { startServer } from '../src/main.ts';
import { createMcpHandler } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';
import { findBobBinary } from '../src/studio3d/engine.ts';
import { cleanupStack } from './cleanup.ts';
import { hasFfmpeg, makeImage } from './photo-fixtures.ts';

const hasBob = Boolean(findBobBinary());

test('ComputeLinkManager persists Tailscale linking setting and peer entries', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-compute-store-'));
  cleanupStack(t).defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mgr = new ComputeLinkManager(tmp);
  assert.equal(isTailnetLinkingEnabled(tmp), false);

  mgr.updateSettings({ trustTailnet: true });
  assert.equal(isTailnetLinkingEnabled(tmp), true);

  const peer = mgr.upsertPeer({
    name: 'Desktop-GPU',
    host: '100.64.10.20',
    clDevice: 'desktop-gpu',
    rubiconPort: 8420,
    rubiconToken: 'secret-token-123',
    transport: 'auto',
    via: 'tailscale',
  });
  assert.equal(peer.tailscaleIp, '100.64.10.20');
  assert.equal(mgr.getSettings().defaultOffloadPeerId, peer.id);

  // Redacts secret tokens on non-secret listing
  const redacted = mgr.listPeers(false);
  assert.equal(redacted.length, 1);
  assert.equal(redacted[0].rubiconToken, '•••');

  // Reloading from disk preserves settings and peers
  const mgr2 = new ComputeLinkManager(tmp);
  assert.equal(mgr2.getSettings().trustTailnetSaved, true);
  assert.equal(mgr2.listPeers(true)[0].rubiconToken, 'secret-token-123');

  assert.equal(mgr2.removePeer(peer.id), true);
  assert.equal(mgr2.listPeers(false).length, 0);
});

test('Peer-to-peer Rubicon HTTP job offloading executes 3D & Photo jobs across two Rubicon servers', { skip: (!hasBob || !hasFfmpeg) && 'needs bob and ffmpeg' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-compute-p2p-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Spin up two isolated synthetic Rubicon servers on ephemeral loopback ports: worker + client
  const worker = await startServer({ dataDir: path.join(tmp, 'worker-data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => worker.close());

  const clientMgr = new ComputeLinkManager(path.join(tmp, 'client-data'));
  const peer = clientMgr.upsertPeer({
    name: 'Worker-Node',
    host: '127.0.0.1',
    rubiconPort: worker.port,
    transport: 'rubicon-http',
    via: 'auto',
  });

  // Probe the worker peer over HTTP
  const probed = await clientMgr.probePeer(peer.id);
  assert.equal(probed.capabilities?.rubicon, true);
  assert.equal(probed.capabilities?.bob, true);

  // 1. Offload a 3D Bob-Pipe path-trace render to the worker Rubicon server
  const job3d = await clientMgr.runJob({
    peerId: peer.id,
    kind: 'studio3d_pipe',
    pipe: 'plate = box(0.2, 0.2, 0.04) | bevel(all, 0.008, segs=2) | mat("gold")\ncamera((0.4, -0.5, 0.3), (0,0,0), fov=36)\nrender(size=(256, 192), spp=4)',
    solid: true,
    width: 256,
    height: 192,
    spp: 4,
    format: 'png',
  });
  assert.equal(job3d.status, 'done', job3d.error);
  assert.equal(job3d.transport, 'rubicon-http');
  assert.equal(job3d.outputs.length, 1);
  assert.equal(fs.existsSync(job3d.outputs[0].path), true);
  assert.ok(job3d.outputs[0].bytes > 100);

  // 2. Offload a Photo Studio edit to the worker Rubicon server
  const srcPhoto = makeImage(path.join(tmp, 'in.png'), 240, 160, 'teal');
  const jobPhoto = await clientMgr.runJob({
    peerId: peer.id,
    kind: 'photo_edit',
    photoPath: srcPhoto,
    photoRecipe: { rotate: 90, preset: 'cinematic', format: 'jpeg' },
  });
  assert.equal(jobPhoto.status, 'done', jobPhoto.error);
  assert.equal(jobPhoto.outputs.length, 1);
  assert.equal(jobPhoto.outputs[0].mimeType, 'image/jpeg');
  assert.equal(fs.existsSync(jobPhoto.outputs[0].path), true);
});

test('executeWorkerPayload handles sandboxed worker requests and MCP exposes compute tools', async () => {
  const handle = createMcpHandler({} as unknown as ModelRenderSession);
  const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = (listed?.result as { tools: { name: string }[] }).tools.map((x) => x.name);
  assert.ok(names.includes('compute_discover'));
  assert.ok(names.includes('compute_offload_3d'));
  assert.ok(names.includes('compute_run'));

  // Confirm binary detection helper returns null or an existing file path
  const cl = findComputerLinkBinary();
  if (cl) assert.equal(fs.existsSync(cl), true);

  if (hasBob) {
    const out = await executeWorkerPayload({
      kind: 'studio3d_pipe',
      pipe: 'c = box(1,1,1) | mat("steel")',
      solid: true,
      format: 'glb',
    });
    assert.equal(out.ok, true, out.error);
    assert.ok(out.artifact && out.artifact.bytes > 100);
  }
});
