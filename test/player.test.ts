import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { once } from 'node:events';

const chrome = [process.env.RUBICON_TEST_CHROME, 'google-chrome', 'chromium']
  .find((bin) => bin && spawnSync(bin, ['--version'], { timeout: 3000 }).status === 0);

async function runPlayer(script: string, width?: number) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'rubicon-player-test-'));
  let complete!: (error: string) => void;
  const result = new Promise<string>((resolve) => { complete = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/result')) {
      complete(new URL(req.url, 'http://localhost').searchParams.get('error') ?? '');
      res.end();
    } else if (req.url?.startsWith('/api/hls/')) {
      // Keep native media requests pending. These tests exercise player controls and API calls.
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.flushHeaders();
    } else if (req.url === '/' && width) {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><iframe src="/fixture" width="${width}" height="500"></iframe>`);
    } else if (req.url === '/styles.css' || /^\/[a-z]+\.js$/.test(req.url ?? '')) {
      try {
        const asset = await readFile(new URL('../web' + req.url, import.meta.url));
        res.writeHead(200, { 'Content-Type': req.url === '/styles.css' ? 'text/css' : 'text/javascript' }).end(asset);
      } catch {
        res.writeHead(404).end();
      }
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>${width ? '<link rel="stylesheet" href="/styles.css">' : ''}<div id="app"></div>
        <script type="module">
          const network = window.fetch.bind(window);
          const json = (value) => new Response(JSON.stringify(value));
          const playlist = (id) => ({
            mode: 'transcode', start: 0, url: '/api/hls/' + id + '/index.m3u8',
          });
          const until = async (predicate) => {
            for (let i = 0; i < 200; i++) {
              if (predicate()) return;
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw new Error('Timed out waiting for player behavior');
          };
          Object.defineProperty(navigator, 'vendor', { value: 'Apple Computer, Inc.' });
          HTMLMediaElement.prototype.canPlayType = () => 'probably';
          HTMLMediaElement.prototype.load = () => {};
          HTMLMediaElement.prototype.pause = () => {};
          HTMLMediaElement.prototype.play = async () => {};
          const respond = (api) => {
            window.fetch = async (url, options) => {
              if (url === '/api/me') return new Promise(() => {});
              if (url === '/api/items/1') return json({
                id: 1, title: 'Test Movie', duration: 120, media: { audio: [], subtitles: [] },
              });
              if (url.startsWith('/api/')) return api(url, options);
              return network(url, options);
            };
          };
          const mount = async (extra = {}) => {
            const { playerView } = await import('/player.js');
            const view = await playerView({ params: [1], query: new URLSearchParams(), ...extra });
            document.body.append(view.el);
            return view;
          };
          try {
            ${script}
            await network('/result');
          } catch (error) {
            await network('/result?error=' + encodeURIComponent(error.stack));
          }
        </script>`);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const browser = spawn(chrome!, [
    '--headless', '--no-sandbox', '--no-first-run', '--disable-background-networking',
    '--user-data-dir=' + profile, 'http://127.0.0.1:' + address.port,
  ], { stdio: 'ignore' });
  const closed = once(browser, 'close');
  let timer: NodeJS.Timeout | undefined;
  try {
    const error = await Promise.race([
      result,
      closed.then(([code]) => 'Chrome exited before reporting the result (' + code + ')'),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve('Player test timed out'), 12000); }),
    ]);
    assert.equal(error, '');
  } finally {
    clearTimeout(timer);
    browser.kill();
    await closed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('playback options and seeking fit on a 320px screen', { skip: !chrome }, async () => {
  await runPlayer(`
    respond(async () => json(playlist('mobile')));
    const view = await mount();
    const button = (label) => view.el.querySelector('button[aria-label="' + label + '"]');
    const options = button('Playback options');
    const fullscreen = button('Full screen');
    const skip = button('Back 10 seconds');
    if (!options || !options.getClientRects().length) throw new Error('Playback options must be visible');
    if (skip.getBoundingClientRect().top !== fullscreen.getBoundingClientRect().top) throw new Error('Playback buttons wrapped');
    if (skip.offsetHeight < 44 || view.el.querySelector('[role="slider"]').offsetHeight < 44) throw new Error('Touch target is too small');
    options.click();
    const menu = view.el.querySelector('[role="menu"]');
    await until(() => menu.getBoundingClientRect().bottom <= view.el.querySelector('[role="slider"]').getBoundingClientRect().top);
    [...menu.querySelectorAll('button')].find((button) => button.textContent === 'Quality').click();
    if (!view.el.querySelector('[role="menu"][aria-label="Quality"]')) throw new Error('Quality menu did not open');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    if (document.activeElement !== options) throw new Error('Focus did not return to Playback options');
    options.click();
    frameElement.width = 800;
    await until(() => innerWidth === 800 && !view.el.querySelector('[role="menu"]'));
    if (document.activeElement !== button('Quality')) throw new Error('Focus did not follow the desktop controls');
    view.cleanup();
  `, 320);
});

test('seeking releases the current HLS conversion before requesting its replacement', { skip: !chrome }, async () => {
  await runPlayer(`
    let plans = 0;
    let release;
    let slotAvailable = false;
    respond(async (url, options) => {
      if (options.method === 'DELETE') {
        await new Promise((resolve) => { release = resolve; });
        slotAvailable = true;
        return json({});
      }
      if (url.includes('/plan?')) {
        if (++plans === 1) return json(playlist('first'));
        if (slotAvailable) return json(playlist('replacement'));
        return new Response('{}', { status: 503 });
      }
      return json({});
    });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/first/index.m3u8'));
    view.el.querySelector('[aria-label="Forward 30 seconds"]').click();
    await until(() => release || plans === 2);
    if (plans === 2) throw new Error('The replacement was requested before deletion finished');
    release();
    await until(() => video.src.endsWith('/replacement/index.m3u8'));
    view.cleanup();
  `);
});

test('leaving during planning releases the HLS session when its response arrives', { skip: !chrome }, async () => {
  await runPlayer(`
    let finishPlan;
    let released = false;
    respond(async (url, options) => {
      if (url.includes('/plan?')) {
        return new Promise((resolve) => { finishPlan = () => resolve(json(playlist('unused'))); });
      }
      if (options.method === 'DELETE' && url === '/api/hls/unused') released = true;
      return json({});
    });
    const view = await mount();
    await until(() => finishPlan);
    view.cleanup();
    finishPlan();
    await until(() => released);
    if (view.el.querySelector('video').hasAttribute('src')) throw new Error('An unused playlist was attached');
  `);
});

test('a playback error retries with full conversion when audio was copied', { skip: !chrome }, async () => {
  await runPlayer(`
    const planUrls = [];
    respond(async (url) => {
      if (url.includes('/plan?')) {
        planUrls.push(url);
        const forced = url.includes('forceTranscode=1');
        return json({ ...playlist(forced ? 'forced' : 'copy-audio'), copyVideo: false, copyAudio: !forced });
      }
      return json({});
    });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/copy-audio/index.m3u8'));
    video.dispatchEvent(new Event('error'));
    await until(() => video.src.endsWith('/forced/index.m3u8'));
    if (!planUrls.some((u) => u.includes('forceTranscode=1'))) throw new Error('Expected forceTranscode retry');
    view.cleanup();
  `);
});

test('a stream that never starts loading retries with full conversion instead of spinning forever', { skip: !chrome }, async () => {
  await runPlayer(`
    // The harness never answers HLS requests, like a browser that silently stalls on a stream it cannot use.
    const planUrls = [];
    respond(async (url) => {
      if (url.includes('/plan?')) {
        planUrls.push(url);
        const forced = url.includes('forceTranscode=1');
        return json({ ...playlist(forced ? 'forced' : 'copied'), copyVideo: !forced, copyAudio: !forced });
      }
      return json({});
    });
    const view = await mount({ stallMs: 100 });
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/copied/index.m3u8'));
    await until(() => video.src.endsWith('/forced/index.m3u8'));
    if (!planUrls.some((u) => u.includes('forceTranscode=1'))) throw new Error('Expected forceTranscode retry');
    view.cleanup();
  `);
});

test('a stalled stream that has run out of fallbacks shows an error instead of a spinner', { skip: !chrome }, async () => {
  await runPlayer(`
    respond(async (url) => url.includes('/plan?') ? json({ ...playlist('enc'), copyVideo: false, copyAudio: false }) : json({}));
    const view = await mount({ stallMs: 50 });
    const box = view.el.querySelector('.player-error');
    await until(() => !box.hidden);
    if (!view.el.querySelector('.spinner').hidden) throw new Error('Spinner still showing');
    view.cleanup();
  `);
});

test('when the browser blocks autoplay, the player stops spinning and waits for a tap on Play', { skip: !chrome }, async () => {
  await runPlayer(`
    HTMLMediaElement.prototype.play = async () => { throw new DOMException('needs a gesture', 'NotAllowedError'); };
    const planUrls = [];
    respond(async (url) => {
      if (url.includes('/plan?')) { planUrls.push(url); return json({ ...playlist('copied'), copyVideo: true, copyAudio: true }); }
      return json({});
    });
    const view = await mount({ stallMs: 100 });
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/copied/index.m3u8'));
    await until(() => view.el.querySelector('.spinner').hidden);
    await new Promise((r) => setTimeout(r, 400));
    if (planUrls.length !== 1) throw new Error('A blocked autoplay must not be treated as a broken stream');
    if (!view.el.querySelector('.player-error').hidden) throw new Error('Unexpected error box');
    if (!view.el.querySelector('button[aria-label="Play"]')) throw new Error('Play button missing');
    view.cleanup();
  `);
});
