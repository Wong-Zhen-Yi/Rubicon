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
import { asciiStl, glbTriangle } from './model-fixtures.ts';
import { jpegBytes, withExif } from './photo-fixtures.ts';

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
    await expect({ local: 'boolean', canManage: 'boolean', device: 'null', canPair: 'boolean' }, 'GET /api/me');
    const { json: p } = await expect({ ...CODE, links: [{ label: 'string', url: 'string', svg: 'string' }] }, 'POST /api/pair', {}, { body: {} });
    await expect({ ...CODE, links: [{ label: 'string', url: 'string', rows: ['string'] }] }, 'POST /api/control/pair', {}, { body: {} });
    await expect({ status: 'string' }, 'GET /api/pair/:code', { code: p.code });
    await expect({ status: 'string' }, 'GET /api/control/pair/:code', { code: 'NOPE' });
    const redeemed = await expect({ device: { id: 'number', name: 'string' } }, 'POST /api/pair/redeem', {}, { body: { code: p.code } });
    await expect({ status: 'string', device: 'string', pairedAt: 'number' }, 'GET /api/pair/:code', { code: p.code });
    const badInvite = await call('POST /api/pair/redeem', {}, { body: { code: 'ZZZZ-ZZZZ' }, status: 400 });
    assert.equal(badInvite.json.code, 'INVITE_INVALID');
    await call('POST /api/pair/redeem', {}, { body: ['not an object'], status: 400 });

    const DEVICE = { id: 'number', name: 'string', pairedAt: 'number', lastSeen: 'number', canManage: 'boolean', current: 'boolean' };
    const { json: devices } = await expect([DEVICE], 'GET /api/devices');
    app.store.update({ trustLocal: false });
    try {
      await expect({ local: 'boolean', canManage: 'boolean', device: { id: 'number', name: 'string' } }, 'GET /api/me', {}, { cookie: redeemed.cookie });
      const unpaired = await call('GET /api/me', {}, { status: 401 });
      assert.equal(unpaired.json.code, 'UNPAIRED');
    } finally {
      app.store.update({ trustLocal: true });
    }
    await expect(OK, 'PUT /api/devices/:id', { id: devices[0].id }, { body: { canManage: true } });
    await call('PUT /api/devices/:id', { id: devices[0].id }, { body: { canManage: 'yes' }, status: 400 });
    await call('PUT /api/devices/:id', { id: 999 }, { body: { canManage: true }, status: 404 });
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
    const ctx = { local: true, body: async () => ({ automatic: false }) } as Ctx;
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
    const { json: modelsRes } = await call('GET /api/translate/models?url=http%3A%2F%2F127.0.0.1%3A1%2Fv1');
    assert.ok(Array.isArray(modelsRes.models) && modelsRes.models.every((m: unknown) => typeof m === 'string'));
  });

  await t.test('hiding a library', async () => {
    await expect(OK, 'PUT /api/libraries/:id/hidden', { id: 1 }, { body: { hidden: true } });
    const listed = async () => (await call('GET /api/libraries')).json.find((l: any) => l.id === 1).hidden;
    assert.equal(await listed(), true);
    assert.equal((await call('GET /api/libraries/:id', { id: 1 })).json.library.hidden, true, 'its own page still opens');
    await call('PUT /api/libraries/:id/hidden', { id: 1 }, { body: { hidden: false } });
    assert.equal(await listed(), undefined);
    await call('PUT /api/libraries/:id/hidden', { id: 999 }, { body: { hidden: true }, status: 404 });
  });

  await t.test('photos libraries, albums and photos', async () => {
    const pictures = path.join(tmp, 'Pictures');
    fs.mkdirSync(path.join(pictures, 'Trip'), { recursive: true });
    const jpeg = jpegBytes(tmp, 64, 48);
    fs.writeFileSync(path.join(pictures, 'Trip', 'a.jpg'), withExif(jpeg, { date: '2020:01:01 10:00:00', make: 'Fake', model: 'Cam' }));
    fs.writeFileSync(path.join(pictures, 'Trip', 'b.jpg'), withExif(jpeg, { date: '2021:01:01 10:00:00' }));
    const lib = { id: 'number', name: 'string', type: 'string', lastScanAt: 'null', paths: ['string'], wholeComputer: 'boolean' };
    const { json: created } = await expect(lib, 'POST /api/libraries', {}, { body: { name: 'Pictures', type: 'photos', paths: [pictures] } });
    seen.delete('POST /api/libraries');
    await app.scanner.idle();
    const scanned = { ...lib, lastScanAt: 'number' };
    const album = { id: 'number', libraryId: 'number', name: 'string', crumbs: [], count: 'number', cover: 'string', firstShotAt: 'number', lastShotAt: 'number' };
    const { json: browse } = await expect({
      library: scanned, allPhotos: { count: 'number', cover: 'string', firstShotAt: 'number', lastShotAt: 'number' }, albums: [album],
    }, 'GET /api/libraries/:id', { id: created.id });
    const photo = {
      id: 'number', albumId: 'number', name: 'string', width: 'number', height: 'number', takenAt: 'number', shotAt: 'number',
      size: 'number', format: 'string', thumb: 'string', full: 'string',
    };
    const page = { total: 'number', offset: 'number', photos: [photo] };
    const { json: albumPage } = await expect({ album: { ...album, cover: 'null' }, ...page }, 'GET /api/albums/:id?limit=1', { id: browse.albums[0].id });
    await expect({ library: scanned, ...page }, 'GET /api/libraries/:id/photos?offset=0&limit=5', { id: created.id });
    await call('GET /api/libraries/:id/photos', { id: 1 }, { status: 404 });
    await call('GET /api/albums/:id?limit=501', { id: browse.albums[0].id }, { status: 400 });
    const detail = {
      ...photo, libraryId: 'number', albumName: 'string', camera: 'string', path: 'string',
      previous: 'null', next: 'number', previousMtime: 'null', nextMtime: 'number', index: 'number', total: 'number',
    };
    await expect(detail, 'GET /api/photos/:id', { id: albumPage.photos[0].id });
    await expect(
      { id: 'number', name: 'string', width: 'number', height: 'number', format: 'string', full: 'string', thumb: 'string' },
      'GET /api/studio/photo/library/:id',
      { id: albumPage.photos[0].id },
    );
    await call('GET /api/photos/:id', { id: 999 }, { status: 404 });
    const { json: home } = await call('GET /api/home');
    assert.equal(JSON.stringify(shapeOf(home.recent.find((r: any) => r.library.id === created.id))), JSON.stringify({ library: scanned, photos: [photo] }));

    // A paired phone sees the photo, but not where it lives on the server.
    const { json: p } = await call('POST /api/control/pair', {}, { body: {} });
    const { cookie } = await call('POST /api/pair/redeem', {}, { body: { code: p.code } });
    app.store.update({ trustLocal: false });
    try {
      const { path: _path, ...remote } = detail;
      // All Photos runs newest first, so the oldest photo comes last.
      await expect({ ...remote, previous: 'number', next: 'null', previousMtime: 'number', nextMtime: 'null' }, 'GET /api/photos/:id?in=all', { id: albumPage.photos[0].id }, { cookie });
    } finally {
      app.store.update({ trustLocal: true });
    }
  });

  await t.test('3D model libraries, albums and models', async () => {
    const root = path.join(tmp, 'Models');
    fs.mkdirSync(path.join(root, 'Ships'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Ships', 'boat.glb'), glbTriangle());
    fs.writeFileSync(path.join(root, 'Ships', 'raft.stl'), asciiStl());
    const lib = { id: 'number', name: 'string', type: 'string', lastScanAt: 'null', paths: ['string'], wholeComputer: 'boolean' };
    const { json: created } = await expect(lib, 'POST /api/libraries', {}, { body: { name: 'Models', type: 'models', paths: [root] } });
    seen.delete('POST /api/libraries');
    assert.equal(created.type, 'models');
    await app.scanner.idle();
    const scanned = { ...lib, lastScanAt: 'number' };
    const album = {
      id: 'number', libraryId: 'number', name: 'string', crumbs: [], count: 'number', cover: 'string',
      firstShotAt: 'number', lastShotAt: 'number', size: 'number', formats: ['string'],
      coverModelId: 'number', coverName: 'string', helperCount: 'number', maxSize: 'number', tags: [],
    };
    const { json: browse } = await expect({ library: scanned, allModels: { count: 'number', size: 'number', cover: 'string' }, albums: [album] }, 'GET /api/libraries/:id', { id: created.id });
    const model = { id: 'number', albumId: 'number', name: 'string', format: 'string', size: 'number', changedAt: 'number', thumb: 'string', view: 'string' };
    const page = { total: 'number', offset: 'number', models: [model] };
    const { json: albumPage } = await expect({ album, ...page }, 'GET /api/albums/:id', { id: browse.albums[0].id });
    const albumId = browse.albums[0].id;
    const raft = albumPage.models.find((m: any) => m.name === 'raft.stl')!;
    await expect(OK, 'PUT /api/albums/:id/cover', { id: albumId }, { body: { modelId: raft.id } });
    assert.equal((await call('GET /api/albums/:id', { id: albumId })).json.album.coverOverride, true);
    await expect(OK, 'PUT /api/albums/:id/cover', { id: albumId }, { body: { modelId: null } });
    await call('PUT /api/albums/:id/cover', { id: albumId }, { body: { modelId: 9999 }, status: 400 });
    await expect(OK, 'PUT /api/albums/:id/pin', { id: albumId }, { body: { pinned: true } });
    assert.equal((await call('GET /api/albums/:id', { id: albumId })).json.album.pinned, true);
    await expect(OK, 'PUT /api/albums/:id/pin', { id: albumId }, { body: { pinned: false } });
    const { json: tagged } = await expect({ tags: ['string'] }, 'PUT /api/albums/:id/tags', { id: albumId }, { body: { tags: ['  Hero ', 'hero', 'Vehicle'] } });
    assert.deepEqual(tagged.tags, ['hero', 'vehicle']);
    await expect({ tags: [] }, 'PUT /api/albums/:id/tags', { id: albumId }, { body: { tags: [] } });
    await expect(OK, 'PUT /api/albums/:id/hidden', { id: albumId }, { body: { hidden: true } });
    assert.equal((await call('GET /api/albums/:id', { id: albumId })).json.album.hidden, true);
    await expect(OK, 'PUT /api/albums/:id/hidden', { id: albumId }, { body: { hidden: false } });
    await call('PUT /api/albums/:id/pin', { id: 999 }, { body: { pinned: true }, status: 404 });
    await expect({ library: scanned, ...page }, 'GET /api/libraries/:id/models?offset=0&limit=5', { id: created.id });
    await expect({ library: scanned, ...page }, 'GET /api/libraries/:id/models?sort=size&order=asc', { id: created.id });
    await call('GET /api/libraries/:id/models', { id: 1 }, { status: 404 });
    await call('GET /api/libraries/:id/models?offset=-1', { id: created.id }, { status: 400 });
    const detail = {
      ...model, libraryId: 'number', albumName: 'string', path: 'string', previous: 'null', next: 'number', index: 'number', total: 'number',
      canView: 'boolean', hasThumb: 'boolean',
    };
    const { json: boat } = await expect(detail, 'GET /api/models/:id', { id: albumPage.models[0].id });
    assert.deepEqual([boat.name, boat.canView, boat.hasThumb], ['boat.glb', true, false]);
    await call('GET /api/models/:id', { id: 999 }, { status: 404 });
    const { json: home } = await call('GET /api/home');
    assert.equal(JSON.stringify(shapeOf(home.recent.find((r: any) => r.library.id === created.id))), JSON.stringify({ library: scanned, models: [model] }));
    const { json: libs } = await call('GET /api/libraries');
    assert.equal(libs.find((l: any) => l.id === created.id).count, 2);

    await call('POST /api/libraries', {}, { body: { name: 'X', type: 'music', paths: [root] }, status: 400 });

    const { json: p } = await call('POST /api/control/pair', {}, { body: {} });
    const { cookie } = await call('POST /api/pair/redeem', {}, { body: { code: p.code } });
    app.store.update({ trustLocal: false });
    try {
      const { path: _path, ...remote } = detail;
      // All Models runs newest first, then by name backwards: raft.stl, then boat.glb.
      await expect({ ...remote, previous: 'number', next: 'null' }, 'GET /api/models/:id?in=all', { id: boat.id }, { cookie });
    } finally {
      app.store.update({ trustLocal: true });
    }
  });

  await t.test('a paired phone that may manage the server can mount and search its folders', async () => {
    const { json: p } = await call('POST /api/control/pair', {}, { body: {} });
    const { cookie, json: paired } = await call('POST /api/pair/redeem', {}, { body: { code: p.code } });
    await call('PUT /api/devices/:id', { id: paired.device.id }, { body: { canManage: true } });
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

  await t.test('folders locked with a PIN', async () => {
    const folder = { id: 'number', name: 'string', path: 'string', addedAt: 'number' };
    const status = { unlocked: [], expiresIn: 'null', retryAfter: 'number', pausedForEveryone: 'boolean', canReset: 'boolean' };
    await expect(status, 'GET /api/lock');
    const { json: locked } = await expect(folder, 'POST /api/lock/folders', {}, { body: { item: movie, pin: '314159' } });
    await call('GET /api/items/:id', { id: movie }, { status: 404 });
    await call('POST /api/lock/unlock', {}, { body: { pin: '000000' }, status: 403 });
    const { cookie } = await expect({ opened: 'number' }, 'POST /api/lock/unlock', {}, { body: { pin: '314159' } });
    await expect({ ...status, unlocked: [folder], expiresIn: 'number' }, 'GET /api/lock', {}, { cookie });
    await call('GET /api/items/:id', { id: movie }, { cookie });
    await expect(OK, 'PUT /api/lock/folders/:id', { id: locked.id }, { cookie, body: { pin: '271828' } });
    await expect(OK, 'POST /api/lock/lock', {}, { cookie, body: { id: locked.id } });
    await call('DELETE /api/lock/folders/:id', { id: locked.id }, { cookie, status: 404 });
    const { cookie: again } = await call('POST /api/lock/unlock', {}, { cookie, body: { pin: '271828' } });
    await expect(OK, 'DELETE /api/lock/folders/:id', { id: locked.id }, { cookie: again });
    await call('GET /api/items/:id', { id: movie });
    await expect({ removed: 'boolean' }, 'POST /api/lock/reset', {}, { body: { path: path.join(tmp, 'Movies') } });
  });

  await t.test('studios and compute', async () => {
    await expect(
      { bobAvailable: 'boolean', blenderAvailable: 'boolean', presets: ['string'], materials: ['string'], shaders: ['string'], spec: 'string' },
      'GET /api/studio/3d/status',
    );
    await expect({ projects: [] }, 'GET /api/studio/3d/projects');
    const created = await call('POST /api/studio/3d/projects', {}, { body: { name: 'Contract Box', preset: 'empty' } });
    assert.equal(typeof created.json.scene.id, 'string');
    assert.equal(typeof created.json.pipe, 'string');
    await call('GET /api/studio/3d/projects/:id', { id: created.json.scene.id });
    await expect(OK, 'DELETE /api/studio/3d/projects/:id', { id: created.json.scene.id });
    await expect({ available: 'boolean', presets: ['string'], formats: ['string'] }, 'GET /api/studio/photo/status');
    await expect(
      { present: 'boolean', installed: 'boolean', built: 'boolean', running: 'boolean', port: 'null', url: 'null', mcpUrl: 'null', mcpToken: 'null', error: 'null' },
      'GET /api/studio/video/status',
    );
    const obsStatus = await call('GET /api/studio/obs/status');
    assert.equal(obsStatus.json.available, true);
    const obsCols = await call('GET /api/studio/obs/collections');
    assert.ok(Array.isArray(obsCols.json.collections) && obsCols.json.collections.length >= 1);
    const obsCreated = await call('POST /api/studio/obs/collections', {}, { body: { name: 'Contract OBS', template: 'minimal' } });
    assert.equal(typeof obsCreated.json.collection.id, 'string');
    await call('GET /api/studio/obs/collections/:id', { id: obsCreated.json.collection.id });
    await expect(OK, 'DELETE /api/studio/obs/collections/:id', { id: obsCreated.json.collection.id });
    const obsProfiles = await call('GET /api/studio/obs/profiles');
    assert.ok(Array.isArray(obsProfiles.json.profiles) && obsProfiles.json.profiles.length >= 1);
    const customProf = await call('POST /api/studio/obs/profiles', {}, { body: { name: 'Contract Profile' } });
    seen.delete('POST /api/studio/obs/profiles');
    await expect(OK, 'DELETE /api/studio/obs/profiles/:id', { id: customProf.json.profile.id });
    await expect({ recordings: [] }, 'GET /api/studio/obs/recordings');
    await call('DELETE /api/studio/obs/recordings/:id', { id: 'rec_missing' }, { status: 404 });
    seen.add('DELETE /api/studio/obs/recordings/:id');
    await expect({ assets: [] }, 'GET /api/studio/obs/assets');
    const computeStatus = await call('GET /api/compute/status');
    assert.equal(typeof computeStatus.json.trustTailnet, 'boolean');
    const updatedCompute = await call('PUT /api/compute/settings', {}, { body: { trustTailnet: false } });
    assert.equal(updatedCompute.json.trustTailnetSaved, false);
    await expect({ jobs: [] }, 'GET /api/compute/jobs');
    const jobsSnap = await call('GET /api/jobs');
    assert.equal(typeof jobsSnap.json.memory.availableMb, 'number');
    assert.equal(typeof jobsSnap.json.limits.maxLocalHeavy, 'number');
    assert.equal(typeof jobsSnap.json.underMemoryPressure, 'boolean');
    assert.ok(Array.isArray(jobsSnap.json.jobs));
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
  const device = { id: 1, name: 'Test phone', pairedAt: 1, lastSeen: 2, canManage: false };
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
