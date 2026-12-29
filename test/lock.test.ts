// Folders locked with a PIN, against made-up libraries only. The files on disk must never change: the lock lives in
// library.db and hides the folder from every device that hasn't entered its PIN.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { registerRoutes, type Deps } from '../src/api.ts';
import { Catalog } from '../src/catalog.ts';
import { ConfigStore } from '../src/config.ts';
import { now, openDb, type ModelRow } from '../src/db.ts';
import { FFmpeg } from '../src/ffmpeg.ts';
import { HttpError, Router } from '../src/http.ts';
import { folderKey, IDLE_MS, insideFolder, isAgentRequest, Locks, resetLocks } from '../src/lock.ts';
import { startServer } from '../src/main.ts';
import { Artwork } from '../src/media/artwork.ts';
import { Captions } from '../src/media/captions.ts';
import { ModelArt } from '../src/media/models.ts';
import { Scanner } from '../src/scanner.ts';
import { resolveRealPath, searchFolder } from '../src/storage.ts';
import { cleanupStack } from './cleanup.ts';
import { asciiStl, glbTriangle, gltfWithSidecars, png } from './model-fixtures.ts';
import { hasFfmpeg, makeImage } from './photo-fixtures.ts';

test('folders match whole names, without case on Windows and macOS', () => {
  const linux = (file: string, folder: string) => insideFolder(folderKey(file, 'linux'), folderKey(folder, 'linux'), 'linux');
  assert.equal(linux('/media/a/b/film.mkv', '/media/a/b'), true);
  assert.equal(linux('/media/a/b', '/media/a/b/'), true);
  assert.equal(linux('/media/a/bc/film.mkv', '/media/a/b'), false, '/a/b is not /a/bc');
  assert.equal(linux('/media/A/b/film.mkv', '/media/a/b'), false, 'Linux folders keep their case');
  const win = (file: string, folder: string) => insideFolder(folderKey(file, 'win32'), folderKey(folder, 'win32'), 'win32');
  assert.equal(win('D:\\Media\\Secret\\film.mkv', 'd:/media/secret'), true);
  assert.equal(win('D:\\Media\\Secrets\\film.mkv', 'D:\\Media\\Secret'), false);
  assert.equal(win('D:\\film.mkv', 'D:\\'), true);
  const mac = (file: string, folder: string) => insideFolder(folderKey(file, 'darwin'), folderKey(folder, 'darwin'), 'darwin');
  assert.equal(mac('/Users/x/Pictures/Trip/a.jpg', '/users/x/pictures/trip'), true);
});

/** A Locks on a scratch database with a clock the test moves. */
function lockBench() {
  let t = 1_700_000_000_000;
  const lines: string[] = [];
  const locks = new Locks(new DatabaseSync(':memory:'), { now: () => t, platform: 'linux', log: (l) => lines.push(l) });
  return { locks, lines, tick: (ms: number) => (t += ms) };
}

async function refused(p: Promise<unknown>, status: number) {
  await assert.rejects(p, (err) => err instanceof HttpError && err.status === status);
}

test('wrong PINs pause a device, then every device', async () => {
  const { locks, lines, tick } = lockBench();
  await locks.add('/media/Secret', '135790');
  await refused(locks.add('/media/Secret/', '135790'), 409);
  await refused(locks.add('/', '135790'), 400);
  await refused(locks.add('/media/Other', '12345'), 400);
  await refused(locks.add('/media/Other', 'abcdef'), 400);

  for (let i = 0; i < 4; i++) await refused(locks.unlock('000000', 'device:a', undefined), 403);
  assert.equal(locks.retryAfter('device:a'), 0, 'four wrong PINs cost nothing');
  await refused(locks.unlock('000000', 'device:a', undefined), 403);
  assert.equal(locks.retryAfter('device:a'), 30, 'the fifth pauses the device for 30 seconds');
  await refused(locks.unlock('135790', 'device:a', undefined), 429);
  assert.equal(locks.retryAfter('device:b'), 0, 'other devices can still try');
  tick(30_000);
  await refused(locks.unlock('000000', 'device:a', undefined), 403);
  assert.equal(locks.retryAfter('device:a'), 60, 'each further wrong PIN doubles the pause');
  tick(60_000);
  const { opened } = await locks.unlock('135790', 'device:a', undefined);
  assert.equal(opened, 1);
  await refused(locks.unlock('000000', 'device:a', undefined), 403);
  assert.equal(locks.retryAfter('device:a'), 0, 'the right PIN starts the count again');

  // 20 wrong PINs within an hour, from any devices, pause unlocking everywhere for an hour.
  for (let i = 0; i < 13; i++) await refused(locks.unlock('000000', `device:x${i}`, undefined), 403);
  assert.equal(locks.pausedForEveryone, true);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /135790|Secret/);
  await refused(locks.unlock('135790', 'device:new', undefined), 429);
  tick(60 * 60_000);
  assert.equal(locks.pausedForEveryone, false);
  assert.equal((await locks.unlock('135790', 'device:new', undefined)).opened, 1);
});

test('each PIN opens only its own folders, for one device, until it is idle', async () => {
  const { locks, tick } = lockBench();
  const a = await locks.add('/media/A', '111111');
  const b = await locks.add('/media/B', '222222');
  const c = await locks.add('/media/C', '111111');
  const res = { once() {}, writeHead() {} } as unknown as http.ServerResponse;
  const sees = (token: string | undefined, owner: string, file: string) => locks.run(res, token, owner, true, () => !locks.hidden(file));

  assert.equal(locks.hidden('/media/A/x.jpg'), false, 'outside a request, background work sees everything');
  assert.equal(sees(undefined, 'local', '/media/A/x.jpg'), false);
  assert.equal(sees(undefined, 'local', '/media/Open/x.jpg'), true);

  const phone = await locks.unlock('111111', 'device:phone', undefined);
  assert.equal(phone.opened, 2, 'one PIN can open several folders that share it');
  assert.deepEqual(locks.unlockedFolders(phone.token, 'device:phone').map((f) => f.id), [a.id, c.id]);
  assert.equal(sees(phone.token, 'device:phone', '/media/A/x.jpg'), true);
  assert.equal(sees(phone.token, 'device:phone', '/media/B/x.jpg'), false, 'a PIN opens only its own folder');
  assert.equal(sees(phone.token, 'local', '/media/A/x.jpg'), false, 'the token is no use to another device');
  assert.deepEqual(locks.unlockedFolders(phone.token, 'local'), []);

  const both = await locks.unlock('222222', 'device:phone', phone.token);
  assert.equal(both.token, phone.token, 'a second PIN adds to the same unlock');
  assert.equal(sees(phone.token, 'device:phone', '/media/B/x.jpg'), true);
  locks.lock(phone.token, 'device:phone', b.id);
  assert.equal(sees(phone.token, 'device:phone', '/media/B/x.jpg'), false, 'one folder can be locked again');

  // Unlocking lasts 15 minutes from the last use. Status checks don't count as use.
  tick(IDLE_MS - 1000);
  assert.equal(locks.run(res, phone.token, 'device:phone', false, () => !locks.hidden('/media/A/x.jpg')), true);
  const tagged = (token?: string) => locks.run(res, token, 'device:phone', false, () => locks.lockedVersion()) !== null;
  assert.equal(tagged(), true);
  assert.equal(tagged(phone.token), false, 'nothing seen while a folder is unlocked may be kept');
  assert.equal(locks.lockedVersion(), null, 'nor anything outside a request, which sees every folder');
  tick(2000);
  assert.equal(sees(phone.token, 'device:phone', '/media/A/x.jpg'), false, 'idle for 15 minutes');
  assert.equal(tagged(phone.token), true);

  const again = await locks.unlock('111111', 'device:phone', phone.token);
  tick(IDLE_MS - 1000);
  assert.equal(sees(again.token, 'device:phone', '/media/A/x.jpg'), true);
  tick(IDLE_MS - 1000);
  assert.equal(sees(again.token, 'device:phone', '/media/A/x.jpg'), true, 'use keeps it unlocked');
  locks.lock(again.token, 'device:phone');
  assert.equal(sees(again.token, 'device:phone', '/media/A/x.jpg'), false, 'Lock now');
});

function request(base: string, url: string, opts: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }>((resolve, reject) => {
    const req = http.request(base + url, {
      method: opts.method ?? 'GET',
      headers: {
        'X-Requested-With': 'test',
        'Content-Type': 'application/json',
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...opts.headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c)).on('end', () => {
        const text = Buffer.concat(chunks).toString('latin1');
        let json: any;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(opts.body === undefined ? undefined : JSON.stringify(opts.body));
  });
}

/** Every file under `dir` with its bytes' hash, mode, size and change time: what "untouched" means. */
function diskState(dir: string) {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, e.name);
      const st = fs.statSync(file);
      const hash = e.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'dir';
      out[path.relative(dir, file)] = `${hash} ${st.mode} ${st.size} ${st.mtimeMs}`;
      if (e.isDirectory()) walk(file);
    }
  };
  walk(dir);
  return out;
}

const SECRETS = ['Zebra', 'Walrus', 'Narwhal', 'Okapi', 'Quokka'];

