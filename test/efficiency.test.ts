// Regression and efficiency tests for resource-reduction optimizations (synthetic data only).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { ConfigStore } from '../src/config.ts';
import { openDb, type ItemRow } from '../src/db.ts';
import { FFmpeg } from '../src/ffmpeg.ts';
import { Locks } from '../src/lock.ts';
import { MediaService } from '../src/media.ts';
import { decide } from '../src/media/decision.ts';
import { writeLightGlb } from '../src/media/glb-light.ts';
import { PhotoArt } from '../src/media/photos.ts';
import { TitleTranslator } from '../src/translate.ts';
import { cleanupStack } from './cleanup.ts';
import { glbTextured } from './model-fixtures.ts';
import { hasFfmpeg, jpegBytes } from './photo-fixtures.ts';

function fakeItem(overrides: Partial<ItemRow> = {}): ItemRow {
  return {
    id: 1,
    library_id: 1,
    series_id: null,
    kind: 'movie',
    path: '/fake/movie.mkv',
    size: 1000,
    mtime: 1000,
    title: 'Test Movie',
    sort_title: 'test movie',
    year: 2024,
    season: null,
    episode: null,
    duration: 3600,
    container: 'mkv',
    video_codec: 'hevc',
    audio_codec: 'aac',
    width: 3840,
    height: 2160,
    bitrate: 20_000_000,
    probe_json: JSON.stringify({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'hevc', codec_tag_string: 'hev1', width: 3840, height: 2160, pix_fmt: 'yuv420p10le' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'eng' } },
      ],
    }),
    external_subs: '[]',
    poster_path: null,
    added_at: 1000,
    ...overrides,
  };
}

test('MSE HLS stream-copies HEVC MKV with hvc1 tag when the client advertises HEVC', () => {
  const item = fakeItem();
  const withHevc = decide(item, new URLSearchParams('format=hls&vc=h264,hevc&ac=aac&containers=mp4&maxHeight=4320'), 'mse', false);
  assert.equal(withHevc.copyVideo, true);
  assert.equal(withHevc.copyAudio, true);
  assert.equal(withHevc.hevcTag, true);
  assert.equal(withHevc.work, 'remux');

  const withoutHevc = decide(item, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4&maxHeight=4320'), 'mse', false);
  assert.equal(withoutHevc.copyVideo, false);
  assert.equal(withoutHevc.work, 'videoConvert');
});

test('MediaService defers upscale GPU probing when upscaling is disabled at startup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lazy-upscale-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore(path.join(dir, 'data'));
  assert.equal(store.config.upscale, false);
  const db = openDb(store.path('library.db'));
  cleanup.defer(() => db.close());
  const catalog = new Catalog(db);
  const ff = new FFmpeg(() => store.config);
  let probes = 0;
  ff.upscaleWorks = async () => {
    probes++;
    return { available: false, reason: 'no Vulkan GPU', shaders: false };
  };

  const media = new MediaService(catalog, ff, store);
  cleanup.defer(() => media.stopAll());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(probes, 0, 'startup must not spawn Vulkan probe when upscale=false');

  const status = await media.readyUpscaleStatus();
  assert.equal(probes, 1, 'readyUpscaleStatus probes lazily on first check');
  assert.equal(status.available, false);

  await media.readyUpscaleStatus();
  assert.equal(probes, 1, 'subsequent checks reuse cached probe result');
});

