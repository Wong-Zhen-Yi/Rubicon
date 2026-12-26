import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { ConfigStore } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { FFmpeg } from '../src/ffmpeg.ts';
import { Locks } from '../src/lock.ts';
import { Artwork } from '../src/media/artwork.ts';
import { ModelArt } from '../src/media/models.ts';
import { PhotoArt } from '../src/media/photos.ts';
import { cleanupStack } from './cleanup.ts';

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-prune-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore(path.join(dir, 'data'));
  const db = openDb(store.path('library.db'));
  cleanup.defer(() => db.close());
  const catalog = new Catalog(db);
  const locks = new Locks(db);
  catalog.rowFilter = locks.filter;
  db.exec(`INSERT INTO libraries (id, name, type, paths, created_at) VALUES (1, 'V', 'movies', '["/v"]', 1), (2, 'P', 'photos', '["/p"]', 1), (3, 'M', 'models', '["/m"]', 1)`);
  const albums = { photos: catalog.ensureAlbum(2, '/p', '/p/a'), models: catalog.ensureAlbum(3, '/m', '/m/a') };
  /** Adds photos or models `from`..`to`, each with its id as part of its file time. */
  const add = (table: 'photos' | 'models', from: number, to: number) => {
    const when = table === 'photos' ? 'shot_at' : 'changed_at';
    const row = db.prepare(`INSERT INTO ${table} (id, library_id, album_id, path, size, mtime, name, sort_name, format, ${when}, added_at) VALUES (?, ?, ?, ?, 1, ?, 'n', 'n', 'x', 1, 1)`);
    db.exec('BEGIN');
    for (let id = from; id <= to; id++) row.run(id, table === 'photos' ? 2 : 3, albums[table], `/${table[0]}/a/${id}`, 1000 + id);
    db.exec('COMMIT');
  };
  const addItems = (from: number, to: number) => {
    const row = db.prepare("INSERT INTO items (id, library_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (?, 1, 'movie', ?, 1, 1, 't', 't', 1)");
    db.exec('BEGIN');
    for (let id = from; id <= to; id++) row.run(id, `/v/${id}`);
    db.exec('COMMIT');
  };
  const cache = (kind: string, names: string[]) => {
    fs.mkdirSync(store.path('cache', kind), { recursive: true });
    for (const name of names) fs.writeFileSync(store.path('cache', kind, name), '');
  };
  const left = (kind: string) => fs.readdirSync(store.path('cache', kind)).sort();
  const ff = new FFmpeg(() => store.config);
  return {
    db, catalog, locks, store, add, addItems, cache, left,
    photos: new PhotoArt(ff, store), models: new ModelArt(ff, store, locks), artwork: new Artwork(catalog, ff, store, locks),
  };
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('an empty cache asks the database nothing, and a small one only about the items in it', async (t) => {
  const { photos, models, artwork, add, cache, catalog } = setup(t);
  add('photos', 1, 50);
  const asked: number[][] = [];
  const spy = (ids: Set<number>) => { asked.push([...ids].sort((a, b) => a - b)); return catalog.photoVersions(ids); };
  await photos.prune(spy);
  await models.prune(spy);
  await artwork.pruneCache((ids) => { asked.push([...ids]); return ids; });
  assert.deepEqual(asked, []);

  cache('photos', ['7-1007-s.jpg', '7-1007-m.jpg', '9-1009-s.jpg']);
  await photos.prune(spy);
  assert.deepEqual(asked, [[7, 9]]);
});

