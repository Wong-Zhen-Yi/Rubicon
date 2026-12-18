// Tests for spec-driven improvements: DB migrations, empty-mount guard, monotonic watch cursor,
// playback work/reasons, HDR tone mapping, and machine-readable error codes.
import { cleanupStack } from './cleanup.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Auth } from '../src/auth.ts';
import { Catalog, mediaInfo } from '../src/catalog.ts';
import { openDb, SCHEMA_VERSION, type ItemRow } from '../src/db.ts';
import { buildTranscodeArgs, HDR_TONEMAP_FILTER, type ProbeResult } from '../src/ffmpeg.ts';
import { decide, transcodeRequest } from '../src/media/decision.ts';
import { Scanner } from '../src/scanner.ts';

function fakeProbe(duration = 600, extraVideo: Record<string, unknown> = {}) {
  const result: ProbeResult = {
    format: { duration: String(duration), bit_rate: '5000000', format_name: 'matroska,webm' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, pix_fmt: 'yuv420p', ...extraVideo },
      { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
    ],
  };
  return { probe: async () => result };
}

function touch(...parts: string[]) {
  const file = path.join(...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

test('openDb snapshots legacy databases before migrating and backfills change_seq', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mig-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'library.db');

  // Create a legacy v0 database without sessions.device, progress.change_seq, or root_scans.
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
    CREATE TABLE libraries (id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, paths TEXT NOT NULL, created_at INTEGER NOT NULL, last_scan_at INTEGER);
    CREATE TABLE series (id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL, title TEXT NOT NULL, sort_title TEXT NOT NULL, year INTEGER, folder TEXT, poster_path TEXT, added_at INTEGER NOT NULL);
    CREATE TABLE items (id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL, series_id INTEGER, kind TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, title TEXT NOT NULL, sort_title TEXT NOT NULL, year INTEGER, season INTEGER, episode INTEGER, duration REAL, container TEXT, video_codec TEXT, audio_codec TEXT, width INTEGER, height INTEGER, bitrate INTEGER, probe_json TEXT, external_subs TEXT NOT NULL DEFAULT '[]', poster_path TEXT, added_at INTEGER NOT NULL);
    CREATE TABLE progress (user_id INTEGER NOT NULL, item_id INTEGER NOT NULL, position REAL NOT NULL DEFAULT 0, watched INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, item_id));
    INSERT INTO users (id, username, password_hash, is_admin, created_at) VALUES (1, 'home', 'x', 1, 100);
    INSERT INTO libraries (id, name, type, paths, created_at) VALUES (1, 'Movies', 'movies', '["/movies"]', 100);
    INSERT INTO items (id, library_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (1, 1, 'movie', '/movies/a.mkv', 1, 1, 'A', 'a', 100);
    INSERT INTO items (id, library_id, kind, path, size, mtime, title, sort_title, added_at) VALUES (2, 1, 'movie', '/movies/b.mkv', 1, 1, 'B', 'b', 100);
    INSERT INTO progress (user_id, item_id, position, watched, updated_at) VALUES (1, 1, 30, 0, 200);
    INSERT INTO progress (user_id, item_id, position, watched, updated_at) VALUES (1, 2, 45, 0, 300);
  `);
  legacy.close();

  const db = openDb(file);
  cleanup.defer(() => db.close());

  const backups = fs.readdirSync(tmp).filter((f) => f.startsWith('library.db.bak-v0-'));
  assert.equal(backups.length, 1, 'creates a pre-migration backup snapshot');
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);

  const seqs = db.prepare('SELECT item_id, change_seq FROM progress ORDER BY item_id').all() as { item_id: number; change_seq: number }[];
  assert.deepEqual(seqs.map((r) => [r.item_id, r.change_seq]), [[1, 1], [2, 2]]);
});

test('a failing migration rolls back without bumping user_version', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mig-fail-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'library.db');
  const initial = openDb(file);
  initial.close();

  assert.throws(() => {
    openDb(file, [
      { version: SCHEMA_VERSION, up() {} },
      { version: SCHEMA_VERSION + 1, up(db) { db.exec('CREATE TABLE should_not_exist (id INTEGER)'); throw new Error('boom'); } },
    ]);
  }, /boom/);

  const reopened = new DatabaseSync(file);
  cleanup.defer(() => reopened.close());
  assert.equal((reopened.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.equal(reopened.prepare("SELECT name FROM sqlite_master WHERE name = 'should_not_exist'").get(), undefined);
});

test('an empty mount directory retains items and watch progress until explicitly confirmed', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mount-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const db = openDb(':memory:');
  t.after(() => db.close());
  const user = new Auth(db).household.id;
  const catalog = new Catalog(db);
  const scanner = new Scanner(catalog, fakeProbe(600));

  const root = path.join(tmp, 'MountA');
  const m1 = touch(root, 'Alpha (2001)', 'Alpha (2001).mkv');
  const m2 = touch(root, 'Beta (2002)', 'Beta (2002).mkv');
  const lib = catalog.createLibrary('Movies', 'movies', [root]);
  scanner.enqueue([lib.id]);
  await scanner.idle();

  const items = catalog.browseLibrary(user, lib.id)!.items!;
  assert.equal(items.length, 2);
  catalog.recordProgress(user, items[0].id, 120);
  const firstRootScan = catalog.listRootScans(lib.id)[0];
  assert.equal(firstRootScan.state, 'online');
  assert.ok(firstRootScan.lastSuccessAt);

  // Simulate an unmounted drive: mount directory still exists, but is completely empty.
  fs.rmSync(path.dirname(m1), { recursive: true });
  fs.rmSync(path.dirname(m2), { recursive: true });

  scanner.enqueue([lib.id]);
  await scanner.idle();

  assert.equal(catalog.browseLibrary(user, lib.id)!.items!.length, 2, 'items are retained');
  assert.equal(catalog.getItemDetail(user, items[0].id)!.position, 120, 'watch progress is preserved');
  const afterUnmount = catalog.listRootScans(lib.id)[0];
  assert.equal(afterUnmount.state, 'confirmationRequired');
  assert.equal(afterUnmount.retained, 2);
  assert.equal(afterUnmount.removed, 0);
  assert.equal(afterUnmount.lastSuccessAt, firstRootScan.lastSuccessAt, 'lastSuccessAt is preserved');

  // Explicit operator confirmation prunes the intentionally emptied folder.
  scanner.enqueue([lib.id], { confirmEmpty: true });
  await scanner.idle();
  assert.equal(catalog.browseLibrary(user, lib.id)!.items!.length, 0);
  assert.equal(catalog.listRootScans(lib.id)[0].state, 'online');
  assert.equal(catalog.listRootScans(lib.id)[0].removed, 2);
});

test('monotonic watch cursor distinguishes same-second writes and ignores early accidental clicks on long media', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-watch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const db = openDb(':memory:');
  t.after(() => db.close());
  const user = new Auth(db).household.id;
  const catalog = new Catalog(db);
  const scanner = new Scanner(catalog, fakeProbe(3600));

  const root = path.join(tmp, 'Movies');
  touch(root, 'Long Film (2020)', 'Long Film (2020).mkv');
  touch(root, 'Other Film (2021)', 'Other Film (2021).mkv');
  const lib = catalog.createLibrary('Movies', 'movies', [root]);
  scanner.enqueue([lib.id]);
  await scanner.idle();
  const [a, b] = catalog.browseLibrary(user, lib.id)!.items!;

  // <15s on a 1-hour movie does not pollute Continue Watching.
  assert.deepEqual(catalog.recordProgress(user, a.id, 8), { watched: false, position: 0 });
  assert.equal(catalog.getHome(user).continueWatching.length, 0);

  // Two writes in the same second get strictly increasing cursors.
  catalog.recordProgress(user, a.id, 120);
  const c1 = catalog.watchCursor(user);
  catalog.recordProgress(user, b.id, 240);
  const c2 = catalog.watchCursor(user);
  assert.ok(c2 > c1);

  const missed = catalog.watchStateSince(user, c1);
  assert.deepEqual(missed.map((m) => [m.itemId, m.resume]), [[b.id, 240]]);
});

test('playback decision reports work and reasons, and applies software HDR tone mapping when re-encoding', () => {
  const hdrItem: ItemRow = {
    id: 1, library_id: 1, series_id: null, kind: 'movie', path: '/movies/hdr.mkv', size: 1000, mtime: 1,
    title: 'HDR Movie', sort_title: 'hdr movie', year: 2024, season: null, episode: null, duration: 600,
    container: 'mkv', video_codec: 'hevc', audio_codec: 'ac3', width: 3840, height: 2160, bitrate: 20000000,
    probe_json: JSON.stringify({
      streams: [
        {
          index: 0, codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160,
          pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084', color_primaries: 'bt2020', color_space: 'bt2020nc',
        },
        { index: 1, codec_type: 'audio', codec_name: 'ac3', channels: 6 },
      ],
    }),
    external_subs: '[]', poster_path: null, added_at: 1,
  };

  assert.equal(mediaInfo(hdrItem).video?.hdr, true);

  // Client only supports H.264/AAC -> full videoConvert with HDR tone mapping.
  const d = decide(hdrItem, new URLSearchParams({ format: 'hls', vc: 'h264', ac: 'aac', containers: 'mp4', maxHeight: '1080' }), 'mse', false);
  assert.equal(d.work, 'videoConvert');
  assert.equal(d.hdrTonemap, true);
  assert.equal(d.needs.hdrTonemap, true);
  assert.ok(d.reasons.includes('container'));
  assert.ok(d.reasons.includes('videoCodec'));
  assert.ok(d.reasons.includes('maxHeight'));
  assert.ok(d.reasons.includes('audioCodec'));

  const args = buildTranscodeArgs(transcodeRequest(hdrItem, d, 0, '/tmp/hls'), { hwAccel: 'none', vaapiDevice: '/dev/dri/renderD128' } as never);
  const filterIdx = args.indexOf('-filter_complex');
  assert.ok(filterIdx >= 0 && args[filterIdx + 1].includes(HDR_TONEMAP_FILTER), 'includes software HDR-to-SDR tone-mapping chain');
  assert.ok(args.includes('-color_trc') && args[args.indexOf('-color_trc') + 1] === 'bt709');

  // Native Apple HLS client supporting HEVC/AC3 at 4K -> remux (stream copy), no tone mapping.
  const remux = decide(hdrItem, new URLSearchParams({ format: 'hls', vc: 'h264,hevc', ac: 'aac,ac3', containers: 'mp4', maxHeight: '2160' }), 'native', false);
  assert.equal(remux.work, 'remux');
  assert.equal(remux.hdrTonemap, false);
  assert.deepEqual(remux.reasons, ['container']);
});
