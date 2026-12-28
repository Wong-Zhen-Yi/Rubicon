import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { once } from 'node:events';
import { startServer } from '../src/main.ts';

const chrome = [process.env.RUBICON_TEST_CHROME, 'google-chrome', 'chromium']
  .find((bin) => bin && spawnSync(bin, ['--version'], { timeout: 3000 }).status === 0);
const hasFfmpeg =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

async function runPlayer(script: string, width?: number) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'rubicon-player-test-'));
  let complete!: (error: string) => void;
  const result = new Promise<string>((resolve) => { complete = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/result')) {
      complete(new URL(req.url, 'http://localhost').searchParams.get('error') ?? '');
      res.end();
    } else if (req.url?.startsWith('/api/play/') && (/\/direct$/.test(req.url) || /\.(m3u8|m4s|mp4)$/.test(req.url))) {
      // Keep native media requests pending. These tests exercise player controls and API calls.
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.flushHeaders();
    } else if (req.url === '/' && width) {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><iframe src="/fixture" width="${width}" height="500"></iframe>`);
    } else if (req.url === '/styles.css' || /^\/[a-z-]+\.js$/.test(req.url ?? '')) {
      try {
        const asset = await readFile(new URL('../web' + req.url, import.meta.url));
        res.writeHead(200, { 'Content-Type': req.url === '/styles.css' ? 'text/css' : 'text/javascript' }).end(asset);
      } catch {
        res.writeHead(404).end();
      }
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><meta charset="utf-8">${width ? '<link rel="stylesheet" href="/styles.css">' : ''}<div id="app"></div>
        <script type="module">
          const network = window.fetch.bind(window);
          const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
          const playlist = (id, extra = {}) => ({
            sessionId: id,
            mode: 'transcode',
            transport: 'hls-native',
            start: 0,
            duration: 120,
            url: '/api/play/' + id + '/master.m3u8',
            playlistUrl: '/api/play/' + id + '/index.m3u8',
            statusUrl: '/api/play/' + id + '/status',
            stopUrl: '/api/play/' + id,
            copyVideo: true,
            copyAudio: true,
            ...extra,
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
          const respond = (api, item = {}) => {
            window.fetch = async (url, options = {}) => {
              if (url === '/api/me') return new Promise(() => {});
              if (url === '/api/items/1') return json({
                id: 1, title: 'Test Movie', duration: 120, media: { audio: [], subtitles: [] }, ...item,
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
            await network('/result?error=' + encodeURIComponent(error.stack || String(error)));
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

test('media session metadata stays private (no library titles)', { skip: !chrome }, async () => {
  await runPlayer(`
    respond(async () => json(playlist('privacy')), {
      title: 'Secret Movie Title',
      seriesTitle: 'Secret Show',
      kind: 'episode',
      season: 1,
      episode: 3,
    });
    const view = await mount();
    const meta = navigator.mediaSession?.metadata;
    if (!meta) throw new Error('Expected Media Session metadata');
    if (meta.title !== 'Rubicon') throw new Error('Media Session title leaked: ' + meta.title);
    if (meta.artist !== 'Rubicon') throw new Error('Media Session artist leaked: ' + meta.artist);
    if (document.title !== 'Rubicon' && document.title !== '') {
      // Fixture page has no <title>; app routes set Rubicon. Never allow a library name.
      if (/Secret/.test(document.title)) throw new Error('document.title leaked: ' + document.title);
    }
    view.cleanup();
    if (navigator.mediaSession?.metadata) throw new Error('Media Session metadata should clear on cleanup');
  `);
});

test('playback options, prev/next video, and 10s seeking fit on a 320px screen', { skip: !chrome }, async () => {
  await runPlayer(`
    respond(async () => json(playlist('mobile')), {
      previous: { id: 9, title: 'Prev Video', position: 0, watched: false },
      next: { id: 2, title: 'Next Video', position: 0, watched: false },
    });
    const view = await mount();
    const button = (label) => view.el.querySelector('button[aria-label="' + label + '"]');
    const options = button('Playback options');
    const prev = button('Previous video: Prev Video');
    const back10 = button('Back 10 seconds');
    const play = button('Play');
    const fwd10 = button('Forward 10 seconds');
    const next = button('Next video: Next Video');
    const fullscreen = button('Full screen');
    if (!options || !options.getClientRects().length) throw new Error('Playback options must be visible');
    const rowTop = prev.getBoundingClientRect().top;
    for (const [name, el] of [['prev', prev], ['back10', back10], ['play', play], ['fwd10', fwd10], ['next', next], ['fullscreen', fullscreen]]) {
      if (!el || !el.getClientRects().length) throw new Error(name + ' button must be visible');
      if (el.getBoundingClientRect().top !== rowTop) throw new Error(name + ' button wrapped');
      if (el.offsetHeight < 44 || el.offsetWidth < 44) throw new Error(name + ' touch target is too small');
    }
    if (view.el.querySelector('[role="slider"]').offsetHeight < 44) throw new Error('Seek touch target is too small');
    options.click();
    const menu = view.el.querySelector('[role="menu"]');
    await until(() => menu.getBoundingClientRect().bottom <= view.el.querySelector('[role="slider"]').getBoundingClientRect().top);
    const autoItem = menu.querySelector('[role="menuitemcheckbox"]');
    if (!autoItem || autoItem.getAttribute('aria-checked') !== 'true') throw new Error('Autoplay option must be checked by default');
    autoItem.click();
    if (autoItem.getAttribute('aria-checked') !== 'false') throw new Error('Autoplay toggle did not update');
    if (localStorage.getItem('rubicon.autoplay') !== 'false') throw new Error('Autoplay preference was not saved');
    [...menu.querySelectorAll('button')].find((b) => b.textContent === 'Quality').click();
    if (!view.el.querySelector('[role="menu"][aria-label="Quality"]')) throw new Error('Quality menu did not open');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    if (document.activeElement !== options) throw new Error('Focus did not return to Playback options');
    options.click();
    const openOptions = view.el.querySelector('[role="menu"][aria-label="Playback options"]');
    const focusedItem = document.activeElement;
    frameElement.width = 800;
    await until(() => innerWidth === 800 && button('Quality').getClientRects().length);
    // Playback options is available on both layouts, so resizing should preserve the open menu.
    if (!options.getClientRects().length || options.getAttribute('aria-expanded') !== 'true') throw new Error('Desktop playback options must stay expanded');
    if (!openOptions?.contains(focusedItem) || document.activeElement !== focusedItem) throw new Error('Resizing lost menu focus');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    if (view.el.querySelector('[role="menu"]') || document.activeElement !== options) throw new Error('Escape did not return focus to desktop playback options');
    button('Quality').click();
    if (!view.el.querySelector('[role="menu"][aria-label="Quality"]')) throw new Error('Desktop quality menu did not open');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    if (document.activeElement !== button('Quality')) throw new Error('Focus did not return to desktop Quality');
    const desktopAuto = view.el.querySelector('.p-autoplay');
    if (!desktopAuto || !desktopAuto.getClientRects().length) throw new Error('Desktop autoplay button must be visible');
    if (desktopAuto.getAttribute('aria-pressed') !== 'false') throw new Error('Desktop autoplay button out of sync');
    view.cleanup();
  `, 320);
});

test('mobile audio menu keeps the selected track and switches tracks at the same position', { skip: !chrome }, async () => {
  await runPlayer(`
    const requests = [];
    respond(async (url, options) => {
      if (url.endsWith('/play')) {
        requests.push(JSON.parse(options.body));
        return json(playlist('audio-' + requests.length, { start: requests.length === 1 ? 0 : 32 }));
      }
      return json({});
    }, { media: { subtitles: [], audio: [
      { index: 1, title: 'Commentary' },
      { index: 2, title: 'Main audio', default: true },
    ] } });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/audio-1/master.m3u8'));
    video.dispatchEvent(new Event('playing'));
    Object.defineProperty(video, 'currentTime', { value: 37.5, writable: true });
    const openAudio = () => {
      view.el.querySelector('button[aria-label="Playback options"]').click();
      [...view.el.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Audio track').click();
      return view.el.querySelectorAll('[role="menuitemradio"]');
    };
    const main = openAudio()[1];
    if (main.getAttribute('aria-checked') !== 'true') throw new Error('Default audio must be selected');
    main.click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (requests.length !== 1) throw new Error('Selecting the active track must keep the existing stream');
    openAudio()[0].click();
    await until(() => video.src.endsWith('/audio-2/master.m3u8'));
    if (requests[1].audio !== 1) throw new Error('Expected a new stream for the commentary track');
    if (requests[1].start !== 37.5) throw new Error('Expected the stream to request the current position');
    video.currentTime = 0;
    video.dispatchEvent(new Event('loadedmetadata'));
    if (video.currentTime !== 5.5) throw new Error('Expected playback to skip keyframe preroll');
    view.cleanup();
  `, 320);
});

test('mobile << and >> buttons navigate to previous and next videos', { skip: !chrome }, async () => {
  await runPlayer(`
    respond(async () => json(playlist('nav')), {
      previous: { id: 10, title: 'Earlier Movie', position: 0, watched: false },
      next: { id: 12, title: 'Later Movie', position: 35, watched: false },
    });
    const view = await mount();
    await until(() => view.el.querySelector('video').src.endsWith('/nav/master.m3u8'));
    view.el.querySelector('button[aria-label="Next video: Later Movie"]').click();
    if (location.hash !== '#/watch/12?t=35') throw new Error('Expected next video navigation, got ' + location.hash);
    view.el.querySelector('button[aria-label="Previous video: Earlier Movie"]').click();
    if (location.hash !== '#/watch/10') throw new Error('Expected previous video navigation, got ' + location.hash);
    view.cleanup();
  `, 390);
});

test('autoplay toggle controls Up Next when a video ends', { skip: !chrome }, async () => {
  await runPlayer(`
    respond(async () => json(playlist('auto')), {
      next: { id: 2, title: 'Second Episode', season: 1, episode: 2, position: 0, watched: false },
    });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/auto/master.m3u8'));
    video.dispatchEvent(new Event('playing'));
    Object.defineProperty(video, 'currentTime', { value: 120, configurable: true });
    video.dispatchEvent(new Event('ended'));
    await until(() => view.el.querySelector('[aria-label="Up next"]'));
    // Turning autoplay off dismisses Up Next and stops future endings from auto-advancing.
    view.el.querySelector('.p-autoplay').click();
    if (view.el.querySelector('[aria-label="Up next"]')) throw new Error('Turning autoplay off should dismiss Up Next');
    video.dispatchEvent(new Event('ended'));
    if (view.el.querySelector('[aria-label="Up next"]')) throw new Error('Up Next must not appear when autoplay is off');
    view.cleanup();
  `, 800);
});

test('rapid 10-second skips coalesce into one conversion restart', { skip: !chrome }, async () => {
  await runPlayer(`
    const starts = [];
    respond(async (url, options) => {
      if (url === '/api/items/1/play') {
        const body = JSON.parse(options.body);
        starts.push(body.start);
        return json(playlist('s' + starts.length, { start: body.start }));
      }
      return json({});
    });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/s1/master.m3u8'));
    const fwd = view.el.querySelector('button[aria-label="Forward 10 seconds"]');
    fwd.click();
    fwd.click();
    await until(() => starts.length === 2);
    if (starts[1] !== 20) throw new Error('Expected coalesced skip to 20s, got ' + JSON.stringify(starts));
    view.cleanup();
  `, 390);
});

test('seeking releases the current HLS conversion before requesting its replacement', { skip: !chrome }, async () => {
  await runPlayer(`
    let plans = 0;
    let release;
    let slotAvailable = false;
    respond(async (url, options) => {
      if (options.method === 'DELETE' && url === '/api/play/first') {
        await new Promise((resolve) => { release = resolve; });
        slotAvailable = true;
        return json({});
      }
      if (url === '/api/items/1/play') {
        if (++plans === 1) return json(playlist('first'));
        if (slotAvailable) return json(playlist('replacement'));
        return json({ error: 'busy' }, 503);
      }
      return json({});
    });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/first/master.m3u8'));
    view.el.querySelector('[aria-label="Forward 10 seconds"]').click();
    await until(() => release || plans === 2);
    if (plans === 2) throw new Error('The replacement was requested before deletion finished');
    release();
    await until(() => video.src.endsWith('/replacement/master.m3u8'));
    view.cleanup();
  `);
});

test('leaving during planning releases the HLS session when its response arrives', { skip: !chrome }, async () => {
  await runPlayer(`
    let finishPlan;
    let released = false;
    respond(async (url, options) => {
      if (url === '/api/items/1/play') {
        return new Promise((resolve) => { finishPlan = () => resolve(json(playlist('unused'))); });
      }
      if (options.method === 'DELETE' && url === '/api/play/unused') released = true;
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
    const payloads = [];
    respond(async (url, options) => {
      if (url === '/api/items/1/play') {
        const body = JSON.parse(options.body);
        payloads.push(body);
        const forced = !!body.forceTranscode;
        return json(playlist(forced ? 'forced' : 'copy-audio', { copyVideo: false, copyAudio: !forced }));
      }
      if (url.endsWith('/status')) return json({ state: 'ready', error: null, errorStatus: null });
      return json({});
    });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/copy-audio/master.m3u8'));
    video.dispatchEvent(new Event('error'));
    await until(() => video.src.endsWith('/forced/master.m3u8'));
    if (!payloads.some((p) => p.forceTranscode)) throw new Error('Expected forceTranscode retry');
    view.cleanup();
  `);
});

test('a stream that never starts loading retries with full conversion instead of spinning forever', { skip: !chrome }, async () => {
  await runPlayer(`
    const payloads = [];
    respond(async (url, options) => {
      if (url === '/api/items/1/play') {
        const body = JSON.parse(options.body);
        payloads.push(body);
        const forced = !!body.forceTranscode;
        return json(playlist(forced ? 'forced' : 'copied', { copyVideo: !forced, copyAudio: !forced }));
      }
      if (url.endsWith('/status')) return json({ state: 'starting', error: null, errorStatus: null });
      return json({});
    });
    const view = await mount({ stallMs: 100 });
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/copied/master.m3u8'));
    await until(() => video.src.endsWith('/forced/master.m3u8'));
    if (!payloads.some((p) => p.forceTranscode)) throw new Error('Expected forceTranscode retry');
    view.cleanup();
  `);
});

test('a stalled stream that has run out of fallbacks shows an error instead of a spinner', { skip: !chrome }, async () => {
  await runPlayer(`
    respond(async (url) => {
      if (url === '/api/items/1/play') return json(playlist('enc', { copyVideo: false, copyAudio: false }));
      if (url.endsWith('/status')) return json({ state: 'error', error: 'The server could not convert this video. Check the server log for ffmpeg errors.', errorStatus: 500 });
      return json({});
    });
    const view = await mount({ stallMs: 50 });
    const box = view.el.querySelector('.player-error');
    await until(() => !box.hidden);
    if (!view.el.querySelector('.spinner').hidden) throw new Error('Spinner still showing');
    if (box.textContent.includes('Conversion to Processor')) throw new Error('Should not blame conversion settings');
    view.cleanup();
  `);
});

test('when the browser blocks autoplay, the player stops spinning and waits for a tap on Play', { skip: !chrome }, async () => {
  await runPlayer(`
    HTMLMediaElement.prototype.play = async () => { throw new DOMException('needs a gesture', 'NotAllowedError'); };
    let starts = 0;
    respond(async (url) => {
      if (url === '/api/items/1/play') { starts++; return json(playlist('copied', { copyVideo: true, copyAudio: true })); }
      return json({});
    });
    const view = await mount({ stallMs: 100 });
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/copied/master.m3u8'));
    await until(() => view.el.querySelector('.spinner').hidden);
    await new Promise((r) => setTimeout(r, 400));
    if (starts !== 1) throw new Error('A blocked autoplay must not be treated as a broken stream');
    if (!view.el.querySelector('.player-error').hidden) throw new Error('Unexpected error box');
    if (!view.el.querySelector('button[aria-label="Play"]')) throw new Error('Play button missing');
    view.cleanup();
  `);
});

test('server 503/507 errors show the real server message instead of blindly retrying codecs', { skip: !chrome }, async () => {
  await runPlayer(`
    let starts = 0;
    respond(async (url) => {
      if (url === '/api/items/1/play') { starts++; return json(playlist('full', { copyVideo: true, copyAudio: true })); }
      if (url.endsWith('/status')) return json({ state: 'error', error: 'The temporary HLS cache is full.', errorStatus: 507 });
      return json({});
    });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/full/master.m3u8'));
    video.dispatchEvent(new Event('error'));
    const box = view.el.querySelector('.player-error');
    await until(() => !box.hidden);
    if (starts !== 1) throw new Error('Should not loop codec retries on HTTP 507');
    if (!box.textContent.includes('cache is full')) throw new Error('Expected server cache message, got: ' + box.textContent);
    view.cleanup();
  `);
});

test('direct play failure falls back to HLS conversion cleanly', { skip: !chrome }, async () => {
  await runPlayer(`
    const payloads = [];
    respond(async (url, options) => {
      if (url === '/api/items/1/play') {
        const body = JSON.parse(options.body);
        payloads.push(body);
        if (!body.noDirect) {
          return json({
            sessionId: 'dir1', mode: 'direct', transport: 'direct', start: 0, duration: 120,
            url: '/api/play/dir1/direct', statusUrl: '/api/play/dir1/status', stopUrl: '/api/play/dir1',
            copyVideo: true, copyAudio: true,
          });
        }
        return json(playlist('hls1'));
      }
      if (url.endsWith('/status')) return json({ state: 'ready', error: null, errorStatus: null });
      return json({});
    });
    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/dir1/direct'));
    video.dispatchEvent(new Event('error'));
    await until(() => video.src.endsWith('/hls1/master.m3u8'));
    if (!payloads[1]?.noDirect) throw new Error('Expected noDirect fallback');
    view.cleanup();
  `);
});

test('MSE HLS plays a real transcoded MKV video from a paired server in headless Chrome', { skip: !chrome || !hasFfmpeg }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-mse-e2e-'));
  const mediaDir = path.join(root, 'media', 'Movies');
  const profile = path.join(root, 'chrome-profile');
  fs.mkdirSync(mediaDir, { recursive: true });
  const mkv = path.join(mediaDir, 'Mobile Test (2024).mkv');
  const mk = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', mkv,
  ]);
  assert.equal(mk.status, 0, mk.stderr.toString());

  const app = await startServer({
    dataDir: path.join(root, 'data'),
    port: 0,
    host: '127.0.0.1',
    quiet: true,
    controlToken: 'mse-test-token',
  });
  const base = `http://127.0.0.1:${app.port}`;
  let browser: ReturnType<typeof spawn> | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    // Add and scan the synthetic movie library locally, then switch to paired-device mode (trustLocal: false).
    const add = await fetch(base + '/api/libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
      body: JSON.stringify({ name: 'Movies', type: 'movies', paths: [mediaDir] }),
    });
    assert.equal(add.status, 200);
    await app.scanner.idle();
    const list = await (await fetch(base + '/api/libraries/1')).json();
    const itemId = list.items[0].id;
    app.store.update({ trustLocal: false });

    // Mint a pairing code just like a real QR pairing link.
    const pair = await (await fetch(base + '/api/control/pair', {
      method: 'POST',
      headers: { Authorization: 'Bearer mse-test-token' },
    })).json();

    // Launch real headless Chrome straight to the Rubicon pairing link and verify end-to-end MSE HLS playback.
    browser = spawn(chrome!, [
      '--headless', '--no-sandbox', '--no-first-run', '--disable-background-networking',
      '--autoplay-policy=no-user-gesture-required',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      `${base}/#/pair/${pair.code.replace('-', '')}`,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    // Read the DevTools WebSocket URL from Chrome's stderr.
    let stderr = '';
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        stderr += chunk.toString();
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m) {
          browser!.stderr!.off('data', onData);
          resolve(m[1]);
        }
      };
      browser!.stderr!.on('data', onData);
      browser!.once('exit', (code) => reject(new Error(`Chrome exited (${code}): ${stderr}`)));
      timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools: ${stderr}`)), 10000);
    });
    clearTimeout(timer);

    // Connect to the page target once it has navigated to the Rubicon server.
    const debugPort = new URL(wsUrl).port;
    let pageWs = '';
    for (let i = 0; i < 80 && !pageWs; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = targets.find((t: any) => t.type === 'page' && t.url?.startsWith(base) && t.webSocketDebuggerUrl);
      if (page) pageWs = page.webSocketDebuggerUrl;
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(pageWs, 'Chrome page target');

    const ws = new WebSocket(pageWs);
    await once(ws, 'open');
    let nextCdpId = 1;
    const cdp = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
      const id = nextCdpId++;
      const onMsg = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== id) return;
        ws.removeEventListener('message', onMsg);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });

    const evalAsync = async (expression: string) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
          if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed');
          }
          return res.result?.value;
        } catch (err) {
          if (attempt < 19 && /Execution context was destroyed|Cannot find context/i.test((err as Error).message)) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          throw err;
        }
      }
    };

    // Wait for pairing link to finish redeeming and enter the app, then open the watch page.
    const playback = await evalAsync(`(async () => {
      const wait = async (fn, ms = 15000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const v = fn();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('Timed out waiting in paired browser. Body: ' + document.body.innerText.slice(0, 200));
      };
      // Wait for pairing to finish (either splash or Open library or main shell).
      await wait(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Open library'));
        if (btn) { btn.click(); return false; }
        return document.querySelector('.shell');
      });
      let initialTime;
      document.addEventListener('playing', (event) => {
        initialTime = event.target.currentTime;
      }, { capture: true, once: true });
      location.hash = '#/watch/${itemId}?t=2.5';
      const video = await wait(() => document.querySelector('.player video'));
      await wait(() => {
        const errBox = document.querySelector('.player-error');
        if (errBox && !errBox.hidden) throw new Error('Player showed error: ' + errBox.textContent);
        return video.readyState >= 2 && video.videoWidth > 0 && video.currentTime > initialTime + 0.2;
      }, 20000);
      const result = {
        width: video.videoWidth,
        height: video.videoHeight,
        currentTime: video.currentTime,
        initialTime,
        src: video.src,
        mode: document.querySelector('.p-mode')?.textContent,
      };
      location.hash = '#/';
      return result;
    })()`);

    ws.close();
    assert.equal(playback.width, 320);
    assert.equal(playback.height, 240);
    assert.ok(playback.initialTime >= 2.45, `expected playback to skip preroll, started at ${playback.initialTime}`);
    assert.ok(playback.currentTime > playback.initialTime + 0.2, `expected video to advance, got ${playback.currentTime}`);
    assert.match(playback.src, /^blob:/, 'Chrome plays transcoded MKV via MSE HLS blob URL');
    assert.equal(playback.mode, 'Converted audio');
  } finally {
    clearTimeout(timer);
    browser?.kill();
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('mini player toggles cleanly on desktop, ignores browsing keys, and is disabled on mobile', { skip: !chrome }, async () => {
  await runPlayer(`
    let minimized = 0;
    let expanded = 0;
    let closed = 0;
    let pauses = 0;
    HTMLMediaElement.prototype.pause = () => { pauses++; };
    respond(async () => json(playlist('mini')));
    const view = await mount({
      onMinimize: () => { minimized++; },
      onExpand: () => { expanded++; view.setMini(false); },
      onClose: () => { closed++; view.cleanup(); view.el.remove(); },
    });
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/mini/master.m3u8'));

    const clockButton = view.el.querySelector('.p-controls button.time');
    clockButton.click();
    if (!clockButton.textContent.startsWith('−')) throw new Error('Remaining time missing');
    clockButton.click();
    if (!clockButton.textContent.includes(' / ')) throw new Error('Duration missing');

    // Enter mini mode via desktop button.
    const miniBtn = view.el.querySelector('.p-controls button[aria-label="Mini player"]');
    if (!miniBtn || !miniBtn.getClientRects().length) throw new Error('Desktop Mini player button must be visible');
    miniBtn.click();
    if (!view.isMini() || !view.el.classList.contains('mini')) throw new Error('Expected mini mode');
    if (minimized !== 1) throw new Error('Expected onMinimize callback');
    const miniBar = view.el.querySelector('.p-mini-bar');
    if (!miniBar || !miniBar.getClientRects().length) throw new Error('Mini bar must be visible');
    const desktopRect = view.el.getBoundingClientRect();
    if (desktopRect.width > 400 || desktopRect.right > innerWidth) throw new Error('Mini player out of desktop bounds: ' + JSON.stringify(desktopRect));

    // In mini mode, browsing keys like Space and Escape must not be hijacked.
    const pausesBefore = pauses;
    const spaceEvent = new KeyboardEvent('keydown', { key: ' ', cancelable: true });
    document.dispatchEvent(spaceEvent);
    if (spaceEvent.defaultPrevented || pauses !== pausesBefore) throw new Error('Mini player must not hijack Space');

    const pairing = document.createElement('dialog');
    pairing.className = 'pair';
    document.body.append(pairing);
    pairing.showModal();
    pairing.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true, cancelable: true }));
    if (expanded !== 0 || !view.isMini()) throw new Error('Pairing must block mini player shortcuts');
    pairing.close();
    pairing.remove();

    // Pressing 'i' expands back to full mode.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', cancelable: true }));
    if (expanded !== 1 || view.isMini()) throw new Error('Expected i key to expand mini player');

    // On mobile width, the Mini player button is hidden and pressing 'i' does not enter mini mode.
    frameElement.width = 390;
    await until(() => innerWidth === 390);
    if (miniBtn.getClientRects().length) throw new Error('Mini player button must be hidden on mobile');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', cancelable: true }));
    if (view.isMini()) throw new Error('Mini player must stay disabled on mobile');

    // Back on desktop width, 'i' minimizes again and Close cleans up.
    frameElement.width = 800;
    await until(() => innerWidth === 800);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', cancelable: true }));
    if (!view.isMini()) throw new Error('Expected i key to minimize player');
    view.el.querySelector('button[aria-label="Close mini player"]').click();
    if (closed !== 1 || view.el.isConnected) throw new Error('Expected Close button to remove mini player');
  `, 800);
});

test('mini player keeps playing uninterrupted while browsing folders and restores on expand', { skip: !chrome || !hasFfmpeg }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-mini-e2e-'));
  const mediaDir = path.join(root, 'media', 'Movies');
  const profile = path.join(root, 'chrome-profile');
  fs.mkdirSync(mediaDir, { recursive: true });
  const mkv = path.join(mediaDir, 'Mini Test (2024).mkv');
  const mk = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mkv,
  ]);
  assert.equal(mk.status, 0, mk.stderr.toString());

  const app = await startServer({
    dataDir: path.join(root, 'data'),
    port: 0,
    host: '127.0.0.1',
    quiet: true,
  });
  const base = `http://127.0.0.1:${app.port}`;
  let browser: ReturnType<typeof spawn> | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const add = await fetch(base + '/api/libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
      body: JSON.stringify({ name: 'Movies', type: 'movies', paths: [mediaDir] }),
    });
    assert.equal(add.status, 200);
    await app.scanner.idle();
    const list = await (await fetch(base + '/api/libraries/1')).json();
    const itemId = list.items[0].id;

    browser = spawn(chrome!, [
      '--headless', '--no-sandbox', '--no-first-run', '--disable-background-networking',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1200,800',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      `${base}/#/library/1`,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    let stderr = '';
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        stderr += chunk.toString();
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m) {
          browser!.stderr!.off('data', onData);
          resolve(m[1]);
        }
      };
      browser!.stderr!.on('data', onData);
      browser!.once('exit', (code) => reject(new Error(`Chrome exited (${code}): ${stderr}`)));
      timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools: ${stderr}`)), 10000);
    });
    clearTimeout(timer);

    const debugPort = new URL(wsUrl).port;
    let pageWs = '';
    for (let i = 0; i < 80 && !pageWs; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = targets.find((t: any) => t.type === 'page' && t.url?.startsWith(base) && t.webSocketDebuggerUrl);
      if (page) pageWs = page.webSocketDebuggerUrl;
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(pageWs, 'Chrome page target');

    const ws = new WebSocket(pageWs);
    await once(ws, 'open');
    let nextCdpId = 1;
    const cdp = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
      const id = nextCdpId++;
      const onMsg = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== id) return;
        ws.removeEventListener('message', onMsg);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });

    const evalAsync = async (expression: string) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
          if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed');
          }
          return res.result?.value;
        } catch (err) {
          if (attempt < 19 && /Execution context was destroyed|Cannot find context/i.test((err as Error).message)) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          throw err;
        }
      }
    };

    const outcome = await evalAsync(`(async () => {
      const wait = async (fn, ms = 15000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const v = fn();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('Timed out. Hash=' + location.hash + ' Body=' + document.body.innerText.slice(0, 200));
      };
      // Dismiss splash if shown, then wait for library page.
      await wait(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Open library'));
        if (btn) { btn.click(); return false; }
        return document.querySelector('.shell') && document.querySelector('h1')?.textContent === 'Movies';
      });

      // Open the player.
      location.hash = '#/watch/${itemId}';
      const video = await wait(() => document.querySelector('.player video'));
      await wait(() => video.readyState >= 2 && video.currentTime > 0.15, 15000);
      const tBeforeMini = video.currentTime;

      // Minimize to mini player: returns to Movies folder while keeping the same video playing.
      document.querySelector('.p-controls button[aria-label="Mini player"]').click();
      await wait(() => location.hash === '#/library/1' && document.querySelector('.player.mini'));
      const sameAfterMini = document.querySelector('.player.mini video') === video;
      const hasBodyClass = document.body.classList.contains('has-mini-player');

      // Browse to Search and Home while mini player stays alive.
      location.hash = '#/search';
      await wait(() => document.querySelector('h1')?.textContent === 'Search');
      location.hash = '#/';
      await wait(() => document.querySelector('.spotlight, .shelf'));
      const sameAfterBrowse = document.querySelector('.player.mini video') === video;
      await wait(() => video.currentTime > tBeforeMini + 0.2, 5000);
      const tWhileBrowsing = video.currentTime;

      // Expand back to full player without reloading the video element.
      document.querySelector('button[aria-label="Expand player"]').click();
      await wait(() => location.hash === '#/watch/${itemId}' && !document.querySelector('.player.mini'));
      const sameAfterExpand = document.querySelector('.player video') === video;

      // Minimize again and close the mini player.
      document.querySelector('.p-controls button[aria-label="Mini player"]').click();
      await wait(() => document.querySelector('.player.mini'));
      document.querySelector('button[aria-label="Close mini player"]').click();
      await wait(() => !document.querySelector('.player'));
      const bodyClassCleared = !document.body.classList.contains('has-mini-player');

      return { sameAfterMini, hasBodyClass, sameAfterBrowse, sameAfterExpand, bodyClassCleared, tBeforeMini, tWhileBrowsing };
    })()`);

    ws.close();
    assert.equal(outcome.sameAfterMini, true, 'video element should stay mounted when minimizing');
    assert.equal(outcome.hasBodyClass, true, 'body.has-mini-player should be set');
    assert.equal(outcome.sameAfterBrowse, true, 'video element should stay mounted while browsing folders');
    assert.ok(outcome.tWhileBrowsing > outcome.tBeforeMini + 0.15, 'video should continue playing while browsing');
    assert.equal(outcome.sameAfterExpand, true, 'expanding should reuse the live video element');
    assert.equal(outcome.bodyClassCleared, true, 'closing mini player should clear body.has-mini-player');
  } finally {
    clearTimeout(timer);
    browser?.kill();
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('going back from video restores the folder scroll position on mobile', { skip: !chrome || !hasFfmpeg }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-scroll-back-'));
  const mediaDir = path.join(root, 'media', 'Shows', 'Test Show', 'Season 1');
  const profile = path.join(root, 'chrome-profile');
  fs.mkdirSync(mediaDir, { recursive: true });
  const sample = path.join(root, 'sample.mkv');
  const mk = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sample,
  ]);
  assert.equal(mk.status, 0, mk.stderr.toString());
  for (let ep = 1; ep <= 24; ep++) {
    fs.copyFileSync(sample, path.join(mediaDir, `Test Show - S01E${String(ep).padStart(2, '0')} - Episode ${ep}.mkv`));
  }

  const app = await startServer({
    dataDir: path.join(root, 'data'),
    port: 0,
    host: '127.0.0.1',
    quiet: true,
  });
  const base = `http://127.0.0.1:${app.port}`;
  let browser: ReturnType<typeof spawn> | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const add = await fetch(base + '/api/libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
      body: JSON.stringify({ name: 'Shows', type: 'shows', paths: [path.join(root, 'media', 'Shows')] }),
    });
    assert.equal(add.status, 200);
    await app.scanner.idle();

    browser = spawn(chrome!, [
      '--headless=new', '--no-sandbox', '--no-first-run', '--disable-background-networking',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=390,844',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      `${base}/`,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    let stderr = '';
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        stderr += chunk.toString();
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m) {
          browser!.stderr!.off('data', onData);
          resolve(m[1]);
        }
      };
      browser!.stderr!.on('data', onData);
      browser!.once('exit', (code) => reject(new Error(`Chrome exited (${code}): ${stderr}`)));
      timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools: ${stderr}`)), 10000);
    });
    clearTimeout(timer);

    const debugPort = new URL(wsUrl).port;
    let pageWs = '';
    for (let i = 0; i < 80 && !pageWs; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = targets.find((t: any) => t.type === 'page' && t.url?.startsWith(base) && t.webSocketDebuggerUrl);
      if (page) pageWs = page.webSocketDebuggerUrl;
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(pageWs, 'Chrome page target');

    const ws = new WebSocket(pageWs);
    await once(ws, 'open');
    let nextCdpId = 1;
    const cdp = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
      const id = nextCdpId++;
      const onMsg = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== id) return;
        ws.removeEventListener('message', onMsg);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });

    const evalAsync = async (expression: string) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
          if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed');
          }
          return res.result?.value;
        } catch (err) {
          if (attempt < 19 && /Execution context was destroyed|Cannot find context/i.test((err as Error).message)) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          throw err;
        }
      }
    };

    const outcome = await evalAsync(`(async () => {
      const wait = async (fn, ms = 15000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const v = fn();
          if (v) return v;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('Timed out. Hash=' + location.hash + ' Body=' + document.body.innerText.slice(0, 200));
      };
      await wait(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Open library'));
        if (btn) { btn.click(); return false; }
        return !!document.querySelector('.shell');
      });
      location.hash = '#/library/1';
      await wait(() => document.querySelector('a.title-row, a.card'));
      document.querySelector('a.title-row, a.card').click();
      await wait(() => location.hash.startsWith('#/series/') && document.querySelector('.episodes'));
      // show() may still be waiting on title artwork (up to 250ms) and then scrolls to restoreY.
      await wait(() => !document.querySelector('.main[aria-busy="true"]') && !document.querySelector('.loadbar.on'));
      await new Promise((r) => setTimeout(r, 400));

      // Mark the live folder DOM so we can tell Back reused it instead of rebuilding.
      document.querySelector('.episodes').dataset.scrollProbe = 'keep';
      const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const targetY = Math.min(1200, Math.floor(maxY * 0.7));
      window.scrollTo(0, targetY);
      await wait(() => Math.round(window.scrollY) >= Math.min(targetY, maxY) - 2);
      await new Promise((r) => setTimeout(r, 200));
      const savedY = Math.round(window.scrollY);
      // Safari can drop history.state.scrollY after throttling replaceState; memory must still restore.
      try { history.replaceState({ idx: history.state.idx }, '', location.href); } catch {}
      const eps = [...document.querySelectorAll('a.ep-play')];
      // Hash assign skips the click flush that would rewrite history.state.
      location.hash = eps[Math.min(10, eps.length - 1)].getAttribute('href');
      await wait(() => location.hash.startsWith('#/watch/') && document.querySelector('.player'));

      // Mobile browsers often park the window at the top under a fixed player.
      window.scrollTo(0, 0);

      document.querySelector('button[aria-label="Back"]').click();
      await wait(() => location.hash.startsWith('#/series/'));
      await new Promise((r) => setTimeout(r, 300));
      return {
        savedY,
        targetY,
        maxY,
        epCount: eps.length,
        finalY: Math.round(window.scrollY),
        keptFolder: document.querySelector('.episodes')?.dataset.scrollProbe === 'keep',
        hash: location.hash,
      };
    })()`);

    ws.close();
    assert.ok(outcome.maxY > 300, `expected a scrollable folder, maxY=${outcome.maxY}, eps=${outcome.epCount}`);
    assert.ok(outcome.savedY > 200, `expected a scrolled folder, got ${outcome.savedY} (target ${outcome.targetY})`);
    assert.equal(outcome.keptFolder, true, 'folder DOM should stay mounted under the player');
    assert.ok(
      Math.abs(outcome.finalY - outcome.savedY) <= 2,
      `expected scroll ${outcome.savedY} after Back, got ${outcome.finalY}`,
    );  } finally {
    clearTimeout(timer);
    browser?.kill();
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('one-click CC button activates automatic captions on desktop and mobile', { skip: !chrome }, async () => {
  for (const width of [900, 320]) {
    await runPlayer(`
      let setupPosts = 0;
      let autoReady = false;
      respond(async (url, options = {}) => {
        if (url === '/api/captions/setup' && options.method === 'POST') {
          setupPosts++;
          autoReady = true;
          return json({ phase: 'ready', enabled: true, message: null, whisperPath: '', captionModelPath: '' });
        }
        if (url === '/api/items/1/subtitles/auto.vtt') {
          return new Response('WEBVTT\\n\\n00:00:00.000 --> 00:00:10.000\\nHello world\\n', { status: 200 });
        }
        return json(playlist('cc-' + ${width}));
      }, { kind: 'movie' });
      const origFetch = window.fetch;
      window.fetch = async (url, options) => {
        if (url === '/api/items/1') {
          return json({
            id: 1, kind: 'movie', title: 'Test Movie', duration: 120,
            media: { audio: [{ index: 1, default: true }], subtitles: autoReady ? [{ key: 'auto', kind: 'text', codec: 'webvtt', language: 'eng', title: 'Automatic English captions', forced: false, default: false, external: false }] : [] },
          });
        }
        return origFetch(url, options);
      };
      const view = await mount();
      const visibleCc = [...view.el.querySelectorAll('.p-cc, .p-top-cc')].find((b) => b.getClientRects().length > 0);
      if (!visibleCc) throw new Error('Expected a visible one-click CC button at width ' + ${width});
      visibleCc.click();
      await until(() => setupPosts === 1 && visibleCc.getAttribute('aria-pressed') === 'true');
      view.cleanup();
    `, width);
  }
});

test('forced subtitles come on by themselves, follow the audio, and are remembered apart from full ones', { skip: !chrome }, async () => {
  await runPlayer(`
    const plays = [];
    const loaded = [];
    const track = (key, language, more = {}) => ({ key, kind: 'text', codec: 'subrip', language, title: null, forced: false, default: false, external: false, ...more });
    const media = {
      audio: [{ index: 1, language: 'eng', default: true }, { index: 2, language: 'fre' }],
      subtitles: [track('s3', 'eng'), track('s4', 'eng', { forced: true }), track('s5', 'fre', { forced: true, kind: 'bitmap', codec: 'hdmv_pgs_subtitle' })],
    };
    respond(async (url, options) => {
      if (url.endsWith('/play')) { plays.push(JSON.parse(options.body)); return json(playlist('subs-' + plays.length)); }
      if (url.includes('/subtitles/')) { loaded.push(url.split('/').pop()); return new Response('WEBVTT\\n\\n00:00.000 --> 00:10.000\\nHello\\n'); }
      return json({});
    }, { media });
    const saved = (key) => localStorage.getItem('rubicon.' + key);
    const same = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(what + ': ' + JSON.stringify(got)); };
    const pick = (view, menu, label) => {
      view.el.querySelector('button[aria-label="Playback options"]').click();
      [...view.el.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === menu).click();
      const items = [...view.el.querySelectorAll('[role="menuitemradio"]')];
      if (label !== undefined) items[label].click();
      return items.findIndex((b) => b.getAttribute('aria-checked') === 'true');
    };

    let view = await mount();
    await until(() => plays.length === 1 && loaded.length === 1);
    same(loaded, ['s4.vtt'], 'the forced track for the audio');
    same([saved('subLang'), saved('subForced')], [null, null], 'nothing was chosen, so nothing is remembered');
    const cc = view.el.querySelector('.p-cc');
    same(cc.getAttribute('aria-pressed'), 'false', 'the button offers full subtitles');
    cc.click();
    await until(() => loaded.length === 2);
    same([loaded[1], cc.getAttribute('aria-pressed'), saved('subLang')], ['s3.vtt', 'true', '"eng"'], 'full subtitles');
    cc.click();
    await until(() => loaded.length === 3);
    same([loaded[2], cc.getAttribute('aria-pressed'), saved('subLang')], ['s4.vtt', 'false', 'null'], 'back to the forced ones');
    view.cleanup(); view.el.remove();

    // Another audio track brings its own forced subtitles, in one new stream even when they are pictures.
    view = await mount();
    await until(() => plays.length === 2 && loaded.length === 4);
    pick(view, 'Audio track', 1);
    await until(() => plays.length === 3);
    await new Promise((r) => setTimeout(r, 50));
    same([plays.length, plays[2].audio, plays[2].burn], [3, 2, 's5'], 'one stream with the French forced track');
    view.cleanup(); view.el.remove();

    // Turned off, they stay off.
    localStorage.setItem('rubicon.audioLang', '"eng"');
    window.dispatchEvent(new Event('storage'));
    view = await mount();
    await until(() => loaded.length === 5);
    pick(view, 'Subtitles', 0);
    same(saved('subForced'), 'false', 'forced subtitles off');
    view.cleanup(); view.el.remove();
    view = await mount();
    await until(() => plays.length === 5);
    await new Promise((r) => setTimeout(r, 50));
    same(loaded.length, 5, 'no subtitles in the next video');
    view.cleanup();
  `);
});