test('looking up cached ids never reads the whole table', (t) => {
  const { db } = setup(t);
  for (const table of ['items', 'photos', 'models']) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`).all('[1]') as { detail: string }[]).map((r) => r.detail);
    assert.ok(plan.some((d) => d.startsWith(`SEARCH ${table} USING INTEGER PRIMARY KEY`)), plan.join('; '));
  }
});

test('pruning keeps current pictures and unknown files, and removes changed, removed and leftover ones', async (t) => {
  const { photos, models, artwork, add, addItems, cache, left, locks, db } = setup(t);
  // More ids than SQLite takes as separate parameters in one query, over many batches.
  const many = 1200;
  add('photos', 1, many);
  add('models', 1, many);
  addItems(1, many);
  // Locked pictures are still in the library, so their cached files stay.
  await locks.add('/p/a', '123456');
  await locks.add('/m/a', '123456');
  await locks.add('/v', '123456');

  const keepPhotos = [...range(1, many).map((id) => `${id}-${1000 + id}-s.jpg`), '1-1001-s.jpg.tmp.jpg', '2-1002-full.jpg', 'notes.txt'];
  cache('photos', [
    ...keepPhotos, ...range(1, many).map((id) => `${id}-5-s.jpg`), ...range(many + 1, many + 600).map((id) => `${id}-${1000 + id}-s.jpg`),
    'old.tmp.jpg', 'old.raw.jpg', '99999999999999999999999-1-s.jpg',
  ]);
  await photos.prune((ids) => new Catalog(db).photoVersions(ids));
  assert.deepEqual(left('photos'), keepPhotos.sort());

  const keepModels = [...range(1, many).map((id) => `${id}-${1000 + id}.jpg`), '1-1001.gif', '1-1001-b2.glb', '1-1001-light-77.glb', '1-1001-b2-light-77.glb'];
  cache('models', [
    ...keepModels, ...range(1, many).map((id) => `${id}-5.jpg`), ...range(many + 1, many + 600).map((id) => `${id}-${1000 + id}.jpg`),
    '1-1001.glb', '1-1001.jpg.tmp.jpg', 'notes.txt',
  ]);
  await models.prune((ids) => new Catalog(db).modelVersions(ids));
  assert.deepEqual(left('models'), keepModels.sort());

  const keepThumbs = [...range(1, many).map((id) => `item-${id}-5.jpg`), 'seek-3-5-10.jpg', 'preview-v2-3-5.gif', 'notes.txt'];
  cache('thumbs', [...keepThumbs, ...range(many + 1, many + 600).map((id) => `item-${id}-5.jpg`), `seek-${many + 1}-5-10.jpg`]);
  const keepSubs = ['3-s0-5.vtt', `auto-${many + 1}-x.vtt`, 'notes.txt'];
  cache('subs', [...keepSubs, `${many + 1}-x0-5.vtt`]);
  const catalog = new Catalog(db);
  assert.equal(await artwork.pruneCache((ids) => catalog.existingItemIds(ids)), 602);
  assert.deepEqual(left('thumbs'), keepThumbs.sort());
  assert.deepEqual(left('subs'), keepSubs.sort());
});

test('pictures added while the cache is being pruned are kept, and other work gets a turn', async (t) => {
  const { photos, models, add, cache, left, catalog } = setup(t);
  add('photos', 1, 600);
  add('models', 1, 600);
  cache('photos', range(1, 1100).map((id) => `${id}-${1000 + id}-s.jpg`));
  cache('models', range(1, 1100).map((id) => `${id}-${1000 + id}.jpg`));
  let turns = 0;
  const ticker = setInterval(() => turns++, 0);
  t.after(() => clearInterval(ticker));
  // A scan adds rows, and people open their pictures, just before the first lookup: after the folder was listed.
  let added = false;
  const duringPrune = () => {
    if (added) return;
    added = true;
    turns = 0;
    add('photos', 601, 1200);
    add('models', 601, 1200);
    cache('photos', range(1101, 1200).map((id) => `${id}-${1000 + id}-s.jpg`));
    cache('models', range(1101, 1200).map((id) => `${id}-${1000 + id}.jpg`));
  };
  await photos.prune((ids) => { duringPrune(); return catalog.photoVersions(ids); });
  await models.prune((ids) => catalog.modelVersions(ids));
  assert.equal(left('photos').length, 1200);
  assert.equal(left('models').length, 1200);
  assert.ok(turns > 0, 'timers ran between batches');
});
