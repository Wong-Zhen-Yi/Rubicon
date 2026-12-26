// Watch state pushed to open pages: GET /api/events, and what the web app does with it.
import { cleanupStack } from './cleanup.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { ready, watch } from '../src/contracts/events.ts';
import { WatchEvents } from '../src/events.ts';
import type { Ctx } from '../src/http.ts';
import { tokenKey } from '../src/auth.ts';
import { startServer } from '../src/main.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const chrome = [process.env.RUBICON_TEST_CHROME, 'google-chrome', 'chromium']
  .find((bin) => bin && spawnSync(bin, ['--version'], { timeout: 3000 }).status === 0);

/** A server with one movie and a two-episode show. */
async function library(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-events-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const movie = path.join(tmp, 'Movies', 'Test Movie (2001)', 'Test Movie (2001).mp4');
  const show = path.join(tmp, 'Shows', 'Test Show', 'Season 1');
  fs.mkdirSync(path.dirname(movie), { recursive: true });
  fs.mkdirSync(show, { recursive: true });
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:size=160x120:rate=2',
    '-t', '100', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', movie]);
  assert.equal(r.status, 0, r.stderr.toString());
  for (const n of [1, 2]) fs.copyFileSync(movie, path.join(show, `Test Show S01E0${n}.mp4`));
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'tray' });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + p, {
      method, headers: { 'X-Requested-With': 'test', 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
  };
  for (const [name, type] of [['Movies', 'movies'], ['Shows', 'shows']]) {
    await call('POST', '/api/libraries', { name, type, paths: [path.join(tmp, name)] });
  }
  await app.scanner.idle();
  await call('GET', '/api/upscale'); // Title pages wait for this check of the graphics card, which is slow on a busy computer.
  const movieId: number = (await call('GET', '/api/libraries/1')).json.items[0].id;
  const seriesId: number = (await call('GET', '/api/libraries/2')).json.series[0].id;
  const episodes: number[] = (await call('GET', `/api/series/${seriesId}`)).json.episodes.map((e: any) => e.id);
  const pair = async () => {
    const { code } = (await call('POST', '/api/control/pair', {}, { Authorization: 'Bearer tray' })).json;
    return (await call('POST', '/api/pair/redeem', { code })).cookie;
  };
  return { cleanup, app, base, call, pair, tmp, movieId, seriesId, episodes };
}

/** Opens the stream and reads it one event at a time. */
async function listen(url: string, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(url, { headers, signal: abort.signal });
  if (res.status !== 200) return { res, next: async () => null, close: () => abort.abort() };
  assert.match(res.headers.get('content-type')!, /^text\/event-stream/);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  /** The next event, or null once the server has ended the stream. */
  const next = async (): Promise<{ id: string; event: string; data: any } | null> => {
    for (;;) {
      const end = text.indexOf('\n\n');
      if (end >= 0) {
        const block = text.slice(0, end);
        text = text.slice(end + 2);
        const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(block)?.[1];
        if (field('event')) return { id: field('id')!, event: field('event')!, data: JSON.parse(field('data')!) };
        continue;
      }
      const got = await reader.read().catch(() => null);
      if (!got || got.done) return null;
      text += got.value;
    }
  };
  return { res, next, close: () => abort.abort() };
}

/** Every value in an event, however deep. */
const leaves = (v: unknown): unknown[] => (v && typeof v === 'object' ? Object.values(v).flatMap(leaves) : [v]);

