// The JSON on the wire, for the playback and pairing routes. The shapes are written out by hand rather than taken
// from src/contracts, so changing a route and its contract together still fails here.
import { cleanupStack } from './cleanup.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { registerRoutes, type Deps } from '../src/api.ts';
import { api, checkResponse, ContractError, errorResponse, readRequest } from '../src/contracts/index.ts';
import { Router, type Ctx } from '../src/http.ts';
import { startServer } from '../src/main.ts';
import { storageKey, storagePath } from '../src/storage.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

/** { a: 1, b: [null] } becomes { a: 'number', b: ['null'] }. Keeps the order of the fields. */
function shapeOf(v: unknown): unknown {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0])] : [];
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, shapeOf(x)]));
  return typeof v;
}

const OK = { ok: 'boolean' };
const CODE = { code: 'string', permanent: 'boolean', expiresIn: 'null', pairedAt: 'null', device: 'null' };
const SESSION = { url: 'string', statusUrl: 'string', stopUrl: 'string', start: 'number', duration: 'number', copyVideo: 'boolean', copyAudio: 'boolean', mimeType: 'string' };
const STATUS = {
  state: 'string', mode: 'string', transport: 'string', hwAccel: 'string', hwFallback: 'boolean', upscaleFallback: 'boolean',
  segmentsReady: 'number', prunedThrough: 'number', throttled: 'boolean', done: 'boolean', error: 'null', errorStatus: 'null',
};

