// A scan lets other requests in between the steps of its loops. Nothing that happens in between, to the drive, the
// library or the scanner, may remove a row whose file still exists.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { openDb, type LibraryType } from '../src/db.ts';
import type { ProbeResult } from '../src/ffmpeg.ts';
import { Locks } from '../src/lock.ts';
import { insideOf, isInside, Scanner } from '../src/scanner.ts';
import { asciiStl } from './model-fixtures.ts';

const TYPES: LibraryType[] = ['movies', 'shows', 'photos', 'models'];
const EXT = { movies: 'mkv', shows: 'mkv', photos: 'jpg', models: 'stl' };
const TABLE = { movies: 'items', shows: 'items', photos: 'photos', models: 'models' } as const;
const PROBE = { format: { duration: '100', format_name: 'matroska' }, streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }] } as ProbeResult;
const turn = () => new Promise<void>((r) => setImmediate(r));

/** Small repeatable random numbers. */
function random(seed: number) {
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  return { int: (n: number) => Math.floor(next() * n), pick: <T>(from: readonly T[]) => from[Math.floor(next() * from.length)] };
}

function setup(t: TestContext, { turnMs = 0, probe = async () => PROBE } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-scan-turns-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(':memory:');
  t.after(() => db.close());
  const user = Number(db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('household', '!', 0)").run().lastInsertRowid);
  const catalog = new Catalog(db);
  const locks = new Locks(db);
  const newScanner = (ms = turnMs) => new Scanner(catalog, { probe }, () => false, { pace: { workMs: 1e9, restMs: 0 }, turnMs: ms }, locks);
  const rows = (type: LibraryType) => db.prepare(`SELECT id, path FROM ${TABLE[type]} ORDER BY path`).all().map((r) => ({ ...r }));
  return { dir, db, user, catalog, locks, newScanner, rows };
}

/** Six files in three folders, enough for every loop of a scan to have several steps. */
function fill(root: string, type: LibraryType) {
  const files = [1, 2, 3, 4, 5, 6].map((n) => path.join(root, `Test Show ${n % 3}`, `Test Show ${n % 3} S01E0${n}.${EXT[type]}`));
  for (const file of files) write(file, type);
  return files;
}

function write(file: string, type: LibraryType, more = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, asciiStl() + more);
}

/** Runs one scan, with `events[n]` happening in the nth turn of the event loop after it starts. */
async function scanWith(scanner: Scanner, id: number, events: Record<number, () => unknown>, every?: (n: number) => void) {
  const last = Math.max(...Object.keys(events).map(Number), 0);
  scanner.enqueue([id]);
  let n = 0;
  for (; scanner.status.running || n <= last; n++) {
    await events[n]?.();
    every?.(n);
    await turn();
  }
  return n;
}

test('a drive unplugged or plugged back in at any point of a scan costs no rows', async (t) => {
  for (const type of TYPES) {
    const { dir, catalog, newScanner, rows } = setup(t);
    const drive = path.join(dir, 'Drive');
    const root = path.join(drive, 'Library');
    const files = fill(root, type);
    const lib = catalog.createLibrary('Library', type, [root]);
    const scanner = newScanner();
    const turns = await scanWith(scanner, lib.id, {});
    const before = rows(type);
    assert.equal(before.length, files.length);

    const away = drive + '-away';
    for (const mountPoint of [false, true]) {
      // The drive's folder is gone, or it is an empty mount point.
      const unplug = () => {
        fs.renameSync(drive, away);
        if (mountPoint) fs.mkdirSync(root, { recursive: true });
      };
      const plugIn = () => {
        fs.rmSync(drive, { recursive: true, force: true });
        fs.renameSync(away, drive);
      };
      for (let at = 0; at < turns + 5; at++) {
        for (const back of [1, 4, Infinity]) {
          fs.appendFileSync(files[at % files.length], ' '); // A changed file is read again, while its drive may be away.
          await scanWith(scanner, lib.id, { [at]: unplug, ...(back < Infinity ? { [at + back]: plugIn } : {}) });
          assert.deepEqual(rows(type), before, `${type}: unplugged at turn ${at}, back after ${back}, mount point ${mountPoint}`);
          if (back === Infinity) plugIn();
        }
      }
    }
    await scanWith(scanner, lib.id, {});
    assert.deepEqual(rows(type), before);
    assert.equal(scanner.status.roots[0].state, 'online');
  }
});

