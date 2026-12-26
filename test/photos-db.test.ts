import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { openDb, SCHEMA_VERSION } from '../src/db.ts';
import { cleanupStack } from './cleanup.ts';

/** The tables a version 2 database had, with the cascading links that make rebuilding `libraries` risky. */
const V2_SCHEMA = `
CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, device TEXT);
CREATE TABLE libraries (id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('movies','shows')),
  paths TEXT NOT NULL, created_at INTEGER NOT NULL, last_scan_at INTEGER);
CREATE TABLE series (id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  title TEXT NOT NULL, sort_title TEXT NOT NULL, year INTEGER, folder TEXT, poster_path TEXT, added_at INTEGER NOT NULL,
  UNIQUE (library_id, sort_title));
CREATE TABLE items (id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  series_id INTEGER REFERENCES series(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK (kind IN ('movie','episode')),
  path TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, title TEXT NOT NULL, sort_title TEXT NOT NULL,
  year INTEGER, season INTEGER, episode INTEGER, duration REAL, container TEXT, video_codec TEXT, audio_codec TEXT,
  width INTEGER, height INTEGER, bitrate INTEGER, probe_json TEXT, external_subs TEXT NOT NULL DEFAULT '[]',
  poster_path TEXT, added_at INTEGER NOT NULL, UNIQUE (library_id, path));
CREATE TABLE progress (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, position REAL NOT NULL DEFAULT 0,
  watched INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, change_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, item_id));
CREATE TABLE root_scans (library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE, root TEXT NOT NULL,
  state TEXT NOT NULL, last_attempt_at INTEGER NOT NULL, last_success_at INTEGER, added INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, retained INTEGER NOT NULL DEFAULT 0,
  reason TEXT, PRIMARY KEY (library_id, root));
CREATE TABLE root_mounts (library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE, root TEXT NOT NULL,
  mount TEXT NOT NULL, PRIMARY KEY (library_id, root));
PRAGMA user_version = 2;
`;

function count(db: DatabaseSync, table: string) {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

test('migration 3 allows photos libraries and keeps every video row', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-photos-db-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'library.db');

  const old = new DatabaseSync(file);
  old.exec('PRAGMA foreign_keys = ON;');
  old.exec(V2_SCHEMA);
  old.exec(`
    INSERT INTO users VALUES (1, 'home', 'x', 1, 100);
    INSERT INTO libraries VALUES (1, 'Films', 'movies', '["/media/films"]', 100, 200);
    INSERT INTO libraries VALUES (2, 'Shows', 'shows', '["/media/shows"]', 100, NULL);
    INSERT INTO series VALUES (1, 2, 'Test Show', 'test show', 2001, '/media/shows/Test Show', NULL, 100);
    INSERT INTO items (id, library_id, kind, path, size, mtime, title, sort_title, added_at)
      VALUES (1, 1, 'movie', '/media/films/Test Movie (2001).mkv', 1, 1, 'Test Movie', 'test movie', 100);
    INSERT INTO items (id, library_id, series_id, kind, path, size, mtime, title, sort_title, season, episode, added_at)
      VALUES (2, 2, 1, 'episode', '/media/shows/Test Show/S01E01.mkv', 1, 1, 'Episode 1', 's01e01', 1, 1, 100);
    INSERT INTO progress VALUES (1, 1, 30, 0, 200, 1);
    INSERT INTO progress VALUES (1, 2, 0, 1, 300, 2);
    INSERT INTO root_scans (library_id, root, state, last_attempt_at) VALUES (1, '/media/films', 'online', 200);
    INSERT INTO root_mounts VALUES (1, '/media/films', '/media');
  `);
  old.close();

  const db = openDb(file);
  cleanup.defer(() => db.close());
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 6);
  for (const [table, n] of [['libraries', 2], ['series', 1], ['items', 2], ['progress', 2], ['root_scans', 1], ['root_mounts', 1]] as const) {
    assert.equal(count(db, table), n, `${table} rows survive`);
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1, 'foreign keys are back on');
  assert.equal((db.prepare('SELECT last_scan_at, whole_computer FROM libraries WHERE id = 1').get() as any).last_scan_at, 200);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('library.db.bak-v2-')), 'a backup is made first');

  db.prepare("INSERT INTO libraries (name, type, paths, created_at, whole_computer) VALUES ('Pictures', 'photos', '[]', 1, 1)").run();
  db.prepare("INSERT INTO libraries (name, type, paths, created_at, whole_computer) VALUES ('Models', 'models', '[]', 1, 1)").run();
  assert.throws(() => db.prepare("INSERT INTO libraries (name, type, paths, created_at) VALUES ('X', 'music', '[]', 1)").run());

  // The links still cascade after the rebuild.
  db.prepare('DELETE FROM libraries WHERE id = 1').run();
  assert.equal(count(db, 'items'), 1);
  assert.equal(count(db, 'progress'), 1);
});

test('a fresh database has the photo tables', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec(`
    INSERT INTO libraries (id, name, type, paths, created_at) VALUES (1, 'Pictures', 'photos', '["/p"]', 1);
    INSERT INTO albums (id, library_id, root, path, name, sort_name, added_at) VALUES (1, 1, '/p', '/p/Trip', 'Trip', 'trip', 1);
    INSERT INTO photos (library_id, album_id, path, size, mtime, name, sort_name, format, shot_at, added_at)
      VALUES (1, 1, '/p/Trip/a.jpg', 10, 1, 'a.jpg', 'a.jpg', 'jpg', 1, 1);
  `);
  db.exec('DELETE FROM libraries');
  assert.equal(count(db, 'photos'), 0);
  assert.equal(count(db, 'albums'), 0);
});

