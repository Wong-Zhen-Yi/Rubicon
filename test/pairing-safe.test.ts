// Opening a pairing screen must never start heavy work: it once did, and took a whole computer down with it. These
// tests watch every program this process starts, on all systems. Synthetic data only: made-up media in scratch
// folders, random ports, and stand-ins for ffmpeg, Blender and the browser.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import diagnostics from 'node:diagnostics_channel';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { MAX_HELPERS, helperCount, memoryForHeavy, pickVictim, sharedLimits, startHelper } from '../src/child-limits.ts';
import { startServer, type StartOptions } from '../src/server.ts';
import { chrome, openChrome } from './chrome.ts';
import { glbTriangle } from './model-fixtures.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TRAY = 'pairing-safe-test';

/** Programs started since the last call, by name. Looking whether the computer is idle doesn't count as work. */
const started: ChildProcess[] = [];
diagnostics.subscribe('child_process', (message) => started.push((message as { process: ChildProcess }).process));
function takeStarted() {
  return started.splice(0)
    .map((child) => child.spawnargs?.join(' ') ?? '')
    .filter((line) => !/gdbus|xprintidle|loginctl|RubiconIdle|ioreg/.test(line));
}

function request(port: number, method: string, route: string, opts: { phone?: string | true; tray?: boolean; body?: object } = {}) {
  return new Promise<{ status: number; body: any; cookie?: string }>((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: route, method,
      headers: {
        // A name instead of an address: this is how a request from another device looks (see isLocalRequest).
        ...(opts.phone ? { Host: `rubicon.test:${port}` } : {}),
        ...(typeof opts.phone === 'string' ? { Cookie: opts.phone } : {}),
        ...(opts.tray ? { Authorization: `Bearer ${TRAY}` } : {}),
        'X-Requested-With': 'rubicon', 'Content-Type': 'application/json',
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({
        status: res.statusCode!, cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
        body: res.headers['content-type']?.includes('json') ? JSON.parse(data) : data,
      }));
    });
    req.on('error', reject);
    req.end(opts.body ? JSON.stringify(opts.body) : undefined);
  });
}

/** A made-up library with everything that could cause work: a movie, a photo, a GLB and a Blender file, none with covers. */
async function library(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pair-safe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const write = (rel: string, body: Buffer | string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  write('Movies/Test Movie (2001)/Test Movie (2001).mkv', '');
  write('Photos/Album/one.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  write('Models/Shape/shape.glb', glbTriangle([0.9, 0.02, 0.02]));
  write('Models/Scene/scene.blend', Buffer.concat([Buffer.from('BLENDER-v405'), Buffer.alloc(4000)]));
  // Node itself stands in for every program: it exists everywhere, and answers or refuses quickly.
  write('data/config.json', JSON.stringify({ ffmpegPath: process.execPath, ffprobePath: process.execPath, blenderPath: process.execPath, translateTitles: false }));
  const before = process.env.RUBICON_CHROME;
  process.env.RUBICON_CHROME = process.execPath;
  t.after(() => {
    if (before === undefined) delete process.env.RUBICON_CHROME;
    else process.env.RUBICON_CHROME = before;
  });
  const start = (opts: StartOptions = {}) => startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: TRAY, ...opts });
  const app = await start();
  for (const [name, type] of [['Movies', 'movies'], ['Photos', 'photos'], ['Models', 'models']]) {
    const res = await request(app.port, 'POST', '/api/libraries', { body: { name, type, paths: [path.join(root, name)] } });
    assert.equal(res.status, 200);
  }
  await app.scanner.idle();
  await app.close();
  await wait(100);
  takeStarted();
  return { root, start };
}

/** Opens and closes the pairing screens as the start page, "Pair a device" and the tray do. Returns the code. */
async function openPairing(port: number, times: number) {
  let code = '';
  for (let i = 0; i < times; i++) {
    assert.equal((await request(port, 'GET', '/api/me')).status, 200);
    // 409 where the only address is this computer's own; the tray's window answers with an empty list.
    assert.ok([200, 409].includes((await request(port, 'POST', '/api/pair', { body: {} })).status));
    code = (await request(port, 'POST', '/api/control/pair', { tray: true })).body.code;
    assert.equal((await request(port, 'GET', `/api/pair/${code}`)).status, 200);
    assert.equal((await request(port, 'GET', `/api/control/pair/${code}`, { tray: true })).status, 200);
  }
  return code;
}

