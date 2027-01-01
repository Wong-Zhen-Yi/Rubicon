// Headless Chrome for browser tests, driven over the DevTools protocol. Tests point it only at scratch servers.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';

export const chrome = [process.env.RUBICON_TEST_CHROME, 'google-chrome', 'chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe']
  .find((bin) => bin && (fs.existsSync(bin) || spawnSync(bin, ['--version'], { timeout: 3000 }).status === 0));

/** WebGL without a graphics card, for the 3D viewer. */
export const SOFTWARE_WEBGL = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

export interface ChromePage {
  /** Runs `script`, the body of an async function, in the page and returns its result. */
  run(script: string): Promise<any>;
  /** Sets a phone viewport, including sizes below Chrome's minimum window width. */
  phoneViewport(width: number, height: number): Promise<void>;
  /** Saves a PNG of what the page shows. */
  screenshot(file: string): Promise<void>;
  close(): Promise<void>;
}

/** Opens `url` in headless Chrome at the given window size. */
export async function openChrome(url: string, size: string, profile: string, extraArgs: string[] = []): Promise<ChromePage> {
  const browser = spawn(chrome!, [
    '--headless=new', '--no-sandbox', '--no-first-run', '--disable-background-networking', `--window-size=${size}`,
    '--remote-debugging-port=0', '--user-data-dir=' + profile, ...extraArgs, url,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise<void>((resolve) => browser.once('exit', () => resolve()));
  const close = async () => {
    browser.kill();
    // A Chrome that ignores the request is ended, so a test never waits for it without end.
    const force = setTimeout(() => browser.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(force);
    browser.stderr!.destroy(); // Its own helpers may hold this open for longer.
  };
  try {
    let stderr = '';
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome: ${stderr}`)), 10000);
      browser.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      browser.once('exit', (code) => reject(new Error(`Chrome exited (${code}): ${stderr}`)));
    });
    const port = new URL(wsUrl).port;
    let pageWs = '';
    for (let i = 0; i < 80 && !pageWs; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      pageWs = targets.find((t: any) => t.type === 'page' && t.url?.startsWith(url.split('#')[0]))?.webSocketDebuggerUrl ?? '';
      if (!pageWs) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(pageWs, 'Chrome page target');
    const ws = new WebSocket(pageWs);
    await once(ws, 'open');
    let nextId = 1;
    const pending = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void }>();
    ws.addEventListener('message', (ev: MessageEvent) => {
      const msg = JSON.parse(String(ev.data));
      pending.get(msg.id)?.resolve(msg);
      pending.delete(msg.id);
    });
    // Chrome crashed, or ran out of memory: no answer will come.
    ws.addEventListener('close', () => {
      for (const { reject } of pending.values()) reject(new Error(`Chrome closed before it answered: ${stderr.slice(-500)}`));
      pending.clear();
    });
    const send = (method: string, params: object) => new Promise<any>((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error('Chrome is no longer running.'));
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    return {
      async phoneViewport(width, height) {
        const res = await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
        if (res.error) throw new Error(res.error.message);
      },
      async run(script: string) {
        for (let attempt = 0; ; attempt++) {
          const res = await send('Runtime.evaluate', { expression: `(async () => { ${script} })()`, awaitPromise: true, returnByValue: true });
          const error = res.error?.message ?? res.result?.exceptionDetails?.exception?.description;
          if (error && attempt < 20 && /context was destroyed|Cannot find context/i.test(error)) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          if (error) throw new Error(error);
          return res.result.result.value;
        }
      },
      async screenshot(file: string) {
        const res = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(res.result.data, 'base64'));
      },
      async close() {
        ws.close();
        await close();
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}

/** Opens `url`, runs `script` in the page and closes Chrome. */
export async function inChrome(url: string, size: string, profile: string, script: string, extraArgs: string[] = []) {
  const page = await openChrome(url, size, profile, extraArgs);
  try {
    return await page.run(script);
  } finally {
    await page.close();
  }
}

/** Page helpers: waiting, and getting past the local splash screen. */
export const PRELUDE = `
  const wait = async (fn, what = 'condition', ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Timed out waiting for ' + what + '. Hash=' + location.hash + ' Body=' + document.body.innerText.slice(0, 300));
  };
  const settle = () => new Promise((r) => setTimeout(r, 250));
  await wait(() => {
    const open = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Open library'));
    if (open) { open.click(); return false; }
    return !!document.querySelector('.shell');
  }, 'the app shell');
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
  };
`;