test('a file that drops out right after its folder was listed stays; a link to nothing does not', async (t) => {
  for (const type of ['movies', 'photos'] as const) {
    const { dir, catalog, newScanner, rows } = setup(t);
    const root = path.join(dir, 'Library');
    const [flaky, linked, deleted] = fill(root, type);
    const lib = catalog.createLibrary('Library', type, [root]);
    const scanner = newScanner();
    await scanWith(scanner, lib.id, {});
    const before = rows(type);
    fs.rmSync(linked);
    fs.symlinkSync(path.join(dir, 'nothing'), linked);
    fs.rmSync(deleted);
    const stat = fs.promises.stat;
    const mock = t.mock.method(fs.promises, 'stat', async (file: string) => stat(file === flaky ? path.join(dir, 'nothing') : file));
    await scanWith(scanner, lib.id, {});
    mock.mock.restore();
    assert.deepEqual(rows(type), before.filter((r) => r.path !== linked && r.path !== deleted));
  }
});

test('an unreadable folder keeps its files when requests run in between, and deleted files elsewhere go', async (t) => {
  for (const type of TYPES) {
    const { dir, catalog, newScanner, rows } = setup(t);
    const root = path.join(dir, 'Library');
    const files = fill(root, type);
    const lib = catalog.createLibrary('Library', type, [root, path.join(dir, 'Missing Root')]);
    const scanner = newScanner();
    await scanWith(scanner, lib.id, {});
    const before = rows(type);
    const unreadable = path.dirname(files[0]);
    fs.rmSync(files[0]);
    fs.rmSync(files[1]);
    const readdir = fs.promises.readdir;
    const mock = t.mock.method(fs.promises, 'readdir', async (dir: string, options: { withFileTypes: true }) => {
      if (dir === unreadable) throw new Error('Cannot read folder');
      return readdir(dir, options);
    });
    await scanWith(scanner, lib.id, {});
    mock.mock.restore();
    assert.deepEqual(rows(type), before.filter((r) => r.path !== files[1]));
    assert.deepEqual(scanner.status.roots.map((r) => [r.state, r.removed, r.retained]), [['partial', 1, 2], ['offline', 0, 0]]);
  }
});

test('folders edited, or edited and changed back, at any point of a scan remove only what left the library', async (t) => {
  for (const type of ['shows', 'photos'] as const) {
    const { dir, catalog, newScanner, rows } = setup(t);
    const [first, second, added] = ['First', 'Second', 'Added'].map((name) => path.join(dir, name));
    fill(first, type);
    fill(second, type);
    const [extra] = fill(added, type);
    const lib = catalog.createLibrary('Library', type, [first, second]);
    const scanner = newScanner();
    const turns = await scanWith(scanner, lib.id, {});
    const before = rows(type);
    const edit = (...paths: string[]) => () => {
      catalog.updateLibrary(lib.id, 'Library', paths);
      scanner.enqueue([lib.id]);
    };
    for (let at = 0; at < turns; at++) {
      await scanWith(scanner, lib.id, { [at]: edit(first), [at + 3]: edit(first, second) });
      assert.deepEqual(rows(type), before, `${type}: a folder left at turn ${at} and came back`);
      await scanWith(scanner, lib.id, { [at]: edit(first, second, added) });
      assert.ok(rows(type).some((r) => r.path === extra));
      await scanWith(scanner, lib.id, { [at]: edit(first, second) });
      assert.deepEqual(rows(type), before, `${type}: a folder added and removed at turn ${at}`);
    }
    await scanWith(scanner, lib.id, { [turns >> 1]: edit(second) });
    assert.deepEqual(rows(type), before.filter((r) => String(r.path).startsWith(second)));
  }
});

test('folders changed and changed back while one video is probed remove nothing', async (t) => {
  let hold: Promise<void> | undefined;
  const probing = Promise.withResolvers<void>();
  const { dir, catalog, newScanner, rows } = setup(t, { probe: async () => {
    if (hold) probing.resolve();
    await hold;
    return PROBE;
  } });
  const root = path.join(dir, 'Library');
  const files = fill(root, 'movies');
  const lib = catalog.createLibrary('Library', 'movies', [root]);
  const scanner = newScanner();
  await scanWith(scanner, lib.id, {});
  const before = rows('movies');

  const release = Promise.withResolvers<void>();
  hold = release.promise;
  for (const file of files) fs.appendFileSync(file, ' ');
  // Four videos are probed at once. The first to finish finds the folders changed, and the rest find them as they were.
  scanner.enqueue([lib.id]);
  await probing.promise;
  let edited = true;
  t.mock.method(catalog, 'getLibrary', (id: number) => {
    const now = Catalog.prototype.getLibrary.call(catalog, id)!;
    if (!edited || !scanner.status.processed) return now;
    edited = false;
    return { ...now, paths: [root, dir] };
  });
  hold = undefined;
  release.resolve();
  while (scanner.status.running) await turn();
  assert.equal(edited, false);
  assert.deepEqual(rows('movies'), before);
});