test('an unlock ends with its lock, and never opens a later lock that gets the same number', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-reuse-')), 'library.db');
  const db = new DatabaseSync(file);
  const other = new DatabaseSync(file); // Another program, as `npm run reset-locks` is.
  t.after(() => {
    db.close();
    other.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
  const locks = new Locks(db, { platform: 'linux', log: () => {} });
  const sees = (token: string, film: string) => locks.visibleTo(token, 'device:a', film);

  const first = await locks.add('/media/First', '111111');
  const { token } = await locks.unlock('111111', 'device:a', undefined);
  assert.equal(sees(token, '/media/First/film.mkv'), true);

  // Removed and replaced before the server looked at the locks again.
  assert.equal(resetLocks(other, undefined, 'linux'), 1);
  const second = await locks.add('/media/Second', '222222');
  assert.equal(second.id, first.id, 'SQLite gives the number out again');
  assert.equal(sees(token, '/media/Second/film.mkv'), false);
  assert.deepEqual(locks.unlockedFolders(token, 'device:a'), []);

  // The same folder locked again, with a request in between that sees the locks gone.
  await locks.unlock('222222', 'device:a', token);
  resetLocks(other, '/media/Second', 'linux');
  assert.equal(sees(token, '/media/Second/film.mkv'), true, 'not locked any more');
  await locks.add('/media/Second', '333333');
  assert.equal(sees(token, '/media/Second/film.mkv'), false);

  // Replaced while the PIN of the old one was being checked.
  const checking = locks.unlock('333333', 'device:a', token);
  locks.removePath('/media/Second');
  other.prepare("INSERT INTO locked_folders (path, path_key, pin_hash, added_at) VALUES ('/media/Third', '/media/Third', 'x', 1)").run();
  assert.equal(sees(token, '/media/Third/film.mkv'), false);
  await refused(checking, 403);
  assert.equal(sees(token, '/media/Third/film.mkv'), false);
});

test('a removed lock leaves other unlocks alone, and so does a new PIN', async () => {
  const { locks } = lockBench();
  const [a, b] = [await locks.add('/media/A', '111111'), await locks.add('/media/B', '111111')];
  const { token } = await locks.unlock('111111', 'local', undefined);
  await locks.changePin(b.id, '222222');
  await locks.add('/media/C', '333333');
  assert.deepEqual(locks.unlockedFolders(token, 'local').map((f) => f.id), [a.id, b.id]);
  locks.remove(a.id);
  assert.deepEqual(locks.unlockedFolders(token, 'local').map((f) => f.id), [b.id]);
});

test('locked folders are hidden from every route until a device enters the PIN', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const media = path.join(tmp, 'media');
  const video = path.join(tmp, 'clip.mp4');
  const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10',
    '-f', 'lavfi', '-i', 'sine', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);
  assert.equal(made.status, 0, made.stderr.toString());
  const place = (rel: string) => {
    const file = path.join(media, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(video, file);
  };
  place('Movies/Open Movie (2001)/Open Movie (2001).mp4');
  place('Movies/Zebra Movie (2003)/Zebra Movie (2003).mp4');
  place('Movies/Quokka Movie (2004).mp4');
  place('Shows/Open Show/Season 1/Open Show S01E01.mp4');
  place('Shows/Walrus Show/Season 1/Walrus Show S01E01.mp4');
  makeImage(path.join(media, 'Photos', 'Trips', 'beach.jpg'), 32, 24, 'blue');
  makeImage(path.join(media, 'Photos', 'Narwhal Album', 'narwhal.jpg'), 32, 24, 'green');
  fs.mkdirSync(path.join(media, 'Models', 'Ships'), { recursive: true });
  fs.mkdirSync(path.join(media, 'Models', 'Okapi Parts'), { recursive: true });
  fs.writeFileSync(path.join(media, 'Models', 'Ships', 'boat.glb'), glbTriangle());
  fs.writeFileSync(path.join(media, 'Models', 'Okapi Parts', 'okapi.stl'), asciiStl());
  fs.chmodSync(path.join(media, 'Models', 'Okapi Parts', 'okapi.stl'), 0o640);

  const dataDir = path.join(tmp, 'data');
  const logs: string[] = [];
  const start = () => startServer({ dataDir, port: 0, host: '127.0.0.1', log: (l) => logs.push(l), controlToken: 'tray' });
  let app = await start();
  cleanup.defer(() => app.close());
  let base = `http://127.0.0.1:${app.port}`;

  /** As this computer (trusted), or as a paired phone with its cookies. */
  let phoneCookie = '';
  let phoneUnlock = '';
  let desktopUnlock = '';
  async function as(who: 'desktop' | 'phone', url: string, opts: { method?: string; body?: unknown } = {}) {
    if (who === 'phone') app.store.update({ trustLocal: false });
    try {
      const cookie = who === 'phone' ? [phoneCookie, phoneUnlock].filter(Boolean).join('; ') : desktopUnlock;
      return await request(base, url, { ...opts, cookie });
    } finally {
      if (who === 'phone') app.store.update({ trustLocal: true });
    }
  }
  const desktop = (url: string, opts?: { method?: string; body?: unknown }) => as('desktop', url, opts);
  const phone = (url: string, opts?: { method?: string; body?: unknown }) => as('phone', url, opts);
  const unlockCookie = (res: { headers: http.IncomingHttpHeaders }) => res.headers['set-cookie']![0].split(';')[0];

  const libs: Record<string, number> = {};
  for (const [name, type] of [['Movies', 'movies'], ['Shows', 'shows'], ['Photos', 'photos'], ['Models', 'models']]) {
    const res = await desktop('/api/libraries', { method: 'POST', body: { name, type, paths: [path.join(media, name)] } });
    assert.equal(res.status, 200, res.text);
    libs[name] = res.json.id;
  }
  await app.scanner.idle();
  {
    const code = JSON.parse((await new Promise<string>((resolve, reject) => {
      const req = http.request(base + '/api/control/pair', { method: 'POST', headers: { Authorization: 'Bearer tray', 'Content-Type': 'application/json' } },
        (r) => { let d = ''; r.on('data', (c) => (d += c)).on('end', () => resolve(d)); });
      req.on('error', reject);
      req.end('{}');
    }))).code;
    app.store.update({ trustLocal: false });
    const redeemed = await request(base, '/api/pair/redeem', { method: 'POST', body: { code } });
    app.store.update({ trustLocal: true });
    assert.equal(redeemed.status, 200);
    phoneCookie = unlockCookie(redeemed);
    // Allowed to manage, so that it can ask for every route below.
    assert.equal((await desktop(`/api/devices/${redeemed.json.device.id}`, { method: 'PUT', body: { canManage: true } })).status, 200);
  }

  // What's in the library before anything is locked.
  const movies = (await desktop(`/api/libraries/${libs.Movies}`)).json.items;
  const zebra = movies.find((m: any) => m.title.startsWith('Zebra')).id;
  const quokka = movies.find((m: any) => m.title.startsWith('Quokka')).id;
  const shows = (await desktop(`/api/libraries/${libs.Shows}`)).json.series;
  const walrus = shows.find((s: any) => s.title.startsWith('Walrus')).id;
  const walrusEpisode = (await desktop(`/api/series/${walrus}`)).json.episodes[0].id;
  const photoAlbums = (await desktop(`/api/libraries/${libs.Photos}`)).json.albums;
  const narwhalAlbum = photoAlbums.find((a: any) => a.name.startsWith('Narwhal')).id;
  const narwhal = (await desktop(`/api/albums/${narwhalAlbum}`)).json.photos[0].id;
  const modelAlbums = (await desktop(`/api/libraries/${libs.Models}`)).json.albums;
  const okapiAlbum = modelAlbums.find((a: any) => a.name.startsWith('Okapi')).id;
  const okapi = (await desktop(`/api/albums/${okapiAlbum}`)).json.models[0].id;
  // Progress on a locked movie, so Continue watching would show it.
  assert.equal((await desktop(`/api/items/${zebra}/progress`, { method: 'POST', body: { position: 0.5, duration: 1 } })).status, 200);
  assert.equal((await desktop(`/api/items/${walrusEpisode}/progress`, { method: 'POST', body: { position: 0.4, duration: 1 } })).status, 200);
  const before = diskState(media);

  // Lock them, from their pages: a folder, a show, two albums and a movie that sits loose in its library's folder.
  const PIN = '480719';
  const OTHER = '602583';
  const lock = async (body: object) => {
    const res = await desktop('/api/lock/folders', { method: 'POST', body });
    assert.equal(res.status, 200, res.text);
    return res.json;
  };
  assert.equal((await lock({ item: zebra, pin: PIN })).path, path.join(media, 'Movies', 'Zebra Movie (2003)'));
  assert.equal((await lock({ series: walrus, pin: PIN })).path, path.join(media, 'Shows', 'Walrus Show'));
  await lock({ album: narwhalAlbum, pin: PIN });
  await lock({ album: okapiAlbum, pin: PIN });
  assert.equal((await lock({ item: quokka, pin: OTHER })).path, path.join(media, 'Movies', 'Quokka Movie (2004).mp4'),
    'a movie loose in the library folder locks by itself, not the whole library');
  assert.equal((await desktop('/api/lock/folders', { method: 'POST', body: { item: zebra, pin: PIN } })).status, 404, 'already hidden');
  assert.equal((await phone('/api/lock/folders', { method: 'POST', body: { path: path.join(media, 'Movies', 'Zebra Movie (2003)'), pin: PIN } })).status, 404,
    'a paired phone cannot probe or re-lock an already hidden folder');
  assert.equal((await desktop('/api/lock/folders', { method: 'POST', body: { album: photoAlbums.find((a: any) => a.name === 'Trips').id, pin: '1' } })).status, 400);

  const lockedItems = [zebra, quokka, walrusEpisode];
  /** Every GET route, with the locked ids where it takes one. A new route fails here until it's added. */
  const sweep = [
    '/api/libraries', '/api/home', '/api/search?q=o', '/api/search?q=zebra', '/api/scan', '/api/surprise', '/api/activity', '/api/prefs',
    `/api/saved?keys=i${zebra},i${quokka},s${walrus},i${walrusEpisode}`,
    ...Object.values(libs).map((id) => `/api/libraries/${id}`),
    `/api/libraries/${libs.Photos}/photos`, `/api/libraries/${libs.Models}/models`,
    `/api/fs?path=${encodeURIComponent(path.join(media, 'Movies'))}&files=1`,
    `/api/fs/search?path=${encodeURIComponent(media)}&q=a`,
    '/api/fs/locations', '/api/fs/mounts', '/api/lock',
    '/api/studio/3d/status', '/api/studio/3d/projects', '/api/studio/photo/status', '/api/studio/video/status', '/api/studio/video/projects',
    '/api/studio/obs/status', '/api/studio/obs/collections', '/api/studio/obs/profiles', '/api/studio/obs/recordings', '/api/studio/obs/assets',
    '/api/tailscale/status', '/api/tailscale/drives', '/api/tailscale/share',
    `/api/tailscale/share/fs?path=${encodeURIComponent(path.join(media, 'Movies'))}&files=1`,
  ];
  /** Routes that take the id of something locked, with the name of what it is. */
  const itemRoutes = (id: number) => [
    `/api/items/${id}`, `/api/items/${id}/image`, `/api/items/${id}/direct`, `/api/items/${id}/plan`, `/api/items/${id}/chapters`,
    `/api/items/${id}/frames/1`, `/api/items/${id}/subtitles/s0.vtt`, `/api/items/${id}/transcode`,
  ];
  const idRoutes: [string, string][] = [
    ...itemRoutes(zebra).map((u): [string, string] => ['Zebra', u]),
    ...itemRoutes(quokka).map((u): [string, string] => ['Quokka', u]),
    ...[...itemRoutes(walrusEpisode), `/api/series/${walrus}`, `/api/series/${walrus}/image`].map((u): [string, string] => ['Walrus', u]),
    ...[`/api/albums/${narwhalAlbum}`, `/api/photos/${narwhal}`, `/api/photos/${narwhal}/thumb`, `/api/photos/${narwhal}/full`, `/api/studio/photo/library/${narwhal}`]
      .map((u): [string, string] => ['Narwhal', u]),
    ...[`/api/albums/${okapiAlbum}`, `/api/models/${okapi}`, `/api/models/${okapi}/thumb`, `/api/models/${okapi}/files/okapi.stl`,
      `/api/models/${okapi}/view.glb`, `/api/models/${okapi}/view.glb?light=1`, `/api/models/${okapi}/download`].map((u): [string, string] => ['Okapi', u]),
  ];
  for (const who of [desktop, phone]) {
    assert.equal((await who(`/api/albums/${okapiAlbum}/cover`, { method: 'PUT', body: { modelId: okapi } })).status, 404);
    assert.equal((await who(`/api/albums/${okapiAlbum}/pin`, { method: 'PUT', body: { pinned: true } })).status, 404);
    assert.equal((await who(`/api/albums/${okapiAlbum}/tags`, { method: 'PUT', body: { tags: ['secret'] } })).status, 404);
    assert.equal((await who(`/api/albums/${okapiAlbum}/hidden`, { method: 'PUT', body: { hidden: true } })).status, 404);
    assert.equal((await who(`/api/models/${okapi}/thumb-failed`, { method: 'POST' })).status, 404);
  }
  const normalizeSwept = (u: string) => u
    .split('?')[0]
    .replace(/\/subtitles\/[^/]+$/, '/subtitles/:key')
    .replace(/\/frames\/\d+$/, '/frames/:slot')
    .replace(/\/files\/.+$/, '/files/*')
    .replace(/\/\d+(?=\/|$)/g, '/:id');
  const covered = new Set([...sweep, ...idRoutes.map(([, u]) => u)].map(normalizeSwept));
  const probeRouter = new Router();
  registerRoutes(probeRouter, {
    catalog: {}, auth: {}, pairing: {}, host: '127.0.0.1', store: {}, ff: {}, scanner: {}, media: {}, locks: {}, onConfigChange: () => {},
  } as unknown as Deps);
  const registeredGets = probeRouter.list().filter((r) => r.method === 'GET').map((r) => r.pattern);
  const notSwept = registeredGets.filter(
    (r) => !covered.has(r)
      && !/^\/api\/(me|pair|devices|control|play|hls|events|upscale|settings|captions|translate|updates)\b/.test(r)
      && !/^\/api\/studio\/(3d\/(projects\/:id|events)|photo\/file\/:name|video\/(projects\/:id|events)|obs\/(collections\/:id(\/export-obs)?|recordings\/:id\/(file|thumb)|assets\/:name|live\/\*|encoders|events))/.test(r)
      && !/^\/api\/tailscale\/peers\/:peerId\/fs$/.test(r),
  );
  assert.deepEqual(notSwept, [], 'every registered GET route that can show library contents is swept');

  async function hidden(who: 'desktop' | 'phone', secrets = SECRETS) {
    for (const url of sweep) {
      const res = await as(who, url);
      assert.equal(res.status, 200, `${who} ${url}: ${res.text}`);
      for (const s of secrets) assert.ok(!res.text.toLowerCase().includes(s.toLowerCase()), `${who} ${url} shows ${s}`);
    }
    const home = (await as(who, '/api/home')).json;
    const stillLocked = lockedItems.filter((id) => secrets.includes(id === zebra ? 'Zebra' : id === quokka ? 'Quokka' : 'Walrus'));
    assert.deepEqual(home.continueWatching.map((i: any) => i.id).filter((id: number) => stillLocked.includes(id)), []);
    for (const [name, url] of idRoutes) {
      if (!secrets.includes(name)) continue;
      const res = await as(who, url);
      assert.equal(res.status, 404, `${who} ${url} answers ${res.status}`);
      for (const s of SECRETS) assert.ok(!res.text.includes(s), `${who} ${url} names ${s}`);
    }
    assert.equal((await as(who, `/api/fs?path=${encodeURIComponent(path.join(media, 'Movies', 'Zebra Movie (2003)'))}`)).status,
      secrets.includes('Zebra') ? 400 : 200);
  }

  await t.test('hidden from this computer and from a paired phone', async () => {
    await hidden('desktop');
    await hidden('phone');
    const libraries = (await desktop('/api/libraries')).json;
    assert.equal(libraries.find((l: any) => l.id === libs.Movies).count, 1, 'counts leave locked items out');
    assert.equal(libraries.find((l: any) => l.id === libs.Shows).count, 1);
    // Marking a locked show watched doesn't reach it either.
    assert.equal((await desktop(`/api/series/${walrus}/watched`, { method: 'POST', body: { watched: true } })).json.count, 0);
    assert.equal((await phone(`/api/items/${zebra}/watched`, { method: 'POST', body: { watched: true } })).status, 404);
  });

  await t.test('a PIN opens its folders on the phone only, and not the desktop app', async () => {
    assert.equal((await phone('/api/lock/unlock', { method: 'POST', body: { pin: '000000' } })).status, 403);
    const res = await phone('/api/lock/unlock', { method: 'POST', body: { pin: PIN } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.opened, 4);
    const cookie = res.headers['set-cookie']![0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.doesNotMatch(cookie, /Max-Age|Expires/, 'the browser forgets it when it closes');
    phoneUnlock = unlockCookie(res);

    await hidden('phone', ['Quokka']);
    const zebraPage = await phone(`/api/items/${zebra}`);
    assert.equal(zebraPage.status, 200);
    assert.equal(zebraPage.headers['cache-control'], 'no-store', 'locked folders are not left in the browser cache');
    assert.equal((await phone(`/api/photos/${narwhal}/thumb?v=1`)).headers['cache-control'], 'no-store');
    assert.equal((await phone(`/api/models/${okapi}/files/okapi.stl`)).headers['cache-control'], 'no-store');
    assert.notEqual((await phone(`/api/libraries/${libs.Photos}`)).json.albums.length, 1);
    const status = (await phone('/api/lock')).json;
    assert.deepEqual(status.unlocked.map((f: any) => f.name).sort(), ['Narwhal Album', 'Okapi Parts', 'Walrus Show', 'Zebra Movie (2003)']);
    assert.ok(status.unlocked.every((f: any) => f.path === undefined), 'paths stay on this computer');
    assert.equal(status.canReset, false);
    assert.equal(status.lockedCount, 1, 'manager device sees count of remaining locked folders (1 of 5 still locked)');

    await hidden('desktop');
    const desktopLockStatus = (await desktop('/api/lock')).json;
    assert.deepEqual(desktopLockStatus.unlocked, [], 'the desktop app is still locked');
    assert.equal(desktopLockStatus.lockedCount, 5, 'local computer sees total count of hidden locked folders without names');
    // The phone's unlock cookie is no use from another device.
    desktopUnlock = phoneUnlock;
    await hidden('desktop');
    desktopUnlock = '';
  });

  await t.test('locked again by "Lock now", one folder at a time or all at once', async () => {
    const { unlocked } = (await phone('/api/lock')).json;
    const narwhalLock = unlocked.find((f: any) => f.name === 'Narwhal Album').id;
    assert.equal((await phone('/api/lock/lock', { method: 'POST', body: { id: narwhalLock } })).status, 200);
    assert.equal((await phone(`/api/photos/${narwhal}`)).status, 404);
    assert.equal((await phone(`/api/items/${zebra}`)).status, 200);
    // Changing a PIN or removing a lock needs the folder unlocked on this device.
    assert.equal((await phone(`/api/lock/folders/${narwhalLock}`, { method: 'PUT', body: { pin: '111111' } })).status, 404);
    assert.equal((await desktop(`/api/lock/folders/${narwhalLock}`, { method: 'DELETE' })).status, 404);
    const all = await phone('/api/lock/lock', { method: 'POST', body: {} });
    assert.match(all.headers['set-cookie']![0], /Max-Age=0/);
    await hidden('phone');
  });

  await t.test('the files on disk are untouched, and the PIN is kept nowhere', async () => {
    assert.deepEqual(diskState(media), before);
    const db = fs.readFileSync(path.join(dataDir, 'library.db'));
    for (const pin of [PIN, OTHER]) {
      assert.ok(!db.includes(pin), 'the database holds no PIN');
      assert.ok(!logs.some((l) => l.includes(pin)), 'the log holds no PIN');
    }
  });

  await t.test('a restart locks every folder again', async () => {
    const res = await phone('/api/lock/unlock', { method: 'POST', body: { pin: PIN } });
    phoneUnlock = unlockCookie(res);
    assert.equal((await phone(`/api/items/${zebra}`)).status, 200);
    await app.close();
    app = await start();
    base = `http://127.0.0.1:${app.port}`;
    await hidden('phone');
  });

  await t.test('a lock can be removed with its PIN, or from this computer when the PIN is forgotten', async () => {
    const res = await phone('/api/lock/unlock', { method: 'POST', body: { pin: PIN } });
    phoneUnlock = unlockCookie(res);
    const zebraLock = (await phone('/api/lock')).json.unlocked.find((f: any) => f.name.startsWith('Zebra')).id;
    assert.equal((await phone(`/api/lock/folders/${zebraLock}`, { method: 'PUT', body: { pin: '24680' } })).status, 400);
    assert.equal((await phone(`/api/lock/folders/${zebraLock}`, { method: 'PUT', body: { pin: '246801' } })).status, 200);
    assert.equal((await phone(`/api/lock/folders/${zebraLock}`, { method: 'DELETE' })).status, 200);
    assert.equal((await desktop(`/api/items/${zebra}`)).status, 200, 'shown on every device once the lock is removed');

    const quokkaFile = path.join(media, 'Movies', 'Quokka Movie (2004).mp4');
    assert.equal((await phone('/api/lock/reset', { method: 'POST', body: { path: quokkaFile } })).status, 403);
    assert.deepEqual((await desktop('/api/lock/reset', { method: 'POST', body: { path: path.join(media, 'Movies') } })).json, { removed: false });
    assert.deepEqual((await desktop('/api/lock/reset', { method: 'POST', body: { path: quokkaFile } })).json, { removed: true });
    assert.equal((await desktop(`/api/items/${quokka}`)).status, 200);
    assert.deepEqual(diskState(media), before);
  });

  await t.test('editing a library keeps the locked folders its editor cannot see', async () => {
    const extra = path.join(tmp, 'More Models');
    fs.mkdirSync(path.join(extra, 'Parts'), { recursive: true });
    fs.writeFileSync(path.join(extra, 'Parts', 'gear.stl'), asciiStl());
    const paths = [path.join(media, 'Models'), extra];
    assert.equal((await desktop(`/api/libraries/${libs.Models}`, { method: 'PUT', body: { name: 'Models', paths } })).status, 200);
    await app.scanner.idle();
    const locked = await desktop('/api/lock/folders', { method: 'POST', body: { path: extra, pin: OTHER } });
    assert.equal(locked.status, 200, locked.text);
    const seen = (await phone(`/api/libraries/${libs.Models}`)).json.library.paths;
    assert.deepEqual(seen, [path.join(media, 'Models')]);
    assert.equal((await phone(`/api/libraries/${libs.Models}`, { method: 'PUT', body: { name: 'Renamed', paths: seen } })).status, 200);
    await app.scanner.idle();
    const res = await phone('/api/lock/unlock', { method: 'POST', body: { pin: OTHER } });
    phoneUnlock = unlockCookie(res);
    const after = (await phone(`/api/libraries/${libs.Models}`)).json;
    assert.deepEqual(after.library.paths, paths, 'the locked folder is still in the library');
    assert.ok(after.albums.some((a: any) => a.name === 'Parts'));
  });

  await t.test('a paired phone can set up a folder PIN by choosing a folder path', async () => {
    const tripsPath = path.join(media, 'Photos', 'Trips');
    const created = await phone('/api/lock/folders', { method: 'POST', body: { path: tripsPath, pin: '918273' } });
    assert.equal(created.status, 200, created.text);
    assert.equal(created.json.name, 'Trips');
    assert.equal(created.json.path, undefined, 'paths still stay on the server computer');
    assert.equal((await desktop(`/api/libraries/${libs.Photos}`)).json.albums.some((a: any) => a.name === 'Trips'), false);
    assert.equal((await phone(`/api/libraries/${libs.Photos}`)).json.albums.some((a: any) => a.name === 'Trips'), false);
    const unlocked = await phone('/api/lock/unlock', { method: 'POST', body: { pin: '918273' } });
    assert.equal(unlocked.status, 200);
    phoneUnlock = unlockCookie(unlocked);
    assert.equal((await phone('/api/libraries/' + libs.Photos)).json.albums.some((a: any) => a.name === 'Trips'), true);
    assert.equal((await phone('/api/lock/reset', { method: 'POST', body: { path: tripsPath } })).status, 403, 'resetting a forgotten PIN stays local-only');
  });

  await t.test('locking an entire library (multi-folder or whole-computer) hides it until unlocked and supports one-tap re-lock', async () => {
    const dirA = path.join(tmp, 'LibA');
    const dirB = path.join(tmp, 'LibB');
    fs.mkdirSync(path.join(dirA, 'Alpha'), { recursive: true });
    fs.mkdirSync(path.join(dirB, 'Beta'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'Alpha', 'a.glb'), glbTriangle());
    fs.writeFileSync(path.join(dirB, 'Beta', 'b.glb'), glbTriangle());

    const multi = (await desktop('/api/libraries', { method: 'POST', body: { name: 'Multi Models', type: 'models', paths: [dirA, dirB] } })).json;
    await app.scanner.idle();
    // Pause scanning before creating a whole-computer library so the test never walks the host disk.
    app.scanner.setPaused(true);
    const whole = (await desktop('/api/libraries', { method: 'POST', body: { name: 'Whole Models', type: 'models', paths: [], wholeComputer: true } })).json;

    assert.equal((await phone('/api/lock/folders', { method: 'POST', body: { library: multi.id, pin: '314159' } })).status, 200);
    assert.equal((await phone('/api/lock/folders', { method: 'POST', body: { library: whole.id, pin: '271828' } })).status, 200);

    const hiddenList = (await phone('/api/libraries')).json;
    assert.equal(hiddenList.some((l: any) => l.id === multi.id), false, 'multi-folder library is hidden');
    assert.equal(hiddenList.some((l: any) => l.id === whole.id), false, 'whole-computer library is hidden');
    assert.equal((await desktop(`/api/libraries/${whole.id}`)).status, 404);

    // Unlock both libraries on the phone and verify `locked: true` + one-tap re-lock by library id.
    let res = await phone('/api/lock/unlock', { method: 'POST', body: { pin: '314159' } });
    assert.equal(res.status, 200);
    phoneUnlock = unlockCookie(res);
    res = await phone('/api/lock/unlock', { method: 'POST', body: { pin: '271828' } });
    assert.equal(res.status, 200);
    phoneUnlock = unlockCookie(res);

    const unlockedList = (await phone('/api/libraries')).json;
    assert.equal(unlockedList.find((l: any) => l.id === multi.id)?.locked, true);
    assert.equal(unlockedList.find((l: any) => l.id === whole.id)?.locked, true);
    assert.equal((await phone('/api/lock')).json.unlocked.some((f: any) => f.name === 'Whole Models' && f.path === undefined), true);

    assert.equal((await phone('/api/lock/lock', { method: 'POST', body: { library: whole.id } })).status, 200);
    assert.equal((await phone('/api/lock/lock', { method: 'POST', body: { library: multi.id } })).status, 200);
    const relockedList = (await phone('/api/libraries')).json;
    assert.equal(relockedList.some((l: any) => l.id === multi.id), false);
    assert.equal(relockedList.some((l: any) => l.id === whole.id), false);
  });
});

test('a locked photo is never an album\'s cover or in its count, and a fully locked album is not listed', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const catalog = new Catalog(db);
  const { locks } = lockBench();
  catalog.rowFilter = locks.filter;
  const lib = catalog.createLibrary('Photos', 'photos', ['/media']).id;
  const add = (folder: string, files: [file: string, takenAt: number][]) => {
    const albumId = catalog.ensureAlbum(lib, '/media', folder);
    for (const [file, takenAt] of files) {
      catalog.upsertPhoto({
        libraryId: lib, albumId, path: `${folder}/${file}`, size: 1, mtime: takenAt * 1000, format: 'jpg',
        width: 4, height: 3, orientation: 1, takenAt, camera: null, preview: null,
      });
    }
  };
  add('/media/Trip', [['Secret/oldest.jpg', 50], ['a.jpg', 100], ['b.jpg', 200], ['Secret/newest.jpg', 300]]);
  add('/media/Hidden', [['c.jpg', 400]]);
  await locks.add('/media/Trip/Secret', '135790');
  await locks.add('/media/Hidden', '135790');

  const id = (file: string) => (db.prepare('SELECT id FROM photos WHERE path = ?').get(file) as { id: number }).id;
  const res = { once() {}, writeHead() {} } as unknown as http.ServerResponse;
  const albums = (token?: string) => locks.run(res, token, 'local', true, () => (catalog.browseLibrary(1, lib) as any).albums
    .map((a: any) => [a.name, a.count, a.cover, a.firstShotAt, a.lastShotAt]));
  const thumb = (file: string, takenAt: number) => `/api/photos/${id(file)}/thumb?v=${takenAt * 1000}`;

  assert.deepEqual(albums(), [['Trip', 2, thumb('/media/Trip/b.jpg', 200), 100, 200]]);
  const { token } = await locks.unlock('135790', 'local', undefined);
  assert.deepEqual(albums(token), [
    ['Hidden', 1, thumb('/media/Hidden/c.jpg', 400), 400, 400],
    ['Trip', 4, thumb('/media/Trip/Secret/newest.jpg', 300), 50, 300],
  ]);
});

test('anyone who can run the repo’s code can reset the locks, while the server runs', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-reset-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const models = path.join(tmp, 'Models');
  for (const folder of ['Ships', 'Okapi Parts', 'Quokka Parts']) fs.mkdirSync(path.join(models, folder), { recursive: true });
  fs.writeFileSync(path.join(models, 'Ships', 'boat.glb'), glbTriangle());
  fs.writeFileSync(path.join(models, 'Okapi Parts', 'okapi.stl'), asciiStl());
  fs.writeFileSync(path.join(models, 'Quokka Parts', 'quokka.stl'), asciiStl());
  const dataDir = path.join(tmp, 'data');
  const app = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const lib = (await request(base, '/api/libraries', { method: 'POST', body: { name: 'Models', type: 'models', paths: [models] } })).json;
  await app.scanner.idle();
  const albums = (await request(base, `/api/libraries/${lib.id}`)).json.albums;
  const album = (name: string) => albums.find((a: any) => a.name === name).id;
  for (const name of ['Okapi Parts', 'Quokka Parts']) {
    assert.equal((await request(base, '/api/lock/folders', { method: 'POST', body: { album: album(name), pin: '731906' } })).status, 200);
  }
  const shown = async () => (await request(base, `/api/libraries/${lib.id}`)).json.albums.map((a: any) => a.name).sort();
  assert.deepEqual(await shown(), ['Ships']);

  // The script in the repo, as someone at the computer would run it. Other RUBICON_ settings are left out, so it
  // can only ever reach this test's data folder.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('RUBICON_')));
  const reset = (dir: string, ...args: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'scripts', 'reset-locks.ts'), ...args], {
    env: { ...env, RUBICON_DATA_DIR: dir }, encoding: 'utf8', timeout: 30000,
  });

  const one = reset(dataDir, path.join(models, 'Okapi Parts') + path.sep);
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /Removed the lock on that folder/);
  assert.deepEqual(await shown(), ['Okapi Parts', 'Ships'], 'the running server sees it at once');
  const none = reset(dataDir, path.join(models, 'Ships'));
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No folder is locked there|No folder is locked at that location/);
  const all = reset(dataDir);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stdout.trim(), 'Removed 1 lock.');
  assert.deepEqual(await shown(), ['Okapi Parts', 'Quokka Parts', 'Ships']);

  const elsewhere = reset(path.join(tmp, 'empty'));
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /There is no Rubicon library/);
  assert.equal(fs.existsSync(path.join(tmp, 'empty')), false, 'it creates no data folder');
});

