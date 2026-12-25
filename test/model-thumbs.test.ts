// Drawing 3D covers in the background must never slow down the computer someone is using. Opening Rubicon to pair a
// phone used to start a headless browser at once, and its software renderer took nearly every core and gigabytes.
// Synthetic data only: made-up models, scratch data folders, random ports and a stand-in for the browser and ffmpeg.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Catalog } from '../src/catalog.ts';
import type { ModelRow } from '../src/db.ts';
import { coversMayRun, type IdleSnapshot } from '../src/idle.ts';
import { limitCores, ModelThumbs, type HeadlessSession, type ModelThumbOptions } from '../src/media/model-thumbs.ts';
import type { ModelArt } from '../src/media/models.ts';
import { startServer } from '../src/server.ts';
import { glbTriangle } from './model-fixtures.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail(`Timed out waiting until ${what}`);
}

function setup(t: TestContext, options: ModelThumbOptions, render: (session: { closed: boolean }) => Promise<void>) {
  const model = { id: 1, library_id: 1, album_id: 1, path: '/made-up/shape.glb', name: 'shape.glb', format: 'glb', size: 100, mtime: 5 } as ModelRow;
  const drawn = new Set<number>();
  const count = { sessions: 0, renders: 0, open: 0 };
  const catalog = { modelCoverCandidates: () => [[model]], recordModelThumbFailure() {} } as unknown as Catalog;
  const art = {
    canConvert: async () => false, canView: async () => true, tryExtractPreview: async () => false,
    hasAnimatedThumb: (m: ModelRow) => drawn.has(m.id), hasStaticThumb: () => false,
  } as unknown as ModelArt;
  const openSession = async (): Promise<HeadlessSession> => {
    const session = { closed: false };
    count.sessions++;
    count.open++;
    return {
      async render(m) {
        count.renders++;
        await render(session);
        drawn.add(m.id);
        return { ok: true, permanent: false };
      },
      async close() {
        if (!session.closed) count.open--;
        session.closed = true;
      },
    };
  };
  const thumbs = new ModelThumbs(catalog, art, undefined, { origin: () => 'http://127.0.0.1:1', token: 'test' }, undefined,
    { openSession, findBrowser: async () => 'browser', waitPollMs: 10, drawPollMs: 10, ...options });
  t.after(() => thumbs.stop());
  return { thumbs, count, drawn };
}

const untilClosed = async (session: { closed: boolean }) => {
  while (!session.closed) await wait(5);
  throw new Error('CDP connection closed');
};

test('covers wait until the computer is free before starting a browser', async (t) => {
  let free = false;
  const { thumbs, count, drawn } = setup(t, { mayRun: async () => free }, async () => {});
  thumbs.schedule();
  await wait(100);
  assert.equal(count.sessions, 0);
  assert.equal(thumbs.activity.running, false, 'waiting is not shown as running');
  free = true;
  await thumbs.idle();
  assert.deepEqual([count.sessions, count.open, drawn.size], [1, 0, 1]);
});

test('using Rubicon stops the cover being drawn, which is drawn again later', async (t) => {
  let free = true;
  let block = true;
  const { thumbs, count, drawn } = setup(t, { mayRun: async () => free }, async (s) => { if (block) await untilClosed(s); });
  thumbs.schedule();
  await until(() => count.renders === 1, 'the first render starts');
  free = false;
  thumbs.yieldToUser();
  await until(() => count.open === 0, 'the browser is closed');
  await wait(50);
  assert.equal(count.sessions, 1, 'no new browser while the computer is in use');
  block = false;
  free = true;
  await thumbs.idle();
  assert.equal(drawn.size, 1);
});

test('a running render stops when the computer gets busy or low on memory', async (t) => {
  let free = true;
  const { thumbs, count } = setup(t, { mayRun: async () => free }, untilClosed);
  thumbs.schedule();
  await until(() => count.renders === 1, 'the render starts');
  free = false;
  await until(() => count.open === 0, 'the browser is closed without any request');
});

test('a model that stalls the browser is not tried again on every pass', async (t) => {
  const { thumbs, count } = setup(t, {}, async () => { throw new Error('CDP Runtime.evaluate timed out'); });
  for (let i = 0; i < 3; i++) {
    thumbs.schedule();
    await thumbs.idle();
  }
  assert.equal(count.renders, 1);
  thumbs.retryStalled();
  thumbs.schedule();
  await thumbs.idle();
  assert.equal(count.renders, 2, 'Retry tries it again');
});

test('stopping does not wait for the computer to become free', async (t) => {
  const { thumbs } = setup(t, { mayRun: async () => false, waitPollMs: 60_000 }, async () => {});
  thumbs.schedule();
  await wait(20);
  const start = Date.now();
  await thumbs.stop();
  assert.ok(Date.now() - start < 1000);
});

