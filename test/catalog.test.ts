// Catalog and scanner without ffmpeg: synthetic empty files, a fake probe and a scratch database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { Catalog, ensureCatalogTables } from '../src/catalog.ts';
import { openDb, SCHEMA_VERSION } from '../src/db.ts';
import type { ProbeResult } from '../src/ffmpeg.ts';
import { Scanner } from '../src/scanner.ts';
import { nextEpisode } from '../src/catalog.ts';
import type { LibraryType } from '../src/db.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-catalog-'));
const databases: ReturnType<typeof openDb>[] = [];
after(() => {
  for (const db of databases) db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const PROBE: ProbeResult = {
  format: { duration: '100', bit_rate: '1000', format_name: 'matroska' },
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
    { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'eng' } },
  ],
} as ProbeResult;
const fakeFfmpeg = { probe: async () => PROBE };

function touch(...parts: string[]) {
  const file = path.join(...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

function setup(name: string) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const db = openDb(path.join(dir, 'library.db'));
  databases.push(db);
  const user = Number(db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('household', '!', 0)").run().lastInsertRowid);
  const catalog = new Catalog(db);
  const scanner = new Scanner(catalog, fakeFfmpeg);
  const scan = async (id: number) => {
    scanner.enqueue([id]);
    await scanner.idle();
    return scanner.status;
  };
  return { dir, db, user, catalog, scanner, scan };
}

test('a scan keeps indexing readable entries when one directory entry cannot be classified', async (t) => {
  const { dir, user, catalog, scan } = setup('partial-directory');
  const root = path.join(dir, 'Movies');
  const blocked = path.join(root, 'Unavailable');
  touch(blocked, 'Existing Film (2020).mkv');
  const lib = catalog.createLibrary('Test Movies', 'movies', [root]);
  await scan(lib.id);
  const existing = catalog.browseLibrary(user, lib.id)!.items![0];
  touch(root, 'New Film', 'New Film (2021).mkv');

  const { readdir, lstat } = fs.promises;
  const error = Object.assign(new Error('Entry metadata is unavailable'), { code: 'EACCES', syscall: 'lstat' });
  t.mock.method(fs.promises, 'readdir', (folder: fs.PathLike, options?: { withFileTypes: true }) =>
    folder === root && options?.withFileTypes ? Promise.reject(error) : options ? readdir(folder, options) : readdir(folder));
  t.mock.method(fs.promises, 'lstat', (entry: fs.PathLike) => entry === blocked ? Promise.reject(error) : lstat(entry));

  const status = await scan(lib.id);
  assert.equal(status.added, 1);
  assert.equal(status.removed, 0);
  assert.deepEqual(status.errors, ['Some entries in a library folder could not be read.']);
  assert.equal(status.roots[0]?.state, 'partial');
  assert.equal(status.roots[0]?.retained, 1);
  const items = catalog.browseLibrary(user, lib.id)!.items!;
  assert.deepEqual(items.map((item) => item.title), ['Existing Film', 'New Film']);
  assert.equal(items[0]?.id, existing.id);
});

test('episodes, next up and series artwork use one episode order', async (t) => {
  const { dir, user, catalog, scan } = setup('order');
  const show = path.join(dir, 'Shows', 'Test Show (2001)');
  touch(show, 'Season 1', 'Test Show S01E02.mkv');
  touch(show, 'Season 1', 'Test Show S01E01.mkv');
  touch(show, 'Season 1', 'Test Show - Behind the Scenes.mkv'); // season from the folder, no episode number
  touch(show, 'Season 2', 'Test Show S02E01.mkv');

  const lib = catalog.createLibrary('Shows', 'shows', [path.join(dir, 'Shows')]);
  const readdir = t.mock.method(fs, 'readdirSync');
  const status = await scan(lib.id);
  assert.deepEqual(status.errors, []);
  assert.equal(status.added, 4);

  const browse = catalog.browseLibrary(user, lib.id)!;
  assert.equal(browse.series!.length, 1);
  const seriesId = browse.series![0].id;
  assert.equal(browse.series![0].seasons, 2);

  const detail = catalog.getSeriesDetail(user, seriesId)!;
  const codes = detail.episodes.map((e) => `${e.season}x${e.episode}`);
  assert.deepEqual(codes, ['1x1', '1x2', '1xnull', '2x1']);
  assert.equal(detail.nextUp?.id, detail.episodes[0].id);

  // Artwork falls back to the first episode in that same order, not the unnumbered extra.
  const art = catalog.findSeriesImageSource(seriesId)!;
  assert.equal(art.posterPath, null);
  assert.equal(art.firstEpisode?.id, detail.episodes[0].id);
  assert.equal(catalog.findSeriesImageSource(seriesId + 999), null);

  const item = catalog.getItemDetail(user, detail.episodes[1].id)!;
  assert.equal(item.previous?.id, detail.episodes[0].id);
  assert.equal(item.next?.id, detail.episodes[2].id);
  assert.equal(item.libraryName, 'Shows');
  assert.equal(detail.series.libraryName, 'Shows');
  assert.equal(item.media.video?.height, 1080);
  assert.equal(item.media.audio[0].language, 'eng');

  const poster = touch(show, 'POSTER.JPG');
  await scan(lib.id);
  assert.equal(catalog.findSeriesImageSource(seriesId)?.posterPath, poster);
  assert.equal(readdir.mock.calls.filter(({ arguments: [directory] }) => directory === show).length, 0);
});

test('progress, continue watching, next up and watched state', async () => {
  const { dir, user, catalog, scan } = setup('watch');
  const show = path.join(dir, 'Shows', 'Test Show');
  touch(show, 'Season 1', 'Test Show S01E01.mkv');
  touch(show, 'Season 1', 'Test Show S01E02.mkv');
  touch(show, 'Season 2', 'Test Show S02E01.mkv');
  const lib = catalog.createLibrary('Shows', 'shows', [path.join(dir, 'Shows')]);
  await scan(lib.id);
  const seriesId = catalog.browseLibrary(user, lib.id)!.series![0].id;
  const [e1, e2, e3] = catalog.episodesOf(user, seriesId);

  assert.deepEqual(catalog.recordProgress(user, e1.id, 30), { watched: false, position: 30 });
  assert.deepEqual(catalog.getHome(user).continueWatching.map((i) => i.id), [e1.id]);

  // 90% through counts as finished and leaves Continue Watching for Next Up.
  assert.deepEqual(catalog.recordProgress(user, e1.id, 95), { watched: true, position: 0 });
  let home = catalog.getHome(user);
  assert.deepEqual(home.continueWatching, []);
  assert.deepEqual(home.nextUp.map((i) => i.id), [e2.id]);

  assert.deepEqual(catalog.setSeriesWatched(user, seriesId, true, 1), { watched: true, count: 2 });
  home = catalog.getHome(user);
  assert.deepEqual(home.nextUp.map((i) => i.id), [e3.id]);
  assert.equal(catalog.browseLibrary(user, lib.id, 'unwatched')!.series![0].watched, 2);

  // Next up follows the last watched episode, so unmarking an earlier one doesn't send you back.
  assert.deepEqual(catalog.setItemWatched(user, e1.id, false), { watched: false });
  assert.equal(catalog.getSeriesDetail(user, seriesId)!.nextUp?.id, e3.id);
  catalog.setSeriesWatched(user, seriesId, false);
  assert.equal(catalog.getSeriesDetail(user, seriesId)!.nextUp?.id, e1.id);

  assert.equal(catalog.recordProgress(user, 9999, 10), null);
  assert.equal(catalog.setItemWatched(user, 9999, true), null);
});

test('reset shows do not crowd out an in-progress series from Next Up', async () => {
  const { dir, db, user, catalog, scan } = setup('next-up-resets');
  const root = path.join(dir, 'Shows');
  const first = touch(root, 'Test Show', 'S01E01.mkv');
  const next = touch(root, 'Test Show', 'S01E02.mkv');
  const resetFiles = Array.from({ length: 20 }, (_, index) =>
    touch(root, `Reset Show ${index + 1}`, 'S01E01.mkv'));
  const lib = catalog.createLibrary('Shows', 'shows', [root]);
  await scan(lib.id);

  const files = catalog.listLibraryFiles(lib.id);
  const firstId = files.get(first)!.id;
  catalog.setItemWatched(user, firstId, true);
  db.prepare('UPDATE progress SET updated_at = 1 WHERE user_id = ? AND item_id = ?').run(user, firstId);
  for (const file of resetFiles) catalog.setItemWatched(user, files.get(file)!.id, false);

  assert.deepEqual(catalog.getHome(user).nextUp.map((item) => item.id), [files.get(next)!.id]);
});

test('a rescan keeps items on an unplugged drive and drops files deleted from reachable ones', async () => {
  const { dir, user, catalog, scan } = setup('offline');
  const driveA = path.join(dir, 'DriveA');
  const driveB = path.join(dir, 'DriveB');
  touch(driveA, 'Test Movie (2001)', 'Test Movie (2001).mkv');
  const gone = touch(driveA, 'Other Movie (2002)', 'Other Movie (2002).mkv');
  touch(driveB, 'Third Movie (2003)', 'Third Movie (2003).mkv');
  const lib = catalog.createLibrary('Movies', 'movies', [driveA, driveB]);
  await scan(lib.id);
  assert.equal(catalog.browseLibrary(user, lib.id)!.items!.length, 3);

  fs.rmSync(gone);
  fs.rmSync(driveB, { recursive: true });
  const status = await scan(lib.id);
  assert.equal(status.removed, 1);
  assert.equal(status.errors.length, 1); // DriveB could not be opened
  const titles = catalog.browseLibrary(user, lib.id)!.items!.map((i) => i.title).sort();
  assert.deepEqual(titles, ['Test Movie', 'Third Movie']);
  const movies = catalog.browseLibrary(user, lib.id)!.items!;
  assert.equal(catalog.getItemDetail(user, movies[0].id)!.previous, null);
  assert.equal(catalog.getItemDetail(user, movies[0].id)!.next?.id, movies[1].id);
  assert.equal(catalog.getItemDetail(user, movies[1].id)!.previous?.id, movies[0].id);
  assert.equal(catalog.getItemDetail(user, movies[1].id)!.next, null);
  assert.ok(catalog.getLibrary(lib.id)!.lastScanAt);

  catalog.updateLibrary(lib.id, lib.name, [driveA]);
  assert.equal((await scan(lib.id)).removed, 1);
  assert.deepEqual(catalog.browseLibrary(user, lib.id)!.items!.map((item) => item.title), ['Test Movie']);
});

test('a remembered mount going offline keeps a single item and is rescanned when it reconnects', async (t) => {
  const { dir, user, catalog, scanner, scan } = setup('mount-reconnect');
  const drive = path.join(dir, 'Mount');
  const film = touch(drive, 'Movies', 'Test Movie.mkv');
  const root = path.dirname(film);
  const lib = catalog.createLibrary('Movies', 'movies', [root]);
  const stat = fs.promises.stat;
  let connected = true;
  t.mock.method(fs.promises, 'stat', async (file: string) => {
    const result = await stat(file);
    if (connected && (file === root || file === drive)) result.dev++;
    return result;
  });
  await scan(lib.id);
  assert.equal(catalog.rootMounts(lib.id).get(root), drive);
  const { id } = catalog.listLibraryFiles(lib.id).get(film)!;
  catalog.recordProgress(user, id, 30);

  // The old mount point still contains a folder, so existsSync alone can't tell the drive is gone.
  fs.renameSync(drive, drive + '.detached');
  touch(root, 'Placeholder.txt');
  connected = false;
  await scanner.checkConnections();
  await scanner.idle();
  assert.equal(catalog.listRootScans(lib.id)[0].state, 'offline');
  assert.equal(catalog.getItemDetail(user, id)?.position, 30);

  fs.rmSync(drive, { recursive: true });
  fs.renameSync(drive + '.detached', drive);
  connected = true;
  await scanner.checkConnections();
  await scanner.idle();
  assert.equal(catalog.listRootScans(lib.id)[0].state, 'online');
  assert.equal(catalog.listLibraryFiles(lib.id).get(film)?.id, id);
  assert.equal(catalog.getItemDetail(user, id)?.position, 30);
});

test('organizing loose episodes moves sidecars and preserves item IDs without overwriting a destination', async () => {
  const { dir, user, catalog, scan } = setup('show-organization');
  const root = path.join(dir, 'Shows');
  const file = touch(root, 'Test.Show.S01E02.mkv');
  const subtitle = touch(root, 'Test.Show.S01E02.en.srt');
  const season = touch(root, 'Test Show', 'Season 1', 'Test.Show.S01E01.mkv');
  const conflict = touch(root, 'Test.Show.S01E03.mkv');
  const destination = touch(root, 'Test Show', 'Test.Show.S01E03.mkv');
  fs.writeFileSync(destination, 'existing');
  const lib = catalog.createLibrary('Shows', 'shows', [root]);
  await scan(lib.id);
  const { id } = catalog.listLibraryFiles(lib.id).get(file)!;
  catalog.recordProgress(user, id, 30);

  const organizer = new Scanner(catalog, fakeFfmpeg, () => true);
  organizer.enqueue([lib.id]);
  await organizer.idle();
  const organized = path.join(root, 'Test Show', path.basename(file));
  assert.ok(fs.existsSync(organized));
  assert.ok(fs.existsSync(path.join(root, 'Test Show', path.basename(subtitle))));
  assert.ok(!fs.existsSync(file) && !fs.existsSync(subtitle));
  assert.equal(catalog.listLibraryFiles(lib.id).get(organized)?.id, id);
  assert.equal(catalog.getItemDetail(user, id)?.position, 30);
  assert.equal(catalog.getItemDetail(user, id)?.media.subtitles.length, 1);
  assert.ok(fs.existsSync(season) && fs.existsSync(conflict));
  assert.equal(fs.readFileSync(destination, 'utf8'), 'existing');
});

test('editing folders during a scan retries with the latest folders before removing entries', async (t) => {
  const { dir, user, catalog, scanner, scan } = setup('edit-folders');
  const first = path.join(dir, 'First');
  const second = path.join(dir, 'Second');
  const added = path.join(dir, 'Added');
  const original = touch(first, 'Test Movie.mkv');
  touch(second, 'Other Movie.mkv');
  const newMovie = touch(added, 'New Movie.mkv');
  const lib = catalog.createLibrary('Movies', 'movies', [first, second]);
  await scan(lib.id);
  const { id } = catalog.listLibraryFiles(lib.id).get(original)!;
  catalog.recordProgress(user, id, 30);

  const readdir = fs.promises.readdir;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.mock.method(fs.promises, 'readdir', async (directory: string, options: { withFileTypes: true }) => {
    if (directory === second) {
      entered.resolve();
      await resume.promise;
    }
    return readdir(directory, options);
  });
  catalog.updateLibrary(lib.id, lib.name, [second]);
  scanner.enqueue([lib.id]);
  await entered.promise;
  catalog.updateLibrary(lib.id, lib.name, [second, first, added]);
  scanner.enqueue([lib.id]);
  resume.resolve();
  await scanner.idle();

  assert.ok(catalog.listLibraryFiles(lib.id).has(newMovie));
  assert.equal(catalog.getItemDetail(user, id)?.position, 30);
});

test('a rescan keeps items in an unreadable folder and removes missing items elsewhere', async (t) => {
  const { dir, catalog, scan } = setup('unreadable');
  const root = path.join(dir, 'Movies');
  const folder = path.join(root, 'Offline Folder');
  const offline = touch(folder, 'Test Movie.mkv');
  const gone = touch(root, 'Other Movie.mkv');
  const lib = catalog.createLibrary('Movies', 'movies', [root]);
  await scan(lib.id);
  const original = catalog.listLibraryFiles(lib.id).get(offline);
  assert.ok(original);

  const { readdir, opendir } = fs.promises;
  const denied = Object.assign(new Error('Cannot read folder'), { code: 'EACCES' });
  const readMock = t.mock.method(fs.promises, 'readdir', async (directory: string, options: { withFileTypes: true }) => {
    if (directory === folder) throw denied;
    return readdir(directory, options);
  });
  const openMock = t.mock.method(fs.promises, 'opendir', async (directory: fs.PathLike) => {
    if (directory === folder) throw denied;
    return opendir(directory);
  });
  fs.rmSync(gone);
  const status = await scan(lib.id);
  assert.equal(status.errors.length, 1);
  assert.equal(status.removed, 1);
  assert.deepEqual([...catalog.listLibraryFiles(lib.id)], [[offline, original]]);

  readMock.mock.restore();
  openMock.mock.restore();
  fs.rmSync(offline);
  assert.equal((await scan(lib.id)).removed, 1);
});

test('a rescan preserves playback progress when a video cannot be statted', async (t) => {
  const { dir, user, catalog, scan } = setup('unreadable-file');
  const root = path.join(dir, 'Movies');
  const unreadable = touch(root, 'Test Movie.mkv');
  const gone = touch(root, 'Other Movie.mkv');
  const lib = catalog.createLibrary('Movies', 'movies', [root]);
  await scan(lib.id);
  const { id } = catalog.listLibraryFiles(lib.id).get(unreadable)!;
  catalog.recordProgress(user, id, 30);

  const stat = fs.promises.stat;
  const mock = t.mock.method(fs.promises, 'stat', async (file: string) => {
    if (file === unreadable) throw Object.assign(new Error('Temporary I/O error'), { code: 'EIO' });
    return stat(file);
  });
  fs.rmSync(gone);
  const status = await scan(lib.id);
  assert.equal(status.errors.length, 1);
  assert.equal(status.removed, 1);
  assert.equal(catalog.getItemDetail(user, id)?.position, 30);

  mock.mock.restore();
  fs.rmSync(unreadable);
  assert.equal((await scan(lib.id)).removed, 1);
});

test('series with no episodes left are removed, and sidecar subtitles refresh without a re-probe', async () => {
  const { dir, user, catalog, scan } = setup('sidecars');
  const root = path.join(dir, 'Shows');
  const ep = touch(root, 'Test Show', 'Test Show S01E01.mkv');
  const other = touch(root, 'Old Show', 'Old Show S01E01.mkv');
  const lib = catalog.createLibrary('Shows', 'shows', [root]);
  await scan(lib.id);
  assert.equal(catalog.listLibraries()[0].count, 2);

  fs.rmSync(path.dirname(other), { recursive: true });
  touch(root, 'Test Show', 'Test Show S01E01.en.srt');
  touch(root, 'Test Show', 'Test Show S01E010.fr.srt');
  await scan(lib.id);
  assert.equal(catalog.listLibraries()[0].count, 1);
  const id = catalog.search(user, 'Test Show').series[0].id;
  const [only] = catalog.episodesOf(user, id);
  const subs = catalog.getItemDetail(user, only.id)!.media.subtitles;
  assert.deepEqual(subs.map((s) => [s.key, s.language, s.external]), [['x0', 'en', true]]);
  assert.equal(catalog.findItem(only.id)!.path, ep);
});

test('movie artwork uses the scan listing and prefers a file-specific poster', async (t) => {
  const { dir, catalog, scan } = setup('movie-artwork');
  const root = path.join(dir, 'Movies');
  const folder = path.join(root, 'Test Movie');
  const first = touch(folder, 'Test Movie.mkv');
  const second = touch(folder, 'Other Movie.mkv');
  const poster = touch(folder, 'TEST MOVIE-POSTER.JPG');
  const fallback = touch(folder, 'folder.png');
  const lib = catalog.createLibrary('Movies', 'movies', [root]);
  const readdir = t.mock.method(fs, 'readdirSync');

  await scan(lib.id);

  const files = catalog.listLibraryFiles(lib.id);
  assert.equal(catalog.findImageSource(files.get(first)!.id)?.poster_path, poster);
  assert.equal(catalog.findImageSource(files.get(second)!.id)?.poster_path, fallback);
  assert.equal(readdir.mock.calls.filter(({ arguments: [directory] }) => directory === folder).length, 0);
});

test('sidecar subtitles attach to the longest matching video name', async () => {
  const { dir, user, catalog, scan } = setup('subtitle-ownership');
  const root = path.join(dir, 'Movies');
  const movie = touch(root, 'Test Movie.mkv');
  const sequel = touch(root, 'Test Movie 2.mkv');
  touch(root, 'Test Movie.en.srt');
  touch(root, 'Test Movie 2.fr.forced.srt');
  const lib = catalog.createLibrary('Movies', 'movies', [root]);

  await scan(lib.id);

  const files = catalog.listLibraryFiles(lib.id);
  const tracks = (file: string) => catalog.getItemDetail(user, files.get(file)!.id)!.media.subtitles;
  assert.deepEqual(tracks(movie).map((s) => s.language), ['en']);
  assert.deepEqual(tracks(sequel).map((s) => [s.language, s.forced]), [['fr', true]]);
});

test('getItemDetail O(1) neighbors handle movie ties, null seasons/episodes, and unnumbered extras', async () => {
  const { dir, user, catalog, scan } = setup('neighbors');
  const shows = path.join(dir, 'Shows', 'Test Show');
  touch(shows, 'Season 1', 'Test Show S01E01.mkv');
  touch(shows, 'Season 1', 'Test Show S01E02.mkv');
  touch(shows, 'Season 1', 'Test Show - Alpha Extra.mkv');
  touch(shows, 'Season 1', 'Test Show - Beta Extra.mkv');
  touch(shows, 'Season 2', 'Test Show S02E01.mkv');
  touch(shows, 'Unnumbered Bonus.mkv');
  const showLib = catalog.createLibrary('Shows', 'shows', [path.join(dir, 'Shows')]);
  await scan(showLib.id);

  const seriesId = catalog.browseLibrary(user, showLib.id)!.series![0].id;
  const eps = catalog.episodesOf(user, seriesId);
  assert.equal(eps.length, 6);
  for (let i = 0; i < eps.length; i++) {
    const d = catalog.getItemDetail(user, eps[i].id)!;
    assert.equal(d.previous?.id ?? null, i > 0 ? eps[i - 1].id : null, `episode ${i} previous`);
    assert.equal(d.next?.id ?? null, i + 1 < eps.length ? eps[i + 1].id : null, `episode ${i} next`);
  }

  // Movies with identical sort_title tie-break by id.
  const movies = path.join(dir, 'Movies');
  touch(movies, 'A', 'Same Title.mkv');
  touch(movies, 'B', 'Same Title.mkv');
  touch(movies, 'C', 'Zebra.mkv');
  const movieLib = catalog.createLibrary('Movies', 'movies', [movies]);
  await scan(movieLib.id);
  const list = catalog.browseLibrary(user, movieLib.id)!.items!;
  assert.equal(list.length, 3);
  for (let i = 0; i < list.length; i++) {
    const d = catalog.getItemDetail(user, list[i].id)!;
    assert.equal(d.previous?.id ?? null, i > 0 ? list[i - 1].id : null, `movie ${i} previous`);
    assert.equal(d.next?.id ?? null, i + 1 < list.length ? list[i + 1].id : null, `movie ${i} next`);
  }
});

test('denormalized audio_languages, hdr, and has_subs stay accurate on scan, sidecar refresh, and migration', async () => {
  const { dir, db, user, catalog } = setup('denorm');
  const root = path.join(dir, 'Movies');
  const film = touch(root, 'HDR Film (2024).mkv');
  const hdrProbe: ProbeResult = {
    format: { duration: '120', bit_rate: '5000', format_name: 'matroska' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, color_transfer: 'smpte2084' },
      { index: 1, codec_type: 'audio', codec_name: 'ac3', channels: 6, tags: { language: 'jpn' } },
      { index: 2, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'eng' } },
      { index: 3, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'jpn' } },
    ],
  };
  const scanner = new Scanner(catalog, { probe: async () => hdrProbe });
  const lib = catalog.createLibrary('Movies', 'movies', [root]);
  scanner.enqueue([lib.id]);
  await scanner.idle();

  let [item] = catalog.browseLibrary(user, lib.id)!.items!;
  assert.deepEqual(item.languages, ['jpn', 'eng']);
  assert.equal(item.hdr, true);
  assert.equal(item.hasSubs, false);

  // Adding a sidecar subtitle flips has_subs to true without re-probing; removing it flips it back to false.
  const srt = touch(root, 'HDR Film (2024).en.srt');
  scanner.enqueue([lib.id]);
  await scanner.idle();
  [item] = catalog.browseLibrary(user, lib.id)!.items!;
  assert.equal(item.hasSubs, true);

  // listLibraryFiles exposes scanner state fields.
  const fileState = catalog.listLibraryFiles(lib.id).get(film)!;
  assert.equal(fileState.title, 'HDR Film');
  assert.equal(fileState.year, 2024);
  assert.ok(fileState.external_subs?.includes('HDR Film (2024).en.srt'));

  fs.rmSync(srt);
  scanner.enqueue([lib.id]);
  await scanner.idle();
  [item] = catalog.browseLibrary(user, lib.id)!.items!;
  assert.equal(item.hasSubs, false);

  // Verify migration v4 -> v5 backfills audio_languages, hdr, and has_subs from existing probe_json / external_subs.
  const migFile = path.join(dir, 'v4.db');
  const legacy = new DatabaseSync(migFile);
  legacy.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, device TEXT);
    CREATE TABLE libraries (id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('movies','shows','photos','models')), paths TEXT NOT NULL, created_at INTEGER NOT NULL, last_scan_at INTEGER, whole_computer INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE series (id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL, title TEXT NOT NULL, sort_title TEXT NOT NULL, year INTEGER, folder TEXT, poster_path TEXT, added_at INTEGER NOT NULL);
    CREATE TABLE items (id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL, series_id INTEGER, kind TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, title TEXT NOT NULL, sort_title TEXT NOT NULL, year INTEGER, season INTEGER, episode INTEGER, duration REAL, container TEXT, video_codec TEXT, audio_codec TEXT, width INTEGER, height INTEGER, bitrate INTEGER, probe_json TEXT, external_subs TEXT NOT NULL DEFAULT '[]', poster_path TEXT, added_at INTEGER NOT NULL);
    CREATE TABLE progress (user_id INTEGER NOT NULL, item_id INTEGER NOT NULL, position REAL NOT NULL DEFAULT 0, watched INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, change_seq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, item_id));
    INSERT INTO users VALUES (1, 'home', '!', 1, 1);
    INSERT INTO libraries VALUES (1, 'Movies', 'movies', '["/m"]', 1, NULL, 0);
    INSERT INTO items (id, library_id, kind, path, size, mtime, title, sort_title, probe_json, external_subs, added_at)
      VALUES (1, 1, 'movie', '/m/hdr.mkv', 10, 1, 'HDR', 'hdr',
        '{"streams":[{"index":0,"codec_type":"video","color_transfer":"arib-std-b67"},{"index":1,"codec_type":"audio","tags":{"language":"fra"}},{"index":2,"codec_type":"subtitle"}]}',
        '[]', 1);
    PRAGMA user_version = 4;
  `);
  legacy.close();

  const migrated = openDb(migFile);
  databases.push(migrated);
  assert.equal((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  const backfilled = migrated.prepare('SELECT audio_languages, hdr, has_subs FROM items WHERE id = 1').get() as {
    audio_languages: string; hdr: number; has_subs: number;
  };
  assert.deepEqual({ ...backfilled }, { audio_languages: '["fra"]', hdr: 1, has_subs: 1 });
  // Ensure unused db lint isn't triggered; verify summary columns exist on fresh DB too.
  assert.ok(db.prepare('SELECT audio_languages, hdr, has_subs FROM items LIMIT 1').get());
});

test('albums cover CTE, photoDetail neighbor mtimes, and nested Catalog.transaction()', () => {
  const { user, catalog } = setup('gallery-and-tx');
  const lib = catalog.createLibrary('Photos', 'photos', ['/p']);
  const albumA = catalog.ensureAlbum(lib.id, '/p', '/p/Trip');
  const albumB = catalog.ensureAlbum(lib.id, '/p', '/p/Other');

  // Batch writes inside nested transactions, rolling back an inner savepoint without aborting the outer tx.
  catalog.transaction(() => {
    catalog.upsertPhoto({
      libraryId: lib.id, albumId: albumA, path: '/p/Trip/a.jpg', size: 10, mtime: 1000, format: 'jpg',
      width: 100, height: 100, orientation: 1, takenAt: 100, camera: null, preview: null,
    });
    catalog.upsertPhoto({
      libraryId: lib.id, albumId: albumA, path: '/p/Trip/b.jpg', size: 20, mtime: 2000, format: 'jpg',
      width: 100, height: 100, orientation: 1, takenAt: 200, camera: null, preview: null,
    });
    catalog.upsertPhoto({
      libraryId: lib.id, albumId: albumB, path: '/p/Other/c.jpg', size: 30, mtime: 3000, format: 'jpg',
      width: 100, height: 100, orientation: 1, takenAt: 300, camera: null, preview: null,
    });
    assert.throws(() => {
      catalog.transaction(() => {
        catalog.upsertPhoto({
          libraryId: lib.id, albumId: albumB, path: '/p/Other/rolled-back.jpg', size: 1, mtime: 4000, format: 'jpg',
          width: 10, height: 10, orientation: 1, takenAt: 400, camera: null, preview: null,
        });
        throw new Error('inner rollback');
      });
    }, /inner rollback/);
  });

  const browse = catalog.browseLibrary(user, lib.id)!;
  assert.equal(browse.allPhotos!.count, 3);
  const trip = browse.albums!.find((a) => a.id === albumA)!;
  const page = catalog.photoPage({ albumId: albumA }, 0, 10).photos;
  assert.equal(page.length, 2);
  // Cover is the newest photo in the album (b.jpg, mtime=2000).
  assert.equal(trip.cover, `/api/photos/${page[1].id}/thumb?v=2000`);

  const first = catalog.photoDetail(page[0].id, 'album')!;
  assert.equal(first.previous, null);
  assert.equal(first.previousMtime, null);
  assert.equal(first.next, page[1].id);
  assert.equal(first.nextMtime, 2000);

  const second = catalog.photoDetail(page[1].id, 'album')!;
  assert.equal(second.previous, page[0].id);
  assert.equal(second.previousMtime, 1000);
  assert.equal(second.next, null);
  assert.equal(second.nextMtime, null);

  // In 'all' scope (newest first: c -> b -> a), b's previous is c (3000) and next is a (1000).
  const inAll = catalog.photoDetail(page[1].id, 'all')!;
  assert.equal(inAll.previousMtime, 3000);
  assert.equal(inAll.nextMtime, 1000);
});

test('search reads titles from an index and Home the newest rows, not every item', () => {
  const { db, user, catalog } = setup('plans');
  // As an older version left it. The newer indexes start with the same columns.
  db.exec('CREATE INDEX items_series ON items(series_id, season, episode); CREATE INDEX items_kind_sort ON items(kind, sort_title, id)');
  new Catalog(db);
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'items'").all() as { name: string }[]).map((r) => r.name);
  assert.ok(indexes.includes('items_search') && indexes.includes('items_series_stats'));
  assert.ok(!indexes.includes('items_series') && !indexes.includes('items_kind_sort'));

  catalog.createLibrary('Shows', 'shows', ['/none/shows']);
  const plansOf = (run: () => void) => {
    const sql = new Set<string>();
    const prepare = db.prepare.bind(db);
    db.prepare = (q) => { sql.add(q); return prepare(q); };
    try { run(); } finally { db.prepare = prepare; }
    return [...sql].map((q) => (prepare(`EXPLAIN QUERY PLAN ${q}`).all(...(q.match(/\?/g) ?? []).map(() => 1)) as { detail: string }[]).map((r) => r.detail));
  };
  for (const english of [false, true]) {
    catalog.englishTitles = english;
    const plans = plansOf(() => catalog.search(user, 'test'));
    assert.equal(plans.length, 3);
    for (const line of plans.flat().filter((d) => /^(SCAN|SEARCH) i\b/.test(d))) {
      assert.match(line, /COVERING INDEX|INTEGER PRIMARY KEY/, `reads items it won't show: ${line}`);
    }
  }
  const home = plansOf(() => catalog.getHome(user)).flat();
  assert.ok(home.some((d) => d.includes('USING INDEX progress_recent')) && home.some((d) => d.includes('USING COVERING INDEX items_series_added')), home.join('\n'));
});

