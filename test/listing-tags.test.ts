// Listings the client already has are answered with 304 while they are still right, against made-up libraries only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { openDb } from '../src/db.ts';
import { startServer } from '../src/main.ts';
import { cleanupStack } from './cleanup.ts';

const get = (base: string, url: string, tag?: string | null) =>
  fetch(base + url, { headers: { 'X-Requested-With': 'test', ...(tag ? { 'If-None-Match': tag } : {}) } });

/** A server on made-up rows: 12 movies, a show, an album of photos and a folder of 3D models. */
async function bench(t: any, controlToken = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-tags-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(root, { recursive: true, force: true }));
  const start = () => startServer({ dataDir: path.join(root, 'data'), host: '127.0.0.1', port: 0, quiet: true, controlToken });
  let app = await start();
  cleanup.defer(() => app.close());
  const catalog = new Catalog(app.db);
  const lib = Object.fromEntries((['movies', 'shows', 'photos', 'models'] as const)
    .map((type) => [type, catalog.createLibrary(`Made-up ${type}`, type, [path.join(root, type)]).id]));
  const item = app.db.prepare(
    `INSERT INTO items (library_id, series_id, kind, title, sort_title, season, episode, path, size, mtime, duration, probe_json, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1000, 100, 5400, '{"streams":[],"format":{}}', 1700000000)`,
  );
  let movie = 0;
  for (let i = 0; i < 12; i++) {
    movie = Number(item.run(lib.movies, null, 'movie', `Test Movie ${i}`, `test movie ${i}`, null, null, `${root}/movies/${i}.mkv`).lastInsertRowid);
  }
  const series = catalog.ensureSeries(lib.shows, 'Test Show', 'test show', null, `${root}/shows/Test Show`, null);
  item.run(lib.shows, series, 'episode', 'Pilot', 'pilot', 1, 1, `${root}/shows/Test Show/1.mkv`);
  const trip = catalog.ensureAlbum(lib.photos, `${root}/photos`, `${root}/photos/Trip`);
  const photo = app.db.prepare(
    `INSERT INTO photos (library_id, album_id, path, size, mtime, name, sort_name, format, width, height, shot_at, added_at)
     VALUES (?, ?, ?, 1, 1, 'a.jpg', 'a.jpg', 'jpg', 10, 10, 1, 1)`,
  );
  photo.run(lib.photos, trip, `${root}/photos/Trip/a.jpg`);
  const parts = catalog.ensureAlbum(lib.models, `${root}/models`, `${root}/models/Parts`);
  app.db.prepare(
    `INSERT INTO models (library_id, album_id, path, size, mtime, name, sort_name, format, changed_at, added_at)
     VALUES (?, ?, ?, 1, 1, 'a.glb', 'a.glb', 'glb', 1, 1)`,
  ).run(lib.models, parts, `${root}/models/Parts/a.glb`);
  return {
    root, lib, movie, series, trip, parts,
    get app() { return app; },
    get base() { return `http://127.0.0.1:${app.port}`; },
    async restart() {
      await app.close();
      app = await start();
    },
  };
}