test('stopping, scanning again, watching and locking at any point of a scan', async (t) => {
  for (const type of TYPES) {
    const { dir, user, catalog, locks, newScanner, rows } = setup(t);
    const root = path.join(dir, 'Library');
    const files = fill(root, type);
    const lib = catalog.createLibrary('Library', type, [root]);
    const turns = await scanWith(newScanner(), lib.id, {});
    for (let at = 0; at < turns; at++) {
      const before = rows(type);
      const scanner = newScanner();
      await scanWith(scanner, lib.id, { [at]: () => { void scanner.stop(); } });
      assert.deepEqual(rows(type), before, `${type}: stopped at turn ${at}`);

      // One file is really gone, and requests keep coming while the scan finds out.
      const gone = path.join(root, 'Test Show 0', `Deleted Show S02E0${at}.${EXT[type]}`);
      write(gone, type);
      await scanWith(newScanner(), lib.id, {});
      fs.rmSync(gone);
      const busy = newScanner();
      const lock = path.join(root, 'Test Show 1');
      await scanWith(busy, lib.id, { [at]: async () => { await locks.add(lock, '112233'); } }, (n) => {
        if (busy.status.running) busy.enqueue([lib.id]);
        if (TABLE[type] === 'items') for (const row of before) catalog.recordProgress(user, Number(row.id), at + n / 1000 + 1);
      });
      assert.deepEqual(rows(type), before, `${type}: requests from turn ${at}`);
      assert.equal(busy.status.removed, 1);
      assert.doesNotMatch(JSON.stringify([busy.status.errors, busy.status.roots.map((r) => r.reason)]), /Test Show/);
      if (TABLE[type] === 'items') {
        const saved = catalog.watchStateSince(user, 0);
        assert.deepEqual(saved.map((s) => Math.floor(s.position)).filter((p) => p !== at + 1), [], 'every position is the last one saved');
        assert.equal(saved.length, files.length);
      }
      locks.reset();
    }
  }
});