test('a headless server pairs a device without loading the library or starting any program', async (t) => {
  const { start } = await library(t);
  const app = await start({ lazy: true, prewarmModels: true, coversMayRun: async () => true });
  try {
    // A browser that isn't paired asks for these two together when it opens (see boot in web/app.js).
    for (const route of ['/api/me', '/api/home']) assert.equal((await request(app.port, 'GET', route, { phone: true })).status, 401);
    const code = await openPairing(app.port, 50);
    const paired = await request(app.port, 'POST', '/api/pair/redeem', { phone: true, body: { code } });
    assert.equal(paired.status, 200);
    assert.equal((await request(app.port, 'GET', '/api/me', { phone: paired.cookie })).body.local, false);
    await wait(1000);
    assert.equal(app.loaded, false);
    assert.deepEqual(takeStarted(), []);
  } finally {
    await app.close();
  }
});

test('a full server starts nothing heavy while pairing is open or a phone has just joined, and carries on after', async (t) => {
  const { start } = await library(t);
  // Covers may be drawn at any time as far as the computer is concerned; only pairing holds them back here.
  const app = await start({ lazy: true, prewarmModels: true, coversMayRun: async () => true, pairingQuietMs: { open: 3000, paired: 3000 } });
  try {
    const code = await openPairing(app.port, 1);
    const { cookie } = await request(app.port, 'POST', '/api/pair/redeem', { phone: true, body: { code } });
    assert.equal(app.pairingNow, true);
    // What the phone's Home page asks for: the shelves, and a cover for every model, which would run Blender.
    assert.equal((await request(app.port, 'GET', '/api/home', { phone: cookie })).status, 200);
    assert.equal(app.loaded, true);
    const libraries = (await request(app.port, 'GET', '/api/libraries', { phone: cookie })).body as { id: number; type: string }[];
    const models = (await request(app.port, 'GET', `/api/libraries/${libraries.find((l) => l.type === 'models')!.id}/models`, { phone: cookie })).body.models as { id: number; format: string }[];
    const blend = models.find((m) => m.format === 'blend')!;
    assert.equal((await request(app.port, 'GET', `/api/models/${blend.id}`, { phone: cookie })).body.canView, true);
    assert.equal((await request(app.port, 'GET', `/api/models/${blend.id}/view.glb?light=1&quick=1&compact=1`, { phone: cookie })).status, 503);
    await wait(1000);
    assert.equal(app.pairingNow, true, 'the test is still within the quiet time');
    // Loading the library asks ffmpeg and ffprobe for their versions, and nothing more.
    const work = takeStarted().filter((line) => !/ -version$/.test(line));
    assert.deepEqual(work, []);

    // The same requests after the quiet time do start work, so this test would notice it.
    await wait(3200);
    assert.equal(app.pairingNow, false);
    assert.notEqual((await request(app.port, 'GET', `/api/models/${blend.id}/view.glb?light=1&quick=1&compact=1`, { phone: cookie })).status, 503);
    assert.ok(takeStarted().some((line) => line.includes('--factory-startup')), 'Blender is looked for again');
  } finally {
    await app.close();
  }
});

test('background programs share one limit on how many run at once', async () => {
  const sleep = ['-e', 'setTimeout(() => {}, 300)'];
  let most = 0;
  const jobs = Array.from({ length: MAX_HELPERS * 3 }, async () => {
    const child = await startHelper(process.execPath, sleep, 'ignore', { maxMs: 10_000 });
    most = Math.max(most, started.filter((c) => c.pid && c.exitCode === null && c.signalCode === null && c.spawnargs?.includes(sleep[1])).length);
    await new Promise((resolve) => child.once('exit', resolve));
  });
  await Promise.all(jobs);
  assert.ok(most > 1 && most <= MAX_HELPERS, `${most} at once`);
  assert.equal(helperCount(), 0);
  started.length = 0;
});