test('folderKey normalizes dot segments and repeated slashes so traversal paths cannot bypass locks', async () => {
  assert.equal(folderKey('/media/a/./b/../b//film.mkv', 'linux'), '/media/a/b/film.mkv');
  assert.equal(folderKey('/media//Secret/./sub/..', 'linux'), '/media/Secret');
  assert.equal(folderKey('D:\\Media\\Secret\\..\\Secret\\film.mkv', 'win32'), 'd:\\media\\secret\\film.mkv');
  assert.equal(folderKey('D:/Media//Secret/./', 'win32'), 'd:\\media\\secret');
  assert.equal(insideFolder(folderKey('/media/Open/../Secret/x.mkv', 'linux'), folderKey('/media/Secret', 'linux'), 'linux'), true);

  const { locks } = lockBench();
  await refused(locks.add('/a/..', '135790'), 400);
  await refused(locks.add('/.', '135790'), 400);
});

test('isLocked, isLockedLibrary, hidesAnything, denyUnlock, isAgentRequest, abort safety, and unscoped', async () => {
  const { locks, tick } = lockBench();
  await locks.add('/media/Secret', '123456');
  await locks.addLibrary(42, '654321');

  // Request-independent helpers always report locked state, even outside a request or after unlock.
  assert.equal(locks.isLocked('/media/Secret/file.mkv'), true);
  assert.equal(locks.isLocked('/media/Open/../Secret/file.mkv'), true);
  assert.equal(locks.isLocked('/media/Open/file.mkv'), false);
  assert.equal(locks.isLocked('/media/Open/file.mkv', 42), true);
  assert.equal(locks.isLockedLibrary(42), true);
  assert.equal(locks.isLockedLibrary(7), false);
  assert.equal(locks.hidesAnything(), false, 'outside a request scope');

  const unlocked = await locks.unlock('123456', 'local', undefined);
  assert.equal(locks.isLocked('/media/Secret/file.mkv'), true, 'isLocked ignores device unlocks');

  // isAgentRequest detects agent/CLI headers.
  const mkReq = (headers: http.IncomingHttpHeaders) => ({ headers }) as http.IncomingMessage;
  assert.equal(isAgentRequest(mkReq({ 'x-rubicon-agent': '1' })), true);
  assert.equal(isAgentRequest(mkReq({ 'x-rubicon-agent': '   ' })), false);
  assert.equal(isAgentRequest(mkReq({ 'x-requested-with': 'cli-anything-rubicon' })), true);
  assert.equal(isAgentRequest(mkReq({ 'x-requested-with': 'Rubicon-Agent/1.0' })), true);
  assert.equal(isAgentRequest(mkReq({ 'x-requested-with': 'test' })), false);
  assert.equal(isAgentRequest(mkReq({})), false);

  // denyUnlock ignores valid unlock tokens and does not renew idle time.
  const res = Object.assign(new EventEmitter(), { writeHead() {}, setHeader() {} }) as unknown as http.ServerResponse;
  assert.equal(locks.run(res, unlocked.token, 'local', true, () => !locks.hidden('/media/Secret/a.mkv')), true);
  assert.equal(locks.run(res, unlocked.token, 'local', true, () => locks.hidesAnything()), true, 'library 42 is still hidden');
  assert.equal(locks.run(res, unlocked.token, 'local', true, () => locks.hidden('/media/Secret/a.mkv'), { denyUnlock: true }), true);
  tick(IDLE_MS - 1000);
  // A denyUnlock call must not renew the session.
  locks.run(res, unlocked.token, 'local', true, () => locks.hidden('/media/Secret/a.mkv'), { denyUnlock: true });
  tick(2000);
  assert.equal(locks.run(res, unlocked.token, 'local', true, () => locks.hidden('/media/Secret/a.mkv')), true, 'expired without renewal');

  // Client abort (res emitting close) must NOT drop the request lock scope mid-handler.
  await locks.run(res, undefined, 'local', true, async () => {
    assert.equal(locks.hidden('/media/Secret/a.mkv'), true);
    res.emit('close');
    await Promise.resolve();
    assert.equal(locks.hidden('/media/Secret/a.mkv'), true, 'still hidden after client abort');
    // unscoped explicitly escapes the request scope for background work.
    assert.equal(locks.unscoped(() => locks.hidden('/media/Secret/a.mkv')), false);
    assert.equal(locks.hidden('/media/Secret/a.mkv'), true, 'request scope restored after unscoped');
  });

  // When every lock is unlocked in scope, hidesAnything() returns false.
  const u1 = await locks.unlock('123456', 'local', undefined);
  await locks.unlock('654321', 'local', u1.token);
  assert.equal(locks.run(res, u1.token, 'local', true, () => locks.hidesAnything()), false);
});