test('Catalog batched savedTitles, existingItemIds, getHome shows fast-path, and joined model album queries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-cat-eff-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'library.db'));
  cleanup.defer(() => db.close());
  const user = Number(db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('household', '!', 0)").run().lastInsertRowid);
  const catalog = new Catalog(db);

  // Movies + Shows
  const mLib = catalog.createLibrary('Movies', 'movies', ['/m']);
  const sLib = catalog.createLibrary('Shows', 'shows', ['/s']);
  const probeStreams = [
    { index: 0, codec_type: 'video' as const, codec_name: 'h264', width: 1920, height: 1080 },
    { index: 1, codec_type: 'audio' as const, codec_name: 'aac', channels: 2 },
  ];
  catalog.upsertScannedItem({
    libraryId: mLib.id, seriesId: null, kind: 'movie', path: '/m/a.mkv', size: 100, mtime: 10,
    title: 'Alpha', sortTitle: 'alpha', year: 2020, season: null, episode: null, duration: 100,
    container: 'mkv', videoCodec: 'h264', audioCodec: 'aac', width: 1920, height: 1080, bitrate: 1000,
    probeStreams, formatName: 'matroska', externalSubs: [], posterPath: null,
  });
  catalog.upsertScannedItem({
    libraryId: mLib.id, seriesId: null, kind: 'movie', path: '/m/b.mkv', size: 100, mtime: 10,
    title: 'Beta', sortTitle: 'beta', year: 2021, season: null, episode: null, duration: 100,
    container: 'mkv', videoCodec: 'h264', audioCodec: 'aac', width: 1920, height: 1080, bitrate: 1000,
    probeStreams, formatName: 'matroska', externalSubs: [], posterPath: null,
  });

  const seriesIds: number[] = [];
  for (let i = 1; i <= 25; i++) {
    const sid = catalog.ensureSeries(sLib.id, `Show ${i}`, `show ${String(i).padStart(2, '0')}`, 2000 + i, `/s/Show ${i}`, null);
    seriesIds.push(sid);
    catalog.upsertScannedItem({
      libraryId: sLib.id, seriesId: sid, kind: 'episode', path: `/s/Show ${i}/e1.mkv`, size: 100, mtime: 10,
      title: 'Ep 1', sortTitle: 'ep 1', year: 2000 + i, season: 1, episode: 1, duration: 100,
      container: 'mkv', videoCodec: 'h264', audioCodec: 'aac', width: 1920, height: 1080, bitrate: 1000,
      probeStreams, formatName: 'matroska', externalSubs: [], posterPath: null,
    });
    db.prepare('UPDATE items SET added_at = ? WHERE series_id = ?').run(1000 + i, sid);
  }

  const movies = catalog.browseLibrary(user, mLib.id)!.items!;
  const saved = catalog.savedTitles(user, [`s${seriesIds[2]}`, `i${movies[1].id}`, 'i999999', `i${movies[0].id}`]);
  assert.deepEqual(saved.map((x) => x.title), ['Show 3', 'Beta', 'Alpha']);

  assert.deepEqual([...catalog.existingItemIds(new Set([1, 27, 28, 999999]))], [1, 27]);

  const home = catalog.getHome(user);
  const recentShows = home.recent.find((r) => r.library.id === sLib.id)!;
  assert.equal(recentShows.series!.length, 20);
  assert.equal(recentShows.series![0].title, 'Show 25');
  assert.equal(recentShows.series![19].title, 'Show 6');

  // 3D models: cover override, failures, pins, tags, hidden albums
  const modLib = catalog.createLibrary('Models', 'models', ['/mod']);
  const a1 = catalog.ensureAlbum(modLib.id, '/mod', '/mod/Mechs');
  const a2 = catalog.ensureAlbum(modLib.id, '/mod', '/mod/Muted');
  catalog.upsertModel({ libraryId: modLib.id, albumId: a1, path: '/mod/Mechs/big.glb', size: 500_000, mtime: 100, format: 'glb' });
  catalog.upsertModel({ libraryId: modLib.id, albumId: a1, path: '/mod/Mechs/small.obj', size: 20_000, mtime: 100, format: 'obj' });
  catalog.upsertModel({ libraryId: modLib.id, albumId: a2, path: '/mod/Muted/huge.glb', size: 9_000_000, mtime: 100, format: 'glb' });
  const a1Models = catalog.modelPage({ albumId: a1 }, 0, 10).models;
  const big = a1Models.find((m) => m.name === 'big.glb')!;
  const small = a1Models.find((m) => m.name === 'small.obj')!;

  catalog.setAlbumPinned(a1, true);
  catalog.setAlbumTags(a1, ['sci-fi', 'hero']);
  catalog.setAlbumHidden(a2, true);
  catalog.setAlbumCover(a1, small.id);

  const modBrowse = catalog.browseLibrary(user, modLib.id)!;
  assert.equal(modBrowse.allModels!.cover, `/api/models/${big.id}/thumb?v=100`, 'All Models skips muted album huge.glb');
  const mechs = modBrowse.albums!.find((a) => a.id === a1)!;
  assert.equal(mechs.coverModelId, small.id);
  assert.equal(mechs.coverOverride, true);
  assert.equal(mechs.pinned, true);
  assert.deepEqual(mechs.tags, ['hero', 'sci-fi']);
  assert.equal(mechs.helperCount, 1);

  const single = catalog.album(a1)!;
  assert.equal(single.coverModelId, small.id);
  assert.equal(single.coverOverride, true);
  assert.equal(single.pinned, true);
  assert.deepEqual(single.tags, ['hero', 'sci-fi']);

  const candidates = catalog.modelCoverCandidates(4);
  assert.equal(candidates.length, 1, 'hidden album excluded from prewarm candidates');
  assert.equal(candidates[0][0].id, small.id, 'override model ranked first in prewarm candidates');
});

