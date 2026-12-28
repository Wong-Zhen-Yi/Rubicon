// Page layout in a real browser. Skipped when Chrome is not installed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { once } from 'node:events';
import { startServer } from '../src/main.ts';
import { qrSvg } from '../src/qr.ts';
import { openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { cleanupStack } from './cleanup.ts';

const chrome = [process.env.RUBICON_TEST_CHROME, 'google-chrome', 'chromium']
  .find((bin) => bin && spawnSync(bin, ['--version'], { timeout: 3000 }).status === 0);

/**
 * Runs `script` in a page that loads the app's stylesheet and a copy of the phone shell markup
 * (keep it in step with ensureShell and renderRail in web/app.js), inside a frame of the given size.
 */
async function runInShellFixture(script: string, width: number, height: number) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'rubicon-layout-test-'));
  let complete!: (error: string) => void;
  const result = new Promise<string>((resolve) => { complete = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/result')) {
      complete(new URL(req.url, 'http://localhost').searchParams.get('error') ?? '');
      res.end();
    } else if (req.url === '/styles.css' || req.url === '/desktop.css' || req.url === '/mobile.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' }).end(await readFile(new URL('../web' + req.url, import.meta.url)));
    } else if (req.url === '/pair.js' || req.url === '/lib.js' || req.url === '/languages.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(await readFile(new URL('../web' + req.url, import.meta.url)));
    } else if (req.url === '/api/pair') {
      const url = 'http://192.0.2.1/#/pair/ABCDEFGH';
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        code: 'ABCD-EFGH', permanent: true, expiresIn: null, pairedAt: null, device: null,
        links: [{ label: 'Test network', url, svg: qrSvg(url) }],
      }));
    } else if (req.url === '/fixture') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
        <link rel="stylesheet" href="/styles.css">
        <link rel="stylesheet" href="/desktop.css" media="(min-width: 761px)">
        <link rel="stylesheet" href="/mobile.css" media="(max-width: 760px)">
        <div id="app"><div class="shell">
          <nav class="rail" aria-label="Main">
            <a href="#/">Home</a><a href="#/search">Search</a>
            <details><summary>Libraries</summary></details><a href="#/watchlist">Watchlist</a><details><summary>More</summary></details>
          </nav>
          <main class="main" id="main"><h1>Short page</h1></main>
        </div></div>
        <script type="module">
          const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
          try {
            await frame();
            ${script}
            await fetch('/result');
          } catch (error) {
            await fetch('/result?error=' + encodeURIComponent(error.stack));
          }
        </script>`);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' })
        .end(`<!doctype html><body style="margin:0"><iframe src="/fixture" width="${width}" height="${height}" style="border:0"></iframe>`);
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
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve('Layout test timed out'), 12000); }),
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

test('the phone nav bar keeps its height on pages shorter than the screen', { skip: !chrome }, async () => {
  await runInShellFixture(`
    const rail = document.querySelector('.rail');
    const short = rail.getBoundingClientRect().height;
    if (short < 44 || rail.getBoundingClientRect().bottom !== innerHeight) throw new Error('Expected a bottom tab bar');
    const tall = document.createElement('div');
    tall.style.height = '3000px';
    document.querySelector('.main').append(tall);
    await frame();
    const long = rail.getBoundingClientRect().height;
    if (short !== long) throw new Error('Nav bar is ' + short + 'px on a short page but ' + long + 'px on a long one');
  `, 390, 700);
});

test('QR pairing covers the page from the moment it opens until it closes', { skip: !chrome }, async () => {
  await runInShellFixture(`
    const { openPairDialog } = await import('/pair.js');
    const backgroundLink = document.querySelector('.rail a');
    backgroundLink.focus();
    openPairDialog();
    const dialog = document.querySelector('dialog.pair');
    const pixel = document.createElement('canvas').getContext('2d');
    pixel.fillStyle = getComputedStyle(dialog, '::backdrop').backgroundColor;
    pixel.fillRect(0, 0, 1, 1);
    if (pixel.getImageData(0, 0, 1, 1).data[3] !== 255) throw new Error('Pairing backdrop must be opaque');

    backgroundLink.focus();
    if (!dialog.contains(document.activeElement)) throw new Error('Only pairing controls should receive focus');
    for (let i = 0; i < 120 && !dialog.querySelector('.qr-frame svg'); i++) await frame();
    if (!dialog.querySelector('.qr-frame svg')?.getClientRects().length) throw new Error('The pairing QR code must be visible');

    [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Done').click();
    if (dialog.open || document.activeElement !== backgroundLink) throw new Error('Closing pairing should return focus to the page');

    // Esc and a click outside ask the dialog to close, as this does.
    openPairDialog();
    document.querySelector('dialog.pair').requestClose();
    if (document.querySelector('dialog.pair[open]') || document.activeElement !== backgroundLink) throw new Error('Esc should return focus to the page');
  `, 800, 700);
});

test('opening Pair a device twice keeps a single dialog', { skip: !chrome }, async () => {
  await runInShellFixture(`
    const { openPairDialog } = await import('/pair.js');
    openPairDialog();
    openPairDialog();
    if (document.querySelectorAll('dialog.pair').length !== 1) {
      throw new Error('A second Pair a device click must not open another dialog');
    }
    document.querySelector('dialog.pair .dialog-actions .btn.primary').click();
  `, 800, 700);
});

test('loadPairingQr fills a splash QR frame from the permanent pairing link', { skip: !chrome }, async () => {
  await runInShellFixture(`
    const { loadPairingQr } = await import('/pair.js');
    const splash = document.createElement('div');
    splash.className = 'auth splash';
    splash.innerHTML = '<div class="splash-card"><div class="splash-pair"><div class="qr-frame"></div><p class="muted small">Scan to pair a device</p></div></div>';
    document.getElementById('app').replaceChildren(splash);
    const qr = splash.querySelector('.qr-frame');
    const ok = await loadPairingQr(qr);
    if (!ok) throw new Error('loadPairingQr should succeed against /api/pair');
    if (!qr.querySelector('svg')?.getClientRects().length) throw new Error('Splash QR code must be visible');
    if (qr.querySelector('svg').getAttribute('aria-label') !== 'Rubicon pairing QR code') {
      throw new Error('Splash QR needs an accessible name');
    }
  `, 800, 700);
});

test('loadPairingQr returns false when pairing is unavailable', { skip: !chrome }, async () => {
  await runInShellFixture(`
    const { loadPairingQr } = await import('/pair.js');
    const qr = document.createElement('div');
    qr.className = 'qr-frame';
    document.body.append(qr);
    const originalFetch = window.fetch;
    window.fetch = async (url, init) => {
      if (String(url).includes('/api/pair') && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'Rubicon only listens on this computer.' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(url, init);
    };
    try {
      const ok = await loadPairingQr(qr);
      if (ok) throw new Error('loadPairingQr should fail when /api/pair returns an error');
      if (qr.querySelector('svg')) throw new Error('Failed pairing must leave the QR frame empty');
    } finally {
      window.fetch = originalFetch;
    }
  `, 800, 700);
});

test('uniform compressible 3-column layout works across shell, studios, and settings', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-uniform-cols-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => rm(root, { recursive: true, force: true }));

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());

  const page = await openChrome(`http://127.0.0.1:${app.port}/`, '1440,900', path.join(root, 'chrome'), SOFTWARE_WEBGL);
  cleanup.defer(() => page.close());

  const report = await page.run(`
    const errors = [];
    window.addEventListener('error', (e) => errors.push(e.message || String(e)));
    window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
    const widthOf = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().width || 0);
    ${PRELUDE}
    const waitWidth = (sel, target) => wait(() => Math.abs(widthOf(sel) - target) <= 2, sel + ' width ' + target);
    await wait(() => document.querySelector('.shell') && document.querySelector('.shell-right'), '3-column shell');
    await waitWidth('.rail', 244);
    // First launch gives the library room. Users can still pin Overview open.
    await waitWidth('.shell-right', 44);
    document.querySelector('.shell-right .u-col-rail-btn').click();
    await waitWidth('.shell-right', 288);

    // 1. Global app shell: left column (~244px), large middle column, right column (~288px)
    const homeExpanded = {
      left: widthOf('.rail'),
      mid: widthOf('.main'),
      right: widthOf('.shell-right'),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    };

    // Compress both left and right columns in the shell
    document.querySelector('.rail .col-toggle').click();
    document.querySelector('.shell-right .col-toggle').click();
    await waitWidth('.rail', 56);
    await waitWidth('.shell-right', 44);
    const homeCollapsed = {
      left: widthOf('.rail'),
      mid: widthOf('.main'),
      right: widthOf('.shell-right'),
      leftCollapsedAttr: document.querySelector('.rail')?.dataset.collapsed,
      rightCollapsedAttr: document.querySelector('.shell-right')?.dataset.collapsed,
    };

    // Expand both back via toggle and collapsed rail strip
    document.querySelector('.rail .col-toggle').click();
    document.querySelector('.shell-right .u-col-rail-btn').click();
    await waitWidth('.rail', 244);
    await waitWidth('.shell-right', 288);
    const homeRestored = {
      left: widthOf('.rail'),
      mid: widthOf('.main'),
      right: widthOf('.shell-right'),
    };

    // 2. Settings: compressible left settings sidebar + right shell column + "/" auto-expands
    location.hash = '#/settings/devices';
    await wait(() => document.querySelector('.settings-aside .col-toggle'), 'settings toggle');
    await waitWidth('.rail', 56);
    await waitWidth('.settings-aside', 244);
    await waitWidth('.shell-right', 288);
    const settingsBefore = {
      rail: widthOf('.rail'),
      left: widthOf('.settings-aside'),
      mid: widthOf('.settings-body'),
      right: widthOf('.shell-right'),
    };
    document.querySelector('.settings-aside .col-toggle').click();
    await waitWidth('.settings-aside', 44);
    const settingsCollapsed = {
      left: widthOf('.settings-aside'),
      mid: widthOf('.settings-body'),
    };
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    await waitWidth('.settings-aside', 244);
    const settingsSlashRestored = {
      left: widthOf('.settings-aside'),
      focusedSearch: document.activeElement === document.querySelector('.s-search input'),
    };

    // 3. Every studio page: uniform 3-column workspace (left ~244, large middle, right ~288), both compressible, no double right column
    const studioRoutes = [
      ['#/studio/3d', '.st3-root'],
      ['#/studio/photo', '.stp-root'],
      ['#/studio/video', '.stv-root'],
      ['#/studio/obs', '.obs-root'],
    ];
    const studios = [];
    for (const [hash, rootSel] of studioRoutes) {
      location.hash = hash;
      await wait(() => document.querySelector(rootSel + ' .u-cols > .u-col-left') && document.querySelector(rootSel + ' .u-cols > .u-col-right'), '3-column studio ' + hash);
      await waitWidth('.rail', 56);
      await waitWidth(rootSel + ' .u-cols > .u-col-left', 244);
      await waitWidth(rootSel + ' .u-cols > .u-col-right', 288);
      const before = {
        hash,
        rail: widthOf('.rail'),
        shellRightHidden: Boolean(document.querySelector('.shell-right')?.hidden),
        left: widthOf(rootSel + ' .u-cols > .u-col-left'),
        mid: widthOf(rootSel + ' .u-cols > .u-col-main'),
        right: widthOf(rootSel + ' .u-cols > .u-col-right'),
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
      document.querySelector(rootSel + ' .u-cols > .u-col-left .col-toggle').click();
      // Focus is temporary and must preserve a deliberately asymmetric layout.
      const focus = document.querySelector(rootSel + ' .studio-focus');
      focus.click();
      await waitWidth(rootSel + ' .u-cols > .u-col-right', 44);
      if (focus.getAttribute('aria-pressed') !== 'true') throw new Error(hash + ' focus state missing');
      focus.click();
      await waitWidth(rootSel + ' .u-cols > .u-col-right', 288);
      await waitWidth(rootSel + ' .u-cols > .u-col-left', 44);
      document.querySelector(rootSel + ' .u-cols > .u-col-right .col-toggle').click();
      await waitWidth(rootSel + ' .u-cols > .u-col-left', 44);
      await waitWidth(rootSel + ' .u-cols > .u-col-right', 44);
      const collapsed = {
        left: widthOf(rootSel + ' .u-cols > .u-col-left'),
        mid: widthOf(rootSel + ' .u-cols > .u-col-main'),
        right: widthOf(rootSel + ' .u-cols > .u-col-right'),
      };
      // Expand both back via vertical collapsed strips
      document.querySelector(rootSel + ' .u-cols > .u-col-left > .u-col-rail-btn').click();
      document.querySelector(rootSel + ' .u-cols > .u-col-right > .u-col-rail-btn').click();
      await waitWidth(rootSel + ' .u-cols > .u-col-left', 244);
      await waitWidth(rootSel + ' .u-cols > .u-col-right', 288);
      const restored = {
        left: widthOf(rootSel + ' .u-cols > .u-col-left'),
        mid: widthOf(rootSel + ' .u-cols > .u-col-main'),
        right: widthOf(rootSel + ' .u-cols > .u-col-right'),
      };
      const panel = document.querySelector(rootSel + ' .u-col-left .u-col-body');
      for (const button of panel.querySelectorAll('.obs-quick-add button, .st3-grid2 button')) {
        if (button.getBoundingClientRect().right > panel.getBoundingClientRect().right)
          throw new Error(hash + ' clipped control ' + button.textContent);
      }
      studios.push({ before, collapsed, restored });
    }

    return { homeExpanded, homeCollapsed, homeRestored, settingsBefore, settingsCollapsed, settingsSlashRestored, studios, errors };
  `);

  assert.deepEqual(report.errors, []);
  // Global shell assertions
  assert.equal(report.homeExpanded.overflow, false);
  assert.ok(Math.abs(report.homeExpanded.left - 244) <= 2, `left=${report.homeExpanded.left}`);
  assert.ok(Math.abs(report.homeExpanded.right - 288) <= 2, `right=${report.homeExpanded.right}`);
  assert.ok(report.homeExpanded.mid > report.homeExpanded.left + report.homeExpanded.right, `mid=${report.homeExpanded.mid}`);
  assert.ok(Math.abs(report.homeCollapsed.left - 56) <= 2, `collapsed left=${report.homeCollapsed.left}`);
  assert.ok(Math.abs(report.homeCollapsed.right - 44) <= 2, `collapsed right=${report.homeCollapsed.right}`);
  assert.ok(report.homeCollapsed.mid > report.homeExpanded.mid + 400, `collapsed mid=${report.homeCollapsed.mid}`);
  assert.equal(report.homeCollapsed.leftCollapsedAttr, 'true');
  assert.equal(report.homeCollapsed.rightCollapsedAttr, 'true');
  assert.ok(Math.abs(report.homeRestored.left - 244) <= 2);
  assert.ok(Math.abs(report.homeRestored.right - 288) <= 2);

  // Settings assertions
  assert.ok(Math.abs(report.settingsBefore.rail - 56) <= 2, `settings rail=${report.settingsBefore.rail}`);
  assert.ok(Math.abs(report.settingsBefore.left - 244) <= 2, `settings left=${report.settingsBefore.left}`);
  assert.ok(Math.abs(report.settingsBefore.right - 288) <= 2, `settings right=${report.settingsBefore.right}`);
  assert.ok(Math.abs(report.settingsCollapsed.left - 44) <= 2, `settings collapsed left=${report.settingsCollapsed.left}`);
  assert.ok(report.settingsCollapsed.mid > report.settingsBefore.mid + 180);
  assert.ok(Math.abs(report.settingsSlashRestored.left - 244) <= 2);
  assert.equal(report.settingsSlashRestored.focusedSearch, true);

  // Uniform 3-column studio assertions
  for (const s of report.studios) {
    assert.equal(s.before.overflow, false, `${s.before.hash} overflow`);
    assert.equal(s.before.shellRightHidden, true, `${s.before.hash} hides global right column`);
    assert.ok(Math.abs(s.before.rail - 56) <= 2, `${s.before.hash} rail=${s.before.rail}`);
    assert.ok(Math.abs(s.before.left - 244) <= 2, `${s.before.hash} left=${s.before.left}`);
    assert.ok(Math.abs(s.before.right - 288) <= 2, `${s.before.hash} right=${s.before.right}`);
    assert.ok(s.before.mid > s.before.left + s.before.right, `${s.before.hash} large middle=${s.before.mid}`);
    assert.ok(Math.abs(s.collapsed.left - 44) <= 2, `${s.before.hash} collapsed left=${s.collapsed.left}`);
    assert.ok(Math.abs(s.collapsed.right - 44) <= 2, `${s.before.hash} collapsed right=${s.collapsed.right}`);
    assert.ok(s.collapsed.mid > s.before.mid + 420, `${s.before.hash} expanded middle=${s.collapsed.mid}`);
    assert.ok(Math.abs(s.restored.left - 244) <= 2, `${s.before.hash} restored left=${s.restored.left}`);
    assert.ok(Math.abs(s.restored.right - 288) <= 2, `${s.before.hash} restored right=${s.restored.right}`);
  }
});