test('search, Home and library counts pick the same rows in the same order as reading everything', () => {
  let seed = 7;
  const ri = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor((seed / 0x80000000) * n); };
  const pick = <T>(list: T[]) => list[ri(list.length)];
  const words = ['Amber', 'river', '100%', 'a_b', 'back\\slash', 'ember', 'Zoo'];
  const title = () => Array.from({ length: 1 + ri(2) }, () => pick(words)).join(' ');
  // The newest show has more episodes than Home reads at first, then more than it reads next. Last, hundreds of shows tie.
  for (const [round, longest] of [3, 260, 2100, 0, 1].entries()) {
    const tied = round === 4;
    const { db, user, catalog } = setup(`same-${round}`);
    const run = (sql: string, ...args: (string | number | null)[]) => Number(db.prepare(sql).run(...args).lastInsertRowid);
    const when = () => tied ? 1000 : 1000 + ri(pick([2, 40, 5000]));
    db.exec('BEGIN');
    const libs = (['movies', 'shows', 'shows', 'movies', 'photos', 'models', 'shows', ...(round % 2 ? ['photos'] : [])] as LibraryType[])
      .map((type, i) => catalog.createLibrary(`Library ${i}`, type, [`/none/${i}`]));
    const addItem = (lib: number, series: number | null, name: string, added: number) => {
      const id = run(`INSERT INTO items (library_id, series_id, kind, path, size, mtime, title, sort_title, season, episode, added_at) VALUES (?, ?, ?, '', 1, 1, ?, ?, ?, ?, ?)`
        .replace("''", `'/none/${lib}/${ri(4) ? 'Open' : 'Locked'}/' || abs(random())`),
        lib, series, series ? 'episode' : 'movie', name, name.toLowerCase(), ri(5) ? 1 + ri(3) : null, ri(5) ? 1 + ri(4) : null, added);
      if (round !== 3 && ri(3) === 0) run('INSERT INTO progress (user_id, item_id, position, watched, updated_at) VALUES (?, ?, ?, ?, ?)', user, id, ri(2) * 9, ri(2), added);
    };
    for (const [i, lib] of libs.entries()) {
      if (lib.type === 'movies') for (let n = 0; n < 60; n++) addItem(lib.id, null, title(), when());
      if (lib.type === 'shows') {
        for (let n = 0; n < (tied ? 400 : 40); n++) {
          const name = !tied && ri(2) ? title() : `${title()} ${n}`;
          if (db.prepare('SELECT 1 FROM series WHERE library_id = ? AND sort_title = ?').get(lib.id, name.toLowerCase())) continue;
          const id = catalog.ensureSeries(lib.id, name, name.toLowerCase(), null, null, null);
          const many = i === 1 && n === 5 ? longest : ri(5); // some have no episodes
          for (let e = 0; e < many; e++) addItem(lib.id, id, ri(2) ? `Episode ${e}` : title(), !tied && many === longest ? 9000 + (e >> 4) : when());
        }
      }
      if (lib.type === 'photos' || lib.type === 'models') {
        const album = catalog.ensureAlbum(lib.id, `/none/${i}`, `/none/${i}/Album`);
        for (let n = ri(9); n >= 0; n--) {
          run(`INSERT INTO ${lib.type} (library_id, album_id, path, size, mtime, name, sort_name, format, ${lib.type === 'photos' ? 'shot_at' : 'changed_at'}, added_at) VALUES (?, ?, ?, 1, 1, '', '', '', 1, 1)`,
            lib.id, album, `/none/${i}/${ri(3) ? 'Open' : 'Locked'}/${n}`);
        }
      }
    }
    db.exec(`INSERT INTO translations SELECT DISTINCT title, 'English ' || title, title, 1 FROM items WHERE id % 3 = 0`);
    db.exec(`INSERT OR IGNORE INTO translations SELECT DISTINCT title, 'Show ' || title, title, 1 FROM series WHERE id % 2 = 0`);
    if (round % 2) catalog.setLibraryHidden(libs[2].id, true);
    db.exec('COMMIT');

    for (const locked of [false, true]) {
      catalog.rowFilter = locked ? { active: () => true, hidden: (p) => p.includes('/Locked/') } : null;
      const table = (name: string) => locked ? `(SELECT * FROM ${name} WHERE path NOT LIKE '%/Locked/%')` : name;
      const ids = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as { id: number }[]).map((r) => r.id);
      const shown = 'NOT IN (SELECT library_id FROM hidden_libraries)';
      for (const lib of catalog.listLibraries()) {
        const n = ids(lib.type === 'shows' ? `SELECT DISTINCT series_id AS id FROM ${table('items')} i WHERE library_id = ? AND series_id IS NOT NULL`
          : `SELECT id FROM ${table(lib.type === 'movies' ? 'items' : lib.type)} WHERE library_id = ?`, lib.id).length;
        assert.equal(lib.count, n, `${lib.type} count, locked ${locked}`);
      }

      const home = catalog.getHome(user);
      for (const r of home.recent) {
        if (!('series' in r) || !r.series) continue;
        // Shows added in the same second go by ID, the other way round while folders are locked.
        const top = ids(`SELECT series_id AS id FROM ${table('items')} WHERE library_id = ? AND series_id IS NOT NULL GROUP BY series_id ORDER BY MAX(added_at) DESC, series_id ${locked ? 'DESC' : 'ASC'} LIMIT 20`, r.library.id);
        assert.deepEqual(r.series.map((s) => s.id).sort((a, b) => a - b), top.sort((a, b) => a - b), `newest shows, locked ${locked}`);
      }
      const watchedLast = ids(`SELECT i.series_id AS id FROM progress p JOIN ${table('items')} i ON i.id = p.item_id
        WHERE (p.watched = 1 OR p.position > 0) AND i.series_id IS NOT NULL AND i.library_id ${shown}
        GROUP BY i.series_id ORDER BY MAX(p.updated_at) DESC, i.series_id DESC LIMIT 20`);
      const continuing = new Set(home.continueWatching.map((e) => e.id));
      const next = watchedLast.flatMap((id) => {
        const episodes = catalog.episodesOf(user, id);
        const n = nextEpisode(episodes);
        return n && !continuing.has(n.id) && episodes.some((e) => e.watched) ? [n.id] : [];
      });
      assert.deepEqual(home.nextUp.map((e) => e.id), next, `Next Up, locked ${locked}`);

      for (const english of [false, true]) {
        catalog.englishTitles = english;
        for (const q of ['e', 'river', 'episode 1', '%', '_', '\\', 'a_b', '100%', 'english', 'show a', 'nothing like it']) {
          const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
          const matching = (row: string) => `${row}.library_id ${shown} AND (${row}.title LIKE ? ESCAPE '\\' OR t.english LIKE ? ESCAPE '\\')`;
          const args = [like, english ? like : ''];
          const found = catalog.search(user, q);
          const at = `search ${q}, English ${english}, locked ${locked}`;
          assert.deepEqual(found.movies.map((m) => m.id), ids(`SELECT i.id FROM ${table('items')} i LEFT JOIN translations t ON t.source = i.title
            WHERE i.kind = 'movie' AND ${matching('i')} ORDER BY i.sort_title, i.id LIMIT 40`, ...args), `${at}: movies`);
          assert.deepEqual(found.episodes.map((e) => e.id), ids(`SELECT i.id FROM ${table('items')} i LEFT JOIN translations t ON t.source = i.title JOIN series s ON s.id = i.series_id
            WHERE i.kind = 'episode' AND ${matching('i')} ORDER BY s.sort_title, i.season, i.episode, i.sort_title, i.id LIMIT 40`, ...args), `${at}: episodes`);
          assert.deepEqual(found.series.map((s) => s.id), ids(`SELECT s.id FROM series s JOIN ${table('items')} i ON i.series_id = s.id LEFT JOIN translations t ON t.source = s.title
            WHERE ${matching('s')} GROUP BY s.id ORDER BY s.sort_title, s.id LIMIT 40`, ...args), `${at}: shows`);
        }
      }
      catalog.englishTitles = false;
    }
  }
});