test('searchFolder respects enter predicate and symlink realpaths, and resolveRealPath resolves symlinks', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-storage-lock-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const openDir = path.join(tmp, 'Open');
  const secretDir = path.join(tmp, 'Secret');
  const secretLink = path.join(tmp, 'LinkToSecret');
  fs.mkdirSync(openDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(openDir, 'target-open.txt'), 'ok');
  fs.writeFileSync(path.join(secretDir, 'target-secret.txt'), 'secret');
  fs.symlinkSync(secretDir, secretLink);

  const realSecret = await resolveRealPath(secretDir);
  assert.equal(await resolveRealPath(secretLink), realSecret);
  assert.equal(await resolveRealPath(path.join(tmp, 'does-not-exist')), path.join(tmp, 'does-not-exist'));

  const visited: string[] = [];
  const allow = (p: string) => {
    visited.push(p);
    return !insideFolder(folderKey(p), folderKey(secretDir)) && !insideFolder(folderKey(p), folderKey(realSecret));
  };
  const out = await searchFolder(tmp, 'target', 'all', new AbortController().signal, allow);
  assert.deepEqual(out.matches.map((m) => m.name), ['target-open.txt']);
  assert.equal(visited.some((p) => p.includes('target-secret')), false, 'never descended into Secret');

  // Searching directly through a symlink pointing to a locked folder returns nothing.
  const viaLink = await searchFolder(secretLink, 'target', 'all', new AbortController().signal, allow);
  assert.deepEqual(viaLink.matches, []);
});

