// Headless start: the sign-in server listens with only pairing ready and loads the library for trusted clients.
// Synthetic data only: a scratch data folder, a made-up empty media file, a random port and no ffmpeg.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { detachedServerAddress, stopDetachedServer } from '../src/restart.ts';

const TRAY = 'headless-test-control';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/** A request as a phone on the network sees it: a non-IP Host header, so it doesn't count as this computer. */
function fromPhone(port: number, method: string, route: string, opts: { cookie?: string; body?: unknown } = {}) {
  return new Promise<{ status: number; body: any; cookie?: string }>((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: route, method,
      headers: {
        Host: `rubicon.test:${port}`, 'User-Agent': IPHONE, 'X-Requested-With': 'rubicon',
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({
        status: res.statusCode!,
        body: res.headers['content-type']?.includes('json') ? JSON.parse(data) : data,
        cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
      }));
    });
    req.on('error', reject);
    req.end(opts.body !== undefined ? JSON.stringify(opts.body) : undefined);
  });
}

async function scratch(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rubicon-headless-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a headless server serves pages and refuses strangers without loading the library', async (t) => {
  const dir = await scratch(t);
  const app = await startServer({ dataDir: path.join(dir, 'data'), port: 0, host: '127.0.0.1', quiet: true, lazy: true });
  try {
    assert.equal((await fromPhone(app.port, 'GET', '/')).status, 200);
    assert.equal((await fromPhone(app.port, 'GET', '/api/home')).status, 401);
    assert.equal((await fromPhone(app.port, 'GET', '/api/no-such-endpoint')).status, 401);
    assert.equal((await fromPhone(app.port, 'POST', '/api/control/pair')).status, 401);
    assert.equal((await fromPhone(app.port, 'POST', '/api/pair/redeem', { body: { code: 'ZZZZ-ZZZZ' } })).status, 400);
    assert.equal((await fromPhone(app.port, 'POST', '/api/pair/redeem', { body: {} })).status, 400);
    assert.equal(app.loaded, false);
    assert.equal(app.isIdle(), false, 'requests just finished');
  } finally {
    await app.close();
  }
});

test('a phone with a saved pairing link pairs with a headless server and gets the full library', async (t) => {
  const dir = await scratch(t);
  const dataDir = path.join(dir, 'data');
  const movie = path.join(dir, 'media', 'Movies', 'Test Movie (2001)');
  await fs.mkdir(movie, { recursive: true });
  await fs.writeFile(path.join(movie, 'Test Movie (2001).mkv'), '');

  // An earlier full run shows the permanent pairing code, adds the library and shuts down.
  const env = { RUBICON_FFMPEG: path.join(dir, 'missing-ffmpeg'), RUBICON_FFPROBE: path.join(dir, 'missing-ffprobe') };
  Object.assign(process.env, env);
  t.after(() => { for (const key of Object.keys(env)) delete process.env[key]; });
  const first = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true, controlToken: TRAY });
  const local = (method: string, route: string, body?: unknown) => fetch(`http://127.0.0.1:${first.port}${route}`, {
    method, headers: { 'X-Requested-With': 'rubicon', 'Content-Type': 'application/json', Authorization: `Bearer ${TRAY}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let code: string;
  try {
    assert.equal((await local('POST', '/api/libraries', { name: 'Movies', type: 'movies', paths: [path.join(dir, 'media', 'Movies')] })).status, 200);
    code = (await (await local('POST', '/api/control/pair', {})).json()).code;
  } catch (err) {
    await first.close();
    throw err;
  }
  await first.close();

  const app = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true, lazy: true });
  try {
    assert.equal(app.loaded, false);
    const paired = await fromPhone(app.port, 'POST', '/api/pair/redeem', { body: { code } });
    assert.equal(paired.status, 200);
    assert.equal(paired.body.device.name, 'Safari on iPhone');
    assert.ok(paired.cookie);
    assert.equal(app.loaded, false, 'pairing alone does not load the library');

    const me = await fromPhone(app.port, 'GET', '/api/me', { cookie: paired.cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.local, false);
    const libraries = await fromPhone(app.port, 'GET', '/api/libraries', { cookie: paired.cookie });
    assert.equal(libraries.status, 200);
    assert.deepEqual(libraries.body.map((lib: { name: string }) => lib.name), ['Movies']);
    assert.equal((await fromPhone(app.port, 'GET', '/api/home', { cookie: paired.cookie })).status, 200);
    assert.equal((await fromPhone(app.port, 'GET', '/api/no-such-endpoint', { cookie: paired.cookie })).status, 404);
  } finally {
    await app.close();
  }
});

test('a paired phone reconnecting to a headless server loads the library', async (t) => {
  const dir = await scratch(t);
  const dataDir = path.join(dir, 'data');
  const first = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true, lazy: true, controlToken: TRAY });
  let cookie: string | undefined;
  try {
    const code = (await (await fetch(`http://127.0.0.1:${first.port}/api/control/pair`, {
      method: 'POST', headers: { Authorization: `Bearer ${TRAY}` },
    })).json()).code;
    assert.equal(first.loaded, false, 'the pairing window needs no library');
    cookie = (await fromPhone(first.port, 'POST', '/api/pair/redeem', { body: { code } })).cookie;
  } finally {
    await first.close();
  }

  const app = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true, lazy: true });
  try {
    assert.equal(app.loaded, false);
    assert.equal((await fromPhone(app.port, 'GET', '/api/home', { cookie })).status, 200);
    assert.equal(app.loaded, true);
  } finally {
    await app.close();
  }
});

test('main.ts --headless starts headless and lets the desktop launcher find and stop it', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await scratch(t);
  const dataDir = path.join(dir, 'data');
  const { INVOCATION_ID: _inherited, ...parentEnv } = process.env;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url)), '--headless', '--no-update'], {
    env: {
      ...parentEnv, RUBICON_DATA_DIR: dataDir, RUBICON_HOST: '127.0.0.1', RUBICON_PORT: '0',
      RUBICON_FFMPEG: path.join(dir, 'missing-ffmpeg'), RUBICON_FFPROBE: path.join(dir, 'missing-ffprobe'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => { child.kill(); });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => (output += chunk));
  const deadline = Date.now() + 10_000;
  let address: string | undefined;
  while (!address && Date.now() < deadline) {
    address = await detachedServerAddress(dataDir).catch(() => undefined) || undefined;
    if (!address) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(address, 'the launcher socket reports the server address');
  assert.match(output, /Headless: the library loads/);
  assert.doesNotMatch(output, /Could not run ffmpeg/, 'ffmpeg is not checked until a client connects');
  const port = Number(new URL(address).port);
  assert.equal((await fromPhone(port, 'GET', '/api/home')).status, 401);

  const exited = once(child, 'exit');
  await stopDetachedServer(dataDir);
  await exited;
});

test('a server run by a service manager refuses a launcher stop and says where to restart it', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await scratch(t);
  const { listenForRestart } = await import('../src/restart.ts');
  let stopped = false;
  const close = await listenForRestart(dir, async () => { stopped = true; }, 'http://127.0.0.1:1', { managed: true });
  try {
    await assert.rejects(stopDetachedServer(dir), /systemctl --user restart rubicon/);
    assert.equal(stopped, false);
    assert.equal(await detachedServerAddress(dir), 'http://127.0.0.1:1');
  } finally {
    await close();
  }
});
