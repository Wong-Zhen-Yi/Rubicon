import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('../desktop/', import.meta.url));
const canOpen = existsSync(path.join(desktop, 'node_modules', 'electron', 'path.txt'))
  && (process.platform !== 'linux' || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY);

test('desktop launcher opens Rubicon in Electron with an isolated server', { skip: !canOpen, timeout: 40_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-electron-smoke-'));
  const profile = path.join(root, 'desktop');
  const app = spawn(process.execPath, [path.join(desktop, 'launch.cjs'), '--remote-debugging-port=0'], {
    windowsHide: true,
    env: {
      ...process.env, RUBICON_VIDEO_DESKTOP_TEST: '1', RUBICON_VIDEO_PORT: '0',
      RUBICON_VIDEO_DESKTOP_DATA: profile, RUBICON_VIDEO_DATA_DIR: path.join(root, 'data'),
      RUBICON_VIDEO_HOST: '127.0.0.1', RUBICON_VIDEO_NODE: process.execPath,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const exited = once(app, 'exit').catch(() => []);
  let ws: WebSocket | undefined;
  try {
    let info = '';
    for (let i = 0; i < 100 && !info && app.exitCode === null; i++) {
      info = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      if (!info) await delay(100);
    }
    assert.ok(info, 'Electron was started in its own profile');
    const debug = 'http://127.0.0.1:' + info.trim().split(/\s/)[0];
    let page: { webSocketDebuggerUrl: string } | undefined;
    for (let i = 0; i < 90 && !page; i++) {
      const pages = await fetch(debug + '/json/list').then((res) => res.json());
      page = pages.find((p: { type: string; title: string; url: string }) =>
        p.type === 'page' && p.title === 'Rubicon' && p.url.startsWith('http://127.0.0.1:'));
      if (!page) await delay(100);
    }
    assert.ok(page, 'Rubicon opened inside Electron');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, 'open');
    let ready = false;
    for (let i = 1; i <= 60 && !ready; i++) {
      const answer = once(ws, 'message');
      ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: {
        expression: 'document.querySelector("#pair")?.hidden === false && !!window.rubiconDesktop?.chooseFolder',
        returnByValue: true,
      } }));
      ready = JSON.parse((await answer)[0].data).result?.result?.value;
      if (!ready) await delay(100);
    }
    assert.ok(ready, 'the pairing control and native folder picker are present');
    ws.send(JSON.stringify({ id: 100, method: 'Browser.close' }));
  } finally {
    ws?.close();
    const timeout = setTimeout(() => app.kill(), 3000);
    await exited;
    clearTimeout(timeout);
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});