test('ModelArt.file blocks textures inside locked subfolders', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-model-lock-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const modelDir = path.join(tmp, 'Models', 'Hero');
  const openTex = path.join(modelDir, 'textures');
  const secretTex = path.join(modelDir, 'private');
  fs.mkdirSync(openTex, { recursive: true });
  fs.mkdirSync(secretTex, { recursive: true });
  const { gltf, bin } = gltfWithSidecars();
  const modelPath = path.join(modelDir, 'hero.gltf');
  fs.writeFileSync(modelPath, gltf);
  fs.writeFileSync(path.join(modelDir, 'scene.bin'), bin);
  fs.writeFileSync(path.join(openTex, 'wood.png'), png(4, 4, [10, 20, 30, 255]));
  fs.writeFileSync(path.join(secretTex, 'secret.png'), png(4, 4, [255, 0, 0, 255]));

  const store = new ConfigStore(path.join(tmp, 'data'));
  const db = openDb(store.path('library.db'));
  cleanup.defer(() => db.close());
  const locks = new Locks(db);
  await locks.add(secretTex, '112233');

  const modelArt = new ModelArt(new FFmpeg(() => store.config), store, locks);
  const modelRow: ModelRow = {
    id: 1, library_id: 1, album_id: 1, path: modelPath, size: gltf.length, mtime: 100,
    name: 'hero.gltf', sort_name: 'hero.gltf', format: 'gltf', changed_at: 1, added_at: 1,
  };

  const server = http.createServer(async (req, res) => {
    const rel = decodeURIComponent((req.url ?? '/').slice(1));
    try {
      await locks.run(res, undefined, 'local', true, () => modelArt.file(req, res, modelRow, rel));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: (err as Error).message }));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.defer(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  assert.equal((await request(base, '/textures/wood.png')).status, 200);
  // Other spellings of the locked folder: where the disk takes them for the same folder (Windows ignores case and
  // a dot at the end), they must not get around the lock.
  for (const url of ['/private/secret.png', '/PRIVATE/SECRET.PNG', '/private./secret.png', '/private%5Csecret.png']) {
    assert.equal((await request(base, url)).status, 404, url);
  }

  // The same model in a library reached through a link (a junction or mapped drive on Windows): the lock carries
  // the library's path, not the one the disk gives.
  const linked = path.join(tmp, 'Linked');
  fs.symlinkSync(path.join(tmp, 'Models'), linked, 'junction');
  assert.ok(locks.removePath(secretTex));
  await locks.add(path.join(linked, 'Hero', 'private'), '112233');
  modelRow.path = path.join(linked, 'Hero', 'hero.gltf');
  assert.equal((await request(base, '/textures/wood.png')).status, 200);
  assert.equal((await request(base, '/private/secret.png')).status, 404, 'locked by the linked path');
});