test('a hidden library leaves Home, search, Surprise me and saved titles, and comes back whole', async () => {
  const { dir, db, user, catalog, scan } = setup('hidden');
  touch(dir, 'Movies', 'Harbour One (2001).mkv');
  touch(dir, 'Kids', 'Harbour Two (2002).mkv');
  touch(dir, 'Shows', 'Harbour Show', 'Season 1', 'Harbour Show S01E01.mkv');
  touch(dir, 'Shows', 'Harbour Show', 'Season 1', 'Harbour Show S01E02.mkv');
  const movies = catalog.createLibrary('Movies', 'movies', [path.join(dir, 'Movies')]).id;
  const kids = catalog.createLibrary('Kids', 'movies', [path.join(dir, 'Kids')]).id;
  const shows = catalog.createLibrary('Shows', 'shows', [path.join(dir, 'Shows')]).id;
  for (const id of [movies, kids, shows]) await scan(id);
  const kid = (catalog.browseLibrary(user, kids) as any).items[0].id;
  const series = (catalog.browseLibrary(user, shows) as any).series[0].id;
  catalog.recordProgress(user, kid, 50, 100);
  catalog.setItemWatched(user, catalog.episodesOf(user, series)[0].id, true);

  const seen = () => {
    const home = catalog.getHome(user);
    const found = catalog.search(user, 'harbour');
    return {
      recent: home.recent.map((r) => r.library.id), continuing: home.continueWatching.length, nextUp: home.nextUp.length,
      movies: found.movies.length, series: found.series.length,
      saved: catalog.savedTitles(user, [`i${kid}`, `s${series}`]).length,
    };
  };
  const all = { recent: [kids, movies, shows], continuing: 1, nextUp: 1, movies: 2, series: 1, saved: 2 };
  assert.deepEqual(seen(), all);

  catalog.setLibraryHidden(kids, true);
  catalog.setLibraryHidden(kids, true);
  catalog.setLibraryHidden(shows, true);
  assert.deepEqual(seen(), { recent: [movies], continuing: 0, nextUp: 0, movies: 1, series: 0, saved: 0 });
  for (let i = 0; i < 20; i++) assert.equal(catalog.surprise(user)?.libraryId, movies);
  assert.deepEqual(catalog.listLibraries().map((l) => [l.id, l.hidden, l.count]), [[kids, true, 1], [movies, undefined, 1], [shows, true, 1]]);
  assert.equal((catalog.browseLibrary(user, kids) as any).items.length, 1, 'its own page still opens');
  assert.equal(new Catalog(db).listLibraries()[0].hidden, true, 'kept after a restart');

  catalog.setLibraryHidden(kids, false);
  catalog.setLibraryHidden(shows, false);
  assert.deepEqual(seen(), all);

  catalog.setLibraryHidden(kids, true);
  catalog.deleteLibrary(kids);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hidden_libraries').get()!.n, 0);
});