test('desktop Home opens library setup and supports keyboard search and manual featured navigation', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-home-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const page = await openChrome(`http://127.0.0.1:${app.port}/`, '1280,800', path.join(root, 'chrome'));
  cleanup.defer(() => page.close());
  const report = await page.run(`${PRELUDE}
    (await wait(() => document.querySelector('.welcome button'), 'first library')).click();
    const dialog = await wait(() => document.querySelector('dialog[open]'), 'add library');
    const types = dialog.querySelectorAll('.s-type-card').length;
    const search = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
    if (!search()) throw new Error('Search shortcut active inside Add library');
    dialog.close();
    search();
    await wait(() => document.activeElement?.matches('.main input[type="search"]'), 'search focus');

    // Exercise the ordinary Home renderer without scanning files or waiting for the rotation timer.
    const library = { id: 1, type: 'movies', name: 'Films', count: 2 };
    const items = ['First', 'Second'].map((title, i) => ({ id: i + 1, kind: 'movie', title, image: '/icon.svg' }));
    const original = window.fetch;
    window.fetch = (path, init) => {
      if (path === '/api/libraries') return Promise.resolve(Response.json([library]));
      if (String(path).startsWith('/api/saved?')) return Promise.resolve(Response.json(items));
      if (path === '/api/home') return Promise.resolve(Response.json({ recent: [{ library, items }], continueWatching: [], nextUp: [] }));
      return original(path, init);
    };
    const { store } = await import('/lib.js');
    store.set('reduceMotion', true);
    location.hash = '#/';
    const next = await wait(() => document.querySelector('[aria-label="Next featured title"]'), 'manual browsing');
    const title = () => document.querySelector('.spotlight-title').textContent;
    const titles = [title()];
    next.click();
    titles.push(title());
    next.click();
    titles.push(title());
    document.querySelector('[aria-label="Previous featured title"]').click();
    titles.push(title());
    const auto = !!document.querySelector('[aria-label="Pause rotation"]');
    store.set('watchlist', ['i1', 'i2']);
    location.hash = '#/watchlist';
    const filter = await wait(() => document.querySelector('.watchlist input'), 'saved title filter');
    filter.value = 'second';
    filter.dispatchEvent(new Event('input'));
    if (document.querySelectorAll('.watchlist .card').length !== 1) throw new Error('Saved title filter failed');
    const kind = document.querySelector('.watchlist select');
    kind.value = 'shows';
    kind.dispatchEvent(new Event('change'));
    document.querySelector('.watchlist .empty button').click();
    if (document.querySelectorAll('.watchlist .card').length !== 2) throw new Error('Reset filters failed');
    return { types, titles, auto, fits: document.documentElement.scrollWidth <= innerWidth };
  `);
  assert.deepEqual(report, { types: 4, titles: ['First', 'Second', 'First', 'Second'], auto: false, fits: true });
});