test('Captions skips movies in locked folders and locked libraries', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-captions-lock-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const store = new ConfigStore(path.join(tmp, 'data'));
  const modelFile = path.join(tmp, 'fake-whisper.bin');
  fs.writeFileSync(modelFile, 'stub');
  store.update({ autoCaptions: true, captionModelPath: modelFile, whisperPath: 'nonexistent-whisper-binary' });

  const db = openDb(store.path('library.db'));
  cleanup.defer(() => db.close());
  const catalog = new Catalog(db);
  const locks = new Locks(db);

  const openLib = Number(db.prepare("INSERT INTO libraries (name, type, paths, created_at) VALUES ('Movies', 'movies', '[]', ?)").run(now()).lastInsertRowid);
  const lockedLib = Number(db.prepare("INSERT INTO libraries (name, type, paths, created_at) VALUES ('Private', 'movies', '[]', ?)").run(now()).lastInsertRowid);
  const probe = JSON.stringify({ streams: [{ index: 0, codec_type: 'audio', codec_name: 'aac' }] });

  // Create fake files on disk for locked movies; leave unlocked movie missing on disk so it checks quickly without running ffmpeg.
  const lockedFile = path.join(tmp, 'Secret', 'locked.mkv');
  fs.mkdirSync(path.dirname(lockedFile), { recursive: true });
  fs.writeFileSync(lockedFile, 'fake');
  const lockedLibFile = path.join(tmp, 'PrivateLib', 'priv.mkv');
  fs.mkdirSync(path.dirname(lockedLibFile), { recursive: true });
  fs.writeFileSync(lockedLibFile, 'fake');
  const openFile = path.join(tmp, 'Open', 'missing.mkv');

  const insertMovie = (libId: number, p: string, title: string) => Number(db.prepare(
    `INSERT INTO items (library_id, kind, path, size, mtime, title, sort_title, probe_json, added_at) VALUES (?, 'movie', ?, 1, 1, ?, ?, ?, ?)`,
  ).run(libId, p, title, title.toLowerCase(), probe, now()).lastInsertRowid);

  const lockedId = insertMovie(openLib, lockedFile, 'Locked Movie');
  const lockedLibId = insertMovie(lockedLib, lockedLibFile, 'Locked Lib Movie');
  const openId = insertMovie(openLib, openFile, 'Open Movie');

  await locks.add(path.dirname(lockedFile), '123456');
  await locks.addLibrary(lockedLib, '654321');

  const captions = new Captions(catalog, new FFmpeg(() => store.config), store, locks);
  assert.equal(captions.addTrack(catalog.findItem(lockedId)!, { container: null, duration: null, size: 1, bitrate: null, video: null, audio: [{ index: 0, codec: 'aac', channels: 2, language: 'eng', title: null, default: true }], subtitles: [] }), undefined);
  assert.equal(captions.addTrack(catalog.findItem(lockedLibId)!, { container: null, duration: null, size: 1, bitrate: null, video: null, audio: [{ index: 0, codec: 'aac', channels: 2, language: 'eng', title: null, default: true }], subtitles: [] }), undefined);
  assert.equal(captions.addTrack(catalog.findItem(openId)!, { container: null, duration: null, size: 1, bitrate: null, video: null, audio: [{ index: 0, codec: 'aac', channels: 2, language: 'eng', title: null, default: true }], subtitles: [] }), 'pending');

  captions.schedule();
  while (captions.activity.running) await new Promise((r) => setTimeout(r, 5));
  assert.equal(captions.activity.total, 1, 'locked movies excluded from total');
  assert.equal(captions.activity.checked, 1, 'only unlocked movie checked');
  assert.equal(captions.activity.problem, false, 'locked movies never triggered whisper-cli');
  assert.equal(captions.activity.failed, 0);
});

test('Artwork hides locked sidecars, sends no-store for unresized large posters, and prunes stale cache safely', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-artwork-lock-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const store = new ConfigStore(path.join(tmp, 'data'));
  const db = openDb(store.path('library.db'));
  cleanup.defer(() => db.close());
  const catalog = new Catalog(db);
  const locks = new Locks(db);

  const lockedDir = path.join(tmp, 'Locked');
  const openDir = path.join(tmp, 'Open');
  fs.mkdirSync(lockedDir, { recursive: true });
  fs.mkdirSync(openDir, { recursive: true });
  const lockedSub = path.join(lockedDir, 'secret.srt');
  fs.writeFileSync(lockedSub, '1\n00:00:00,000 --> 00:00:01,000\nSecret\n');
  const bigPoster = path.join(openDir, 'poster.jpg');
  fs.writeFileSync(bigPoster, Buffer.alloc(160 * 1024, 0xff));

  await locks.add(lockedDir, '123456');

  const fakeFf = {
    toWebVtt: async () => { throw new Error('should not run for locked sub'); },
    resizeImage: async () => new Promise(() => {}), // keep pending so fallback is tested
    thumbnail: async () => {},
    animatedThumbnail: async () => {},
  } as unknown as FFmpeg;
  const artwork = new Artwork(catalog, fakeFf, store, locks);

  // Locked external subtitle returns 404.
  const itemWithLockedSub = {
    id: 1, library_id: 1, series_id: null, kind: 'movie' as const, path: path.join(openDir, 'a.mp4'),
    size: 1, mtime: 1, title: 'A', sort_title: 'a', year: null, season: null, episode: null,
    duration: 10, container: 'mp4', video_codec: null, audio_codec: null, width: null, height: null,
    bitrate: null, probe_json: null, external_subs: JSON.stringify([{ path: lockedSub, lang: 'eng', forced: false, format: 'srt' }]),
    poster_path: bigPoster, added_at: 1,
  };
  const dummyRes = Object.assign(new EventEmitter(), { writeHead() {}, setHeader() {}, destroyed: false }) as unknown as http.ServerResponse;
  await refused(
    locks.run(dummyRes, undefined, 'local', true, () => artwork.subtitle({} as http.IncomingMessage, dummyRes, itemWithLockedSub, 'x0')),
    404,
  );

  // Large unresized poster sends Cache-Control: private, no-store on fallback.
  const server = http.createServer(async (req, res) => {
    await locks.run(res, undefined, 'local', true, () => artwork.itemImage(req, res, {
      id: 1, path: path.join(openDir, 'a.mp4'), mtime: 1, duration: 10, poster_path: bigPoster,
    }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.defer(() => new Promise<void>((r) => server.close(() => r())));
  const posterRes = await request(`http://127.0.0.1:${(server.address() as { port: number }).port}`, '/');
  assert.equal(posterRes.status, 200);
  assert.equal(posterRes.headers['cache-control'], 'private, no-store');

  // pruneCache removes stale item caches while keeping valid items and Whisper auto-captions untouched.
  const thumbsDir = store.path('cache', 'thumbs');
  const subsDir = store.path('cache', 'subs');
  fs.mkdirSync(thumbsDir, { recursive: true });
  fs.mkdirSync(subsDir, { recursive: true });
  fs.writeFileSync(path.join(thumbsDir, 'item-1-100.jpg'), 'keep');
  fs.writeFileSync(path.join(thumbsDir, 'item-999-100.jpg'), 'drop');
  fs.writeFileSync(path.join(subsDir, '999-s0-100.vtt'), 'drop');
  fs.writeFileSync(path.join(subsDir, 'auto-999-abcdef.vtt'), 'keep-whisper');

  const removed = await artwork.pruneCache((ids) => new Set([1].filter((id) => ids.has(id))));
  assert.equal(removed, 2);
  assert.equal(fs.existsSync(path.join(thumbsDir, 'item-1-100.jpg')), true);
  assert.equal(fs.existsSync(path.join(thumbsDir, 'item-999-100.jpg')), false);
  assert.equal(fs.existsSync(path.join(subsDir, '999-s0-100.vtt')), false);
  assert.equal(fs.existsSync(path.join(subsDir, 'auto-999-abcdef.vtt')), true);
});

test('agents cannot unlock, reset, or read locked folders even with a valid unlock token; locking stops active playback and hides scans/fs/libraries', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-e2e-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const media = path.join(tmp, 'media');
  const openDir = path.join(media, 'Movies', 'Open Movie (2001)');
  const lockedDir = path.join(media, 'Movies', 'Locked Movie (2002)');
  const privateLibDir = path.join(media, 'PrivateLib', 'Secret Film (2005)');
  fs.mkdirSync(openDir, { recursive: true });
  fs.mkdirSync(lockedDir, { recursive: true });
  fs.mkdirSync(privateLibDir, { recursive: true });

  const clip = path.join(tmp, 'clip.mp4');
  const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10',
    '-f', 'lavfi', '-i', 'sine', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip]);
  assert.equal(made.status, 0, made.stderr.toString());
  fs.copyFileSync(clip, path.join(openDir, 'Open Movie (2001).mp4'));
  fs.copyFileSync(clip, path.join(lockedDir, 'Locked Movie (2002).mp4'));
  fs.copyFileSync(clip, path.join(privateLibDir, 'Secret Film (2005).mp4'));
  // Symlink sitting next to Open Movie that points at the locked folder.
  const symlinkToLocked = path.join(media, 'Movies', 'AliasToLocked');
  fs.symlinkSync(lockedDir, symlinkToLocked);

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;

  const moviesLib = (await request(base, '/api/libraries', {
    method: 'POST', body: { name: 'Movies', type: 'movies', paths: [path.join(media, 'Movies')] },
  })).json;
  const privateLib = (await request(base, '/api/libraries', {
    method: 'POST', body: { name: 'PrivateVault', type: 'movies', paths: [path.join(media, 'PrivateLib')] },
  })).json;
  await app.scanner.idle();

  // After finishing a scan of PrivateVault, libraryName is cleared (null) so it never leaks.
  const scanAfter = (await request(base, '/api/scan')).json;
  assert.equal(scanAfter.running, false);
  assert.equal(scanAfter.libraryName, null);

  const items = (await request(base, `/api/libraries/${moviesLib.id}`)).json.items;
  const lockedMovie = items.find((m: any) => m.title.startsWith('Locked Movie')).id;

  // Lock the subfolder and lock PrivateVault as a whole library.
  const lockedFolderRes = await request(base, '/api/lock/folders', { method: 'POST', body: { item: lockedMovie, pin: '135791' } });
  assert.equal(lockedFolderRes.status, 200);
  const lockedFolderId = lockedFolderRes.json.id;
  assert.equal((await request(base, '/api/lock/folders', { method: 'POST', body: { library: privateLib.id, pin: '246802' } })).status, 200);

  // 1. Agent / CLI requests get 403 AGENT_FORBIDDEN on unlock & reset, and cannot see locked folders even with a valid token.
  for (const agentHeaders of [{ 'X-Rubicon-Agent': '1' }, { 'X-Requested-With': 'cli-anything-rubicon' }] as Record<string, string>[]) {
    const unlockBlocked = await request(base, '/api/lock/unlock', { method: 'POST', body: { pin: '135791' }, headers: agentHeaders });
    assert.equal(unlockBlocked.status, 403);
    assert.equal(unlockBlocked.json.code, 'AGENT_FORBIDDEN');

    const resetBlocked = await request(base, '/api/lock/reset', { method: 'POST', body: { path: lockedDir }, headers: agentHeaders });
    assert.equal(resetBlocked.status, 403);
    assert.equal(resetBlocked.json.code, 'AGENT_FORBIDDEN');
  }

  // Unlock normally as a local user to obtain a valid unlock token.
  const unlocked = await request(base, '/api/lock/unlock', { method: 'POST', body: { pin: '135791' } });
  assert.equal(unlocked.status, 200);
  const unlockCookieHeader = unlocked.headers['set-cookie']![0].split(';')[0];
  const unlockTokenValue = decodeURIComponent(unlockCookieHeader.split('=')[1]);

  // Normal local request sees the locked movie; agent request with the exact same X-Rubicon-Unlock token still gets 404.
  assert.equal((await request(base, `/api/items/${lockedMovie}`, { cookie: unlockCookieHeader })).status, 200);
  assert.equal((await request(base, `/api/items/${lockedMovie}`, {
    headers: { 'X-Rubicon-Agent': '1', 'X-Rubicon-Unlock': unlockTokenValue },
  })).status, 404);
  assert.equal((await request(base, `/api/items/${lockedMovie}`, {
    headers: { 'X-Requested-With': 'cli-anything-rubicon', 'X-Rubicon-Unlock': unlockTokenValue },
  })).status, 404);
  const agentLockStatus = (await request(base, '/api/lock', {
    headers: { 'X-Rubicon-Agent': '1', 'X-Rubicon-Unlock': unlockTokenValue },
  })).json;
  assert.deepEqual(agentLockStatus.unlocked, []);
  assert.equal(agentLockStatus.lockedCount, 0, 'agents do not even see lockedCount');

  // Agent requests carrying a valid unlock token cannot change PINs or delete folder locks.
  const changePinBlocked = await request(base, `/api/lock/folders/${lockedFolderId}`, {
    method: 'PUT',
    body: { pin: '999999' },
    headers: { 'X-Rubicon-Agent': '1', 'X-Rubicon-Unlock': unlockTokenValue },
  });
  assert.equal(changePinBlocked.status, 403);
  assert.equal(changePinBlocked.json.code, 'AGENT_FORBIDDEN');

  const deleteLockBlocked = await request(base, `/api/lock/folders/${lockedFolderId}`, {
    method: 'DELETE',
    headers: { 'X-Requested-With': 'cli-anything-rubicon', 'X-Rubicon-Unlock': unlockTokenValue },
  });
  assert.equal(deleteLockBlocked.status, 403);
  assert.equal(deleteLockBlocked.json.code, 'AGENT_FORBIDDEN');

  // Agent requests cannot exfiltrate locked files via Tailscale share endpoints.
  const tailscaleLockedDir = await request(base, `/api/tailscale/share/fs?path=${encodeURIComponent(lockedDir)}&files=1`, {
    headers: { 'X-Rubicon-Agent': '1', 'X-Rubicon-Unlock': unlockTokenValue },
  });
  assert.equal(tailscaleLockedDir.status, 400);

  // 2. Active playback session serves with Cache-Control: no-store while unlocked, then immediately returns 404 after POST /api/lock/lock.
  const session = await request(base, `/api/items/${lockedMovie}/play`, {
    method: 'POST',
    cookie: unlockCookieHeader,
    body: { vc: ['h264'], ac: ['aac'], containers: ['mp4'] },
  });
  assert.equal(session.status, 200, session.text);
  assert.equal(session.json.mode, 'direct');

  const directWhileUnlocked = await request(base, session.json.url, { cookie: unlockCookieHeader });
  assert.equal(directWhileUnlocked.status, 200);
  assert.equal(directWhileUnlocked.headers['cache-control'], 'no-store');
  const statusWhileUnlocked = await request(base, session.json.statusUrl, { cookie: unlockCookieHeader });
  assert.equal(statusWhileUnlocked.status, 200);

  // Re-lock immediately terminates the active session and subsequent playFile / playStatus return 404.
  assert.equal((await request(base, '/api/lock/lock', { method: 'POST', cookie: unlockCookieHeader, body: {} })).status, 200);
  assert.equal((await request(base, session.json.url, { cookie: unlockCookieHeader })).status, 404);
  assert.equal((await request(base, session.json.statusUrl, { cookie: unlockCookieHeader })).status, 404);

  // 3. Traversal and symlinks to a locked folder are blocked in /api/fs, /api/fs/mounts, and omitted from directory listings.
  const traversal = path.join(openDir, '..', 'Locked Movie (2002)');
  assert.equal((await request(base, `/api/fs?path=${encodeURIComponent(traversal)}`)).status, 400);
  assert.equal((await request(base, `/api/fs?path=${encodeURIComponent(symlinkToLocked)}`)).status, 400);
  const moviesListing = (await request(base, `/api/fs?path=${encodeURIComponent(path.join(media, 'Movies'))}`)).json;
  assert.equal(moviesListing.dirs.some((d: any) => d.name === 'Locked Movie (2002)' || d.name === 'AliasToLocked'), false);
  assert.equal((await request(base, '/api/fs/mounts', { method: 'POST', body: { path: symlinkToLocked } })).status, 400);
  assert.equal((await request(base, '/api/fs/mounts', { method: 'POST', body: { path: traversal } })).status, 400);

  // 4. DELETE and POST /scan on a locked library return 404.
  assert.equal((await request(base, `/api/libraries/${privateLib.id}`, { method: 'DELETE' })).status, 404);
  assert.equal((await request(base, `/api/libraries/${privateLib.id}/scan`, { method: 'POST', body: {} })).status, 404);

  // 5. Re-scanning all libraries via POST /api/scan runs unscoped and still clears libraryName on completion.
  assert.equal((await request(base, '/api/scan', { method: 'POST', body: {} })).status, 200);
  await app.scanner.idle();
  assert.equal((await request(base, '/api/scan')).json.libraryName, null);
});

