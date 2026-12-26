// Page layout in a real browser. Skipped when Chrome is not installed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { once } from 'node:events';
import { qrSvg } from '../src/qr.ts';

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
    } else if (req.url === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' }).end(await readFile(new URL('../web/styles.css', import.meta.url)));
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
        <div id="app"><div class="shell">
          <nav class="rail" aria-label="Main">
            <a href="#/">Home</a><a href="#/search">Search</a>
            <details><summary>Libraries</summary></details><details><summary>More</summary></details>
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
