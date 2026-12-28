// Finding out whether the graphics card can upscale takes seconds after the server starts. Title pages are drawn without
// waiting for it, and the switch that needs the answer appears later without moving anything.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE } from './chrome.ts';
import { cleanupStack } from './cleanup.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

/** The page's questions about upscaling wait until the test answers them, so the test needs no graphics card. */
const HOLD_UPSCALE = `
  window.failures = [];
  addEventListener('error', (e) => failures.push(e.message));
  addEventListener('unhandledrejection', (e) => failures.push(String(e.reason)));
  const real = window.fetch;
  window.asked = [];
  window.saved = [];
  window.fetch = (url, opts) => {
    if (url === '/api/upscale') return new Promise((resolve, reject) => asked.push({ resolve, reject }));
    if (url === '/api/settings' && opts?.method === 'PUT') { saved.push(JSON.parse(opts.body)); return Promise.resolve(Response.json({})); }
    return real(url, opts);
  };
`;
const HELPERS = `
  const answer = async (body) => { asked.at(-1).resolve(Response.json({ enabled: false, reason: null, shaders: true, preset: 'balanced', target: 1080, ...body })); await settle(); };
  const label = () => document.querySelector('.title-info .actions label.check');
  const seen = () => !!label()?.offsetWidth && getComputedStyle(label()).visibility === 'visible';
  const places = () => JSON.stringify([...document.querySelectorAll('.title-info .actions > :is(a, button), .tech, .episodes')].map((el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
  /** Opens a title page and waits until it has the focus and has stopped moving: the page fades in and its fonts load. */
  const open = async (hash) => {
    location.hash = hash;
    await wait(() => document.querySelector('.crumb') && document.querySelector('.crumb').href !== window.last && document.activeElement.matches('.title-info h1'), hash);
    window.last = document.querySelector('.crumb').href;
    await document.fonts.ready;
    for (let at = ''; at !== places();) { at = places(); await settle(); }
  };
`;

test('title pages do not wait for the graphics card check', { skip: (!chrome && 'needs Chrome') || (!hasFfmpeg && 'ffmpeg not installed') }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-title-page-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const movie = path.join(tmp, 'Movies', 'Test Movie (2001)', 'Test Movie (2001).mp4');
  const episode = path.join(tmp, 'Shows', 'Test Show', 'Season 1', 'Test Show S01E01.mp4');
  for (const file of [movie, episode]) fs.mkdirSync(path.dirname(file), { recursive: true });
  const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:size=160x120:rate=2',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', movie]);
  assert.equal(made.status, 0, made.stderr.toString());
  fs.copyFileSync(movie, episode);
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const get = async (url: string) => await (await fetch(base + url)).json() as any;
  for (const [name, type] of [['Movies', 'movies'], ['Shows', 'shows']]) {
    await fetch(`${base}/api/libraries`, {
      method: 'POST', headers: { 'X-Requested-With': 'test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, type, paths: [path.join(tmp, name)] }),
    });
  }
  await app.scanner.idle();
  const item = `#/item/${(await get('/api/libraries/1')).items[0].id}`;
  const series = `#/series/${(await get('/api/libraries/2')).series[0].id}`;

  // A phone's width, where one more button can push the episodes down.
  for (const size of ['1280,820', '500,800']) {
    const page = await openChrome(`${base}/#/`, size, path.join(tmp, `chrome-${size}`));
    cleanup.defer(() => page.close());
    await page.run(`${PRELUDE} ${HOLD_UPSCALE}`);
    const out = await page.run(`${PRELUDE.split('await wait(')[0]} ${HELPERS}
      const out = {};
      await open('${item}');
      out.early = seen();
      // Left before the answer came: the next page shares the question.
      const left = label();
      await open('${series}');
      out.asked = asked.length;
      out.earlyShow = seen();
      let before = places();
      const focus = document.activeElement;
      await answer({ available: true, enabled: true });
      out.shown = seen() && label().textContent === 'Upscale to 1080p' && label().querySelector('input').checked;
      out.stillShow = places() === before && document.activeElement === focus;
      out.leftAlone = !left.isConnected;
      label().querySelector('input').click();
      await settle();
      out.saved = saved;

      await open('${item}');
      before = places();
      await answer({ available: false });
      out.refused = seen();
      out.stillMovie = places() === before;
      // Drawing the buttons again keeps the focus on the same one.
      const watched = [...document.querySelectorAll('.actions button')].find((b) => /^Mark/.test(b.textContent));
      watched.focus();
      watched.click();
      await wait(() => document.activeElement.textContent === 'Mark unwatched', 'focus on the same button');

      // This computer can't upscale, so the next page leaves no gap.
      await open('${series}');
      out.gap = !!label().offsetWidth;
      asked.at(-1).reject(new TypeError('Failed to fetch'));
      await settle();
      out.failed = seen();
      if (innerWidth >= 761) {
        const filter = document.querySelector('.episode-head input');
        filter.click();
        document.querySelector('.episode > button[title="Mark watched"]').click();
        await wait(() => document.querySelector('.episodes .empty'), 'completed season');
        if (document.querySelector('.episode-head .sub').textContent !== '1 of 1 watched') throw new Error('Stale season count');
        filter.click();
        document.querySelector('.episode > button[title="Mark unwatched"]').click();
        await wait(() => document.querySelector('.episode-head .sub').textContent === '0 of 1 watched', 'season progress reset');
      }
      // It can after all, for instance with another ffmpeg.
      await open('${item}');
      await answer({ available: true, target: 2160 });
      out.back = seen() && label().textContent;
      // The answer is not kept: another page asks again.
      out.askedAgain = asked.length;
      out.failures = failures;
      return out;`);
    assert.deepEqual(out, {
      early: false, asked: 1, earlyShow: false, shown: true, stillShow: true, leftAlone: true, saved: [{ upscale: false }],
      refused: false, stillMovie: true, gap: false, failed: false, back: 'Upscale to 4K', askedAgain: 4, failures: [],
    }, size);
  }
});