test('PhotoArt serves small upright JPEGs directly without spawning ffmpeg or writing cache', { skip: !hasFfmpeg }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-photo-fast-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore(path.join(dir, 'data'));
  const ff = new FFmpeg(() => store.config);
  const photos = new PhotoArt(ff, store);
  const jpgPath = path.join(dir, 'small.jpg');
  const raw = jpegBytes(dir, 300, 200, 'blue');
  fs.writeFileSync(jpgPath, raw);
  const st = fs.statSync(jpgPath);

  const chunks: Buffer[] = [];
  let status = 0;
  let contentType = '';
  const req = { method: 'GET', headers: {}, destroyed: false } as unknown as http.IncomingMessage;
  const res = {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    setHeader() {},
    removeHeader() {},
    on() { return this; },
    once() { return this; },
    emit() { return false; },
    writeHead(code: number, headers: Record<string, string>) {
      status = code;
      contentType = headers['Content-Type'] ?? '';
      this.headersSent = true;
      return this;
    },
    write(chunk: Buffer) { chunks.push(Buffer.from(chunk)); return true; },
    end(chunk?: Buffer) {
      if (chunk) chunks.push(Buffer.from(chunk));
      this.writableEnded = true;
    },
    destroy() { this.destroyed = true; },
  } as unknown as http.ServerResponse;

  await photos.thumb(req, res, {
    id: 1, library_id: 1, album_id: 1, path: jpgPath, size: st.size, mtime: Math.floor(st.mtimeMs),
    name: 'small.jpg', sort_name: 'small.jpg', format: 'jpg', width: 300, height: 200, orientation: 1,
    taken_at: null, shot_at: 100, camera: null, preview_offset: null, preview_length: null, added_at: 100,
  }, 's', true);
  // Wait for sendFile stream to finish writing.
  for (let i = 0; i < 50 && !res.writableEnded; i++) await new Promise((r) => setTimeout(r, 10));

  assert.equal(status, 200);
  assert.equal(contentType, 'image/jpeg');
  assert.ok(Buffer.concat(chunks).equals(raw), 'served original small upright JPEG untouched');
  assert.deepEqual(fs.readdirSync(store.path('cache', 'photos')), [], 'no duplicate cache file created');
});

test('writeLightGlb shrinks oversized JPEGs via piped ffmpeg without temp dirs', { skip: !hasFfmpeg }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-glb-jpeg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bigJpg = jpegBytes(dir, 2560, 128, 'green');
  const glb = glbTextured(bigJpg, { mimeType: 'image/jpeg' });
  const src = path.join(dir, 'big-jpg.glb');
  const out = path.join(dir, 'light-jpg.glb');
  fs.writeFileSync(src, glb);

  const shrunk = await writeLightGlb('ffmpeg', src, out);
  assert.equal(shrunk, true, 'oversized JPEG texture should be detected and downscaled');
  const result = fs.readFileSync(out);
  assert.equal(result.toString('latin1', 0, 4), 'glTF');
  const jsonLen = result.readUInt32LE(12);
  const json = JSON.parse(result.toString('utf8', 20, 20 + jsonLen));
  assert.equal(json.asset.extras.rubiconLight, true);
  assert.equal(json.images[0].mimeType, 'image/jpeg');
});

test('TitleTranslator skips newly locked titles mid-run with targeted O(1) lock check', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-trans-eff-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'library.db'));
  cleanup.defer(() => db.close());
  const catalog = new Catalog(db);
  const locks = new Locks(db);
  const lib = catalog.createLibrary('Movies', 'movies', ['/m']);
  const probeStreams = [{ index: 0, codec_type: 'video' as const, codec_name: 'h264', width: 1920, height: 1080 }];
  catalog.upsertScannedItem({
    libraryId: lib.id, seriesId: null, kind: 'movie', path: '/m/a/one.mkv', size: 10, mtime: 1,
    title: '千と千尋の神隠し', sortTitle: 'one', year: 2001, season: null, episode: null, duration: 100,
    container: 'mkv', videoCodec: 'h264', audioCodec: null, width: 1920, height: 1080, bitrate: 1000,
    probeStreams, formatName: 'matroska', externalSubs: [], posterPath: null,
  });
  catalog.upsertScannedItem({
    libraryId: lib.id, seriesId: null, kind: 'movie', path: '/m/b/two.mkv', size: 10, mtime: 1,
    title: 'となりのトトロ', sortTitle: 'two', year: 1988, season: null, episode: null, duration: 100,
    container: 'mkv', videoCodec: 'h264', audioCodec: null, width: 1920, height: 1080, bitrate: 1000,
    probeStreams, formatName: 'matroska', externalSubs: [], posterPath: null,
  });

  const sent: string[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const title = body.messages[1].content;
    sent.push(title);
    // Lock the second folder while the first title is being translated.
    if (sent.length === 1) await locks.add('/m/b', '123456');
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Spirited Away' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };

  const translator = new TitleTranslator(
    db,
    () => ({ translateTitles: true, ollamaUrl: 'http://127.0.0.1:18434/v1', translateModel: 'test' }),
    fakeFetch,
    locks,
    { hermesHome: null },
  );
  translator.schedule();
  for (let i = 0; i < 100 && translator.status.running; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent, ['千と千尋の神隠し'], 'second title must be skipped once its folder is locked');
});