test('every playback and pairing route answers in the shape clients rely on', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-contracts-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const make = (file: string, ...args: string[]) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24',
      '-f', 'lavfi', '-i', 'sine', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...args, file]);
    assert.equal(r.status, 0, r.stderr.toString());
  };
  make(path.join(tmp, 'Movies', 'Test Movie (2001)', 'Test Movie (2001).mp4'), '-c:a', 'aac');
  make(path.join(tmp, 'Shows', 'Test Show', 'Season 1', 'Test Show S01E01.mkv'), '-c:a', 'ac3');

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'tray' });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const seen = new Set<string>();

  /** Calls a route and returns its JSON. Opening the page by a LAN address gives pairing an address to offer. */
  async function call(key: string, params: Record<string, string | number> = {}, opts: { body?: unknown; cookie?: string; status?: number; headers?: Record<string, string> } = {}) {
    const [method, pattern] = key.split(' ');
    const [route, query = ''] = pattern.split('?');
    const p = route.replace(/:(\w+)/g, (_, k) => String(params[k]));
    const res = await new Promise<{ status: number; json: any; cookie?: string }>((resolve, reject) => {
      const req = http.request(base + p + (query && `?${query}`), {
        method,
        headers: {
          'X-Requested-With': 'test', 'Content-Type': 'application/json', Host: '192.168.50.5:1234',
          ...(route.startsWith('/api/control/') ? { Authorization: 'Bearer tray' } : {}),
          ...(opts.cookie ? { Cookie: opts.cookie } : {}), ...opts.headers,
        },
      }, (r) => {
        let data = '';
        r.setEncoding('utf8').on('data', (c) => (data += c)).on('end', () =>
          resolve({ status: r.statusCode!, json: JSON.parse(data), cookie: r.headers['set-cookie']?.[0].split(';')[0] }));
      });
      req.on('error', reject);
      req.end(opts.body === undefined ? undefined : JSON.stringify(opts.body));
    });
    assert.equal(res.status, opts.status ?? 200, `${key}: ${JSON.stringify(res.json)}`);
    if (res.status === 200) seen.add(`${method} ${route}`);
    else errorResponse.check(res.json, key);
    return res;
  }
  async function expect(shape: unknown, ...args: Parameters<typeof call>) {
    const res = await call(...args);
    // Compared as text, so that a field out of order fails too.
    assert.equal(JSON.stringify(shapeOf(res.json)), JSON.stringify(shape), args[0]);
    return res;
  }

  for (const [name, type] of [['Movies', 'movies'], ['Shows', 'shows']]) {
    await call('POST /api/libraries', {}, { body: { name, type, paths: [path.join(tmp, name)] } });
  }
  await app.scanner.idle();
  const movie = (await call('GET /api/libraries/:id', { id: 1 })).json.items[0].id;
  const series = (await call('GET /api/libraries/:id', { id: 2 })).json.series[0].id;
  const episode = (await call('GET /api/series/:id', { id: series })).json.episodes[0].id;

  await t.test('pairing', async () => {
    await expect({ local: 'boolean', device: 'null', canPair: 'boolean' }, 'GET /api/me');
    const { json: p } = await expect({ ...CODE, links: [{ label: 'string', url: 'string', svg: 'string' }] }, 'POST /api/pair', {}, { body: {} });
    await expect({ ...CODE, links: [{ label: 'string', url: 'string', rows: ['string'] }] }, 'POST /api/control/pair', {}, { body: {} });
    await expect({ status: 'string' }, 'GET /api/pair/:code', { code: p.code });
    await expect({ status: 'string' }, 'GET /api/control/pair/:code', { code: 'NOPE' });
    const redeemed = await expect({ device: { id: 'number', name: 'string' } }, 'POST /api/pair/redeem', {}, { body: { code: p.code } });
    await expect({ status: 'string', device: 'string', pairedAt: 'number' }, 'GET /api/pair/:code', { code: p.code });
    const badInvite = await call('POST /api/pair/redeem', {}, { body: { code: 'ZZZZ-ZZZZ' }, status: 400 });
    assert.equal(badInvite.json.code, 'INVITE_INVALID');
    await call('POST /api/pair/redeem', {}, { body: ['not an object'], status: 400 });

    const DEVICE = { id: 'number', name: 'string', pairedAt: 'number', lastSeen: 'number', current: 'boolean' };
    const { json: devices } = await expect([DEVICE], 'GET /api/devices');
    app.store.update({ trustLocal: false });
    try {
      await expect({ local: 'boolean', device: { id: 'number', name: 'string' } }, 'GET /api/me', {}, { cookie: redeemed.cookie });
      const unpaired = await call('GET /api/me', {}, { status: 401 });
      assert.equal(unpaired.json.code, 'UNPAIRED');
    } finally {
      app.store.update({ trustLocal: true });
    }
    await expect(OK, 'DELETE /api/devices/:id', { id: devices[0].id });
    await expect(OK, 'POST /api/devices/forget');
    await expect(OK, 'DELETE /api/control/pair/:code', { code: 'NOPE' });
    await expect(OK, 'DELETE /api/pair/:code', { code: p.code });
  });

  await t.test('playback', async () => {
    const PLAY_DIRECT = { sessionId: 'string', mode: 'string', work: 'string', reasons: [], transport: 'string' };
    const PLAY = { sessionId: 'string', mode: 'string', work: 'string', reasons: ['string'], transport: 'string' };
    const { json: direct } = await expect({ ...PLAY_DIRECT, ...SESSION }, 'POST /api/items/:id/play', { id: movie },
      { body: { vc: ['h264'], ac: ['aac'], containers: ['mp4'], burn: null, audio: null, somethingNewer: 1 } });
    assert.equal(direct.mode, 'direct');
    assert.equal(direct.work, 'direct');
    assert.deepEqual(direct.reasons, []);
    await expect(STATUS, 'GET /api/play/:sid/status', { sid: direct.sessionId });

    const { url, ...rest } = SESSION;
    const { json: hls } = await expect({ ...PLAY, url, playlistUrl: 'string', ...rest }, 'POST /api/items/:id/play', { id: episode },
      { body: { transport: 'hls-mse', format: 'hls', vc: ['h264'], ac: ['aac'], containers: ['mp4'] } });
    assert.equal(hls.mode, 'transcode');
    assert.equal(hls.work, 'audioConvert');
    assert.ok(hls.reasons.includes('container'));
    assert.ok(hls.reasons.includes('audioCodec'));
    await expect(STATUS, 'GET /api/play/:sid/status', { sid: hls.sessionId });
    const { json: progressive } = await expect({ ...PLAY, ...SESSION }, 'POST /api/items/:id/play', { id: episode }, { body: {} });
    assert.equal(progressive.transport, 'progressive');
    for (const s of [direct, hls, progressive]) await expect(OK, 'DELETE /api/play/:sid', { sid: s.sessionId });

    const PLAN_DIRECT = { mode: 'string', work: 'string', reasons: [], url: 'string', start: 'number', copyVideo: 'boolean', copyAudio: 'boolean' };
    const PLAN = { mode: 'string', work: 'string', reasons: ['string'], url: 'string', start: 'number', copyVideo: 'boolean', copyAudio: 'boolean' };
    await expect(PLAN_DIRECT, 'GET /api/items/:id/plan?containers=mp4', { id: movie });
    await expect(PLAN, 'GET /api/items/:id/plan', { id: episode });
    const { json: older } = await expect(PLAN, 'GET /api/items/:id/plan?format=hls', { id: episode });
    await expect(OK, 'DELETE /api/hls/:sid', { sid: older.url.split('/')[3] });

    await call('POST /api/items/:id/play', { id: 999 }, { body: {}, status: 404 });
    await call('POST /api/items/:id/play', { id: movie }, { body: { vc: 'h264' }, status: 400 });
  });

  await t.test('watch state', async () => {
    await expect({ watched: 'boolean', position: 'number' }, 'POST /api/items/:id/progress', { id: movie }, { body: { position: 1, duration: 2 } });
    await expect({ watched: 'boolean', position: 'number' }, 'POST /api/items/:id/progress', { id: movie }, { body: { position: null } });
    await expect({ watched: 'boolean' }, 'POST /api/items/:id/watched', { id: movie }, { body: { watched: true } });
    await expect({ watched: 'boolean', count: 'number' }, 'POST /api/series/:id/watched', { id: series }, { body: { watched: true } });
    const season = async (value: unknown) => (await call('POST /api/series/:id/watched', { id: series }, { body: { watched: true, season: value } })).json.count;
    assert.equal(await season(1), 1);
    assert.equal(await season(null), 0, 'null is the episodes without a season, not the whole show');
    await call('POST /api/series/:id/watched', { id: series }, { body: { watched: true, season: {} }, status: 400 });
  });

  await t.test('catalog, scans and settings', async () => {
    for (const [key, params, opts] of [
      ['GET /api/libraries', {}, {}],
      ['GET /api/libraries/:id', { id: 1 }, {}],
      ['GET /api/series/:id', { id: series }, {}],
      ['GET /api/items/:id', { id: movie }, {}],
      ['GET /api/home', {}, {}],
      ['GET /api/search?q=Test', {}, {}],
      ['GET /api/scan', {}, {}],
      ['POST /api/scan', {}, { body: {} }],
      ['POST /api/libraries/:id/scan', { id: 1 }, { body: {} }],
      ['GET /api/upscale', {}, {}],
      ['GET /api/settings', {}, {}],
      ['PUT /api/settings', {}, { body: {} }],
    ] as const) {
      await call(key, params, opts);
      if (key.startsWith('POST /api/') && key.includes('scan')) await app.scanner.idle();
    }
  });

  await t.test('software update routes report availability and validate changes', async () => {
    const statusShape = { available: 'boolean', automatic: 'boolean', commit: 'null', target: 'null', phase: 'string', checkedAt: 'null' };
    const { json } = await expect(statusShape, 'GET /api/updates');
    assert.equal(json.available, false);
    await call('PUT /api/updates', {}, { body: { automatic: false }, status: 409 });
    await call('POST /api/updates/check', {}, { status: 409 });

    let checked = false;
    const router = new Router();
    registerRoutes(router, { store: app.store, catalog: {}, auth: {}, updater: () => ({
      runningCommit: 'test-commit',
      status: () => ({ phase: checked ? 'checking' : 'ready', checkedAt: null, target: null }),
      preferenceChanged: () => {},
      checkNow: () => { checked = true; },
    }) } as unknown as Deps);
    const ctx = { body: async () => ({ automatic: false }) } as Ctx;
    try {
      const put = router.match('PUT', '/api/updates');
      assert.ok(put && put !== 'method');
      assert.deepEqual(await put.handler(ctx), {
        available: true, automatic: false, commit: 'test-commit', target: null, phase: 'ready', checkedAt: null,
      });
      seen.add('PUT /api/updates');
      const post = router.match('POST', '/api/updates/check');
      assert.ok(post && post !== 'method');
      const result = await post.handler(ctx) as { phase: string };
      assert.equal(result.phase, 'checking');
      seen.add('POST /api/updates/check');
    } finally {
      app.store.update({ autoUpdate: true });
    }
  });

  await t.test('caption setup returns its status and starts installation', async () => {
    await expect({ phase: 'string', enabled: 'boolean', message: 'null', whisperPath: 'string', captionModelPath: 'string' }, 'GET /api/captions/setup');
    const installing = { phase: 'installing', enabled: false, message: 'Checking for whisper.cpp…', whisperPath: '', captionModelPath: '' };
    const router = new Router();
    registerRoutes(router, {
      store: app.store, catalog: {}, auth: {}, media: { captionSetup: { start: () => installing, status: () => installing } },
    } as unknown as Deps);
    const post = router.match('POST', '/api/captions/setup');
    assert.ok(post && post !== 'method');
    assert.deepEqual(await post.handler({ local: true } as Ctx), installing);
    seen.add('POST /api/captions/setup');
    await expect({ models: [] }, 'GET /api/translate/models');
  });

  await t.test('a paired phone can mount and search server folders', async () => {
    const { json: p } = await call('POST /api/control/pair', {}, { body: {} });
    const { cookie } = await call('POST /api/pair/redeem', {}, { body: { code: p.code } });
    const folder = path.join(tmp, 'Movies');
    const param = encodeURIComponent(folder);
    const search = `GET /api/fs/search?path=${param}&q=tEsT+mOvIe`;
    const mountShape = { id: 'number', path: 'string' };
    app.store.update({ trustLocal: false });
    try {
      await call(search, {}, { status: 401 });
      await call('POST /api/fs/mounts', {}, { body: { path: folder }, status: 401 });
      await call('POST /api/fs/mounts', {}, { cookie, body: { path: path.join(folder, 'missing') }, status: 400 });
      const { json: mounted } = await expect(mountShape, 'POST /api/fs/mounts', {}, { cookie, body: { path: folder } });
      const { json: duplicate } = await call('POST /api/fs/mounts', {}, { cookie, body: { path: folder + path.sep } });
      assert.deepEqual(duplicate, mounted);
      const { json: mounts } = await expect([mountShape], 'GET /api/fs/mounts', {}, { cookie });
      assert.deepEqual(mounts, [mounted]);
      const { json: locations } = await call('GET /api/fs/locations', {}, { cookie });
      assert.deepEqual(locations.mounts, mounts);
      await expect({ path: 'string', parent: 'string', dirs: [{ name: 'string', path: 'string' }], files: [] },
        `GET /api/fs?path=${param}&files=1`, {}, { cookie });
      const { json: found } = await expect({ matches: [{ name: 'string', path: 'string', parent: 'string', relative: 'string', kind: 'string' }], limited: 'boolean', skipped: 'boolean' },
        search, {}, { cookie });
      assert.deepEqual(found.matches.map((item: { kind: string; relative: string }) => [item.kind, item.relative]), [
        ['folder', 'Test Movie (2001)'], ['file', path.join('Test Movie (2001)', 'Test Movie (2001).mp4')],
      ]);
      const { json: filtered } = await call(`${search}&kind=file`, {}, { cookie });
      assert.deepEqual(filtered.matches, [found.matches[1]]);
      await expect(OK, 'DELETE /api/fs/mounts/:id', { id: mounted.id }, { cookie });
      await expect([], 'GET /api/fs/mounts', {}, { cookie });
      assert.equal((await call('GET /api/libraries/1', {}, { cookie })).json.items.length, 1);
    } finally {
      app.store.update({ trustLocal: true });
    }
  });

  assert.deepEqual(Object.keys(api).filter((key) => !seen.has(key)), [], 'every route in the contract is tried above');
});