test('a listing asked for again is not sent again, and any change to it is', async (t) => {
  const b = await bench(t);
  const routes = [
    '/api/home', '/api/libraries', ...Object.values(b.lib).map((id) => `/api/libraries/${id}`),
    `/api/libraries/${b.lib.photos}/photos?limit=50`, `/api/libraries/${b.lib.models}/models?limit=50`,
    `/api/series/${b.series}`, `/api/albums/${b.trip}`, `/api/albums/${b.parts}?sort=size`,
  ];
  const tags = new Map<string, string>();
  for (const url of routes) {
    const first = await get(b.base, url);
    assert.equal(first.status, 200, url);
    assert.equal(first.headers.get('cache-control'), 'no-store', 'the browser still keeps nothing on disk');
    tags.set(url, first.headers.get('etag')!);
    const again = await get(b.base, url, tags.get(url));
    assert.equal(again.status, 304, url);
    assert.equal(again.headers.get('cache-control'), 'no-store');
    assert.equal(again.headers.get('etag'), tags.get(url));
    assert.equal((await get(b.base, url, `W/${tags.get(url)}`)).status, 304, 'a proxy may weaken the tag');
  }
  const movies = `/api/libraries/${b.lib.movies}`;
  assert.equal((await get(b.base, `${movies}?order=desc`, tags.get(movies))).status, 200, 'a tag is for one address');
  assert.equal((await get(b.base, '/api/libraries/99', tags.get(movies))).status, 404);

  // Someone watches a film: only the lists that show how far they got are sent again.
  const progress = await fetch(`${b.base}/api/items/${b.movie}/progress`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' }, body: JSON.stringify({ position: 420, duration: 5400 }),
  });
  assert.equal(progress.status, 200);
  for (const url of routes) {
    const res = await get(b.base, url, tags.get(url));
    assert.equal(res.status, url === '/api/home' || url === movies ? 200 : 304, url);
    assert.notEqual(res.headers.get('etag'), tags.get(url), 'a new tag, which the next request needs no query for');
    assert.equal((await get(b.base, url, res.headers.get('etag'))).status, 304, url);
    if (url === movies) assert.equal((await res.json()).items.find((x: any) => x.id === b.movie).position, 420);
  }

  // Another program's write counts too, and so does the title language, which isn't in the database.
  const before = (await get(b.base, movies)).headers.get('etag');
  const other = openDb(path.join(b.root, 'data', 'library.db'));
  other.prepare("UPDATE items SET title = 'Edited elsewhere' WHERE id = ?").run(b.movie);
  other.prepare("INSERT INTO translations (source, english, sort_key, translated_at) VALUES ('Test Movie 3', 'Changed', 'changed', 1)").run();
  other.close();
  const edited = await get(b.base, movies, before);
  assert.equal(edited.status, 200);
  assert.match(await edited.text(), /Edited elsewhere/);
  const settings = await fetch(`${b.base}/api/settings`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' }, body: JSON.stringify({ translateTitles: true }),
  });
  assert.equal(settings.status, 200);
  const english = await get(b.base, movies, edited.headers.get('etag'));
  assert.equal(english.status, 200);
  assert.match(await english.text(), /Changed/);

  // After a restart the server recognises a copy only by what is in it.
  const kept = (await get(b.base, movies)).headers.get('etag')!;
  await b.restart();
  const same = await get(b.base, movies, kept);
  assert.equal(same.status, 304);
  assert.notEqual(same.headers.get('etag')!.split('.')[0], kept.split('.')[0], 'revisions start over');
  b.app.db.prepare('DELETE FROM items WHERE id = ?').run(b.movie);
  assert.equal((await get(b.base, movies, kept)).status, 200);
});

