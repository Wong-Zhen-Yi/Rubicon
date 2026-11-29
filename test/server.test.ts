// End-to-end: real server, real ffmpeg, generated sample videos. Skipped when ffmpeg is not installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startServer } from '../src/main.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovs-test-'));
const media = path.join(tmp, 'media');
let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
let adminCookie = '';

function ffmpeg(args: string[]) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  if (r.status !== 0) throw new Error(r.stderr.toString());
}

async function call(p: string, opts: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  const res = await fetch(base + p, {
    method: opts.method ?? 'GET',
    headers: {
      'X-Requested-With': 'test',
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return res;
}

before(async () => {
  if (!hasFfmpeg) return;
  const movieDir = path.join(media, 'Movies', 'Sample Movie (2020)');
  const showDir = path.join(media, 'Shows', 'Sample Show', 'Season 1');
  fs.mkdirSync(movieDir, { recursive: true });
  fs.mkdirSync(showDir, { recursive: true });
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(movieDir, 'sample.movie.2020.mp4')]);
  fs.writeFileSync(path.join(movieDir, 'sample.movie.2020.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHello\n\n');
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '6', '-g', '48',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', path.join(showDir, 'Sample.Show.S01E01.Pilot.mkv')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(showDir, 'Sample.Show.S01E02.mkv')]);
  app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  base = `http://127.0.0.1:${app.port}`;
});

after(async () => {
  await app?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('full flow: setup, libraries, browsing, playback, progress', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async (t) => {
  await t.test('first run needs setup and blocks everything else', async () => {
    assert.deepEqual(await (await call('/api/setup')).json(), { needsSetup: true });
    assert.equal((await call('/api/libraries')).status, 401);
    const bad = await call('/api/setup', { method: 'POST', body: { username: 'admin', password: '123' } });
    assert.equal(bad.status, 400);
  });

  await t.test('setup creates an admin and a session cookie', async () => {
    const res = await call('/api/setup', { method: 'POST', body: { username: 'admin', password: 'secret123' } });
    assert.equal(res.status, 200);
    adminCookie = res.headers.get('set-cookie')!.split(';')[0];
    const me = await (await call('/api/me', { cookie: adminCookie })).json();
    assert.equal(me.isAdmin, true);
    assert.equal((await call('/api/setup', { method: 'POST', body: { username: 'x', password: 'secret123' } })).status, 409);
  });

  await t.test('writes with a cookie require the X-Requested-With header', async () => {
    const res = await fetch(base + '/api/scan', { method: 'POST', headers: { Cookie: adminCookie } });
    assert.equal(res.status, 403);
  });

  await t.test('library folders are validated', async () => {
    const res = await call('/api/libraries', { method: 'POST', cookie: adminCookie, body: { name: 'X', type: 'movies', paths: [path.join(tmp, 'missing')] } });
    assert.equal(res.status, 400);
  });

  await t.test('adding libraries scans them', async () => {
    for (const [name, type, dir] of [['Movies', 'movies', 'Movies'], ['Shows', 'shows', 'Shows']]) {
      const res = await call('/api/libraries', { method: 'POST', cookie: adminCookie, body: { name, type, paths: [path.join(media, dir)] } });
      assert.equal(res.status, 200);
    }
    await app.scanner.idle();
    const libs = await (await call('/api/libraries', { cookie: adminCookie })).json();
    assert.deepEqual(libs.map((l: any) => [l.name, l.count]), [['Movies', 1], ['Shows', 1]]);
    assert.deepEqual(app.scanner.status.errors, []);
  });

  let movieId = 0;
  let ep1 = 0;
  await t.test('browse movies and series', async () => {
    const movies = await (await call('/api/libraries/1', { cookie: adminCookie })).json();
    assert.equal(movies.items[0].title, 'Sample Movie');
    assert.equal(movies.items[0].year, 2020);
    movieId = movies.items[0].id;
    const shows = await (await call('/api/libraries/2', { cookie: adminCookie })).json();
    const series = await (await call(`/api/series/${shows.series[0].id}`, { cookie: adminCookie })).json();
    assert.equal(series.series.title, 'Sample Show');
    assert.deepEqual(series.episodes.map((e: any) => [e.season, e.episode, e.title]), [[1, 1, 'Pilot'], [1, 2, 'Episode 2']]);
    ep1 = series.episodes[0].id;
    const item = await (await call(`/api/items/${ep1}`, { cookie: adminCookie })).json();
    assert.equal(item.next.episode, 2);
    assert.equal(item.media.audio[0].codec, 'ac3');
  });

  await t.test('direct play supports byte ranges', async () => {
    const res = await call(`/api/items/${movieId}/direct`, { cookie: adminCookie, headers: { Range: 'bytes=0-99' } });
    assert.equal(res.status, 206);
    assert.equal((await res.arrayBuffer()).byteLength, 100);
    assert.match(res.headers.get('content-range')!, /^bytes 0-99\/\d+$/);
  });

  await t.test('playback plan picks direct play or conversion', async () => {
    const caps = 'vc=h264&ac=aac,mp3&containers=mp4';
    const direct = await (await call(`/api/items/${movieId}/plan?${caps}`, { cookie: adminCookie })).json();
    assert.equal(direct.mode, 'direct');
    const mkv = await (await call(`/api/items/${ep1}/plan?${caps}&start=3`, { cookie: adminCookie })).json();
    assert.equal(mkv.mode, 'transcode');
    assert.equal(mkv.copyVideo, true);
    assert.equal(mkv.copyAudio, false); // AC3 is converted to AAC
    assert.ok(Math.abs(mkv.start - 2) < 0.05, `start ${mkv.start}`); // keyframes every 2 s, so a copied stream starts near 2 s
  });

  await t.test('conversion streams fragmented MP4', async () => {
    const res = await call(`/api/items/${ep1}/transcode?vc=h264&ac=aac&start=1`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.subarray(4, 8).toString(), 'ftyp');
    assert.ok(buf.length > 10_000);
    const encoded = await call(`/api/items/${ep1}/transcode?vc=none&maxHeight=144`, { cookie: adminCookie });
    assert.equal(encoded.headers.get('x-transcode-video'), 'encode');
    await encoded.arrayBuffer();
  });

  await t.test('subtitles are served as WebVTT', async () => {
    const res = await call(`/api/items/${movieId}/subtitles/x0.vtt`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /^WEBVTT/);
    assert.match(text, /00:01\.000 --> 00:02\.000\nHello/);
  });

  await t.test('thumbnails are generated', async () => {
    const res = await call(`/api/items/${ep1}/image`, { cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
  });

  await t.test('progress, continue watching and watched state', async () => {
    let r = await (await call(`/api/items/${ep1}/progress`, { method: 'POST', cookie: adminCookie, body: { position: 2 } })).json();
    assert.deepEqual(r, { watched: false, position: 2 });
    let home = await (await call('/api/home', { cookie: adminCookie })).json();
    assert.deepEqual(home.continueWatching.map((x: any) => x.id), [ep1]);
    r = await (await call(`/api/items/${ep1}/progress`, { method: 'POST', cookie: adminCookie, body: { position: 5.9 } })).json();
    assert.equal(r.watched, true);
    home = await (await call('/api/home', { cookie: adminCookie })).json();
    assert.equal(home.continueWatching.length, 0);
    assert.equal(home.nextUp[0].episode, 2);
  });

  await t.test('regular users can watch but not administer', async () => {
    assert.equal((await call('/api/users', { method: 'POST', cookie: adminCookie, body: { username: 'kid', password: 'secret123' } })).status, 200);
    const login = await call('/api/login', { method: 'POST', body: { username: 'kid', password: 'secret123' } });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await call('/api/libraries/1', { cookie })).status, 200);
    assert.equal((await call('/api/settings', { cookie })).status, 403);
    assert.equal((await call('/api/fs', { cookie })).status, 403);
    // Progress is per person.
    const home = await (await call('/api/home', { cookie })).json();
    assert.equal(home.nextUp.length, 0);
    assert.equal((await call('/api/login', { method: 'POST', body: { username: 'kid', password: 'wrong' } })).status, 401);
  });

  await t.test('removed files leave the library on rescan', async () => {
    fs.rmSync(path.join(media, 'Shows', 'Sample Show', 'Season 1', 'Sample.Show.S01E02.mkv'));
    await call('/api/scan', { method: 'POST', cookie: adminCookie });
    await app.scanner.idle();
    const shows = await (await call('/api/libraries/2', { cookie: adminCookie })).json();
    assert.equal(shows.series[0].episodes, 1);
  });
});
