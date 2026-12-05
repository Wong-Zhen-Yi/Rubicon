// Page layout in a real browser. Skipped when Chrome is not installed.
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

test('mobile video grid lays out double-stack 2-column tiles without horizontal overflow', { skip: !chrome }, async () => {
  await runInShellFixture(`
    const main = document.querySelector('.main');
    const grid = document.createElement('div');
    grid.className = 'yt-grid';
    for (let i = 0; i < 4; i++) {
      const wrap = document.createElement('div');
      wrap.className = 'yt-card-wrap';
      wrap.innerHTML = '<a class="card yt-card" href="#/watch/' + (i + 1) + '"><div class="art wide"></div><div class="yt-card-body"><div class="yt-card-text"><div class="card-title">Video ' + (i + 1) + '</div><div class="card-meta">2024 • 1080p</div></div></div></a>';
      grid.append(wrap);
    }
    main.append(grid);
    await frame();
    const cards = [...grid.children].map((c) => c.getBoundingClientRect());
    if (Math.abs(cards[0].top - cards[1].top) > 1) throw new Error('First two tiles should sit side by side in 2 columns');
    if (cards[2].top <= cards[0].bottom) throw new Error('Third tile should stack on the second row');
    if (cards[1].right > innerWidth + 1) throw new Error('2-column tiles overflowed viewport width: ' + cards[1].right + ' > ' + innerWidth);
  `, 390, 700);
});
