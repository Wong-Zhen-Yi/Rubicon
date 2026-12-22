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
import { api } from '../src/contracts/index.ts';
import { HttpError } from '../src/http.ts';
import { folderKey, IDLE_MS, insideFolder, Locks } from '../src/lock.ts';
import { startServer } from '../src/main.ts';
import { cleanupStack } from './cleanup.ts';
import { asciiStl, glbTriangle } from './model-fixtures.ts';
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
  tick(2000);
  assert.equal(sees(phone.token, 'device:phone', '/media/A/x.jpg'), false, 'idle for 15 minutes');

  const again = await locks.unlock('111111', 'device:phone', phone.token);
  tick(IDLE_MS - 1000);
  assert.equal(sees(again.token, 'device:phone', '/media/A/x.jpg'), true);
  tick(IDLE_MS - 1000);
  assert.equal(sees(again.token, 'device:phone', '/media/A/x.jpg'), true, 'use keeps it unlocked');
  locks.lock(again.token, 'device:phone');
  assert.equal(sees(again.token, 'device:phone', '/media/A/x.jpg'), false, 'Lock now');
});

function request(base: string, url: string, opts: { method?: string; cookie?: string; body?: unknown } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }>((resolve, reject) => {
    const req = http.request(base + url, {
      method: opts.method ?? 'GET',
      headers: { 'X-Requested-With': 'test', 'Content-Type': 'application/json', ...(opts.cookie ? { Cookie: opts.cookie } : {}) },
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
    '/api/libraries', '/api/home', '/api/search?q=o', '/api/search?q=zebra', '/api/scan', '/api/surprise', '/api/activity',
    `/api/saved?keys=i${zebra},i${quokka},s${walrus},i${walrusEpisode}`,
    ...Object.values(libs).map((id) => `/api/libraries/${id}`),
    `/api/libraries/${libs.Photos}/photos`, `/api/libraries/${libs.Models}/models`,
    `/api/fs?path=${encodeURIComponent(path.join(media, 'Movies'))}&files=1`,
    `/api/fs/search?path=${encodeURIComponent(media)}&q=a`,
    '/api/fs/locations', '/api/lock',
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
    ...[`/api/albums/${narwhalAlbum}`, `/api/photos/${narwhal}`, `/api/photos/${narwhal}/thumb`, `/api/photos/${narwhal}/full`]
      .map((u): [string, string] => ['Narwhal', u]),
    ...[`/api/albums/${okapiAlbum}`, `/api/models/${okapi}`, `/api/models/${okapi}/thumb`, `/api/models/${okapi}/files/okapi.stl`,
      `/api/models/${okapi}/view.glb`, `/api/models/${okapi}/download`].map((u): [string, string] => ['Okapi', u]),
  ];
  const covered = new Set([...sweep, ...idRoutes.map(([, u]) => u)].map((u) => u.split('?')[0].replace(/\/\d+(?=\/|$)/g, '/:id')));
  const contractGets = Object.keys(api).filter((k) => k.startsWith('GET ')).map((k) => k.slice(4));
  const notSwept = contractGets.filter((r) => !covered.has(r) && !/^\/api\/(me|pair|devices|control|play|upscale|settings|captions|translate|updates|fs\/mounts)\b/.test(r));
  assert.deepEqual(notSwept, [], 'every route that can show library contents is swept');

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

    await hidden('desktop');
    assert.deepEqual((await desktop('/api/lock')).json.unlocked, [], 'the desktop app is still locked');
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