test('watch state is pushed to paired devices', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 60_000 }, async (t) => {
  const { app, base, call, pair, movieId, seriesId, episodes } = await library(t);
  const url = `${base}/api/events`;

  await t.test('the stream needs pairing, like the rest of the API', async () => {
    app.store.update({ trustLocal: false });
    assert.equal((await listen(url)).res.status, 401);
    assert.equal((await listen(url, { Cookie: 'rubicon_session=made-up' })).res.status, 401);
    const cookie = await pair();
    assert.equal((await listen(url, { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' })).res.status, 403);
    const head = await fetch(url, { method: 'HEAD', headers: { Cookie: cookie } });
    assert.equal(head.status, 200);
    const s = await listen(url, { Cookie: cookie });
    ready.check((await s.next())!.data, 'ready');
    s.close();
  });

  await t.test('what one device watches reaches the others, as IDs and numbers only', async () => {
    const [tv, phone] = [await pair(), await pair()];
    const s = await listen(url, { Cookie: phone });
    await s.next();
    const said = async () => {
      const e = (await s.next())!;
      assert.equal(e.event, 'watch');
      watch.check(e.data, 'watch');
      assert.ok(leaves(e.data).every((v) => typeof v === 'number'), JSON.stringify(e.data));
      assert.match(e.id, /^\d+$/);
      return e.data.items.map(({ updatedAt: _t, ...rest }: any) => rest);
    };
    await call('POST', `/api/items/${movieId}/progress`, { position: 40.5 }, { Cookie: tv });
    assert.deepEqual(await said(), [{ itemId: movieId, position: 40.5, resume: 40.5, watched: 0 }]);
    await call('POST', `/api/items/${movieId}/progress`, { position: 95 }, { Cookie: tv });
    assert.deepEqual(await said(), [{ itemId: movieId, position: 95, resume: 0, watched: 1 }]);
    await call('POST', `/api/items/${movieId}/watched`, { watched: false }, { Cookie: tv });
    assert.deepEqual(await said(), [{ itemId: movieId, position: 0, resume: 0, watched: 0 }]);
    await call('POST', `/api/series/${seriesId}/watched`, { watched: true }, { Cookie: tv });
    assert.deepEqual((await said()).map((i: any) => [i.itemId, i.watched]).sort(), episodes.map((id) => [id, 1]).sort());
    s.close();
  });

  await t.test('a device that reconnects is told what it missed', async () => {
    const cookie = await pair();
    const before = await listen(url, { Cookie: cookie });
    const { id } = (await before.next())!;
    before.close();
    await call('POST', `/api/items/${movieId}/progress`, { position: 33 }, { Cookie: cookie });
    for (const [u, headers] of [[`${url}?since=${id}`, {}], [`${url}?since=0`, { 'Last-Event-ID': id }]] as const) {
      const s = await listen(u, { Cookie: cookie, ...headers });
      await s.next();
      const missed = (await s.next())!.data.items.find((i: any) => i.itemId === movieId);
      assert.deepEqual([missed.position, missed.resume, missed.watched], [33, 33, 0]);
      s.close();
    }
    const s = await listen(`${url}?since=9999999999`, { Cookie: cookie });
    await s.next();
    await call('POST', `/api/items/${movieId}/progress`, { position: 34 }, { Cookie: cookie });
    assert.equal((await s.next())!.data.items[0].position, 34, 'nothing was missed, so the next event is a new one');
    s.close();
  });

  await t.test('unpairing a device ends its stream at once, and only its own', async () => {
    const [lost, kept] = [await pair(), await pair()];
    const a = await listen(url, { Cookie: lost });
    const b = await listen(url, { Cookie: kept });
    await a.next();
    await b.next();
    await call('POST', '/api/devices/forget', {}, { Cookie: lost });
    assert.equal(await a.next(), null);
    await call('POST', `/api/items/${movieId}/progress`, { position: 35 }, { Cookie: kept });
    assert.equal((await b.next())!.event, 'watch');
    const devices = (await call('GET', '/api/devices', undefined, { Cookie: kept })).json;
    await call('DELETE', `/api/devices/${devices.find((d: any) => d.current).id}`, undefined, { Cookie: kept });
    assert.equal(await b.next(), null);
  });

  await t.test('an open stream does not hold up an update, or count as using its device', async () => {
    const cookie = await pair();
    const s = await listen(url, { Cookie: cookie });
    await s.next();
    const seenAt = () => app.db.prepare('SELECT last_seen FROM sessions WHERE token = ?').get(tokenKey(decodeURIComponent(cookie.split('=')[1]))) as { last_seen: number };
    const before = seenAt().last_seen;
    await new Promise((r) => setTimeout(r, 2200));
    assert.equal(app.isIdle(), true);
    assert.equal(seenAt().last_seen, before);
    s.close();
  });
});

test('a stream ends when its device is unpaired', async () => {
  let paired = true;
  const events = new WatchEvents(() => paired, 10);
  const written: string[] = [];
  let destroyed!: () => void;
  const ended = new Promise<void>((resolve) => { destroyed = resolve; });
  const closeListeners: (() => void)[] = [];
  const res = {
    destroyed: false, writableLength: 0, writeHead() {}, write: (x: string) => written.push(x),
    on: (name: string, fn: () => void) => { if (name === 'close') closeListeners.push(fn); },
    destroy() { res.destroyed = true; closeListeners.forEach((fn) => fn()); destroyed(); },
  };
  events.open({ req: { method: 'GET' }, res, keepOpen() {} } as unknown as Ctx, 1, []);
  while (!written.includes(':\n\n')) await new Promise((r) => setTimeout(r, 5));
  paired = false;
  await Promise.race([ended, new Promise((_, reject) => setTimeout(() => reject(new Error('still open')), 2000))]);
});

test('a page follows what another device watches, without reloading', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg', timeout: 60_000 }, async (t) => {
  const { cleanup, base, call, tmp, movieId, seriesId, episodes } = await library(t);
  const browser = spawn(chrome!, [
    '--headless', '--no-sandbox', '--no-first-run', '--disable-background-networking', '--window-size=1200,900',
    '--remote-debugging-port=0', `--user-data-dir=${path.join(tmp, 'chrome')}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  cleanup.defer(async () => {
    const closed = once(browser, 'close');
    browser.kill();
    await closed;
  });
  let stderr = '';
  const port = await new Promise<string>((resolve) => browser.stderr!.on('data', (c) => {
    stderr += c;
    const m = /DevTools listening on ws:\/\/[^:]+:(\d+)/.exec(stderr);
    if (m) resolve(m[1]);
  }));

  /** Opens a page in a new tab. `run` evaluates in it; `until` waits for an expression to be true. */
  async function tab(setup = '') {
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json() as any;
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await once(ws, 'open');
    let id = 0;
    const send = (method: string, params: object) => new Promise<any>((resolve) => {
      const n = ++id;
      const on = (e: MessageEvent) => {
        const m = JSON.parse(String(e.data));
        if (m.id !== n) return;
        ws.removeEventListener('message', on);
        resolve(m.result);
      };
      ws.addEventListener('message', on);
      ws.send(JSON.stringify({ id: n, method, params }));
    });
    await send('Page.enable', {});
    // The splash screen isn't what's being tested. Loads counts calls to the API, to catch polling.
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('rubicon.splash', 'false'); window.calls = [];
      { const real = window.fetch; window.fetch = (u, o) => { window.calls.push(String(u)); return real(u, o); }; } ${setup}` });
    const run = async (expression: string) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      assert.ok(!r?.exceptionDetails, r?.exceptionDetails?.exception?.description);
      return r.result.value;
    };
    const until = async (expression: string) => {
      for (let i = 0; i < 200; i++) {
        if (await run(`!!(${expression})`).catch(() => false)) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.fail(`Never true: ${expression}\n${await run('location.hash + " " + document.body.innerText.slice(0, 500)')}`);
    };
    const open = async (hash: string, ready: string) => {
      await send('Page.navigate', { url: `${base}/#/` });
      await until(`document.querySelector('.shelf, .spotlight')`);
      await run(`location.hash = ${JSON.stringify(hash)}`);
      await until(ready);
    };
    const close = async () => {
      ws.close();
      await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`);
    };
    return { run, until, open, close };
  }
  const watchOn = (id: number, position: number) => call('POST', `/api/items/${id}/progress`, { position });
  const bar = (id: number) => `document.querySelector('[data-item="${id}"] .bar i')?.style.width`;

  await t.test('a title page', async (t) => {
    const page = await tab();
    t.after(page.close);
    await page.open(`#/item/${movieId}`, `document.querySelector('h1')?.textContent === 'Test Movie'`);
    await page.run('window.kept = document.querySelector("h1"); window.calls.length = 0');
    await watchOn(movieId, 30);
    await page.until(`document.querySelector('.actions a')?.textContent === 'Resume from 0:30'`);
    await call('POST', `/api/items/${movieId}/watched`, { watched: true });
    await page.until(`[...document.querySelectorAll('.facts span')].some((x) => x.textContent === 'Watched')`);
    assert.equal(await page.run('window.kept.isConnected'), true, 'the page was not drawn again');
    assert.deepEqual(await page.run('window.calls'), [], 'nothing was loaded again');

    // Its own button, whose change comes back as an event too.
    await page.run(`[...document.querySelectorAll('.actions button')].find((b) => b.textContent === 'Mark unwatched').click()`);
    await page.until(`[...document.querySelectorAll('.actions button')].some((b) => b.textContent === 'Mark watched')`);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await call('GET', `/api/items/${movieId}`)).json.watched, false);
    assert.equal(await page.run(`[...document.querySelectorAll('.actions button')].find((b) => b.textContent.startsWith('Mark')).textContent`), 'Mark watched');
  });

  await t.test('Home, where progress redraws a card and a finished episode changes the shelves', async (t) => {
    await watchOn(movieId, 20);
    await watchOn(episodes[0], 20);
    const page = await tab();
    t.after(page.close);
    await page.open('#/', bar(movieId));
    await page.run('window.calls.length = 0');
    for (const at of [40, 50]) {
      await watchOn(movieId, at);
      await page.until(`${bar(movieId)} === '${at}%'`);
    }
    assert.match(await page.run(`document.querySelector('.spotlight .actions a').getAttribute('href')`), /t=50$/);
    assert.ok(!(await page.run('window.calls')).includes('/api/home'), 'progress alone does not reload Home');
    await watchOn(episodes[0], 95);
    await page.until(`document.body.innerText.includes('Next up') || document.body.innerText.includes('NEXT UP')`);
  });

  await t.test('a show and its library', async (t) => {
    const page = await tab();
    t.after(page.close);
    await page.open(`#/series/${seriesId}`, `document.querySelectorAll('.episode').length === 2`);
    await watchOn(episodes[1], 60);
    await page.until(`${bar(episodes[1])} === '60%' && document.querySelector('.actions a').getAttribute('href').endsWith('t=60')`);
    await page.run('location.hash = "#/library/2"');
    await page.until(`document.querySelector('h1')?.textContent === 'Shows' && document.querySelector('.grid .card')`);
    await call('POST', `/api/series/${seriesId}/watched`, { watched: true });
    await page.until(`document.querySelector('.grid .card .seen')`);
  });

  await t.test('a page away from the screen catches up when it returns', async (t) => {
    const page = await tab();
    t.after(page.close);
    await page.open(`#/item/${movieId}`, `document.querySelector('.actions a')?.textContent.startsWith('Resume')`);
    const show = (hidden: boolean) => page.run(`Object.defineProperty(document, 'hidden', { configurable: true, value: ${hidden} }); document.dispatchEvent(new Event('visibilitychange'))`);
    await show(true);
    await watchOn(movieId, 61);
    await new Promise((r) => setTimeout(r, 500));
    assert.doesNotMatch(await page.run(`document.querySelector('.actions a').textContent`), /1:01/);
    await show(false);
    await page.until(`document.querySelector('.actions a').textContent === 'Resume from 1:01'`);
  });

  for (const [what, setup] of [
    ['cannot be opened', `window.EventSource = class extends window.EventSource { constructor() { super('/api/no-such-endpoint'); } }; `],
    ['is not supported', 'delete window.EventSource;'],
  ]) {
    await t.test(`when the stream ${what}, pages work as before`, async (t) => {
      const page = await tab(`window.failures = []; addEventListener('error', (e) => failures.push(e.message)); addEventListener('unhandledrejection', (e) => failures.push(String(e.reason))); ${setup}`);
      t.after(page.close);
      await watchOn(movieId, 25);
      await page.open(`#/item/${movieId}`, `document.querySelector('.actions a')?.textContent === 'Resume from 0:25'`);
      await page.run(`[...document.querySelectorAll('.actions button')].find((b) => b.textContent === 'Mark watched').click()`);
      await page.until(`[...document.querySelectorAll('.actions button')].some((b) => b.textContent === 'Mark unwatched')`);
      await page.run('location.hash = "#/"');
      await page.until(`document.querySelector('.shelf') && document.querySelector('[data-item]')`);
      assert.deepEqual(await page.run('window.failures'), []);
    });
  }
});

