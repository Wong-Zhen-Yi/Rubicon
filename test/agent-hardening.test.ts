import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseFlags as parseComputeFlags } from '../src/compute-cli.ts';
import { shellQuote } from '../src/compute-link.ts';
import { startServer } from '../src/main.ts';
import { createMcpHandler, MCP_INSTRUCTIONS, MCP_TOOLS } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';
import { parseFlags as parsePhotoFlags } from '../src/photo-edit-cli.ts';
import { parseFlags as parseStudio3DFlags } from '../src/studio3d/cli.ts';
import { findBobBinary } from '../src/studio3d/engine.ts';
import { cleanupStack } from './cleanup.ts';
import { hasFfmpeg, makeImage } from './photo-fixtures.ts';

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

test('MCP initialize returns instructions, all tools have annotations, and mcp:config prints T3 Code JSON', async () => {
  const handle = createMcpHandler({} as unknown as ModelRenderSession);
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  const initRes = init?.result as { instructions?: string; serverInfo?: { name: string } };
  assert.equal(initRes.serverInfo?.name, 'rubicon');
  assert.equal(initRes.instructions, MCP_INSTRUCTIONS);
  assert.ok((initRes.instructions?.length ?? 0) > 100);

  for (const tool of MCP_TOOLS) {
    assert.ok('annotations' in tool && tool.annotations, `tool ${tool.name} missing annotations`);
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', `tool ${tool.name} readOnlyHint`);
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean', `tool ${tool.name} destructiveHint`);
  }

  const videoSt = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'studio_video_status', arguments: {} } });
  const st = JSON.parse((videoSt?.result as any).content[0].text);
  assert.equal(typeof st.present, 'boolean');
  assert.equal(typeof st.running, 'boolean');

  const cfgOut = execFileSync(process.execPath, ['scripts/mcp-config.ts', '--t3', '--offload-device', 'room-pc'], { encoding: 'utf8' });
  const cfg = JSON.parse(cfgOut);
  assert.equal(cfg.name, 'rubicon');
  assert.equal(cfg.env.RUBICON_OFFLOAD_DEVICE, 'room-pc');
  assert.ok(cfg.args[0].endsWith(path.join('src', 'mcp-start.js')));
});

test('MCP one-call workflows: studio3d_pipe preview, compact responses, photo_edit compare, and HTML slider', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mcp-onecall-'));
  cleanupStack(t).defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const handle = createMcpHandler({} as unknown as ModelRenderSession);

  // Compact studio3d_create (omits full scene unless include_scene=true)
  const scenePath = path.join(tmp, 'part.r3d.json');
  const created = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'studio3d_create', arguments: { path: scenePath, name: 'Part', preset: 'empty' } },
  });
  const createdJson = JSON.parse((created?.result as any).content[0].text);
  assert.equal(createdJson.ok, true);
  assert.equal(createdJson.scene, undefined, 'compact default omits full scene');

  // studio3d_pipe preview=true auto-renders a temp PNG, omits echoed pipe, and returns T3 Code markdown
  if (findBobBinary()) {
    const piped = await handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'studio3d_pipe',
        arguments: {
          pipe: 'b = box(0.4, 0.4, 0.4) | mat("brass")',
          preview: true,
          width: 256,
          height: 192,
          spp: 4,
        },
      },
    });
    const content = (piped?.result as any).content;
    const pipeJson = JSON.parse(content[0].text);
    assert.equal(pipeJson.ok, true);
    assert.equal(pipeJson.pipe, undefined, 'compact default omits echoed pipe');
    assert.ok(pipeJson.renderPath && fs.existsSync(pipeJson.renderPath));
    assert.match(pipeJson.markdown, /^!\[.*\]\(.+\.png\)$/);
    assert.equal(content[1]?.type, 'image');
    fs.rmSync(pipeJson.renderPath, { force: true });
  }

  // photo_edit with compare=true returns edited photo + side-by-side comparison in 1 call
  const src = makeImage(path.join(tmp, 'in.png'), 240, 160, 'royalblue');
  const out = path.join(tmp, 'out.jpg');
  const edited = await handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'photo_edit',
      arguments: { path: src, output_path: out, preset: 'vivid', compare: true },
    },
  });
  const editContent = (edited?.result as any).content;
  const editJson = JSON.parse(editContent[0].text);
  assert.equal(editJson.ok, true);
  assert.match(editJson.markdown, /^!\[.*\]\(.+\.jpg\)$/);
  assert.ok(editJson.comparePath && fs.existsSync(editJson.comparePath));
  assert.match(editJson.compareMarkdown, /^!\[Before \| After\]\(.+\)$/);
  assert.equal(editContent[1]?.type, 'image');
  fs.rmSync(editJson.comparePath, { force: true });

  // photo_compare with html=true generates self-contained interactive slider HTML
  const htmlPath = path.join(tmp, 'compare.html');
  const cmp = await handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'photo_compare',
      arguments: { before_path: src, after_path: out, output_path: path.join(tmp, 'cmp.jpg'), html: true, html_path: htmlPath },
    },
  });
  const cmpJson = JSON.parse((cmp?.result as any).content[0].text);
  assert.equal(cmpJson.htmlPath, htmlPath);
  const htmlText = fs.readFileSync(htmlPath, 'utf8');
  assert.match(htmlText, /type="range"/);
  assert.ok(htmlText.includes(src) && htmlText.includes(out));
});