test('watch-only and managing paired devices do not share listing ETag revisions', async (t) => {
  const b = await bench(t, 'tray');
  const hdrs = { 'Content-Type': 'application/json', 'X-Requested-With': 'test' };
  const pairRes = await fetch(`${b.base}/api/control/pair`, {
    method: 'POST', headers: { ...hdrs, Authorization: 'Bearer tray' }, body: '{}',
  });
  assert.equal(pairRes.status, 200);
  const { code } = await pairRes.json() as { code: string };
  const redeem = async (ua: string) => {
    const res = await fetch(`${b.base}/api/pair/redeem`, {
      method: 'POST', headers: { ...hdrs, 'User-Agent': ua }, body: JSON.stringify({ code }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    return { cookie, device: (await res.json() as { device: { id: number } }).device };
  };
  const viewer = await redeem('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)');
  const manager = await redeem('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)');
  const grant = await fetch(`${b.base}/api/devices/${manager.device.id}`, {
    method: 'PUT', headers: hdrs, body: JSON.stringify({ canManage: true }),
  });
  assert.equal(grant.status, 200);
  b.app.store.update({ trustLocal: false });

  const ask = (url: string, cookie: string, tag?: string | null) => fetch(b.base + url, {
    headers: { Cookie: cookie, 'X-Requested-With': 'test', ...(tag ? { 'If-None-Match': tag } : {}) },
  });

  for (const url of [
    '/api/libraries',
    '/api/home',
    `/api/libraries/${b.lib.movies}`,
    `/api/libraries/${b.lib.photos}/photos?limit=50`,
    `/api/libraries/${b.lib.models}/models?limit=50`,
  ]) {
    const vRes = await ask(url, viewer.cookie);
    assert.equal(vRes.status, 200, url);
    const vTag = vRes.headers.get('etag');
    assert.ok(vTag, url);
    const vJson = await vRes.json() as any;
    const vPaths = url === '/api/libraries' ? vJson[0].paths
      : url === '/api/home' ? vJson.recent[0].library.paths
      : vJson.library.paths;
    assert.deepEqual(vPaths, [], `${url}: viewer receives no folder paths`);

    // Manager presenting viewer's ETag must not get 304 — it needs the real library paths.
    const mRes = await ask(url, manager.cookie, vTag);
    assert.equal(mRes.status, 200, `${url}: manager must not get 304 for viewer ETag`);
    const mTag = mRes.headers.get('etag');
    assert.ok(mTag && mTag !== vTag, url);
    const mJson = await mRes.json() as any;
    const mPaths = url === '/api/libraries' ? mJson[0].paths
      : url === '/api/home' ? mJson.recent[0].library.paths
      : mJson.library.paths;
    assert.ok(mPaths.length > 0, `${url}: manager receives folder paths`);

    // Viewer presenting manager's ETag must likewise get 200 with redacted paths, not 304.
    const vFromM = await ask(url, viewer.cookie, mTag);
    assert.equal(vFromM.status, 200, `${url}: viewer must not get 304 for manager ETag`);
    assert.equal((await ask(url, viewer.cookie, vTag)).status, 304, `${url}: viewer still gets 304 for its own ETag`);
    assert.equal((await ask(url, manager.cookie, mTag)).status, 304, `${url}: manager still gets 304 for its own ETag`);
  }
});

test('Shuffle, pages with files on disk behind them and errors are never tagged', async (t) => {
  const b = await bench(t);
  const movies = `/api/libraries/${b.lib.movies}`;
  const { etag } = Object.fromEntries((await get(b.base, movies)).headers);
  const orders = new Set<string>();
  for (const url of [`${movies}?sort=random`, `${movies}?sort=%72andom`, `${movies}?sort=random&order=asc`, `${movies}?sort=random`]) {
    const res = await get(b.base, url, etag);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('etag'), null, url);
    orders.add((await res.json()).items.map((x: any) => x.id).join());
  }
  assert.ok(orders.size > 1, 'Shuffle still shuffles');
  for (const url of [`/api/items/${b.movie}`, '/api/surprise', '/api/search?q=test', '/api/scan', '/api/lock', '/api/me', '/api/libraries/99']) {
    assert.equal((await get(b.base, url, etag)).headers.get('etag'), null, url);
  }
});

test('the page keeps listings within a limit, shows them only when the server says so, and drops them on request', async (t) => {
  Object.assign(globalThis, { HTMLElement: class {}, window: new EventTarget() });
  const { api, forgetListings } = await import('../web/lib.js');
  let answer: () => Response | Promise<Response>;
  let asked: string | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    asked = init.headers['If-None-Match'];
    return answer();
  });
  const full = (data: unknown, tag: string) => () => new Response(JSON.stringify(data), { headers: tag ? { ETag: tag } : {} });
  const unchanged = (tag: string) => () => new Response(null, { status: 304, headers: { ETag: tag } });

  answer = full({ n: 1 }, '"a.x"');
  const first = await api('/api/home');
  assert.equal(asked, undefined);
  first.n = 'changed by the page';
  answer = unchanged('"b.x"');
  assert.deepEqual(await api('/api/home'), { n: 1 }, 'a fresh copy each time');
  assert.equal(asked, '"a.x"');

  // Unreachable, broken off half way, or a server error: never the old copy.
  answer = () => Promise.reject(new TypeError('Failed to fetch'));
  await assert.rejects(api('/api/home'), TypeError);
  assert.equal(asked, '"b.x"', 'the newest tag');
  answer = () => new Response('{"error":"Broken"}', { status: 500 });
  await assert.rejects(api('/api/home'), /Broken/);
  answer = full({ n: 2 }, '"c.y"');
  await api('/api/home');
  answer = () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError('dropped')) }), { headers: { ETag: '"d.z"' } });
  assert.equal(await api('/api/home'), null);
  answer = full({ n: 3 }, '');
  await api('/api/home');
  assert.equal(asked, undefined, 'half an answer is not kept');
  await api('/api/home');
  assert.equal(asked, undefined, 'nor is one without a tag');

  // What is on its way when folders lock isn't kept either.
  let arrive!: (res: Response) => void;
  answer = () => new Promise((resolve) => (arrive = resolve));
  const pending = api('/api/libraries');
  forgetListings();
  arrive(full([{ id: 1 }], '"e.x"')());
  assert.deepEqual(await pending, [{ id: 1 }]);
  answer = full([], '"f.x"');
  await api('/api/libraries');
  assert.equal(asked, undefined);
  forgetListings();
  await api('/api/libraries');
  assert.equal(asked, undefined);

  // An unpaired device keeps nothing.
  answer = () => new Response('{}', { status: 401 });
  await assert.rejects(api('/api/me'));
  answer = full([], '"f.x"');
  await api('/api/libraries');
  assert.equal(asked, undefined);

  // Together they stay under 8 MB; the one unused longest goes first.
  for (const id of [1, 2, 3]) {
    answer = full('x'.repeat(3_000_000), `"${id}.x"`);
    await api(`/api/libraries/${id}`);
    if (id === 2) {
      answer = unchanged('"1.x"');
      await api('/api/libraries/1');
    }
  }
  answer = full('', '');
  const kept = [];
  for (const id of [1, 2, 3]) {
    await api(`/api/libraries/${id}`);
    if (asked) kept.push(id);
  }
  assert.deepEqual(kept, [1, 3]);
  answer = full('é'.repeat(4_000_001), '"big.x"');
  await api('/api/libraries/4');
  await api('/api/libraries/4');
  assert.equal(asked, undefined, 'one too large is not kept');
});
