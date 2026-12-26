// Lists find locked rows by index (listedTable in src/catalog.ts). These tests hold that to the check it stands in for:
// asking about every row, one by one. A difference would show someone a locked file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Catalog, pathRule, type RowFilter } from '../src/catalog.ts';
import { openDb } from '../src/db.ts';
import { folderKey, IDLE_MS, isAgentRequest, libraryLockKey, Locks } from '../src/lock.ts';

const PLATFORMS: NodeJS.Platform[] = ['linux', 'darwin', 'win32'];
const TABLES = { items: 'path', series: 'folder', albums: 'path', photos: 'path', models: 'path' } as const;
/** `LOCK_FUZZ=200 LOCK_SEED=2 node --test test/lock-lists.test.ts` runs that many databases on each platform, from another seed. */
const DATABASES = Number(process.env.LOCK_FUZZ) || 2;
const SEED = Number(process.env.LOCK_SEED) || 1;

function random(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T>(list: readonly T[]) => list[int(list.length)] };
}
type Random = ReturnType<typeof random>;

function reply() {
  const headers = new Map<string, string>();
  const res = { setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v), writeHead: () => res } as unknown as ServerResponse;
  return { res, cache: () => { res.writeHead(200); return headers.get('cache-control'); } };
}

/** The old way: every row is asked about. */
const oneByOne = ({ filter }: Locks): RowFilter => ({ active: filter.active, hidden: filter.hidden, hiddenLibrary: filter.hiddenLibrary });

// Names that sort around the separators, differ only in case or Unicode form, or mean something to SQL or a path.
const NAMES = [
  'a', 'b', 'bc', 'b.', 'b0', 'b]', 'b c', 'B', 'A', '.b', '..b', '...', '.', '..', '', 'a%', 'a_b', '%', '_', "it's", '"q"', '[x]', 'x*', 'k', 'K',
  '\u212a', 'é', 'e\u0301', 'É', 'İ', 'ß', '日本', '日', '😀', '\uffff', '\ufffd', '\x01', '~', '-', '+', 'c:', '\\', 'b\\c', 'b/c', '//', '/../',
];
function randomPath(r: Random, platform: NodeJS.Platform, parents: string[]) {
  const windows = platform === 'win32';
  const sep = windows ? '\\' : '/';
  let out = parents.length && r.next() < 0.5
    ? r.pick(parents)
    : r.next() < 0.9 ? (windows ? r.pick(['C:', 'c:', 'D:']) : '') + sep + r.pick(['a', 'a', 'A', 'm']) : r.pick(['', '.', 'a', '..', '\\\\srv\\share', '\\\\?\\C:\\a', '//a', 'C:', 'C:a', '1:\\a']);
  for (let n = r.int(4); n > 0; n--) out += (r.next() < 0.05 ? r.pick(['/', '\\', '//']) : sep) + r.pick(NAMES);
  if (r.next() < 0.15) out = r.pick([out.toUpperCase(), out.toLowerCase(), out + sep, out.normalize('NFD'), out.replaceAll('\\', '/')]);
  return out;
}