test('covers need an unused computer and enough memory', () => {
  const snap = (reason: IdleSnapshot['reason'], idleSeconds = 600, source: IdleSnapshot['source'] = 'input'): IdleSnapshot =>
    ({ idle: reason === null, idleSeconds, source, cpuUsage: 0, reason });
  const mem = (availableMb: number, totalMb = 16_000) => ({ availableMb, totalMb });
  assert.equal(coversMayRun(snap(null), false, 300, mem(9000)), true);
  assert.equal(coversMayRun(snap(null), false, 300, null), true);
  assert.equal(coversMayRun(snap(null), false, 300, mem(3000)), false, 'too little memory to start');
  assert.equal(coversMayRun(snap(null), true, 300, mem(3000)), true, 'enough to carry on');
  assert.equal(coversMayRun(snap(null), true, 300, mem(1500)), false, 'too little to carry on');
  assert.equal(coversMayRun(snap('cpuBusy'), false, 300, mem(9000)), false);
  assert.equal(coversMayRun(snap('cpuBusy'), true, 300, mem(9000)), true, 'its own work does not stop it');
  assert.equal(coversMayRun(snap('cpuBusy', 0, 'cpu'), true, 300, mem(9000)), true);
  assert.equal(coversMayRun(snap('cpuBusy', 2), true, 300, mem(9000)), false, 'someone came back to the computer');
  for (const reason of ['userActive', 'rubiconActive', 'playbackActive'] as const) {
    assert.equal(coversMayRun(snap(reason), true, 300, mem(9000)), false, reason);
  }
});

test('the software renderer gets a quarter of the cores where that can be set', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => i);
  assert.deepEqual(limitCores('chrome', ['--x'], twelve, '/usr/bin/taskset'), ['/usr/bin/taskset', ['-c', '9,10,11', 'chrome', '--x']]);
  assert.deepEqual(limitCores('chrome', ['--x'], [4, 5], '/usr/bin/taskset'), ['/usr/bin/taskset', ['-c', '5', 'chrome', '--x']]);
  assert.deepEqual(limitCores('chrome', ['--x'], twelve, null), ['chrome', ['--x']]);
});

function script(file: string, body: string) {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

const post = (port: number, route: string, body: object) => fetch(`http://127.0.0.1:${port}${route}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' }, body: JSON.stringify(body),
});

test('opening the pairing screen on a headless server does not start a browser', { skip: process.platform === 'win32' && 'uses a shell script' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pair-covers-'));
  const dataDir = path.join(root, 'data');
  const models = path.join(root, 'Models', 'Test Shape');
  fs.mkdirSync(models, { recursive: true });
  fs.writeFileSync(path.join(models, 'shape.glb'), glbTriangle([0.9, 0.02, 0.02]));
  const marker = path.join(root, 'browser-started');
  const before = process.env.RUBICON_CHROME;
  process.env.RUBICON_CHROME = script(path.join(root, 'browser'), `echo started >> '${marker}'\nexit 0`);
  t.after(() => {
    if (before === undefined) delete process.env.RUBICON_CHROME;
    else process.env.RUBICON_CHROME = before;
    fs.rmSync(root, { recursive: true, force: true });
  });
  // The search for Blender comes before the browser, and starting the real one can take seconds.
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ blenderPath: script(path.join(root, 'blender'), 'exit 1') }));
  const first = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true });
  await post(first.port, '/api/libraries', { name: 'Made up', type: 'models', paths: [path.dirname(models)] });
  await first.scanner.idle();
  await first.close();

  const app = await startServer({ dataDir, port: 0, host: '0.0.0.0', quiet: true, lazy: true, prewarmModels: true });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${app.port}/api/me`)).status, 200);
    await post(app.port, '/api/pair', {});
    for (let i = 0; i < 30 && !fs.existsSync(marker); i++) await wait(100);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    await app.close();
  }
});

test('pairing on a headless server answers while ffmpeg hangs', { skip: process.platform === 'win32' && 'uses a shell script' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pair-slow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const slow = script(path.join(root, 'slow'), 'exec sleep 5');
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ ffmpegPath: slow, ffprobePath: slow }));
  const app = await startServer({ dataDir, port: 0, host: '0.0.0.0', quiet: true, lazy: true });
  try {
    const start = Date.now();
    const res = await post(app.port, '/api/pair', {});
    assert.ok([200, 409].includes(res.status), 'a link, or 409 on a computer without a network');
    assert.ok(Date.now() - start < 2500, `took ${Date.now() - start} ms`);
  } finally {
    await app.close();
  }
});
