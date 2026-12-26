// The headless Chrome helper itself: a browser that dies must fail the test at once, not leave it waiting.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chrome, openChrome } from './chrome.ts';

test('a Chrome that dies fails the waiting script straight away', {
  skip: (!chrome && 'needs Chrome') || (process.platform === 'win32' && 'uses pkill'), timeout: 60_000,
}, async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-chrome-helper-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
  const server = http.createServer((_req, res) => res.setHeader('Content-Type', 'text/html').end('<p>Test page'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as import('node:net').AddressInfo;
  const page = await openChrome(`http://127.0.0.1:${port}/`, '800,600', profile);
  assert.equal(await page.run('return 1 + 1'), 2);

  const waiting = page.run('await new Promise(() => {})');
  spawnSync('pkill', ['-KILL', '-f', `user-data-dir=${profile}`]);
  await assert.rejects(waiting, /Chrome closed before it answered/);
  await assert.rejects(page.run('return 1'), /no longer running/);
  await page.close();
});