test('removing an item finds its watch history by index, on new and older databases, and leaves the rest', () => {
  const { dir, db, user, catalog } = setup('progress-index');
  const lib = (name: string) => catalog.createLibrary(name, 'movies', [path.join(dir, name)]).id;
  const add = (libraryId: number, name: string) => {
    const id = Number(db.prepare(
      "INSERT INTO items (library_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (?, 'movie', ?, 1, 1, ?, ?, 1)",
    ).run(libraryId, path.join(dir, name), name, name).lastInsertRowid);
    catalog.recordProgress(user, id, 40, 100);
    return id;
  };
  const plan = (on: DatabaseSync) =>
    on.prepare('EXPLAIN QUERY PLAN DELETE FROM progress WHERE item_id = 1').all().map((r) => String(r.detail)).join('; ');
  const usesIndex = /^SEARCH progress USING (COVERING )?INDEX progress_item \(item_id=\?\)$/;
  const kept = () => db.prepare('SELECT item_id FROM progress ORDER BY item_id').all().map((r) => r.item_id);

  // A new database, and one from before the index, opened by this version.
  assert.match(plan(db), usesIndex);
  const file = path.join(dir, 'older.db');
  const older = openDb(file);
  older.exec('DROP INDEX progress_item');
  assert.doesNotMatch(plan(older), usesIndex);
  older.close();
  const reopened = openDb(file);
  databases.push(reopened);
  assert.match(plan(reopened), usesIndex);
  // A headless server that updated itself still runs the old src/db.ts: the catalog adds the index itself.
  reopened.exec('DROP INDEX progress_item');
  ensureCatalogTables(reopened);
  assert.match(plan(reopened), usesIndex);

  const first = lib('First');
  const second = lib('Second');
  const [a, b, c] = [add(first, 'Test Movie A'), add(first, 'Test Movie B'), add(second, 'Test Movie C')];
  catalog.finalizeLibraryScan(first, [a]);
  assert.deepEqual(kept(), [b, c]);
  catalog.deleteLibrary(first);
  assert.deepEqual(kept(), [c]);
  assert.deepEqual(catalog.getHome(user).continueWatching.map((i) => i.id), [c]);
});
