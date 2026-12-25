import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { VideoStudioManager } from '../src/studio-video.ts';
import { cleanupStack } from './cleanup.ts';

test('VideoStudioManager detects bundled OpenCutStudio and manages lazy start/stop lifecycle', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-video-studio-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mgr = new VideoStudioManager(tmp, () => '', () => '');
  cleanup.defer(() => mgr.stop());

  const initial = mgr.status(false);
  assert.equal(initial.present, true, 'studio/video/ OpenCutStudio package is present');
  assert.equal(initial.running, false, 'lazy: not running until requested');
  assert.equal(initial.mcpToken, null, 'non-local status never exposes MCP token');

  if (initial.installed && initial.built) {
    const started = await mgr.start(true);
    assert.equal(started.running, true, started.error ?? 'expected OpenCutStudio to start');
    assert.ok(started.port && started.port > 0);
    assert.ok(started.url?.startsWith('http://127.0.0.1:'));
    assert.ok(started.mcpUrl?.endsWith('/mcp'));
    assert.ok(started.mcpToken && started.mcpToken.length >= 24);

    // Verify OpenCutStudio HTTP state responds cleanly
    const res = await fetch(`${started.url}/api/state`);
    assert.equal(res.status, 200);

    await mgr.stop();
    assert.equal(mgr.status(false).running, false);
  }
});
