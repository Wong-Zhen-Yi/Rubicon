import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseFlags as parseComputeFlags } from '../src/compute-cli.ts';
import { shellQuote } from '../src/compute-link.ts';
import { startServer } from '../src/main.ts';
import { parseFlags as parsePhotoFlags } from '../src/photo-edit-cli.ts';
import { parseFlags as parseStudio3DFlags } from '../src/studio3d/cli.ts';
import { cleanupStack } from './cleanup.ts';

test('CLI parseFlags does not swallow positional arguments after boolean flags', () => {
  const s3d = parseStudio3DFlags(['--solid', '/tmp/part.pipe', '--out', '/tmp/part.glb']);
  assert.deepEqual(s3d.positional, ['/tmp/part.pipe']);
  assert.equal(s3d.flags.solid, true);
  assert.equal(s3d.flags.out, '/tmp/part.glb');

  const photo = parsePhotoFlags(['--auto-levels', '--flip-x', '/tmp/in.jpg', '--out', '/tmp/out.jpg']);
  assert.deepEqual(photo.positional, ['/tmp/in.jpg']);
  assert.equal(photo.flags['auto-levels'], true);
  assert.equal(photo.flags['flip-x'], true);
  assert.equal(photo.flags.out, '/tmp/out.jpg');

  const compute = parseComputeFlags(['--has-peer', 'studio3d_render', '--width', '2048']);
  assert.deepEqual(compute.positional, ['studio3d_render']);
  assert.equal(compute.flags['has-peer'], true);
  assert.equal(compute.flags.width, '2048');
});

test('shellQuote safely escapes spaces and metacharacters', () => {
  assert.equal(shellQuote('render $(id).png'), "'render $(id).png'");
  assert.equal(shellQuote("it's.png"), "'it'\\''s.png'");
});

test('MCP stdio server handles early stdout close (EPIPE) without crashing', async () => {
  const child = spawn(process.execPath, ['src/mcp.ts'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));

  // Read only the first byte of the response then destroy stdout to trigger EPIPE on subsequent writes.
  child.stdout.once('data', () => {
    child.stdout.destroy();
  });

  child.stdin.write(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n'
    + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n',
  );
  child.stdin.end();

  const code = await new Promise<number | null>((resolve) => {
    child.once('exit', (exitCode) => resolve(exitCode));
  });
  assert.equal(code, 0, `expected clean exit on EPIPE, got code=${code}, stderr=${stderr}`);
  assert.equal(stderr.includes('EPIPE'), false, `unexpected EPIPE error in stderr: ${stderr}`);
});

test('Studio3D ops route returns 400 on empty ops and SSE events call keepOpen', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-agent-hardening-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());

  const createRes = await fetch(`http://127.0.0.1:${app.port}/api/studio/3d/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Test', preset: 'empty' }),
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json() as { scene: { id: string } };

  // Empty ops must return 400 (not 500).
  const badOps = await fetch(`http://127.0.0.1:${app.port}/api/studio/3d/projects/${created.scene.id}/ops`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({}),
  });
  assert.equal(badOps.status, 400);

  // Unknown project ID on renders endpoint must return 404.
  const badRender = await fetch(`http://127.0.0.1:${app.port}/api/studio/3d/projects/nonexistent/renders/missing.png`);
  assert.equal(badRender.status, 404);

  // Open SSE connection on /api/studio/3d/events should call keepOpen() and not permanently block isIdle().
  const sseReq = http.get(`http://127.0.0.1:${app.port}/api/studio/3d/events`);
  cleanup.defer(() => sseReq.destroy());
  await new Promise<void>((resolve, reject) => {
    sseReq.once('error', reject);
    sseReq.once('response', (res) => {
      assert.equal(res.statusCode, 200);
      res.once('data', () => resolve());
    });
  });

  // Wait slightly over the 2s idle threshold and confirm server is idle despite open SSE stream.
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(app.isIdle(), true);
});
