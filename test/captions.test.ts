// The pass that looks for movies without automatic captions, against made-up movies that need no ffmpeg or whisper.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises';
import { Catalog } from '../src/catalog.ts';
import { ConfigStore } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { FFmpeg } from '../src/ffmpeg.ts';
import { Locks } from '../src/lock.ts';
import { startServer } from '../src/main.ts';
import { Captions } from '../src/media/captions.ts';
import { cleanupStack } from './cleanup.ts';

/** Captions turned on for `count` movies in a scratch library. A movie without sound is checked and needs no captions. */
function bench(t: TestContext, count: number) {
  const cleanup = cleanupStack(t);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-captions-'));
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new ConfigStore(path.join(tmp, 'data'));
  const model = path.join(tmp, 'model.bin');
  fs.writeFileSync(model, 'stub');
  // Neither program exists, so trying to caption a movie shows up as `problem`.
  const none = path.join(tmp, 'none');
  store.update({ autoCaptions: true, captionModelPath: model, whisperPath: none, ffmpegPath: none });
  const db = openDb(store.path('library.db'));
  cleanup.defer(() => { if (db.isOpen) db.close(); });
  db.exec("INSERT INTO libraries (id, name, type, paths, created_at) VALUES (1, 'Movies', 'movies', '[]', 1)");
  const insert = db.prepare(`INSERT INTO items (library_id, kind, path, size, mtime, title, sort_title, probe_json, added_at)
    VALUES (1, 'movie', ?, 1, 1, 'Test Movie', 'test movie', ?, 1)`);
  const add = (file: string, sound = false) => Number(insert.run(file, JSON.stringify({
    streams: sound ? [{ index: 0, codec_type: 'audio', codec_name: 'aac' }] : [],
  })).lastInsertRowid);
  const catalog = new Catalog(db);
  const ids: number[] = [];
  catalog.transaction(() => { for (let i = 0; i < count; i++) ids.push(add(path.join(tmp, 'Movies', `${i}.mkv`))); });
  const locks = new Locks(db);
  const captions = new Captions(catalog, new FFmpeg(() => store.config), store, locks);
  cleanup.defer(() => captions.stop());
  const finish = async () => { while (captions.activity.running) await sleep(5); };
  /** Starts a pass and returns at its second pause, with the first movies checked and the rest still to come. */
  const startPass = async () => {
    captions.schedule();
    await turn();
    const { running, checked, total } = captions.activity;
    assert.ok(running && checked > 0 && checked < total, `paused part-way: ${checked} of ${total}`);
    return checked;
  };
  return { tmp, store, db, catalog, captions, ids, add, finish, startPass };
}

test('the server answers other requests during a caption pass', async (t) => {
  const { captions, finish } = bench(t, 3000);
  const seen: number[] = [];
  const server = http.createServer((_req, res) => { seen.push(captions.activity.checked); res.end('ok'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  captions.schedule();
  assert.equal(captions.activity.total, 3000, 'the total is known from the start');
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await res.text();
  await finish();
  assert.ok(seen[0] < 3000, `answered after ${seen[0]} of 3000 movies`);
  assert.equal(captions.activity.checked, 3000);
  assert.equal(captions.activity.problem, false);
});

test('stopping during a pause leaves the closed database alone', async (t) => {
  const { captions, db, startPass } = bench(t, 200);
  const checked = await startPass();
  const stopped = captions.stop();
  db.close();
  await stopped;
  assert.equal(captions.activity.checked, checked);
  assert.equal(captions.activity.problem, false, 'nothing was read after the database closed');
});

test('pausing or changing settings during a pass ends it', async (t) => {
  const { captions, store, startPass, finish } = bench(t, 200);
  const paused = await startPass();
  captions.paused = true;
  await finish();
  assert.equal(captions.activity.checked, paused);
  captions.paused = false;
  const off = await startPass();
  store.update({ autoCaptions: false });
  await finish();
  assert.equal(captions.activity.checked, off);
  assert.equal(captions.activity.problem, false);
});

test('a folder locked during a caption pass is left alone', async (t) => {
  const { captions, store, tmp, add, startPass, finish } = bench(t, 100);
  const secret = path.join(tmp, 'Secret');
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(secret, 'Test Movie.mkv'), 'fake');
  add(path.join(secret, 'Test Movie.mkv'), true);
  await startPass();
  assert.equal(captions.activity.total, 101, 'not locked yet when the pass starts');
  // Written directly, because hashing a PIN takes longer than the rest of the pass.
  const other = openDb(store.path('library.db'));
  other.prepare("INSERT INTO locked_folders (path, path_key, pin_hash, added_at) VALUES (?, ?, 'x', 1)")
    .run(secret, process.platform === 'linux' ? secret : secret.toLowerCase());
  other.close();
  await finish();
  assert.equal(captions.activity.checked, 100);
  assert.equal(captions.activity.problem, false, 'the locked movie was never opened');
});

test('movies deleted, moved or added during a caption pass wait for the next one', async (t) => {
  const { captions, db, tmp, ids, add, startPass, finish } = bench(t, 200);
  await startPass();
  db.prepare('DELETE FROM items WHERE id = ?').run(ids[150]);
  db.prepare('UPDATE items SET path = ? WHERE id = ?').run(path.join(tmp, 'Movies', 'moved.mkv'), ids[151]);
  add(path.join(tmp, 'Movies', 'new 1.mkv'));
  add(path.join(tmp, 'Movies', 'new 2.mkv'));
  await finish();
  assert.deepEqual([captions.activity.checked, captions.activity.total], [198, 200]);
  assert.equal(captions.activity.problem, false);
  captions.schedule();
  await finish();
  assert.deepEqual([captions.activity.checked, captions.activity.total], [201, 201]);
});

test('the end of a scan starts a caption pass that finds the new movie', async (t) => {
  const cleanup = cleanupStack(t);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-captions-scan-'));
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const movie = (name: string) => {
    fs.mkdirSync(path.join(tmp, 'Movies', name), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'Movies', name, `${name}.mkv`), 'fake');
  };
  movie('Test Movie (2001)');
  fs.writeFileSync(path.join(tmp, 'model.bin'), 'stub');
  const none = path.join(tmp, 'none');
  const dataDir = path.join(tmp, 'data');
  new ConfigStore(dataDir).update({ autoCaptions: true, captionModelPath: path.join(tmp, 'model.bin'), whisperPath: none, ffmpegPath: none });
  // A readable movie without sound, so the test needs no ffprobe.
  t.mock.method(FFmpeg.prototype, 'probe', async () => ({ streams: [], format: {} }));
  const app = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const checksAll = async (count: number) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
      const { captions } = await (await fetch(`${base}/api/activity`)).json() as { captions: Captions['activity'] };
      if (!captions.running && captions.total === count && captions.checked === count) return;
    }
    assert.fail(`no caption pass over ${count} movies`);
  };
  const res = await fetch(`${base}/api/libraries`, {
    method: 'POST', headers: { 'X-Requested-With': 'test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Movies', type: 'movies', paths: [path.join(tmp, 'Movies')] }),
  });
  assert.ok(res.ok);
  await checksAll(1);
  movie('Test Movie Two (2002)');
  app.scanner.enqueueAll();
  await checksAll(2);
});