test('an album\'s cover is its newest photo, ties go to the last name and then the last added, and empty albums are left out', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const catalog = new Catalog(db);
  db.exec(`
    INSERT INTO libraries (id, name, type, paths, created_at) VALUES (1, 'Pictures', 'photos', '["/p"]', 1), (2, 'Other', 'photos', '["/q"]', 1);
    INSERT INTO albums (id, library_id, root, path, name, sort_name, added_at) VALUES
      (1, 1, '/p', '/p/Newest', 'Newest', 'b', 1), (2, 1, '/p', '/p/Name', 'Name', 'a', 1), (3, 1, '/p', '/p/Id', 'Id', 'a', 1),
      (4, 1, '/p', '/p/Empty', 'Empty', 'a', 1), (5, 2, '/q', '/q/Other', 'Other', 'a', 1);
    INSERT INTO photos (id, library_id, album_id, path, size, mtime, name, sort_name, format, shot_at, added_at) VALUES
      (1, 1, 1, '/p/Newest/a.jpg', 1, 11, 'a.jpg', 'a.jpg', 'jpg', 9, 1), (2, 1, 1, '/p/Newest/z.jpg', 1, 12, 'z.jpg', 'z.jpg', 'jpg', -5, 1),
      (3, 1, 2, '/p/Name/b.jpg', 1, 13, 'b.jpg', 'b.jpg', 'jpg', 7, 1), (4, 1, 2, '/p/Name/a.jpg', 1, 14, 'a.jpg', 'a.jpg', 'jpg', 7, 1),
      (5, 1, 3, '/p/Id/A.jpg', 1, 15, 'A.jpg', 'a.jpg', 'jpg', 7, 1), (6, 1, 3, '/p/Id/a.jpg', 1, 16, 'a.jpg', 'a.jpg', 'jpg', 7, 1),
      (7, 2, 5, '/q/Other/a.jpg', 1, 17, 'a.jpg', 'a.jpg', 'jpg', 8, 1);
  `);
  const albums = (id: number) => (catalog.browseLibrary(1, id) as any).albums
    .map((a: any) => [a.name, a.count, a.cover, a.firstShotAt, a.lastShotAt]);
  assert.deepEqual(albums(1), [
    ['Name', 2, '/api/photos/3/thumb?v=13', 7, 7],
    ['Id', 2, '/api/photos/6/thumb?v=16', 7, 7],
    ['Newest', 2, '/api/photos/1/thumb?v=11', -5, 9],
  ]);
  assert.deepEqual(albums(2), [['Other', 1, '/api/photos/7/thumb?v=17', 8, 8]]);
});

test('migration 4 allows 3D model libraries and keeps photo libraries whole', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-db-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'library.db');
  const old = new DatabaseSync(file);
  old.exec('PRAGMA foreign_keys = ON;');
  old.exec(`
    CREATE TABLE libraries (id INTEGER PRIMARY KEY, name TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('movies','shows','photos')), paths TEXT NOT NULL, created_at INTEGER NOT NULL,
      last_scan_at INTEGER, whole_computer INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE albums (id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
      root TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL, sort_name TEXT NOT NULL, added_at INTEGER NOT NULL,
      UNIQUE (library_id, path));
    CREATE TABLE photos (id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
      album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE, path TEXT NOT NULL, size INTEGER NOT NULL,
      mtime INTEGER NOT NULL, name TEXT NOT NULL, sort_name TEXT NOT NULL, format TEXT NOT NULL, width INTEGER,
      height INTEGER, orientation INTEGER NOT NULL DEFAULT 1, taken_at INTEGER, shot_at INTEGER NOT NULL, camera TEXT,
      preview_offset INTEGER, preview_length INTEGER, added_at INTEGER NOT NULL, UNIQUE (library_id, path));
    INSERT INTO libraries VALUES (1, 'Pictures', 'photos', '[]', 100, 200, 1);
    INSERT INTO albums VALUES (1, 1, '/p', '/p/Trip', 'Trip', 'trip', 100);
    INSERT INTO photos (library_id, album_id, path, size, mtime, name, sort_name, format, shot_at, added_at)
      VALUES (1, 1, '/p/Trip/a.jpg', 10, 1, 'a.jpg', 'a.jpg', 'jpg', 1, 100);
    PRAGMA user_version = 3;
  `);
  old.close();

  const db = openDb(file);
  cleanup.defer(() => db.close());
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
  assert.equal(count(db, 'photos'), 1, 'photos survive the rebuild');
  assert.equal(count(db, 'albums'), 1);
  assert.equal((db.prepare('SELECT whole_computer FROM libraries WHERE id = 1').get() as any).whole_computer, 1, 'the whole-computer choice is kept');
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('library.db.bak-v3-')), 'a backup is made first');

  db.exec(`
    INSERT INTO libraries (id, name, type, paths, created_at) VALUES (2, 'Models', 'models', '["/m"]', 1);
    INSERT INTO albums (id, library_id, root, path, name, sort_name, added_at) VALUES (2, 2, '/m', '/m/Ships', 'Ships', 'ships', 1);
    INSERT INTO models (library_id, album_id, path, size, mtime, name, sort_name, format, changed_at, added_at)
      VALUES (2, 2, '/m/Ships/boat.glb', 10, 1000, 'boat.glb', 'boat.glb', 'glb', 1, 1);
  `);
  db.exec('DELETE FROM libraries WHERE id = 2');
  assert.equal(count(db, 'models'), 0, 'models go with their library');
  assert.equal(count(db, 'photos'), 1);
});