/** The web app's two modules for the stream, in a made-up browser: no page, no network. */
let copies = 0;
async function client({ local = true, supported = true, hidden = false } = {}) {
  const page = Object.assign(new EventTarget(), { hidden });
  const sources: FakeSource[] = [];
  const fetched: string[] = [];
  class FakeSource {
    static CLOSED = 2;
    readyState = 0;
    onerror?: () => void;
    onopen?: () => void;
    on: Record<string, (e: { data: string; lastEventId: string }) => void> = {};
    url: string;
    constructor(url: string) {
      this.url = url;
      sources.push(this);
    }
    addEventListener(type: string, fn: FakeSource['on'][string]) { this.on[type] = fn; }
    close() { this.readyState = 2; }
    say(type: string, data: unknown, lastEventId = '7') {
      this.readyState = 1;
      this.on[type]?.({ data: JSON.stringify(data), lastEventId });
    }
    fail(refused: boolean) {
      this.readyState = refused ? 2 : 0;
      this.onerror?.();
    }
  }
  const EventSource = supported ? FakeSource : undefined;
  Object.assign(globalThis, {
    document: page, window: Object.assign(new EventTarget(), { EventSource }), EventSource, HTMLElement: class {},
    fetch: async (url: string) => {
      fetched.push(url);
      return Response.json({ jobs: [], from: 'fetch' });
    },
  });
  const nav = '../web/nav.js', jobsFile = `../web/live-jobs.js?copy=${++copies}`, liveFile = '../web/live.js';
  (await import(nav)).state.me = { local };
  const jobs = await import(jobsFile);
  const live = (await import(liveFile)).watchLive(() => {}, jobs.pageStream);
  return {
    jobs, live, sources, fetched,
    /** The streams that are open or being opened. */
    open: () => sources.filter((s) => s.readyState !== 2).map((s) => s.url.split('?')[0]),
    show(on: boolean) {
      page.hidden = !on;
      page.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

test('build jobs come on the page’s one stream', async (t) => {
  const real = { fetch: globalThis.fetch };
  t.after(() => {
    globalThis.fetch = real.fetch;
    for (const name of ['document', 'window', 'EventSource', 'HTMLElement']) delete (globalThis as any)[name];
  });
  const snap = { jobs: [{ id: 'a' }], active: { total: 1 }, queued: 0 };
  const settle = () => new Promise((r) => setTimeout(r, 5));

  await t.test('one stream and no request, even when the first jobs arrive before anything asks for them', async () => {
    const c = await client();
    c.live.start();
    c.sources[0].say('ready', { at: 7, jobs: true });
    c.sources[0].say('jobs', snap);
    c.jobs.startLiveJobs();
    await settle();
    assert.deepEqual(c.jobs.getLiveJobsState(), { snapshot: snap, connected: true, error: null });
    assert.deepEqual([c.open(), c.fetched], [['/api/events'], []]);
  });

  await t.test('a dropped stream does not count as connected, and the last jobs are kept', async () => {
    const c = await client();
    c.live.start();
    c.jobs.startLiveJobs();
    assert.equal(c.jobs.getLiveJobsState().connected, false);
    c.sources[0].say('ready', { at: 7, jobs: true });
    c.sources[0].say('jobs', snap);
    c.sources[0].fail(false);
    assert.deepEqual(c.jobs.getLiveJobsState(), { snapshot: snap, connected: false, error: null });
    c.sources[0].say('ready', { at: 8, jobs: true });
    assert.equal(c.jobs.getLiveJobsState().connected, true);
    await settle();
    assert.deepEqual([c.open(), c.fetched], [['/api/events'], []]);
  });

  await t.test('a hidden page has no stream, and opens only the one when it returns', async () => {
    const c = await client();
    c.live.start();
    c.jobs.startLiveJobs();
    c.sources[0].say('ready', { at: 7, jobs: true });
    c.show(false);
    assert.deepEqual([c.open(), c.jobs.getLiveJobsState().connected], [[], false]);
    c.show(true);
    assert.deepEqual(c.open(), ['/api/events']);
    assert.match(c.sources.at(-1)!.url, /since=7$/);
  });

  await t.test('an older server gets the separate stream, until it is updated', async () => {
    const c = await client();
    c.live.start();
    c.jobs.startLiveJobs();
    c.sources[0].say('ready', { at: 7 });
    assert.deepEqual(c.open(), ['/api/events', '/api/jobs/events']);
    c.sources[1].say('jobs', snap);
    assert.deepEqual(c.jobs.getLiveJobsState(), { snapshot: snap, connected: true, error: null });
    c.show(false);
    assert.deepEqual(c.open(), []);
    c.show(true);
    c.sources.at(-1)!.say('ready', { at: 8 });
    assert.deepEqual(c.open(), ['/api/events', '/api/jobs/events']);
    c.sources[2].say('ready', { at: 9, jobs: true });
    assert.deepEqual(c.open(), ['/api/events']);
    c.jobs.stopLiveJobs();
    c.live.stop();
    assert.deepEqual(c.open(), []);
  });

  await t.test('without a stream, the jobs are asked for', async () => {
    const without = await client({ supported: false });
    without.live.start();
    without.jobs.startLiveJobs();
    await settle();
    assert.deepEqual(without.fetched, ['/api/jobs?limit=80']);

    const refused = await client();
    refused.live.start();
    refused.jobs.startLiveJobs();
    refused.sources[0].fail(true);
    assert.deepEqual(refused.open(), ['/api/jobs/events']);
    refused.sources[1].fail(true);
    await settle();
    assert.deepEqual(refused.fetched, ['/api/jobs?limit=80']);
    assert.equal(refused.jobs.getLiveJobsState().snapshot.from, 'fetch');
    refused.jobs.stopLiveJobs();

    const interrupted = await client();
    interrupted.live.start();
    interrupted.jobs.startLiveJobs();
    interrupted.sources[0].fail(false);
    await settle();
    assert.deepEqual([interrupted.open(), interrupted.fetched], [['/api/events'], ['/api/jobs?limit=80']]);
  });

  await t.test('a paired device never opens the jobs stream', async () => {
    const c = await client({ local: false });
    c.live.start();
    c.sources[0].say('ready', { at: 7 });
    c.jobs.startLiveJobs(); // The Compute page does this.
    c.show(false);
    c.show(true);
    c.sources.at(-1)!.say('ready', { at: 8 });
    c.sources.at(-1)!.fail(true);
    await settle();
    assert.ok(c.sources.every((s) => s.url.startsWith('/api/events')));
    assert.deepEqual(c.fetched, ['/api/jobs?limit=80'], 'it still gets the totals');
  });
});