test('a page of files comes from an index, and every row comes once whatever is added or removed between pages', (t) => {
  const { db, catalog, rows } = setup(t);
  const [, lib] = ['Other', 'Library'].map((name) => catalog.createLibrary(name, 'photos', ['/' + name]).id);
  const album = [1, 2].map((id) => catalog.ensureAlbum(id, '/r', '/r'));
  const add = (libraryId: number, file: string) => catalog.upsertPhoto({
    libraryId, albumId: album[libraryId - 1], path: file, size: 1, mtime: 1000, format: 'jpg', width: 1, height: 1, orientation: 1, takenAt: null, camera: null, preview: null,
  });
  const r = random(7);
  const name = () => `/r/${r.pick(['a', 'B', 'é', 'z', '日本', '~'])}${r.int(1e6)}.jpg`;
  catalog.transaction(() => { for (let i = 0; i < 2600; i++) add(1 + i % 2, `${name()}${i}`); });
  const start = catalog.listPhotoFiles(lib);
  const removed = new Set<string>();
  const seen = new Map<string, number>();
  for (let after: string | undefined = '', page = 0; after !== undefined; page++) {
    const files = catalog.filesAfter('photos', lib, after);
    for (const file of files) {
      assert.ok(!seen.has(file.path), 'came twice');
      seen.set(file.path, file.id);
    }
    after = files.at(-1)?.path;
    catalog.transaction(() => {
      for (let i = 0; i < 40; i++) add(lib, `${name()}new${page}-${i}`);
      for (const row of r.pick([rows('photos').slice(0, 30), rows('photos').slice(-30)])) {
        db.prepare('DELETE FROM photos WHERE id = ?').run(Number(row.id));
        removed.add(String(row.path));
      }
    });
  }
  for (const [file, row] of start) if (!removed.has(file)) assert.equal(seen.get(file), row.id);
  for (const file of seen.keys()) assert.ok(start.has(file) || file.includes('new'));

  for (const table of ['items', 'photos', 'models']) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id, path, size, mtime FROM ${table} WHERE library_id = ? AND path > ? ORDER BY path LIMIT 500`).all(1, '');
    assert.match(String(plan[0].detail), new RegExp(`SEARCH ${table} USING INDEX \\S+ \\(library_id=\\? AND path>\\?\\)`));
    assert.equal(plan.length, 1, 'no sort');
  }
});

test('random changes end the same with requests in between as in one go', async (t) => {
  const r = random(2024);
  for (const type of TYPES) {
    const { dir, ...busy } = setup(t);
    const calm = setup(t, { turnMs: Infinity });
    const roots = ['One', 'Two', 'Two/Inner'].map((name) => path.join(dir, name));
    for (const root of roots) fill(root, type);
    const sides = [busy, calm].map((side) => ({ ...side, scanner: side.newScanner(), id: side.catalog.createLibrary('Library', type, roots).id }));
    const file = () => path.join(r.pick(roots), `Test Show ${r.int(4)}`, r.pick(['', 'Season 1']), `Test Show S01E0${r.int(9)}.${EXT[type]}`);
    for (let round = 0; round < 12; round++) {
      for (let i = 0; i < 6; i++) {
        const target = file();
        if (r.int(3)) write(target, type, ' '.repeat(r.int(3)));
        else fs.rmSync(r.pick([target, path.dirname(target)]), { recursive: true, force: true });
      }
      if (!r.int(4)) fs.rmSync(r.pick(roots), { recursive: true, force: true });
      const [a, b] = await Promise.all(sides.map(async ({ db, scanner, id }) => {
        await scanWith(scanner, id, {});
        const more = TABLE[type] === 'items' ? ', title, season, episode, (SELECT title FROM series WHERE id = series_id) AS parent' : ', (SELECT path FROM albums WHERE id = album_id) AS parent';
        return {
          files: db.prepare(`SELECT path, size, mtime${more} FROM ${TABLE[type]} ORDER BY path`).all(),
          groups: db.prepare(TABLE[type] === 'items' ? 'SELECT title AS name FROM series ORDER BY 1' : 'SELECT path, root FROM albums ORDER BY 1').all(),
          roots: scanner.status.roots.map(({ lastAttemptAt, lastSuccessAt, ...root }) => root),
        };
      }));
      assert.deepEqual(a, b, `${type}, round ${round}`);
    }
  }
});

test('insideOf answers as isInside for clean and odd paths of every system', () => {
  const parts = ['a', 'A', 'b', 'bc', 'B C', '..a', 'a.', 'é', 'e\u0301', 'É', 'İ', 'Σ', 'ς', '日本', '.', '..', '', 'c:', '?', 'a:b', 'x\\y', 'x/y'];
  const starts = {
    posix: ['/', '//', '', './', '../', '/a/', 'C:\\'],
    win32: ['C:\\', 'c:\\', 'D:\\', 'C:/', 'C:', '\\', '/', '', '\\\\srv\\share\\', '\\\\SRV\\Share\\', '\\\\srv\\share2\\', '\\\\srv\\', '//srv/share/', '\\\\?\\C:\\', '\\\\?\\UNC\\srv\\share\\', '\\\\.\\C:\\'],
  };
  const r = random(99);
  for (const kind of ['posix', 'win32'] as const) {
    const p = path[kind];
    const make = (from: string, count: number) => from + Array.from({ length: count }, () => r.pick(parts)).join(r.int(8) ? p.sep : '/') + r.pick(['', '', '', p.sep]);
    let inside = 0;
    for (let i = 0; i < 60_000; i++) {
      const root = make(r.pick(starts[kind]), r.int(3));
      const file = r.int(2) ? make(root + p.sep, r.int(3)) : make(r.pick(starts[kind]), 1 + r.int(4));
      const expected = isInside(root, file, p);
      if (expected) inside++;
      assert.equal(insideOf(root, p)(file), expected, `${kind}: ${JSON.stringify([root, file])}`);
    }
    assert.ok(inside > 5000, 'both answers were tried');
  }

  const cases: [keyof typeof starts, string, string, boolean][] = [
    ['posix', '/a/b', '/a/b/c.mkv', true], ['posix', '/a/b/', '/a/b/c.mkv', true], ['posix', '/a/b', '/a/bc/d.mkv', false],
    ['posix', '/a/b', '/a/b', false], ['posix', '/a/b', '/a/b/', false], ['posix', '/a/b', '/a/B/c.mkv', false],
    ['posix', '/a/b', '/a/b/../c.mkv', false], ['posix', '/a/b', '/a//b/c.mkv', true], ['posix', '/', '/c.mkv', true],
    ['posix', '/Volumes/é', '/Volumes/e\u0301/c.mkv', false], ['posix', '/a/b', '/a/b/..c.mkv', true],
    ['win32', 'C:\\a', 'c:\\A\\c.mkv', true], ['win32', 'C:\\a', 'D:\\a\\c.mkv', false], ['win32', 'C:\\', 'C:\\c.mkv', true],
    ['win32', 'C:\\a', 'C:\\ab\\c.mkv', false], ['win32', 'C:\\a', 'C:/a/c.mkv', true], ['win32', 'C:\\É', 'C:\\é\\c.mkv', true],
    ['win32', '\\\\srv\\share', '\\\\SRV\\share\\c.mkv', true], ['win32', '\\\\srv\\share', '\\\\srv\\share2\\c.mkv', false],
    ['win32', '\\\\?\\C:\\a', '\\\\?\\C:\\a\\c.mkv', true], ['win32', 'C:\\a', '\\\\?\\C:\\a\\c.mkv', false],
  ];
  for (const [kind, root, file, expected] of cases) {
    assert.equal(isInside(root, file, path[kind]), expected, `isInside ${root} ${file}`);
    assert.equal(insideOf(root, path[kind])(file), expected, `insideOf ${root} ${file}`);
  }
});