test('a job stopped while it waits gives up its turn, and a missing program is reported as missing', async () => {
  const busy = await Promise.all(Array.from({ length: MAX_HELPERS }, () => startHelper(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], 'ignore')));
  const stop = new AbortController();
  const waiting = startHelper(process.execPath, ['-e', ''], 'ignore', { signal: stop.signal });
  stop.abort();
  await assert.rejects(waiting);
  const ended = busy.map((child) => new Promise((resolve) => child.once('exit', resolve)));
  busy.forEach((child) => child.kill('SIGKILL'));
  await Promise.all(ended);
  assert.equal(helperCount(), 0);
  const missing = await startHelper('rubicon-no-such-program', [], 'ignore');
  const err = await new Promise<NodeJS.ErrnoException>((resolve) => missing.once('error', resolve));
  assert.equal(err.code, 'ENOENT');
  started.length = 0;
});

test('low memory keeps gigabyte jobs from starting and ends running ones, the hungriest kind first', () => {
  const mem = (availableMb: number, totalMb = 16_000) => ({ availableMb, totalMb });
  assert.equal(memoryForHeavy(mem(9000)), true);
  assert.equal(memoryForHeavy(mem(1500)), false);
  assert.equal(memoryForHeavy(null), true, 'where free memory is not known');
  const list: [string, boolean][] = [['thumbnail', false], ['blender', true], ['photo', false]];
  assert.equal(pickVictim(list, mem(2000)), null);
  assert.equal(pickVictim(list, null), null);
  assert.equal(pickVictim(list, mem(500)), 'blender');
  assert.equal(pickVictim(list.filter(([, heavy]) => !heavy), mem(500)), 'photo');
  assert.equal(pickVictim([], mem(500)), null);
  assert.deepEqual(sharedLimits(16_000, 12).slice(0, 3), ['MemoryMax=4000M', 'MemorySwapMax=512M', 'CPUQuota=600%']);
  assert.equal(sharedLimits(4000, 1)[0], 'MemoryMax=2048M');
});

test('"Pair a device" stops the page behind it from being drawn', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const { root, start } = await library(t);
  const app = await start({ pairingQuietMs: { open: 60_000, paired: 60_000 } });
  const page = await openChrome(`http://127.0.0.1:${app.port}/`, '1280,800', path.join(root, 'chrome'));
  try {
    const seen = await page.run(`
      const wait = async (fn) => { for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } throw new Error('Timed out: ' + document.body.innerText.slice(0, 200)); };
      const button = (text) => [...document.querySelectorAll('button, a')].find((b) => b.textContent.includes(text));
      const contexts = [];
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { contexts.push(kind); return getContext.call(this, kind, ...rest); };
      (await wait(() => button('Open library'))).click();
      (await wait(() => button('Pair a device'))).click();
      await wait(() => document.querySelector('dialog.pair[open]'));
      contexts.length = 0;
      const shown = () => getComputedStyle(document.querySelector('.main')).visibility;
      const behind = shown();
      const dialog = getComputedStyle(document.querySelector('dialog.pair')).visibility;
      await new Promise((r) => setTimeout(r, 1500));
      const drawn = contexts.filter((k) => /webgl/.test(k)).length;
      [...document.querySelectorAll('dialog.pair button')].find((b) => b.textContent === 'Done').click();
      await wait(() => !document.querySelector('dialog.pair'));
      return { behind, dialog, drawn, after: shown() };
    `);
    assert.deepEqual(seen, { behind: 'hidden', dialog: 'visible', drawn: 0, after: 'visible' });
  } finally {
    await page.close();
    await app.close();
  }
});

