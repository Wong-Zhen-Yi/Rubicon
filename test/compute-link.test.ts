import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildOffloadScript,
  ComputeLinkManager,
  executeWorkerPayload,
  findComputerLinkBinary,
  isTailnetLinkingEnabled,
  offloadBobPipe,
  offloadViaComputerLink,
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

// ---------- Offloading through the Computer Link compute pool ----------

/**
 * A stand-in for `cl` that answers the four pool commands Rubicon uses and records every call,
 * so these tests never touch a real worker. `FAKE_CL_MODE` picks the scenario.
 */
function installFakeCl(t: Parameters<typeof cleanupStack>[0]): { calls: () => string[][] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-fake-cl-'));
  const log = path.join(dir, 'calls.jsonl');
  const bin = path.join(dir, 'cl');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const mode = process.env.FAKE_CL_MODE || 'ok';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const state = ${JSON.stringify(path.join(dir, 'state.json'))};
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === 'pool' && args[1] === 'status') {
  console.log(JSON.stringify({
    local: { name: 'local', device: 'this-pc', os: 'linux', online: true },
    remotes: [{ name: 'fake-pc', device: 'fake-pc', os: 'windows', online: mode !== 'offline', hosting: mode !== 'offline', error: null }],
  }));
} else if (args[0] === 'pool' && args[1] === 'submit') {
  fs.writeFileSync(state, JSON.stringify({ out: flag('--out'), argv: args.slice(args.indexOf('--') + 1) }));
  console.log(JSON.stringify({ run_id: 'fake-run-1', job: 'job-abc123', target: flag('--target'), status: 'queued' }));
} else if (args[0] === 'pool' && args[1] === 'wait') {
  const st = JSON.parse(fs.readFileSync(state, 'utf8'));
  if (mode === 'missing') {
    console.log(JSON.stringify({ run_id: 'fake-run-1', status: 'failed', timed_out: false, exit_code: 127, error: 'Could not start \`bob\`: program not found', log_tail: '' }));
    process.exit(127);
  }
  if (mode === 'slow') {
    console.log(JSON.stringify({ run_id: 'fake-run-1', status: 'running', timed_out: true }));
    process.exit(124);
  }
  fs.mkdirSync(st.out, { recursive: true });
  // One file this run asked for and one it did not: only the first may reach the caller.
  const wanted = st.argv.map((a) => /\\{out\\}\\/(.+)$/.exec(a)).find(Boolean);
  fs.writeFileSync(path.join(st.out, wanted ? wanted[1] : 'result.txt'), 'result of fake-run-1');
  fs.writeFileSync(path.join(st.out, 'unrelated.tmp'), 'x');
  console.log(JSON.stringify({ run_id: 'fake-run-1', status: 'done', timed_out: false, exit_code: 0, log_tail: 'rendered ok' }));
} else if (args[0] === 'pool' && args[1] === 'cancel') {
  console.log(JSON.stringify({ target: args[2], canceled: { 'fake-pc': [args[2]] } }));
} else {
  process.exit(2);
}
`, { mode: 0o755 });
  const prevPath = process.env.RUBICON_CL_PATH;
  const prevMode = process.env.FAKE_CL_MODE;
  process.env.RUBICON_CL_PATH = bin;
  cleanupStack(t).defer(() => {
    if (prevPath === undefined) delete process.env.RUBICON_CL_PATH;
    else process.env.RUBICON_CL_PATH = prevPath;
    if (prevMode === undefined) delete process.env.FAKE_CL_MODE;
    else process.env.FAKE_CL_MODE = prevMode;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
  };
}

const fakeClSkip = process.platform === 'win32' && 'the stand-in cl is a Unix script';

test('offload scripts use the worker\'s own shell and copy named results into the job output folder', () => {
  const win = buildOffloadScript('windows', 'ffmpeg -i in.mp4 out.mp4', ['out.mp4']);
  assert.deepEqual(win.argv, ['cmd', '/d', '/c', '{in}\\rubicon-job.cmd']);
  assert.match(win.text, /cd \/d "%RENDER_IN%"\r\nffmpeg -i in\.mp4 out\.mp4\r\n/);
  assert.match(win.text, /copy \/y "out\.mp4" "%RENDER_OUT%\\"/);
  assert.doesNotMatch(win.text, /mkdir -p|rm -rf|~\//);

  const unix = buildOffloadScript('linux', 'ffmpeg -i in.mp4 out.mp4', ["it's.mp4"]);
  assert.deepEqual(unix.argv, ['sh', '{in}/rubicon-job.sh']);
  assert.match(unix.text, /cd "\$RENDER_IN"/);
  assert.match(unix.text, /cp -f -- 'it'\\''s\.mp4' "\$RENDER_OUT\/"/);
});

test('a job offloaded to a Windows worker goes through cl pool and returns only its own files', { skip: fakeClSkip }, async (t) => {
  const fake = installFakeCl(t);
  process.env.FAKE_CL_MODE = 'ok';
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pool-out-'));
  cleanupStack(t).defer(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const outPath = path.join(outDir, 'shot.png');

  const res = await offloadBobPipe({ device: 'fake-pc', pipe: 'c = box(1,1,1)', outPath, width: 1920, height: 1080, spp: 64, timeoutMs: 90_000 });
  assert.equal(res.ranOn, 'fake-pc');
  assert.equal(res.runId, 'fake-run-1');
  assert.deepEqual(res.outputs, [outPath]);
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'result of fake-run-1');
  assert.deepEqual(fs.readdirSync(outDir), ['shot.png']);

  const submit = fake.calls().find((c) => c[1] === 'submit')!;
  const value = (name: string) => submit[submit.indexOf(name) + 1];
  assert.equal(value('--target'), 'fake-pc');
  assert.equal(value('--kind'), 'render');
  assert.equal(value('--timeout'), '90');
  assert.deepEqual(submit.slice(submit.indexOf('--') + 1), ['bob', 'codex', '--render', '{out}/shot.png', '--size', '1920x1080', '--spp', '64', '{in}/scene.pipe']);
  // Nothing is sent to a remote shell any more: no `cl run`, `cl send` or `cl get`.
  assert.ok(fake.calls().every((c) => c[0] === 'pool'));
});

test('the pictures a script names are sent to the worker, and a missing one stops the job first', { skip: fakeClSkip }, async (t) => {
  const fake = installFakeCl(t);
  process.env.FAKE_CL_MODE = 'ok';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pool-out-'));
  cleanupStack(t).defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'grit.hdr'), 'grit');
  fs.writeFileSync(path.join(dir, 'shapes.pipe'), 'c = box(1,1,1) | mat(texture="grit.hdr")');
  const job = { device: 'fake-pc', cwd: dir, outPath: path.join(dir, 'shot.png'), width: 1920, height: 1080, spp: 64 };
  await offloadBobPipe({ ...job, pipe: 'include("shapes.pipe")' });
  const submit = fake.calls().find((c) => c[1] === 'submit')!;
  const sent = submit.flatMap((a, i) => (submit[i - 1] === '--file' ? [path.basename(a)] : []));
  assert.deepEqual(sent, ['scene.pipe', 'pic1-grit.hdr']);
  assert.equal(submit[submit.indexOf('--cwd') + 1], '{in}');

  await assert.rejects(offloadBobPipe({ ...job, pipe: 'c = box(1,1,1) | mat(texture="lost.hdr")' }), /not found: "lost\.hdr" \(line 1\)/);
  assert.equal(fake.calls().filter((c) => c[1] === 'submit').length, 1);
});

test('the worker\'s own reason is reported when an offloaded job fails', { skip: fakeClSkip }, async (t) => {
  installFakeCl(t);
  process.env.FAKE_CL_MODE = 'missing';
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pool-out-'));
  cleanupStack(t).defer(() => fs.rmSync(outDir, { recursive: true, force: true }));
  await assert.rejects(
    offloadViaComputerLink({ device: 'fake-pc', remoteArgv: ['bob', 'codex'], localOutputDir: outDir }),
    /fake-run-1 on fake-pc failed \(exit 127\): Could not start `bob`: program not found/,
  );
});

test('a job that outlives its wait is cancelled on the worker', { skip: fakeClSkip }, async (t) => {
  const fake = installFakeCl(t);
  process.env.FAKE_CL_MODE = 'slow';
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pool-out-'));
  cleanupStack(t).defer(() => fs.rmSync(outDir, { recursive: true, force: true }));
  await assert.rejects(
    offloadViaComputerLink({ device: 'fake-pc', remoteCommand: 'ping -n 999 127.0.0.1', localOutputDir: outDir, timeoutMs: 5000 }),
    /did not finish in time and was cancelled/,
  );
  assert.ok(fake.calls().some((c) => c[1] === 'cancel' && c[2] === 'fake-run-1'));
});

test('an unreachable worker fails heavy renders clearly and never falls back for them', { skip: fakeClSkip }, async (t) => {
  const fake = installFakeCl(t);
  process.env.FAKE_CL_MODE = 'offline';
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pool-out-'));
  cleanupStack(t).defer(() => fs.rmSync(outDir, { recursive: true, force: true }));
  await assert.rejects(
    offloadBobPipe({ device: 'fake-pc', pipe: 'c = box(1,1,1)', outPath: path.join(outDir, 'big.png'), width: 3840, height: 2160, spp: 128 }),
    /fake-pc can't take jobs right now: it is offline\. This job \(3840x2160, 128 spp\) is too heavy to run on this computer/,
  );
  await assert.rejects(
    offloadViaComputerLink({ device: 'fake-pc', remoteCommand: 'echo hi', localOutputDir: outDir }),
    /can't take jobs right now/,
  );
  assert.ok(fake.calls().every((c) => c[1] === 'status'), 'nothing may be submitted to an offline worker');
});

test('an unreachable worker lets a small 3D job run on this computer', { skip: fakeClSkip || (!hasBob && 'needs bob') }, async (t) => {
  installFakeCl(t);
  process.env.FAKE_CL_MODE = 'offline';
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pool-out-'));
  cleanupStack(t).defer(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const outPath = path.join(outDir, 'small.glb');
  const res = await offloadBobPipe({ device: 'fake-pc', pipe: 'c = box(1,1,1) | mat("steel")', solid: true, outPath, width: 640, height: 480, spp: 8 });
  assert.equal(res.ranOn, 'local');
  assert.match(res.fallbackReason ?? '', /it is offline/);
  assert.ok(fs.statSync(outPath).size > 100);
});

test('the compute CLI starts and prints its help', () => {
  const cli = path.join(import.meta.dirname, '..', 'src', 'compute-cli.ts');
  const res = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /offload-3d <device>/);
});
