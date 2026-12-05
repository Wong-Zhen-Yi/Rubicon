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
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>${width ? '<link rel="stylesheet" href="/styles.css">' : ''}<div id="app"></div>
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
    frameElement.width = 800;
    await until(() => innerWidth === 800 && !view.el.querySelector('[role="menu"]'));
    if (document.activeElement !== button('Quality')) throw new Error('Focus did not follow the desktop controls');
    const desktopAuto = view.el.querySelector('.p-autoplay');
    if (!desktopAuto || !desktopAuto.getClientRects().length) throw new Error('Desktop autoplay button must be visible');
    if (desktopAuto.getAttribute('aria-pressed') !== 'false') throw new Error('Desktop autoplay button out of sync');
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

test('YouTube mobile features: PiP, persistent miniplayer, playback speed, lock screen, loop, and stats', { skip: !chrome }, async () => {
  await runPlayer(`
    let playCalls = 0;
    let deleted = false;
    respond(async (url, options) => {
      if (url === '/api/items/1/play') {
        playCalls++;
        return json(playlist('yt' + playCalls));
      }
      if (options.method === 'DELETE' && url === '/api/play/yt1') deleted = true;
      return json({});
    });
    let pipCalled = false;
    Object.defineProperty(document, 'pictureInPictureEnabled', { value: true, configurable: true });
    HTMLVideoElement.prototype.requestPictureInPicture = async function() { pipCalled = true; };

    const view = await mount();
    const video = view.el.querySelector('video');
    await until(() => video.src.endsWith('/yt1/master.m3u8'));

    // 1. Playback speed menu updates video.playbackRate and saves preference.
    const speedPill = [...view.el.querySelectorAll('.yt-pill')].find((b) => b.textContent.includes('1x'));
    speedPill.click();
    const speedMenu = view.el.querySelector('[role="menu"][aria-label="Playback speed"]');
    if (!speedMenu) throw new Error('Speed menu did not open');
    [...speedMenu.querySelectorAll('button')].find((b) => b.textContent.includes('1.5x')).click();
    if (video.playbackRate !== 1.5) throw new Error('Expected 1.5x playbackRate, got ' + video.playbackRate);
    if (localStorage.getItem('rubicon.playbackRate') !== '1.5') throw new Error('Playback speed was not persisted');

    // 2. Screen lock hides controls and shows unlock button; unlocking restores controls.
    const lockPill = [...view.el.querySelectorAll('.yt-pill')].find((b) => b.textContent.includes('Lock'));
    lockPill.click();
    if (!view.el.querySelector('.player').classList.contains('locked')) throw new Error('Player did not enter lock mode');
    view.el.querySelector('button[aria-label="Unlock screen"]').click();
    if (view.el.querySelector('.player').classList.contains('locked')) throw new Error('Player did not unlock');

    // 3. Clicking PiP triggers native requestPictureInPicture AND switches to in-place miniplayer
    //    WITHOUT ever detaching <video> from the DOM (which would pause playback or exit PiP).
    const origParent = video.parentNode;
    const pipPill = [...view.el.querySelectorAll('.yt-pill')].find((b) => b.textContent.includes('PiP'));
    if (!pipPill) throw new Error('PiP action pill missing');
    pipPill.click();
    await until(() => pipCalled && view.el.classList.contains('is-mini'));
    if (video.parentNode !== origParent) throw new Error('Video element must stay mounted in place (no DOM reparenting)');
    if (!video.isConnected) throw new Error('Video element was detached from DOM during PiP');
    if (location.hash !== '#/') throw new Error('PiP should navigate back to browse, got ' + location.hash);
    view.cleanup();
    if (deleted) throw new Error('Cleanup while in PiP/miniplayer must NOT stop the active playback session');

    // 4. Re-mounting playerView for the same item seamlessly restores the active miniplayer without a new /play call.
    const restored = await mount();
    if (playCalls !== 1) throw new Error('Restoring from miniplayer must reuse the active session, got ' + playCalls + ' calls');
    if (restored.el.classList.contains('is-mini')) throw new Error('Miniplayer class should clear when expanded back to watch page');
    if (video.parentNode !== origParent) throw new Error('Restored watch page should keep the exact same mounted video node');

    // 5. Remaining time toggle flips timestamp format.
    const timeBtn = restored.el.querySelector('.p-controls .time');
    timeBtn.click();
    if (!timeBtn.textContent.startsWith('-')) throw new Error('Expected remaining time format, got ' + timeBtn.textContent);

    restored.cleanup();
    await until(() => deleted);
  `, 390);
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
      // Navigate to the library folder first, then open watch, then enter PiP/miniplayer and verify:
      // 1) returns to the exact same folder DOM node with ZERO refresh,
      // 2) <video> stays playing and keeps advancing without pausing or detaching.
      location.hash = '#/library/1';
      await wait(() => document.querySelector('.main h1')?.textContent === 'Movies' && document.querySelector('.main .yt-grid .card'));
      const folderGrid = document.querySelector('.main .yt-grid');
      location.hash = '#/watch/${itemId}';
      const video = await wait(() => document.querySelector('.player video'));
      await wait(() => {
        const errBox = document.querySelector('.player-error');
        if (errBox && !errBox.hidden) throw new Error('Player showed error: ' + errBox.textContent);
        return video.readyState >= 2 && video.videoWidth > 0 && video.currentTime > 0.2;
      }, 20000);
      const timeBeforeMini = video.currentTime;
      document.querySelector('button[aria-label="Miniplayer"]').click();
      await wait(() => document.querySelector('.watch-page.is-mini') && !document.querySelector('.shell.is-watch'));
      const sameFolderGrid = document.querySelector('.main .yt-grid') === folderGrid;
      await wait(() => !video.paused && video.currentTime > timeBeforeMini + 0.25, 6000);
      const result = {
        width: video.videoWidth,
        height: video.videoHeight,
        currentTime: video.currentTime,
        src: video.src,
        mode: document.querySelector('.p-mode')?.textContent,
        sameFolderGrid,
        stayedPlayingInMini: !video.paused,
      };
      document.querySelector('button[aria-label="Close miniplayer"]')?.click();
      location.hash = '#/';
      return result;
    })()`);

    ws.close();
    assert.equal(playback.width, 320);
    assert.equal(playback.height, 240);
    assert.ok(playback.currentTime > 0.2, `expected video to advance, got ${playback.currentTime}`);
    assert.match(playback.src, /^blob:/, 'Chrome plays transcoded MKV via MSE HLS blob URL');
    assert.equal(playback.mode, 'Converting audio');
    assert.equal(playback.sameFolderGrid, true, 'returning to folder via PiP/miniplayer must not refresh the folder');
    assert.equal(playback.stayedPlayingInMini, true, 'video must stay playing without pausing when minimized');
  } finally {
    clearTimeout(timer);
    browser?.kill();
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
