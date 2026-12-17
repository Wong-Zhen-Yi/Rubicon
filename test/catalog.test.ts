// Catalog and scanner without ffmpeg: synthetic empty files, a fake probe and a scratch database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { openDb } from '../src/db.ts';
import type { FFmpeg, ProbeResult } from '../src/ffmpeg.ts';
import { Scanner } from '../src/scanner.ts';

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
const fakeFfmpeg = { probe: async () => PROBE } as unknown as FFmpeg;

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

  const readdir = fs.promises.readdir;
  const mock = t.mock.method(fs.promises, 'readdir', async (directory: string, options: { withFileTypes: true }) => {
    if (directory === folder) throw new Error('Cannot read folder');
    return readdir(directory, options);
  });
  fs.rmSync(gone);
  const status = await scan(lib.id);
  assert.equal(status.errors.length, 1);
  assert.equal(status.removed, 1);
  assert.deepEqual([...catalog.listLibraryFiles(lib.id)], [[offline, original]]);

  mock.mock.restore();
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