test('Home is asked for together with /api/me only when it is what will be shown, and used once', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const { root, start } = await library(t);
  const app = await start({ pairingQuietMs: { open: 60_000, paired: 60_000 } });
  // Stands between the page and the server: notes every API request, and answers /api/me only after a while.
  let calls: string[] = [];
  let meAnswered = false;
  let homeBeforeMe = false;
  let failHome = 0;
  let asStranger = false;
  const proxy = http.createServer((req, res) => {
    const route = req.url!.split('?')[0];
    if (route.startsWith('/api/')) calls.push(route);
    if (route === '/api/home') {
      if (!meAnswered) homeBeforeMe = true;
      if (failHome > 0) {
        failHome--;
        res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"Made-up failure"}');
        return;
      }
    }
    const host = `${asStranger ? 'rubicon.test' : '127.0.0.1'}:${app.port}`;
    const up = http.request({ hostname: '127.0.0.1', port: app.port, path: req.url, method: req.method, headers: { ...req.headers, host } }, (answer) => {
      setTimeout(() => {
        if (route === '/api/me') meAnswered = true;
        res.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(res);
      }, route === '/api/me' ? 400 : 0);
    });
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const page = await openChrome(`http://127.0.0.1:${(proxy.address() as { port: number }).port}/`, '1280,800', path.join(root, 'chrome-home'));
  const helpers = `
    const wait = async (fn) => { for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } throw new Error('Timed out: ' + document.body.innerText.slice(0, 200)); };
    const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.includes(text));
    const home = () => document.querySelector('.main .card-title');
  `;
  const homes = () => calls.filter((c) => c === '/api/home').length;
  /** Loads the page again at `hash`, and runs `script` once the new page is there. */
  const reload = async (hash: string, script: string) => {
    await page.run(`window.old = true; history.replaceState(null, '', '/${hash}');`);
    calls = [];
    meAnswered = homeBeforeMe = false;
    await page.run('setTimeout(() => location.reload(), 0);');
    for (let i = 0; i < 100 && !calls.includes('/api/me'); i++) await wait(50);
    return page.run(`${helpers} await wait(() => !window.old); ${script}`);
  };
  try {
    // Behind the splash nothing is loaded.
    await page.run(`${helpers} await wait(() => button('Open library')); await new Promise((r) => setTimeout(r, 300));`);
    assert.equal(homes(), 0);
    await page.run(`${helpers} button('Open library').click(); await wait(home);`);
    assert.equal(homes(), 1);

    // Without the splash the two overlap, and the answer is used once: coming back to Home asks again.
    await page.run(`localStorage.setItem('rubicon.splash', 'false');`);
    await reload('', 'await wait(home);');
    assert.equal(homeBeforeMe, true);
    assert.equal(homes(), 1);
    await page.run(`${helpers} location.hash = '#/watchlist'; await wait(() => document.querySelector('.main h1')?.textContent === 'Watchlist'); location.hash = '#/'; await wait(home);`);
    assert.equal(homes(), 2);

    // Another page doesn't ask for Home.
    await reload('#/watchlist', `await wait(() => document.querySelector('.main h1')?.textContent === 'Watchlist');`);
    assert.equal(homes(), 0);

    // The viewer goes elsewhere before /api/me answers: the early answer is dropped, and Home asks again later.
    await reload('', `location.hash = '#/watchlist'; await wait(() => document.querySelector('.main h1')?.textContent === 'Watchlist');`);
    assert.equal(homes(), 1);
    await page.run(`${helpers} location.hash = '#/'; await wait(home);`);
    assert.equal(homes(), 2);

    // A request that fails is made again, and what that says is shown.
    failHome = 2;
    assert.match(await reload('', `await wait(() => button('Try again')); return document.querySelector('.main').textContent;`), /Something went wrong.*Made-up failure/);
    assert.equal(homes(), 2);
    await page.run(`${helpers} button('Try again').click(); await wait(home);`);

    // A browser that was never paired gets the pairing screen without a notice, and no error is left unhandled.
    asStranger = true;
    const seen = await reload('', `
      const errors = [];
      window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
      await wait(() => document.querySelector('.code-input'));
      await new Promise((r) => setTimeout(r, 300));
      return { errors, title: document.querySelector('h1').textContent, notice: document.querySelector('#pair-error').textContent };
    `);
    assert.deepEqual(seen, { errors: [], title: 'Pair this browser', notice: '' });
    assert.equal(homes(), 1);
  } finally {
    await page.close();
    proxy.close();
    proxy.closeAllConnections();
    await app.close();
  }
});