test('organizeLooseEpisodes leaves locked loose episodes untouched on disk', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-organize-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const showsRoot = path.join(tmp, 'Shows');
  fs.mkdirSync(showsRoot, { recursive: true });
  const lockedEp = path.join(showsRoot, 'Secret Show S01E01.mkv');
  const openEp = path.join(showsRoot, 'Open Show S01E01.mkv');
  fs.writeFileSync(lockedEp, 'locked-ep');
  fs.writeFileSync(openEp, 'open-ep');

  const db = openDb(':memory:');
  cleanup.defer(() => db.close());
  const catalog = new Catalog(db);
  const locks = new Locks(db);
  const lib = catalog.createLibrary('Shows', 'shows', [showsRoot]);
  await locks.add(lockedEp, '112233');

  const fakeFf = {
    probe: async () => ({
      format: { duration: '60', bit_rate: '1000', format_name: 'matroska' },
      streams: [{ index: 0, codec_type: 'video' as const, codec_name: 'h264', width: 1280, height: 720 }],
    }),
  };
  const scanner = new Scanner(catalog, fakeFf, () => true, {}, locks);
  scanner.enqueue([lib.id]);
  await scanner.idle();

  assert.equal(fs.existsSync(lockedEp), true, 'locked loose episode stayed in place');
  assert.equal(fs.existsSync(path.join(showsRoot, 'Secret Show')), false, 'no show folder created for locked episode');
  assert.equal(fs.existsSync(openEp), false, 'unlocked loose episode was organized');
  assert.equal(fs.existsSync(path.join(showsRoot, 'Open Show', 'Open Show S01E01.mkv')), true);
});

test('only what a person does keeps a folder unlocked, not what an open page asks for by itself', { skip: !hasFfmpeg && 'needs ffmpeg' }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-poll-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const movies = path.join(tmp, 'Movies');
  const locked = path.join(movies, 'Private');
  fs.mkdirSync(locked, { recursive: true });
  const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x36:d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(locked, 'Test Movie (2001).mp4')]);
  assert.equal(made.status, 0, String(made.stderr));

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'tray' });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const lib = (await request(base, '/api/libraries', { method: 'POST', body: { name: 'Films', type: 'movies', paths: [movies] } })).json;
  await app.scanner.idle();
  const item = (await request(base, `/api/libraries/${lib.id}`)).json.items[0].id;
  const pin = '246810';
  assert.equal((await request(base, '/api/lock/folders', { method: 'POST', body: { path: locked, pin } })).status, 200);
  const code = (await request(base, '/api/control/pair', { method: 'POST', body: {}, headers: { Authorization: 'Bearer tray' } })).json.code;

  /** Unlocks as this computer or as a phone, and returns how to ask as that device. */
  const device = async (local: boolean) => {
    app.store.update({ trustLocal: local });
    const paired = local ? '' : (await request(base, '/api/pair/redeem', { method: 'POST', body: { code } })).headers['set-cookie']![0].split(';')[0];
    const unlock = await request(base, '/api/lock/unlock', { method: 'POST', cookie: paired, body: { pin } });
    assert.equal(unlock.status, 200, unlock.text);
    const cookie = [paired, unlock.headers['set-cookie']![0].split(';')[0]].filter(Boolean).join('; ');
    return (url: string, method = 'GET', body?: unknown, headers?: Record<string, string>) => {
      app.store.update({ trustLocal: local });
      // A stream never ends, so look at its status only.
      return url.endsWith('/events') && local
        ? new Promise<{ status: number; json?: any }>((resolve, reject) => {
          const req = http.get(base + url, { headers: { Cookie: cookie } }, (res) => {
            resolve({ status: res.statusCode! });
            res.destroy();
          });
          req.on('error', reject);
        })
        : request(base, url, { method, body, cookie, headers });
    };
  };
  type Ask = Awaited<ReturnType<typeof device>>;
  const secondsLeft = async (ask: Ask) => (await ask('/api/lock')).json.expiresIn as number | null;
  const desktop = await device(true);
  const phone = await device(false);
  const plan = (await desktop(`/api/items/${item}/play`, 'POST', { format: 'mp4', vc: ['h264'], ac: ['aac'], containers: ['mp4'] })).json;
  assert.equal(plan.mode, 'direct');

  const background = { 'X-Rubicon-Background': '1' };
  const cases: { ask: Ask; url: string; method?: string; body?: unknown; headers?: Record<string, string>; status?: number; renews: boolean }[] = [
    // What open pages repeat by themselves.
    ...['/api/scan', '/api/translate', '/api/captions/setup', '/api/updates', '/api/activity', '/api/lock', '/api/events', '/api/studio/3d/events', '/api/studio/obs/events', '/api/studio/video/events']
      .map((url) => ({ ask: desktop, url, renews: false })),
    { ask: desktop, url: `/api/pair/${code}`, renews: false },
    { ask: phone, url: '/api/scan', renews: false },
    { ask: desktop, url: '/api/home', headers: background, renews: false },
    { ask: desktop, url: `/api/items/${item}`, headers: background, renews: false },
    // What a person does: browsing, changing something, watching.
    { ask: desktop, url: '/api/home', renews: true },
    { ask: phone, url: '/api/libraries', renews: true },
    { ask: desktop, url: `/api/items/${item}`, renews: true },
    { ask: desktop, url: '/api/scan', method: 'POST', body: {}, renews: true },
    { ask: desktop, url: '/api/activity', method: 'POST', body: { action: 'resume' }, renews: true },
    { ask: desktop, url: '/api/settings', method: 'PUT', body: { autoCaptions: false }, renews: true },
    { ask: desktop, url: plan.url, renews: true },
    { ask: desktop, url: `/api/items/${item}/progress`, method: 'POST', body: { position: 1, duration: 1 }, renews: true },
  ];
  const wrong: string[] = [];
  for (const { ask, url, method, body, headers, status = 200, renews } of cases) {
    for (const used of [desktop, phone]) await used('/api/libraries'); // Starts both devices' 15 minutes again.
    t.mock.timers.tick(5 * 60_000);
    assert.equal(await secondsLeft(ask), 600);
    const res = await ask(url, method, body, headers);
    const name = `${ask === phone ? 'phone' : 'desktop'} ${method ?? 'GET'} ${url}${headers ? ' (background)' : ''}`;
    assert.equal(res.status, status, name);
    const left = await secondsLeft(ask);
    if (left !== (renews ? 900 : 600)) wrong.push(`${name}: ${left} s left`);
  }
  assert.deepEqual(wrong, []);

  // Two hours of watching, with a report of the position now and then, never lose the unlock.
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(10 * 60_000);
    assert.equal((await desktop(`/api/items/${item}/progress`, 'POST', { position: 1, duration: 1 })).status, 200);
  }
  assert.equal((await desktop(`/api/items/${item}`)).status, 200);
  // Pages that are only left open do, 15 minutes after the last use.
  for (let i = 0; i < 15; i++) {
    t.mock.timers.tick(60_000);
    await desktop('/api/scan');
  }
  assert.equal(await secondsLeft(desktop), null);
  assert.equal((await desktop(`/api/items/${item}`)).status, 404, 'the movie is hidden again');
});