test('Windows storage paths accept drive roots and UNC shares', () => {
  const win = (value: string) => storagePath(value, 'win32');
  assert.equal(win('D:'), 'D:\\');
  assert.equal(win('d:/Media/../Films/'), 'd:\\Films');
  assert.equal(win(String.raw`\\NAS\Media`), '\\\\NAS\\Media\\');
  assert.equal(win('//NAS/Media/TV'), String.raw`\\NAS\Media\TV`);
  assert.equal(storageKey(win('D:/Media'), 'win32'), storageKey(win('d:/media/'), 'win32'));
  for (const input of ['D:relative', '\\Media', '\\\\NAS', '\\\\.\\C:\\', '\\\\?\\C:\\', '\\\\NAS\\IPC$']) {
    assert.throws(() => win(input), /Enter a drive path/);
  }
});

test('a route whose answer drifts from its contract fails instead of sending it', async () => {
  const router = new Router();
  const device = { id: 1, name: 'Test phone', pairedAt: 1, lastSeen: 2 };
  let devices: object[] = [device];
  registerRoutes(router, { auth: { devices: () => devices }, catalog: {} } as unknown as Deps);
  const route = router.match('GET', '/api/devices');
  assert.ok(route && route !== 'method');
  const answer = async () => route.handler({} as Ctx);

  assert.deepEqual(await answer(), [{ ...device, current: false }]);
  devices = [{ ...device, token: 'secret-value' }];
  await assert.rejects(answer, (err: Error) => err instanceof ContractError && /GET \/api\/devices.*\[0\]\.token should be left out/.test(err.message) && !err.message.includes('secret-value'));
  devices = [{ ...device, name: undefined }];
  await assert.rejects(answer, /\[0\]\.name should be text/);
  devices = [{ ...device, pairedAt: '1' }];
  await assert.rejects(answer, /\[0\]\.pairedAt should be a number/);
});

test('answers are sent exactly as the route made them', () => {
  const value = { watched: true, position: 0 };
  assert.equal(checkResponse('POST /api/items/:id/progress', value), value);
  assert.throws(() => checkResponse('POST /api/items/:id/progress', { watched: true, position: NaN }), /position should be a number/);
  assert.throws(() => checkResponse('GET /api/pair/:code', { status: 'paired' } as any), ContractError);
});

test('requests keep the leniency clients have always had', () => {
  const play = (body: unknown) => readRequest('POST /api/items/:id/play', body);
  assert.deepEqual(play({}), { noDirect: false, forceTranscode: false });
  assert.deepEqual(
    play({ transport: 'carrier-pigeon', format: 'avi', maxHeight: '720', start: 'soon', audio: '2', burn: null, noDirect: 1 }),
    { format: 'mp4', maxHeight: 720, audio: 2, noDirect: true, forceTranscode: false },
  );
  assert.throws(() => play({ audio: 'loud' }), /audio should be a number/);
  for (const body of [null, 'text', []]) assert.throws(() => play(body), ContractError);
  assert.deepEqual(readRequest('POST /api/pair', {}), { reset: false });
});