/** Four libraries of each kind and two spare, over paths that repeat a lot of folders. */
function randomLibrary(db: DatabaseSync, r: Random, platform: NodeJS.Platform) {
  const paths: string[] = [];
  const fresh = (used: Set<string>) => {
    for (;;) {
      const p = randomPath(r, platform, paths);
      if (used.has(p)) continue;
      used.add(p);
      paths.push(p);
      return p;
    }
  };
  db.exec("INSERT INTO users (id, username, password_hash, is_admin, created_at) VALUES (1, 'test', '', 1, 1)");
  const libraries = ['movies', 'shows', 'photos', 'models', 'photos', 'shows'];
  libraries.forEach((type, i) => db.prepare('INSERT INTO libraries (id, name, type, paths, created_at) VALUES (?, ?, ?, ?, 1)')
    .run(i + 1, `Library ${i}`, type, JSON.stringify(Array.from({ length: r.int(3) }, () => randomPath(r, platform, [])))));
  const item = db.prepare(`INSERT INTO items (library_id, series_id, kind, path, size, mtime, title, sort_title, season, episode, added_at)
    VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?)`);
  // Every sort key is different, so there is one right order.
  let n = 0;
  const used = new Set<string>();
  for (let i = 0; i < 14; i++) item.run(1, null, 'movie', fresh(used), `movie ${++n}`, `t${1000 + n}`, null, null, n);
  for (let s = 1; s <= 8; s++) {
    const lib = s % 2 ? 2 : 6;
    db.prepare('INSERT INTO series (id, library_id, title, sort_title, folder, added_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(s, lib, `show ${s}`, `t${1000 + s}`, r.next() < 0.15 ? null : randomPath(r, platform, paths), s);
    for (let e = r.int(4); e > 0; e--) item.run(lib, s, 'episode', fresh(used), `episode ${++n}`, `t${1000 + n}`, r.pick([1, 2, null]), e, n);
  }
  for (const [kind, libs] of [['photos', [3, 5]], ['models', [4]]] as const) {
    const albumPaths = new Set<string>();
    for (let a = 0; a < 7; a++) {
      const album = Number(db.prepare('INSERT INTO albums (library_id, root, path, name, sort_name, added_at) VALUES (?, ?, ?, ?, ?, 1)')
        .run(libs[a % libs.length], '/', fresh(albumPaths), `album ${a}`, `album ${a}`).lastInsertRowid);
      for (let i = r.int(5); i > 0; i--) {
        n++;
        const [cols, values] = kind === 'photos' ? ['shot_at', [n % 5]] : ['changed_at', [n % 5]];
        db.prepare(`INSERT INTO ${kind} (library_id, album_id, path, size, mtime, name, sort_name, format, ${cols}, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'glb', ?, ?)`)
          .run(libs[a % libs.length], album, fresh(used), 1 + r.int(4), n, `f${n}`, `f${1000 + n}`, ...values, n);
      }
    }
  }
  const ids = (db.prepare('SELECT id FROM items').all() as { id: number }[]).map((row) => row.id);
  for (const id of ids) {
    if (r.next() < 0.5) db.prepare('INSERT INTO progress (user_id, item_id, position, watched, updated_at, change_seq) VALUES (1, ?, ?, ?, ?, ?)').run(id, r.int(2) * 9, r.int(2), id * 7, id);
  }
  return paths;
}

/** Locks go straight into the table: hashing a PIN takes longer than all the rest of a round. */
function lockPath(db: DatabaseSync, target: string, platform: NodeJS.Platform) {
  return Number(db.prepare("INSERT OR IGNORE INTO locked_folders (path, path_key, pin_hash, added_at) VALUES (?, ?, 'none', 1)").run(target, folderKey(target, platform)).changes);
}
const lockIds = (db: DatabaseSync) => (db.prepare('SELECT id FROM locked_folders ORDER BY id').all() as { id: number }[]).map((row) => row.id);

/** What an unlock holds, without its PIN. */
function grant(locks: Locks, ids: number[]): string | undefined {
  return ids.length ? (locks as unknown as { grant(o: string, t: undefined, ids: number[]): string }).grant('phone', undefined, ids) : undefined;
}

/** Everything a request can read about the library, by name; of single items, only some unless this is a long run. */
function readAll(cat: Catalog, db: DatabaseSync, turn: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const ids = (table: string, step = process.env.LOCK_FUZZ ? 1 : 5) =>
    (db.prepare(`SELECT id FROM ${table} WHERE (id + ?) % ? = 0`).all(turn, step) as { id: number }[]).map((row) => row.id);
  const some = <T>(list: T[]) => (process.env.LOCK_FUZZ ? list : [list[turn % list.length]]);
  const read = (name: string, fn: () => unknown) => { out[name] = fn(); };
  for (const [table, column] of Object.entries(TABLES)) {
    const visible = (cat as unknown as Record<string, () => string>)[`${table}Table`]();
    read(`rows of ${table}`, () => db.prepare(`SELECT id, ${column} FROM ${visible} ORDER BY id`).all());
  }
  read('libraries', () => cat.listLibraries());
  read('home', () => cat.getHome(1));
  for (const q of some(['1', 'show', 'episode', 'movie'])) read(`search ${q}`, () => cat.search(1, q));
  read('watch state', () => cat.watchStateSince(1, 0));
  read('surprise', () => cat.surprise(1) !== null);
  for (const id of ids('libraries', 1)) {
    for (const sort of some(['title', 'added', 'watched'])) read(`library ${id} by ${sort}`, () => cat.browseLibrary(1, id, sort));
    read(`photos of library ${id}`, () => cat.photoPage({ libraryId: id }, 1, 5));
    for (const sort of some(['name', 'changed', 'size'])) read(`models of library ${id} by ${sort}`, () => cat.modelPage({ libraryId: id }, 0, 5, { sort }));
  }
  read('saved', () => cat.savedTitles(1, [...ids('items', 1).map((id) => `i${id}`), ...ids('series', 1).map((id) => `s${id}`)]));
  for (const id of ids('items')) {
    read(`item ${id}`, () => cat.getItemDetail(1, id));
    read(`item file ${id}`, () => [cat.findItem(id), cat.findImageSource(id)]);
  }
  for (const id of ids('series')) read(`series ${id}`, () => [cat.getSeriesDetail(1, id), cat.findSeriesImageSource(id), cat.seriesFolder(id)]);
  for (const id of ids('albums')) {
    read(`album ${id}`, () => [cat.albumKind(id), cat.album(id), cat.albumFolder(id), cat.photoPage({ albumId: id }, 0, 9), cat.modelPage({ albumId: id }, 0, 9)]);
  }
  for (const id of ids('photos')) read(`photo ${id}`, () => [cat.findPhoto(id), cat.photoDetail(id, 'album'), cat.photoDetail(id, 'all')]);
  for (const id of ids('models')) read(`model ${id}`, () => [cat.findModel(id), cat.modelDetail(id, 'album'), cat.modelDetail(id, 'all'), cat.modelDetail(id, 'all', { sort: 'size' })]);
  return out;
}

/** Reads everything both ways as one request, and returns how the new way was answered. */
let turn = 0;
function compare(db: DatabaseSync, cat: Catalog, locks: Locks, token: string | undefined, label: string) {
  turn++;
  const ask = (filter: RowFilter) => {
    const { res, cache } = reply();
    cat.rowFilter = filter;
    const answer = locks.run(res, token, 'phone', false, () => readAll(cat, db, turn));
    return { answer, cache: cache() };
  };
  const wanted = ask(oneByOne(locks));
  const got = ask(locks.filter);
  for (const name of Object.keys(wanted.answer)) assert.deepEqual(got.answer[name], wanted.answer[name], `${name} (${label})`);
  if (wanted.cache) assert.equal(got.cache, wanted.cache, `an answer from an unlocked folder may not be cached (${label})`);
  return { ...got, asked: Object.keys(wanted.answer).length };
}

test('lists answer the same as checking every row, over awkward paths, locks and unlocks', { timeout: 0 }, () => {
  let asked = 0;
  let hid = 0;
  for (const platform of PLATFORMS) {
    for (let round = 0; round < DATABASES; round++) {
      const seed = SEED * 1_000_003 + round;
      const r = random(seed);
      const db = openDb(':memory:');
      try {
        const cat = new Catalog(db, platform);
        const paths = randomLibrary(db, r, platform);
        const locks = new Locks(db, { platform });
        const reload = () => (locks as unknown as { load(): void }).load();
        for (let state = 0; state < 4; state++) {
          if (state === 3) db.exec('DELETE FROM locked_folders WHERE id % 2'); // Removed between two requests.
          for (let n = state === 3 ? 0 : 1 + r.int(4); n > 0; n--) {
            const file = r.pick(paths);
            // Mostly a folder above a real file, so that locks overlap and nest.
            const up = file.split(platform === 'win32' ? '\\' : '/').slice(0, -1 - r.int(2)).join(platform === 'win32' ? '\\' : '/');
            lockPath(db, r.next() < 0.15 ? libraryLockKey(1 + r.int(6)) : r.next() < 0.7 && up ? up : r.pick([file, randomPath(r, platform, paths)]), platform);
          }
          reload();
          // Files moved after the index was made, by a program that knows nothing of locks.
          if (state) db.prepare('UPDATE OR IGNORE items SET path = ? WHERE id = ?').run(randomPath(r, platform, paths), 1 + r.int(14));
          const ids = lockIds(db);
          for (const [who, opened] of [['nothing unlocked', []], ['some unlocked', ids.filter(() => r.next() < 0.5)], ['all unlocked', ids]] as const) {
            const label = `${platform}, seed ${seed}, state ${state}, ${who}`;
            const result = compare(db, cat, locks, grant(locks, [...opened]), label);
            asked += result.asked;
            if (!opened.length && (result.answer['rows of items'] as unknown[]).length < (db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n) hid++;
          }
        }
      } finally {
        db.close();
      }
    }
  }
  assert.ok(hid >= DATABASES, 'the locks hid something');
  if (process.env.LOCK_FUZZ) console.log(`${asked} answers compared, ${hid} states with locked videos`);
});

test('a path SQL compares itself is exactly what folderKey makes of it', () => {
  const db = openDb(':memory:');
  for (const platform of PLATFORMS) {
    const { odd, key, sep } = pathRule(platform);
    const read = db.prepare(`SELECT p, ${key('p')} AS key FROM (SELECT value AS p FROM json_each(?)) WHERE NOT ${odd('p')}`);
    // Every string of up to six of these, on its own and after a normal start.
    const letters = platform === 'win32' ? ['a', 'B', '.', '\\', '/', ':'] : ['a', 'B', '.', '/', 'É'];
    let all = [''];
    for (let i = 0, last = all; i < 6; i++) all = all.concat(last = last.flatMap((s) => letters.map((c) => s + c)));
    const start = platform === 'win32' ? 'C:\\' : '/';
    const paths = [...all, ...all.map((s) => start + s)];
    const plain = read.all(JSON.stringify(paths)) as { p: string; key: string }[];
    assert.ok(plain.length > 1000);
    for (const row of plain) if (folderKey(row.p, platform) !== row.key) assert.fail(`${platform}: ${JSON.stringify(row)}`);
    // And ordinary files are compared by SQL, or lists would be as slow as before.
    const ordinary = [`${start}Media${sep}Test Movie (2001)${sep}.hidden${sep}Test..Movie.mkv`];
    assert.equal(read.all(JSON.stringify(ordinary)).length, 1, platform);
  }
  db.close();
});

/** A photo library with one locked album, on paths this computer would use. */
function gallery(file = ':memory:') {
  const platform = 'linux';
  const db = openDb(file);
  const cat = new Catalog(db, platform);
  let clock = 1_000_000;
  const locks = new Locks(db, { platform, now: () => clock });
  cat.rowFilter = locks.filter;
  const id = cat.createLibrary('Photos', 'photos', ['/p']).id;
  const add = (folder: string, name: string) => cat.upsertPhoto({
    libraryId: id, albumId: cat.ensureAlbum(id, '/p', folder), path: `${folder}/${name}`, size: 1, mtime: 1, format: 'jpg',
    width: 1, height: 1, orientation: 1, takenAt: 1, camera: null, preview: null,
  });
  for (const folder of ['/p/open', '/p/private', '/p/private/inner', '/p/private.old', '/p/private0']) add(folder, 'one.jpg');
  const names = (token?: string, opts?: { denyUnlock?: boolean }) => locks.run(reply().res, token, 'local', false, () =>
    (cat.browseLibrary(1, id) as unknown as { albums: { name: string }[] } | null)?.albums.map((a) => a.name).sort() ?? null, opts);
  return { db, cat, locks, id, add, names, pass: (ms: number) => { clock += ms; } };
}

test('an unlocked parent with a locked child, a lock removed, and an unlock that runs out', async () => {
  const { locks, names, pass, db } = gallery();
  const everything = ['inner', 'open', 'private', 'private.old', 'private0'];
  assert.deepEqual(names(), everything);
  await locks.add('/p/private', '111111');
  const inner = await locks.add('/p/private/inner', '222222');
  const rest = ['open', 'private.old', 'private0'];
  assert.deepEqual(names(), rest);
  const { token } = await locks.unlock('111111', 'local', undefined);
  assert.deepEqual(names(token), ['open', 'private', 'private.old', 'private0']);
  assert.deepEqual(names(token, { denyUnlock: isAgentRequest({ headers: { 'x-rubicon-agent': 'cli-anything-rubicon' } } as unknown as IncomingMessage) }), rest);
  await locks.unlock('222222', 'local', token);
  assert.deepEqual(names(token), everything);
  assert.deepEqual(names(token, { denyUnlock: true }), rest);
  pass(IDLE_MS);
  assert.deepEqual(names(token), rest);
  locks.remove(inner.id);
  assert.deepEqual(names(), rest, 'the parent still hides it');
  db.close();
});

test('a list is not cached when the request unlocked a folder, even with nothing left to hide', async () => {
  const { cat, locks, id, db } = gallery();
  await locks.add('/p/private', '111111');
  const { token } = await locks.unlock('111111', 'local', undefined);
  for (const [t, wanted] of [[token, 'no-store'], [undefined, undefined]] as const) {
    const { res, cache } = reply();
    locks.run(res, t, 'local', false, () => cat.photoPage({ libraryId: id }, 0, 50));
    assert.equal(cache(), wanted);
  }
  db.close();
});

test('paths another program writes to the database are hidden from the next request', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-lists-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { cat, locks, names, db, id } = gallery(path.join(dir, 'library.db'));
  await locks.add('/p/private', '111111');
  assert.deepEqual(names(), ['open', 'private.old', 'private0']);
  // Like an older Rubicon, it has none of the catalog's SQL functions.
  const other = new DatabaseSync(path.join(dir, 'library.db'));
  other.prepare("UPDATE albums SET path = '/p/private/moved' WHERE name = 'open'").run();
  other.prepare("UPDATE albums SET path = '/p//x/../private/odd' WHERE name = 'private0'").run();
  other.close();
  assert.deepEqual(names(), ['private.old']);
  // An album in a library that no longer exists is still checked.
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('UPDATE albums SET library_id = 99 WHERE library_id = ?').run(id);
  const rows = locks.run(reply().res, undefined, 'local', false, () =>
    db.prepare(`SELECT path FROM ${(cat as unknown as { albumsTable(): string }).albumsTable()}`).all());
  assert.deepEqual(rows.map((row) => row.path), ['/p/private.old']);
  db.close();
});

test('locks SQL can’t compare exactly are checked row by row', () => {
  const { cat, locks, db, names } = gallery();
  const lists = () => locks.run(reply().res, undefined, 'local', false, () => (cat as unknown as { photosTable(): string }).photosTable());
  for (const [key, whole] of [['/p/private', false], ['/p/private/', true], ['/p/\ufffd', true], ['/p/\0', true]] as const) {
    db.exec('DELETE FROM locked_folders');
    db.prepare("INSERT INTO locked_folders (path, path_key, pin_hash, added_at) VALUES (?, ?, 'none', 1)").run(key, key);
    (locks as unknown as { load(): void }).load();
    assert.equal(!lists().includes('lock_hidden_paths'), whole, key);
    names();
  }
  // And when the locks and the catalog don't agree which computer this is.
  const other = new Locks(db, { platform: 'darwin' });
  cat.rowFilter = other.filter;
  assert.ok(!other.run(reply().res, undefined, 'local', false, () => (cat as unknown as { photosTable(): string }).photosTable()).includes('lock_hidden_paths'));
  db.close();
});

test('lists look locked rows up by index on every platform', () => {
  for (const platform of PLATFORMS) {
    const db = openDb(':memory:');
    const cat = new Catalog(db, platform);
    const locks = new Locks(db, { platform });
    cat.rowFilter = locks.filter;
    lockPath(db, platform === 'win32' ? 'C:\\a' : '/a', platform);
    (locks as unknown as { load(): void }).load();
    for (const table of Object.keys(TABLES)) {
      const plan = locks.run(reply().res, undefined, 'local', false, () => {
        const visible = (cat as unknown as Record<string, () => string>)[`${table}Table`]();
        return db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${visible}`).all() as { detail: string }[];
      }).map((row) => row.detail);
      const lookups = plan.filter((d) => /^(SCAN|SEARCH) h\b/.test(d));
      assert.equal(lookups.length, 3, plan.join('\n'));
      assert.match(lookups[0], /^SEARCH h USING .*INDEX .*\(library_id=\? AND .*>\? AND .*<\?\)/);
      assert.match(lookups[1], /^SEARCH h USING .*INDEX .*\(library_id=\? AND .*>\? AND .*<\?\)/);
      assert.match(lookups[2], new RegExp(`^SCAN h USING COVERING INDEX ${table}_odd_path_`));
    }
    db.close();
  }
});