test('phone navigation, settings picker and studio panels keep the canvas in view', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-phone-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const page = await openChrome(`http://127.0.0.1:${app.port}/`, '500,800', path.join(root, 'chrome'), SOFTWARE_WEBGL);
  cleanup.defer(() => page.close());

  assert.deepEqual(await page.run(`${PRELUDE}
    const problems = [];
    const rail = document.querySelector('.rail');
    if (rail.children.length !== 5 || !inView(rail)) problems.push('bottom bar');
    for (const menu of rail.querySelectorAll('details')) {
      menu.querySelector('summary').click();
      if (!inView(menu.querySelector('.rail-menu'))) problems.push('sheet');
      menu.querySelector('.sheet-head button').click();
      if (menu.open || document.activeElement !== menu.querySelector('summary')) problems.push('dismiss');
    }
    rail.querySelector('a[href="#/watchlist"]').click();
    await wait(() => document.querySelector('.watchlist'), 'watchlist');
    location.hash = '#/settings/appearance';
    const select = await wait(() => document.querySelector('.phone-settings-title select'), 'section picker');
    select.value = 'playback';
    select.dispatchEvent(new Event('change'));
    await wait(() => document.querySelector('.phone-settings-title select')?.value === 'playback', 'playback');
    for (const [route, root] of [['3d','.st3-root'],['photo','.stp-root'],['video','.stv-root'],['obs','.obs-root']]) {
      location.hash = '#/studio/' + route;
      const cols = await wait(() => document.querySelector(root + ' .u-cols'), route);
      await settle();
      const center = cols.querySelector('.u-col-main');
      const expand = cols.querySelector('.canvas-expand');
      const pick = side => cols.querySelector('[data-panel="' + side + '"]').click();
      if (!inView(center) || !inView(expand) || !inView(cols.querySelector('.studio-panels'))) problems.push(route);
      for (const side of ['left','right']) {
        pick(side);
        if (!inView(cols.querySelector('.u-col-' + side)) || !inView(center)) problems.push(route + ' ' + side);
      }
      expand.click();
      if (!inView(expand) || inView(rail) || center.clientHeight < innerHeight * .9) problems.push(route + ' expand');
      expand.click();
      if (!inView(cols.querySelector('.u-col-right')) || !inView(rail)) problems.push(route + ' restore');
      pick('center');
      if (cols.querySelector('.u-col-main') !== center || inView(cols.querySelector('.u-col-right'))) problems.push(route + ' reset');
    }
    return problems;
  `), []);
});