test('a kept listing never outlives an unlock, and its tag says nothing about locked folders', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-tags-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  for (const name of ['Ships', 'Narwhal']) {
    fs.mkdirSync(path.join(models, name), { recursive: true });
    fs.writeFileSync(path.join(models, name, `${name}.glb`), glbTriangle());
  }
  const dataDir = path.join(root, 'data');
  const app = await startServer({ dataDir, host: '127.0.0.1', port: 0, quiet: true, controlToken: '' });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const post = (url: string, body: unknown, cookie?: string) => request(base, url, { method: 'POST', body, cookie });
  const lib = (await post('/api/libraries', { name: 'Models', type: 'models', paths: [models] })).json.id;
  await app.scanner.idle();
  const url = `/api/libraries/${lib}`;
  const narwhal = (await request(base, url)).json.albums.find((a: any) => a.name === 'Narwhal').id;
  const urls = ['/api/home', '/api/libraries', url, `${url}/models`, `/api/albums/${narwhal}`];
  const ask = (at: string, tag?: string, cookie?: string, headers: Record<string, string> = {}) =>
    request(base, at, { cookie, headers: { ...headers, ...(tag ? { 'If-None-Match': tag } : {}) } });

  // Copies made before the folder locked are out of date at once.
  const open = new Map<string, string>();
  for (const at of urls) open.set(at, (await ask(at)).headers.etag!);
  assert.equal((await post('/api/lock/folders', { path: path.join(models, 'Narwhal'), pin: '246810' })).status, 200);
  const locked = new Map<string, string>();
  for (const at of urls) {
    const res = await ask(at, open.get(at));
    assert.equal(res.status, at === `/api/albums/${narwhal}` ? 404 : 200, at);
    assert.doesNotMatch(res.text, /Narwhal/, at);
    if (res.status === 200) locked.set(at, res.headers.etag!);
    else assert.equal(res.headers.etag, undefined, 'a hidden folder looks like one that never was');
  }

  // Unlocked answers carry no tag, whatever the request sends.
  const unlock = async (cookie?: string) => {
    const res = await post('/api/lock/unlock', { pin: '246810' }, cookie);
    assert.equal(res.status, 200);
    return res.headers['set-cookie']![0].split(';')[0];
  };
  const seesNarwhal = async (cookie: string) => {
    for (const at of urls) {
      for (const tag of [undefined, open.get(at), locked.get(at)]) {
        const res = await ask(at, tag, cookie);
        assert.equal(res.status, 200, at);
        assert.equal(res.headers.etag, undefined, at);
        assert.equal(res.headers['cache-control'], 'no-store', at);
        if (at !== '/api/libraries') assert.match(res.text, /Narwhal/, at);
      }
    }
  };
  /** The locked view, from the copy made before unlocking or in full; never from a copy that had the folder in it. */
  const seesNothing = async (cookie?: string, headers?: Record<string, string>) => {
    for (const [at, tag] of locked) {
      assert.equal((await ask(at, tag, cookie, headers)).status, 304, at);
      for (const other of [undefined, open.get(at)]) {
        const res = await ask(at, other, cookie, headers);
        assert.equal(res.status, 200, at);
        assert.doesNotMatch(res.text, /Narwhal/, at);
        assert.equal(res.headers.etag, tag, 'the same tag whether or not the device had the folder unlocked');
      }
    }
    assert.equal((await ask(`/api/albums/${narwhal}`, open.get(`/api/albums/${narwhal}`), cookie, headers)).status, 404);
  };
  await seesNothing();
  let cookie = await unlock();
  await seesNarwhal(cookie);
  await seesNothing(undefined);
  // Agents get the locked view even with an unlocked device's cookie.
  await seesNothing(cookie, { 'X-Rubicon-Agent': 'test-agent' });
  await seesNothing(cookie, { 'X-Requested-With': 'cli-anything-rubicon' });

  // Lock now.
  assert.equal((await post('/api/lock/lock', {}, cookie)).status, 200);
  await seesNothing(cookie);

  // Fifteen idle minutes.
  cookie = await unlock();
  t.mock.timers.tick(IDLE_MS - 1000);
  await seesNarwhal(cookie);
  t.mock.timers.tick(IDLE_MS + 1000);
  await seesNothing(cookie);

  // No tag holds a name, a number or the lock's row.
  for (const tag of [...open.values(), ...locked.values()].filter(Boolean)) assert.match(tag, /^"[\w-]{43}\.[\w-]{43}"$/);

  // Resetting the locks from another program shows the folder again.
  const other = openDb(path.join(dataDir, 'library.db'));
  assert.equal(resetLocks(other), 1);
  other.close();
  const res = await ask(url, locked.get(url));
  assert.equal(res.status, 200);
  assert.match(res.text, /Narwhal/);
});

test('lockedCount is reported to local/manager devices without names, and stays 0 for watch-only devices and agents', async (t) => {
  const clean = cleanupStack(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-count-'));
  clean.defer(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const media = path.join(root, 'Models');
  const secretA = path.join(media, 'SecretA');
  const secretB = path.join(media, 'SecretB');
  fs.mkdirSync(secretA, { recursive: true });
  fs.mkdirSync(secretB, { recursive: true });
  fs.writeFileSync(path.join(secretA, 'a.stl'), asciiStl());
  fs.writeFileSync(path.join(secretB, 'b.stl'), asciiStl());

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'ctl' });
  clean.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  assert.equal((await request(base, '/api/libraries', { method: 'POST', body: { name: 'Models', type: 'models', paths: [media] } })).status, 200);
  assert.equal((await request(base, '/api/lock/folders', { method: 'POST', body: { path: secretA, pin: '112233' } })).status, 200);
  assert.equal((await request(base, '/api/lock/folders', { method: 'POST', body: { path: secretB, pin: '445566' } })).status, 200);

  // Local computer sees count=2 and zero secret names.
  const localBefore = await request(base, '/api/lock');
  assert.equal(localBefore.json.lockedCount, 2);
  assert.doesNotMatch(localBefore.text, /SecretA|SecretB/);

  // Agents always see lockedCount=0.
  assert.equal((await request(base, '/api/lock', { headers: { 'X-Rubicon-Agent': '1' } })).json.lockedCount, 0);
  assert.equal((await request(base, '/api/lock', { headers: { 'X-Requested-With': 'cli-anything-rubicon' } })).json.lockedCount, 0);

  // Pair a watch-only device (canManage=false): lockedCount stays 0.
  const { code } = (await request(base, '/api/control/pair', {
    method: 'POST', headers: { Authorization: 'Bearer ctl' }, body: {},
  })).json;
  const redeemed = await request(base, '/api/pair/redeem', { method: 'POST', body: { code } });
  const deviceCookie = redeemed.headers['set-cookie']![0].split(';')[0];
  app.store.update({ trustLocal: false });
  assert.equal((await request(base, '/api/lock', { cookie: deviceCookie })).json.lockedCount, 0, 'watch-only device sees 0');

  // Grant canManage=true: device sees lockedCount=2, and after unlocking one it drops to 1.
  app.store.update({ trustLocal: true });
  const [{ id }] = (await request(base, '/api/devices')).json;
  await request(base, `/api/devices/${id}`, { method: 'PUT', body: { canManage: true } });
  app.store.update({ trustLocal: false });
  assert.equal((await request(base, '/api/lock', { cookie: deviceCookie })).json.lockedCount, 2, 'manager device sees 2');
  const unlocked = await request(base, '/api/lock/unlock', { method: 'POST', cookie: deviceCookie, body: { pin: '112233' } });
  const unlockCookie = unlocked.headers['set-cookie']![0].split(';')[0];
  const combined = `${deviceCookie}; ${unlockCookie}`;
  const afterUnlock = await request(base, '/api/lock', { cookie: combined });
  assert.equal(afterUnlock.json.unlocked.length, 1);
  assert.equal(afterUnlock.json.lockedCount, 1);
  assert.doesNotMatch(afterUnlock.text, /SecretB/);
});
