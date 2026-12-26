// End-to-end: real server, real ffmpeg, generated sample videos. Skipped when ffmpeg is not installed.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startServer } from '../src/main.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-test-'));
const media = path.join(tmp, 'media');
let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
let deviceCookie = '';
const CONTROL = 'test-control-token';
const TRAY = { Authorization: `Bearer ${CONTROL}` };
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/** fetch() won't set Host or forwarding headers, which decide whether a request counts as this computer. */
function withHost(method: string, p: string, host: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(base + p, { method, headers: { Host: host, 'X-Requested-With': 'test', ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function ffmpeg(args: string[]) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  if (r.status !== 0) throw new Error(r.stderr.toString());
  return r.stdout;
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
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(movieDir, 'sample.movie.2020.mp4')]);
  const olderDir = path.join(media, 'Movies', 'Another Film (1999)');
  fs.mkdirSync(olderDir, { recursive: true });
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(olderDir, 'Another.Film.1999.mp4')]);
  // A big noisy poster, like the multi-megabyte artwork people keep beside their films.
  ffmpeg(['-f', 'lavfi', '-i', 'nullsrc=s=1200x1800,geq=random(1)*255:128:128', '-frames:v', '1', '-q:v', '2', path.join(olderDir, 'poster.jpg')]);
  fs.writeFileSync(path.join(movieDir, 'sample.movie.2020.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHello\n\n');
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '6', '-g', '48',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', path.join(showDir, 'Sample.Show.S01E01.Pilot.mkv')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(showDir, 'Sample.Show.S01E02.mkv')]);
  app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: CONTROL });
  base = `http://127.0.0.1:${app.port}`;
});

after(async () => {
  await app?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('full flow: pairing, libraries, browsing, playback, progress', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async (t) => {
  await t.test('this computer is trusted without pairing', async () => {
    assert.deepEqual(await (await call('/api/me')).json(), { local: true, canManage: true, device: null, canPair: false });
    assert.equal((await call('/api/libraries')).status, 200);
    // Opened through a domain name, it could be DNS rebinding from a web page, so it isn't trusted.
    assert.equal((await withHost('GET', '/api/me', 'evil.example:8420')).status, 401);
    assert.equal((await withHost('GET', '/api/me', '127.0.0.1:8420', { 'X-Forwarded-For': '203.0.113.9' })).status, 401, 'proxied requests are not local');
  });

  await t.test('other devices need pairing, and only this computer can pair them', async () => {
    app.store.update({ trustLocal: false }); // From here on, requests behave like they come from another device.
    assert.equal((await call('/api/libraries')).status, 401);
    assert.equal((await call('/api/me')).status, 401);
    assert.equal((await call('/api/pair', { method: 'POST' })).status, 401);
    const p = await (await call('/api/control/pair', { method: 'POST', headers: TRAY })).json();
    const redeem = await call('/api/pair/redeem', { method: 'POST', body: { code: p.code }, headers: { 'User-Agent': IPHONE } });
    assert.equal(redeem.status, 200);
    deviceCookie = redeem.headers.get('set-cookie')!.split(';')[0];
    const me = await (await call('/api/me', { cookie: deviceCookie })).json();
    assert.equal(me.local, false);
    assert.equal(me.device.name, 'Safari on iPhone');
    assert.equal((await call('/api/pair', { method: 'POST', cookie: deviceCookie })).status, 403, 'paired devices cannot pair others');
    // The rest of this file manages the server from the phone, which it has to be allowed to do (test/access.test.ts).
    assert.equal(me.canManage, false);
    app.store.update({ trustLocal: true });
    assert.equal((await call(`/api/devices/${me.device.id}`, { method: 'PUT', body: { canManage: true } })).status, 200);
    app.store.update({ trustLocal: false });
  });

  await t.test('writes with a cookie require the X-Requested-With header', async () => {
    const res = await fetch(base + '/api/scan', { method: 'POST', headers: { Cookie: deviceCookie } });
    assert.equal(res.status, 403);
  });

  await t.test('library folders are validated', async () => {
    const res = await call('/api/libraries', { method: 'POST', cookie: deviceCookie, body: { name: 'X', type: 'movies', paths: [path.join(tmp, 'missing')] } });
    assert.equal(res.status, 400);
  });

  await t.test('adding libraries scans them', async () => {
    for (const [name, type, dir] of [['Movies', 'movies', 'Movies'], ['Shows', 'shows', 'Shows']]) {
      const res = await call('/api/libraries', { method: 'POST', cookie: deviceCookie, body: { name, type, paths: [path.join(media, dir)] } });
      assert.equal(res.status, 200);
    }
    await app.scanner.idle();
    const libs = await (await call('/api/libraries', { cookie: deviceCookie })).json();
    assert.deepEqual(libs.map((l: any) => [l.name, l.count]), [['Movies', 2], ['Shows', 1]]);
    assert.deepEqual(app.scanner.status.errors, []);
  });

  let movieId = 0;
  let ep1 = 0;
  await t.test('browse movies and series', async () => {
    const movies = await (await call('/api/libraries/1', { cookie: deviceCookie })).json();
    assert.deepEqual(movies.items.map((m: any) => [m.title, m.year]), [['Another Film', 1999], ['Sample Movie', 2020]]);
    movieId = movies.items[1].id;
    const shows = await (await call('/api/libraries/2', { cookie: deviceCookie })).json();
    const series = await (await call(`/api/series/${shows.series[0].id}`, { cookie: deviceCookie })).json();
    assert.equal(series.series.title, 'Sample Show');
    assert.deepEqual(series.episodes.map((e: any) => [e.season, e.episode, e.title]), [[1, 1, 'Pilot'], [1, 2, 'Episode 2']]);
    ep1 = series.episodes[0].id;
    const item = await (await call(`/api/items/${ep1}`, { cookie: deviceCookie })).json();
    assert.equal(item.next.episode, 2);
    assert.equal(item.media.audio[0].codec, 'ac3');
  });

  await t.test('saved cards preserve order, omit missing titles and expose only summary metadata', async () => {
    const paired = { cookie: deviceCookie };
    const series = (await (await call('/api/libraries/2', paired)).json()).series[0];
    const saved = await (await call(`/api/saved?keys=s${series.id},i999999,i${movieId}`, paired)).json();
    assert.deepEqual(saved.map((x: any) => x.title), ['Sample Show', 'Sample Movie']);
    assert.equal(saved[1].hasSubs, true);
    assert.equal(saved[1].hdr, false);
    assert.ok(Array.isArray(saved[1].languages));
    for (const title of saved) {
      assert.equal(title.path, undefined);
      assert.equal(title.probe_json, undefined);
    }
    assert.equal((await call('/api/saved?keys=bad', paired)).status, 400);
    assert.ok((await (await call('/api/surprise', paired)).json()).id);
  });

  await t.test('timeline previews use bounded slots and chapterless videos return an empty list', async () => {
    const paired = { cookie: deviceCookie };
    const url = `/api/items/${movieId}`;
    const frame = await call(url + '/frames/60', paired);
    assert.equal(frame.status, 200);
    assert.equal(frame.headers.get('content-type'), 'image/jpeg');
    assert.ok((await frame.arrayBuffer()).byteLength > 0);
    for (const slot of ['-1', '1.5', '120']) assert.equal((await call(url + '/frames/' + slot, paired)).status, 400);
    assert.deepEqual(await (await call(url + '/chapters', paired)).json(), []);
  });

  await t.test('libraries sort by every option, in either order', async () => {
    const titles = async (q: string) => (await (await call(`/api/libraries/1?${q}`, { cookie: deviceCookie })).json()).items.map((m: any) => m.title);
    assert.deepEqual(await titles('sort=year'), ['Sample Movie', 'Another Film']);
    assert.deepEqual(await titles('sort=year&order=asc'), ['Another Film', 'Sample Movie']);
    assert.deepEqual(await titles('sort=duration'), ['Sample Movie', 'Another Film']);
    assert.deepEqual(await titles('sort=title&order=desc'), ['Sample Movie', 'Another Film']);
    assert.deepEqual(await titles('sort=constructor'), ['Another Film', 'Sample Movie'], 'unknown keys sort by title');
    assert.deepEqual((await titles('sort=random')).toSorted(), ['Another Film', 'Sample Movie'], 'a random order still lists everything');
    for (const [lib, keys] of [[1, ['title', 'added', 'year', 'watched', 'duration', 'resolution', 'size', 'random']], [2, ['title', 'added', 'year', 'watched', 'episodes', 'unwatched', 'random']]] as const) {
      for (const key of keys) {
        for (const order of ['', 'asc', 'desc']) {
          const res = await call(`/api/libraries/${lib}?sort=${key}&order=${order}`, { cookie: deviceCookie });
          assert.equal(res.status, 200, `library ${lib} sort=${key} order=${order}`);
        }
      }
    }
    const m = (await (await call('/api/libraries/1', { cookie: deviceCookie })).json()).items[1];
    assert.ok(m.size > 0);
    assert.equal(m.lastWatchedAt, null);
  });

  await t.test('the app files are compressed when the browser accepts it', async () => {
    for (const [p, enc] of [['/app.js', 'br'], ['/app.js', 'gzip'], ['/styles.css', 'br']]) {
      const res = await call(p, { cookie: deviceCookie, headers: { 'Accept-Encoding': enc } });
      assert.equal(res.headers.get('content-encoding'), enc, `${p} ${enc}`);
      assert.ok((await res.text()).length > 0);
    }
    const plain = await call('/app.js', { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(plain.headers.get('content-encoding'), null);
    const etag = (await call('/app.js', { headers: { 'Accept-Encoding': 'br' } })).headers.get('etag')!;
    assert.equal((await call('/app.js', { headers: { 'Accept-Encoding': 'br', 'If-None-Match': etag } })).status, 304);
  });

  await t.test('direct play supports byte ranges', async () => {
    const res = await call(`/api/items/${movieId}/direct`, { cookie: deviceCookie, headers: { Range: 'bytes=0-99' } });
    assert.equal(res.status, 206);
    assert.equal((await res.arrayBuffer()).byteLength, 100);
    assert.match(res.headers.get('content-range')!, /^bytes 0-99\/\d+$/);
  });

  await t.test('playback plan picks direct play or conversion', async () => {
    const caps = 'vc=h264&ac=aac,mp3&containers=mp4';
    const direct = await (await call(`/api/items/${movieId}/plan?${caps}`, { cookie: deviceCookie })).json();
    assert.equal(direct.mode, 'direct');
    const mkv = await (await call(`/api/items/${ep1}/plan?${caps}&start=3`, { cookie: deviceCookie })).json();
    assert.equal(mkv.mode, 'transcode');
    assert.equal(mkv.copyVideo, true);
    assert.equal(mkv.copyAudio, false); // AC3 is converted to AAC
    assert.ok(Math.abs(mkv.start - 2) < 0.05, `start ${mkv.start}`); // keyframes every 2 s, so a copied stream starts near 2 s
  });

  await t.test('conversion streams fragmented MP4', async () => {
    const res = await call(`/api/items/${ep1}/transcode?vc=h264&ac=aac&start=1`, { cookie: deviceCookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.subarray(4, 8).toString(), 'ftyp');
    assert.ok(buf.length > 10_000);
    const encoded = await call(`/api/items/${ep1}/transcode?vc=none&maxHeight=144`, { cookie: deviceCookie });
    assert.equal(encoded.headers.get('x-transcode-video'), 'encode');
    await encoded.arrayBuffer();
  });

  await t.test('conversion falls back to another encoder when the chosen graphics encoder is not available', async () => {
    // AMF is Windows-only, so ffmpeg on this machine can't use it. Conversions must still work.
    const before = app.store.config.hwAccel;
    app.store.update({ hwAccel: 'amf' });
    try {
      const res = await call(`/api/items/${ep1}/transcode?vc=none&maxHeight=144`, { cookie: deviceCookie });
      assert.equal(res.headers.get('x-transcode-video'), 'encode');
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.subarray(4, 8).toString(), 'ftyp');
      assert.ok(buf.length > 10_000, `got ${buf.length} bytes`);
      const settings = await (await call('/api/settings', { cookie: deviceCookie })).json();
      assert.equal(settings.config.hwAccel, 'amf');
      assert.notEqual(settings.hwAccelActive, 'amf');
    } finally {
      app.store.update({ hwAccel: before });
    }
  });

  await t.test('a browser without H.264 and AAC can stream WebM from a playback plan', async () => {
    const caps = 'format=webm&vc=vp8,vp9&ac=opus&containers=webm&start=2';
    const plan = await (await call(`/api/items/${movieId}/plan?${caps}`, { cookie: deviceCookie })).json();
    assert.equal(plan.mode, 'transcode');
    assert.equal(plan.start, 2);
    assert.equal(plan.copyVideo, false);
    assert.equal(plan.copyAudio, false);

    const head = await call(plan.url, { method: 'HEAD', cookie: deviceCookie });
    assert.equal(head.headers.get('content-type'), 'video/webm');
    const res = await call(plan.url, { cookie: deviceCookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/webm');
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', 'pipe:0'], {
      input: Buffer.from(await res.arrayBuffer()),
      encoding: 'utf8',
    });
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(probe.stdout.trim().split(/\r?\n/), ['vp8', 'opus']);
  });

  await t.test('the progressive endpoint rejects HLS for GET and HEAD', async () => {
    for (const method of ['GET', 'HEAD']) {
      const res = await call(`/api/items/${ep1}/transcode?format=hls`, { method, cookie: deviceCookie });
      assert.equal(res.status, 400, method);
      await res.arrayBuffer();
    }
  });

  await t.test('unused HLS plans leave the only conversion slot available', async () => {
    const settings = await call('/api/settings', { method: 'PUT', cookie: deviceCookie, body: { maxTranscodes: 1 } });
    assert.equal((await settings.json()).config.maxTranscodes, 1);
    const endpoint = `/api/items/${ep1}/plan?format=hls&forceTranscode=1`;
    const unused = await call(endpoint, { cookie: deviceCookie });
    assert.equal(unused.status, 200);
    const abandoned = await unused.json();
    try {
      const head = await call(abandoned.url, { method: 'HEAD', cookie: deviceCookie });
      assert.equal(head.status, 200);
      const init = await call(abandoned.url.replace('index.m3u8', 'init.mp4'), { cookie: deviceCookie });
      assert.equal(init.status, 404, 'planning and probing a playlist do not generate segments');
      await init.arrayBuffer();
      const replacement = await call(endpoint + '&start=2', { cookie: deviceCookie });
      assert.equal(replacement.status, 200);
      const plan = await replacement.json();
      try {
        const playlist = await call(plan.url, { cookie: deviceCookie });
        assert.equal(playlist.status, 200);
        assert.match(await playlist.text(), /#EXTINF/);
      } finally {
        await (await call(plan.url.replace('/index.m3u8', ''), { method: 'DELETE', cookie: deviceCookie })).arrayBuffer();
      }
    } finally {
      await (await call(abandoned.url.replace('/index.m3u8', ''), { method: 'DELETE', cookie: deviceCookie })).arrayBuffer();
      await (await call('/api/settings', { method: 'PUT', cookie: deviceCookie, body: { maxTranscodes: 4 } })).arrayBuffer();
    }
  });

  await t.test('HLS stops serving conversions that exceed the cache budget', async () => {
    const settings = await call('/api/settings', {
      method: 'PUT', cookie: deviceCookie, body: { maxHlsCacheBytes: 1024 },
    });
    assert.equal((await settings.json()).config.maxHlsCacheBytes, 1024);
    const response = await call(`/api/items/${ep1}/plan?format=hls`, { cookie: deviceCookie });
    assert.equal(response.status, 200);
    const plan = await response.json();
    try {
      const playlist = await call(plan.url, { cookie: deviceCookie });
      assert.equal(playlist.status, 507);
      assert.match((await playlist.json()).error, /cache/i);
      const segment = await call(plan.url.replace('index.m3u8', 'seg00000.m4s'), { cookie: deviceCookie });
      assert.equal(segment.status, 507);
      await segment.arrayBuffer();
    } finally {
      await (await call(plan.url.replace('/index.m3u8', ''), { method: 'DELETE', cookie: deviceCookie })).arrayBuffer();
      await (await call('/api/settings', {
        method: 'PUT', cookie: deviceCookie, body: { maxHlsCacheBytes: 4 * 1024 ** 3 },
      })).arrayBuffer();
    }
  });

  await t.test('Apple browsers get conversions as HLS, which they can play without byte ranges', async () => {
    const caps = 'format=hls&vc=h264,hevc&ac=aac,mp3&containers=mp4';
    // A file the browser plays as it is still plays directly.
    const direct = await (await call(`/api/items/${movieId}/plan?${caps}`, { cookie: deviceCookie })).json();
    assert.equal(direct.mode, 'direct');

    const plan = await (await call(`/api/items/${ep1}/plan?${caps}&start=3`, { cookie: deviceCookie })).json();
    assert.equal(plan.mode, 'transcode');
    assert.equal(plan.copyVideo, true);
    assert.ok(Math.abs(plan.start - 2) < 0.05, `start ${plan.start}`);
    assert.match(plan.url, /^\/api\/hls\/[\w-]+\/index\.m3u8$/);

    const res = await call(plan.url, { cookie: deviceCookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.apple.mpegurl');
    const playlist = await res.text();
    // Without a start point Safari treats an unfinished playlist as live and joins near the end.
    assert.match(playlist, /#EXT-X-START:TIME-OFFSET=0/);
    assert.match(playlist, /#EXTINF:/);
    assert.match(playlist, /#EXT-X-MAP:URI="init\.mp4"/);
    const segment = playlist.split('\n').find((l) => l.endsWith('.m4s'))!;
    const dir = plan.url.replace(/index\.m3u8$/, '');
    for (const f of ['init.mp4', segment]) {
      const r = await call(dir + f, { cookie: deviceCookie });
      assert.equal(r.status, 200, f);
      await r.arrayBuffer();
    }
    // Only the conversion's own files are served.
    assert.equal((await call(dir + '..%2Fconfig.json', { cookie: deviceCookie })).status, 404);

    // The whole conversion decodes as video and AAC audio.
    // ffprobe fetches from this process's server, so it must not block the event loop.
    const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'error', '-headers', `Cookie: ${deviceCookie}\r\n`, '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', base + plan.url]);
    // An HLS stream lists its streams once on their own and once in its program.
    assert.deepEqual([...new Set(stdout.split(/\r?\n/).filter(Boolean))].sort(), ['aac', 'h264']);

    // The player stops a conversion it no longer needs.
    assert.equal((await call(plan.url.replace(/\/index\.m3u8$/, ''), { method: 'DELETE', cookie: deviceCookie })).status, 200);
    assert.equal((await call(plan.url, { cookie: deviceCookie })).status, 404);
  });

  await t.test('paired mobile playback sessions work without cookies on media requests and revoke on unpair', async () => {
    // Pair a dedicated mobile device so we can test revocation without disturbing deviceCookie.
    const pair = await (await call('/api/control/pair', { method: 'POST', headers: TRAY })).json();
    const mobileCookie = (await call('/api/pair/redeem', {
      method: 'POST',
      body: { code: pair.code },
      headers: { 'User-Agent': IPHONE },
    })).headers.get('set-cookie')!.split(';')[0];

    // 1. Direct play session streams byte ranges without a Cookie header.
    const directRes = await call(`/api/items/${movieId}/play`, {
      method: 'POST',
      cookie: mobileCookie,
      body: { transport: 'hls-native', format: 'hls', vc: ['h264'], ac: ['aac'], containers: ['mp4'] },
    });
    assert.equal(directRes.status, 200);
    const direct = await directRes.json();
    assert.equal(direct.mode, 'direct');
    assert.equal(direct.transport, 'direct');
    assert.match(direct.url, /^\/api\/play\/[A-Za-z0-9_-]{32}\/direct$/);

    const directRange = await call(direct.url, { headers: { Range: 'bytes=0-63' } });
    assert.equal(directRange.status, 206, 'direct session streams without cookies');
    assert.equal((await directRange.arrayBuffer()).byteLength, 64);
    assert.equal((await call(direct.url, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403, 'cross-site embeds stay blocked');
    assert.equal((await call('/api/play/not-a-real-session/direct')).status, 401, 'unknown session IDs are rejected');

    // 2. Native HLS session serves a multivariant master playlist + segments without cookies.
    const hlsRes = await call(`/api/items/${ep1}/play`, {
      method: 'POST',
      cookie: mobileCookie,
      body: { transport: 'hls-native', format: 'hls', vc: ['h264'], ac: ['aac'], containers: ['mp4'], start: 1 },
    });
    assert.equal(hlsRes.status, 200);
    const hls = await hlsRes.json();
    assert.equal(hls.mode, 'transcode');
    assert.equal(hls.transport, 'hls-native');
    assert.match(hls.url, /^\/api\/play\/[A-Za-z0-9_-]{32}\/master\.m3u8$/);

    const masterRes = await call(hls.url); // No cookie!
    assert.equal(masterRes.status, 200);
    const master = await masterRes.text();
    assert.match(master, /^#EXTM3U/);
    assert.match(master, /#EXT-X-STREAM-INF:.*CODECS="avc1\.[0-9a-f]{6},mp4a\.40\.\d+"/);
    assert.match(master, /RESOLUTION=320x240/);
    assert.match(master, /\nindex\.m3u8\n/);

    // ffprobe decodes the entire master playlist -> media playlist -> init.mp4 -> segments with NO Cookie header.
    const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', base + hls.url]);
    assert.deepEqual([...new Set(stdout.split(/\r?\n/).filter(Boolean))].sort(), ['aac', 'h264']);

    // Status endpoint reports healthy session details when authenticated, and rejects cookie-free callers.
    assert.equal((await call(hls.statusUrl)).status, 401);
    const st = await (await call(hls.statusUrl, { cookie: mobileCookie })).json();
    assert.ok(st.state === 'ready' || st.state === 'done', `unexpected state ${st.state}`);
    assert.ok(st.segmentsReady >= 1);
    assert.equal(st.error, null);

    // 3. Unpairing the mobile device immediately revokes its active playback session URLs.
    const devices = await (await call('/api/devices', { cookie: mobileCookie })).json();
    const mobileDevice = devices.find((d: any) => d.current);
    assert.ok(mobileDevice);
    assert.equal((await call(`/api/devices/${mobileDevice.id}`, { method: 'DELETE', cookie: deviceCookie })).status, 200);
    assert.equal((await call(direct.url)).status, 401, 'revoked device direct URL stops working immediately');
    assert.equal((await call(hls.url)).status, 401, 'revoked device HLS URL stops working immediately');
  });

  await t.test('MSE HLS session converts AC3 audio to AAC and serves playlist without cookies', async () => {
    const res = await call(`/api/items/${ep1}/play`, {
      method: 'POST',
      cookie: deviceCookie,
      body: { transport: 'hls-mse', format: 'hls', vc: ['h264', 'hevc'], ac: ['aac', 'ac3'], containers: ['mp4'] },
    });
    assert.equal(res.status, 200);
    const plan = await res.json();
    assert.equal(plan.mode, 'transcode');
    assert.equal(plan.transport, 'hls-mse');
    assert.equal(plan.copyVideo, true);
    assert.equal(plan.copyAudio, false, 'AC3 is converted to AAC for MSE playback');
    assert.match(plan.url, /^\/api\/play\/[A-Za-z0-9_-]{32}\/index\.m3u8$/);
    try {
      const playlistRes = await call(plan.url);
      assert.equal(playlistRes.status, 200);
      const playlist = await playlistRes.text();
      assert.match(playlist, /#EXT-X-START:TIME-OFFSET=0\n/);
      assert.doesNotMatch(playlist, /PRECISE=YES/);
      assert.match(playlist, /#EXT-X-MAP:URI="init\.mp4"/);
    } finally {
      await (await call(plan.stopUrl, { method: 'DELETE', cookie: deviceCookie })).arrayBuffer();
    }
  });

  await t.test('subtitles are served as WebVTT', async () => {
    const res = await call(`/api/items/${movieId}/subtitles/x0.vtt`, { cookie: deviceCookie });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /^WEBVTT/);
    assert.match(text, /00:01\.000 --> 00:02\.000\nHello/);
  });

  await t.test('thumbnails are generated', async () => {
    const res = await call(`/api/items/${ep1}/image`, { cookie: deviceCookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
  });

  await t.test('movie tiles are served as looping GIF previews', async () => {
    const res = await call(`/api/items/${movieId}/image?animated=1&v=2`, { cookie: deviceCookie });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/gif');
    const gif = Buffer.from(await res.arrayBuffer());
    assert.equal(gif.subarray(0, 6).toString(), 'GIF89a');
    assert.ok(gif.includes('NETSCAPE2.0'), 'the GIF declares a loop');
    const image = path.join(tmp, 'preview.gif');
    fs.writeFileSync(image, gif);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames,duration', '-of', 'json', image]);
    assert.equal(probe.status, 0, probe.stderr.toString());
    const [stream] = JSON.parse(probe.stdout.toString()).streams;
    assert.deepEqual([stream.width, stream.height], [512, 288]);
    assert.equal(Number(stream.nb_read_frames), 36);
    assert.ok(Math.abs(Number(stream.duration) - 3) < 0.05, 'the loop still lasts three seconds');

    const frame = ffmpeg(['-i', image, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const colors = new Set<number>();
    for (let i = 0; i < frame.length; i += 3) colors.add(frame.readUIntBE(i, 3));
    assert.ok(colors.size > 128, 'the test pattern uses a rich palette');
  });

  await t.test('large posters are shrunk to card size after the first request', async () => {
    const movies = await (await call('/api/libraries/1', { cookie: deviceCookie })).json();
    const id = movies.items.find((m: any) => m.title === 'Another Film').id;
    const original = fs.statSync(path.join(media, 'Movies', 'Another Film (1999)', 'poster.jpg')).size;
    const first = await call(`/api/items/${id}/image`, { cookie: deviceCookie });
    assert.equal((await first.arrayBuffer()).byteLength, original, 'the first request gets the original');
    const dir = app.store.path('cache', 'posters');
    for (let i = 0; i < 100 && !fs.readdirSync(dir).some((f) => f.endsWith('.jpg') && !f.includes('.tmp')); i++) await new Promise((r) => setTimeout(r, 100));
    const second = await call(`/api/items/${id}/image`, { cookie: deviceCookie });
    assert.equal(second.headers.get('content-type'), 'image/jpeg');
    assert.ok((await second.arrayBuffer()).byteLength < original / 2, 'later requests get the small copy');
  });

  await t.test('progress, continue watching and watched state', async () => {
    let r = await (await call(`/api/items/${ep1}/progress`, { method: 'POST', cookie: deviceCookie, body: { position: 2 } })).json();
    assert.deepEqual(r, { watched: false, position: 2 });
    let home = await (await call('/api/home', { cookie: deviceCookie })).json();
    assert.deepEqual(home.continueWatching.map((x: any) => x.id), [ep1]);
    r = await (await call(`/api/items/${ep1}/progress`, { method: 'POST', cookie: deviceCookie, body: { position: 5.9 } })).json();
    assert.equal(r.watched, true);
    home = await (await call('/api/home', { cookie: deviceCookie })).json();
    assert.equal(home.continueWatching.length, 0);
    assert.equal(home.nextUp[0].episode, 2);
  });

  await t.test('paired devices can be listed and removed', async () => {
    const p = await (await call('/api/control/pair', { method: 'POST', headers: TRAY })).json();
    const tv = (await call('/api/pair/redeem', { method: 'POST', body: { code: p.code } })).headers.get('set-cookie')!.split(';')[0];
    const devices = await (await call('/api/devices', { cookie: deviceCookie })).json();
    assert.deepEqual(devices.map((d: any) => [d.name, d.current]).sort(), [['A device', false], ['Safari on iPhone', true]]);
    // Watch history is shared by every device.
    assert.equal((await (await call('/api/home', { cookie: tv })).json()).nextUp[0].episode, 2);
    const other = devices.find((d: any) => !d.current);
    assert.equal((await call(`/api/devices/${other.id}`, { method: 'DELETE', cookie: deviceCookie })).status, 200);
    assert.equal((await call('/api/home', { cookie: tv })).status, 401);
    assert.equal((await call(`/api/devices/${other.id}`, { method: 'DELETE', cookie: deviceCookie })).status, 404);
  });

  await t.test('a paired device stays paired after months unused, and its cookie is renewed', async (t) => {
    app.store.update({ trustLocal: false });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(200 * 24 * 60 * 60_000);
    const me = await call('/api/me', { cookie: deviceCookie });
    t.mock.timers.reset();
    assert.equal(me.status, 200);
    assert.match(me.headers.get('set-cookie') ?? '', /^rubicon_session=.+Max-Age=34560000/);
  });

  await t.test('pairing links are permanent, reusable, and replaceable on demand', async (t) => {
    app.store.update({ trustLocal: true });
    // Opened on this computer by IP address: that address is offered first in the QR code.
    const { status, body: p } = await withHost('POST', '/api/pair', '192.168.50.5:8420');
    assert.equal(status, 200);
    assert.match(p.code, /^[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}$/);
    assert.equal(p.permanent, true);
    assert.equal(p.expiresIn, null);
    assert.equal(p.links[0].url, `http://192.168.50.5:8420/#/pair/${p.code.replace('-', '')}`);
    assert.match(p.links[0].svg, /^<svg /);
    assert.equal(p.links.length, 1, 'the server listens on 127.0.0.1 only, so no network addresses are offered');
    // Requesting again returns the same permanent code.
    const { body: same } = await withHost('POST', '/api/pair', '192.168.50.5:8420');
    assert.equal(same.code, p.code);

    // Typed codes work in any case, without the dash.
    const before = (await (await call('/api/devices')).json()).length;
    const redeem = await call('/api/pair/redeem', { method: 'POST', cookie: deviceCookie, body: { code: p.code.replace('-', '').toLowerCase() }, headers: { 'User-Agent': IPHONE } });
    assert.equal(redeem.status, 200);
    assert.equal((await (await call('/api/devices')).json()).length, before + 1, 'from this computer, the cookie is not looked at');
    deviceCookie = redeem.headers.get('set-cookie')!.split(';')[0];
    const firstStatus = await (await call(`/api/pair/${p.code}`)).json();
    assert.equal(firstStatus.status, 'paired');
    assert.equal(firstStatus.device, 'Safari on iPhone');
    assert.equal(typeof firstStatus.pairedAt, 'number');
    const { device: again } = await redeem.json();
    assert.equal((await call(`/api/devices/${again.id}`, { method: 'PUT', body: { canManage: true } })).status, 200);
    const linkCode = new URL(p.links[0].url).hash.split('/').pop();
    const second = await call('/api/pair/redeem', { method: 'POST', body: { code: linkCode } });
    assert.equal(second.status, 200);
    assert.notEqual(second.headers.get('set-cookie')!.split(';')[0], deviceCookie);
    assert.equal((await (await call('/api/devices')).json()).length, before + 2);
    const secondStatus = await (await call(`/api/pair/${p.code}`)).json();
    assert.equal(secondStatus.status, 'paired');
    assert.equal(secondStatus.device, 'A device');
    assert.ok(secondStatus.pairedAt > firstStatus.pairedAt);
    assert.equal((await call('/api/pair/redeem', { method: 'POST', body: { code: 'ZZZZ-ZZZZ' } })).status, 400);

    // Permanent links keep working after hours/days without expiring.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(30 * 24 * 60 * 60_000);
    assert.equal((await (await call(`/api/pair/${p.code}`)).json()).status, 'paired');
    t.mock.timers.reset();

    // Requesting a reset replaces the permanent link and invalidates the old one.
    const replacedCode = await (await call('/api/control/pair', { method: 'POST', headers: TRAY, body: { reset: true } })).json();
    assert.notEqual(replacedCode.code, p.code);
    assert.equal((await call('/api/pair/redeem', { method: 'POST', body: { code: linkCode } })).status, 400);

    // From another device, pairing again replaces that device's old entry instead of adding one.
    app.store.update({ trustLocal: false });
    const count = (await (await call('/api/devices', { cookie: deviceCookie })).json()).length;
    const replaced = await call('/api/pair/redeem', { method: 'POST', cookie: deviceCookie, body: { code: replacedCode.code }, headers: { 'User-Agent': IPHONE } });
    assert.equal((await call('/api/me', { cookie: deviceCookie })).status, 401, 'the old entry is gone');
    deviceCookie = replaced.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await (await call('/api/devices', { cookie: deviceCookie })).json()).length, count);
    assert.equal((await (await call('/api/me', { cookie: deviceCookie })).json()).canManage, true, 'it keeps what it was allowed to do');
    app.store.update({ trustLocal: true });

    // Cancelling a link stops further pairings until a new code is requested.
    await call(`/api/pair/${replacedCode.code}`, { method: 'DELETE' });
    assert.equal((await (await call(`/api/pair/${replacedCode.code}`)).json()).status, 'expired');
    assert.equal((await call('/api/pair/redeem', { method: 'POST', body: { code: replacedCode.code } })).status, 400);
  });

  await t.test('the tray app needs its control token', async () => {
    assert.equal((await call('/api/control/pair', { method: 'POST' })).status, 401);
    assert.equal((await call('/api/control/pair', { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await call('/api/control/pair', { method: 'POST', cookie: deviceCookie })).status, 401, 'devices cannot use control routes');
    const p = await (await call('/api/control/pair', { method: 'POST', headers: TRAY })).json();
    assert.equal((await (await call(`/api/control/pair/${p.code}`, { headers: TRAY })).json()).status, 'waiting');
    await call(`/api/control/pair/${p.code}`, { method: 'DELETE', headers: TRAY });
    assert.equal((await (await call(`/api/control/pair/${p.code}`, { headers: TRAY })).json()).status, 'expired');
  });

  await t.test('other websites cannot use this computer’s trust or a device cookie', async () => {
    const stream = `/api/items/${movieId}/direct`;
    for (const site of ['cross-site', 'same-site']) {
      const res = await call(stream, { headers: { 'Sec-Fetch-Site': site, 'Sec-Fetch-Dest': 'video' } });
      assert.equal(res.status, 403, `local, ${site}`);
      app.store.update({ trustLocal: false });
      const paired = await call(stream, { cookie: deviceCookie, headers: { 'Sec-Fetch-Site': site } });
      app.store.update({ trustLocal: true });
      assert.equal(paired.status, 403, `cookie, ${site}`);
    }
    app.store.update({ trustLocal: false });
    const own = await call(stream, { cookie: deviceCookie, headers: { 'Sec-Fetch-Site': 'same-origin', Range: 'bytes=0-9' } });
    app.store.update({ trustLocal: true });
    assert.equal(own.status, 206, 'the cookie still works from Rubicon’s own pages');
    await own.arrayBuffer();
    assert.equal((await call(`/api/items/${ep1}/transcode?vc=none`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await (await call('/api/settings')).json()).activeTranscodes, 0, 'no conversion was started');
    // Rubicon's own pages, the address bar, and programs that send no Sec-Fetch-Site still work.
    for (const site of ['same-origin', 'none']) {
      const res = await call(stream, { headers: { 'Sec-Fetch-Site': site, Range: 'bytes=0-9' } });
      assert.equal(res.status, 206, site);
      await res.arrayBuffer();
    }
    // The tray app's token isn't sent by browsers on their own, so it isn't checked.
    const tray = await call('/api/control/pair', { method: 'POST', headers: { ...TRAY, 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(tray.status, 200);
  });

  await t.test('responses tell browsers not to frame, sniff or share them with other sites', async () => {
    for (const p of ['/', `/api/items/${movieId}/direct`, '/api/me']) {
      const res = await call(p, { headers: { Range: 'bytes=0-0' } });
      await res.arrayBuffer();
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin', p);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', p);
      assert.equal(res.headers.get('x-frame-options'), 'DENY', p);
      assert.match(res.headers.get('content-security-policy')!, /frame-ancestors 'none'/, p);
      assert.match(res.headers.get('content-security-policy')!, /script-src 'self'/, p);
    }
  });

  await t.test('only the host can pause work and queued scans resume safely', async () => {
    const manage = (action: string) => call('/api/activity', { method: 'POST', body: { action }, cookie: deviceCookie });
    try {
      app.store.update({ trustLocal: false });
      assert.equal((await manage('pause')).status, 403);
      app.store.update({ trustLocal: true });
      assert.equal((await manage('pause')).status, 200);
      app.scanner.enqueue([1]);
      const status = await (await call('/api/activity')).json();
      assert.equal(status.paused, true);
      assert.equal(status.scan.processed, 0);
      assert.equal((await manage('retry')).status, 409);
    } finally {
      app.store.update({ trustLocal: true });
      assert.equal((await manage('resume')).status, 200);
    }
    await app.scanner.idle();
    assert.ok(app.scanner.status.processed > 0);
  });

  await t.test('only this computer can choose which programs the server runs', async () => {
    app.store.update({ trustLocal: false });
    const s = await (await call('/api/settings', { cookie: deviceCookie })).json();
    assert.equal(s.canChangePrograms, false);
    const evil = process.platform === 'win32' ? '\\\\203.0.113.9\\share\\evil.exe' : '/tmp/evil';
    for (const key of ['ffmpegPath', 'ffprobePath', 'whisperPath', 'captionModelPath', 'ollamaUrl', 'translateModel']) {
      const res = await call('/api/settings', { method: 'PUT', cookie: deviceCookie, body: { [key]: evil } });
      assert.equal(res.status, 403, key);
      assert.equal((await res.json()).code, 'HOST_ONLY');
    }
    // Paired devices can inspect caption setup status without seeing local filesystem paths,
    // and can toggle safe settings like autoCaptions and organizeShows.
    const capRes = await call('/api/captions/setup', { cookie: deviceCookie });
    assert.equal(capRes.status, 200);
    const cap = await capRes.json();
    assert.equal(cap.whisperPath, '');
    assert.equal(cap.captionModelPath, '');
    assert.equal(app.store.config.ffmpegPath, '');
    // Sending the current values back unchanged, along with settings a device may change, is fine.
    const ok = await call('/api/settings', { method: 'PUT', cookie: deviceCookie, body: { ffmpegPath: '', maxTranscodes: 3, autoCaptions: false, organizeShows: true } });
    assert.equal(ok.status, 200);
    assert.equal(app.store.config.maxTranscodes, 3);
    assert.equal(app.store.config.organizeShows, true);
    app.store.update({ trustLocal: true, organizeShows: false });
    assert.equal((await (await call('/api/settings')).json()).canChangePrograms, true);
    app.store.update({ maxTranscodes: 4 });
  });

  await t.test('caption setup rejects a corrupt download and allows a retry', {
    skip: !['linux', 'win32'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch),
  }, async (t) => {
    const original = app.store.config;
    const originalFetch = globalThis.fetch;
    const download = Promise.withResolvers<void>();
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).startsWith('https://github.com/ggml-org/whisper.cpp/releases/download/')) {
        requests++;
        await download.promise;
        return new Response('corrupt archive');
      }
      return originalFetch(url, init);
    });
    const status = () => call('/api/captions/setup').then((res) => res.json());
    const start = () => call('/api/captions/setup', { method: 'POST' }).then((res) => res.json());
    const waitForFailure = async () => {
      for (let i = 0; i < 100; i++) {
        const setup = await status();
        if (setup.phase === 'failed') return setup;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.fail('Caption setup did not report a failure.');
    };
    try {
      const whisperPath = path.join(tmp, 'missing-whisper');
      app.store.update({ whisperPath });
      assert.equal((await status()).phase, 'idle');
      assert.equal((await start()).phase, 'installing');
      assert.equal((await start()).phase, 'installing');
      download.resolve();
      assert.match((await waitForFailure()).message, /could not be verified/);
      assert.equal(requests, 1, 'concurrent clicks share the same installation');
      assert.equal(app.store.config.whisperPath, whisperPath);
      assert.equal(app.store.config.captionModelPath, '');
      assert.equal((await start()).phase, 'installing');
      await waitForFailure();
      assert.equal(requests, 2);
      assert.deepEqual(fs.readdirSync(app.store.path('captions')), []);
    } finally {
      download.resolve();
      app.store.update(original);
    }
  });

  await t.test('upscale setting round-trips through the API and paired devices can flip it', async () => {
    const initial = await (await call('/api/upscale')).json();
    assert.equal(initial.enabled, false);
    assert.equal(typeof initial.available, 'boolean');

    const settings = await (await call('/api/settings')).json();
    assert.equal(typeof settings.upscale.available, 'boolean');

    // Paired (non-local) device can flip upscaling.
    app.store.update({ trustLocal: false });
    try {
      const put = await call('/api/settings', { method: 'PUT', cookie: deviceCookie, body: { upscale: true } });
      assert.equal(put.status, 200);
      const after = await (await call('/api/upscale', { cookie: deviceCookie })).json();
      assert.equal(after.enabled, true);
    } finally {
      app.store.update({ trustLocal: true, upscale: false });
    }
  });

  await t.test('HEAD on a conversion answers without starting ffmpeg', async () => {
    const res = await call(`/api/items/${ep1}/transcode?vc=none`, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-transcode-video'), 'encode');
    assert.equal((await (await call('/api/settings')).json()).activeTranscodes, 0);
  });

  await t.test('the session cookie is Secure behind an HTTPS proxy', async () => {
    const p = await (await call('/api/control/pair', { method: 'POST', headers: TRAY })).json();
    const viaProxy = await call('/api/pair/redeem', { method: 'POST', body: { code: p.code }, headers: { 'X-Forwarded-Proto': 'https' } });
    assert.match(viaProxy.headers.get('set-cookie')!, /; Secure/);
    const q = await (await call('/api/control/pair', { method: 'POST', headers: TRAY })).json();
    const plain = await call('/api/pair/redeem', { method: 'POST', body: { code: q.code } });
    assert.doesNotMatch(plain.headers.get('set-cookie')!, /Secure/);
  });

  await t.test('badly encoded cookies and URLs are client errors, not server errors', async () => {
    assert.equal((await call('/api/me', { headers: { Cookie: 'other_app=%E0%A4%A' } })).status, 200);
    assert.equal((await call('/api/items/%E0%A4%A/plan')).status, 400);
    assert.equal((await call('/%E0%A4%A.js')).status, 400);
  });

  await t.test('a device can forget itself', async () => {
    app.store.update({ trustLocal: false });
    const res = await call('/api/devices/forget', { method: 'POST', cookie: deviceCookie });
    assert.match(res.headers.get('set-cookie')!, /Max-Age=0/);
    assert.equal((await call('/api/me', { cookie: deviceCookie })).status, 401);
    app.store.update({ trustLocal: true });
  });

  await t.test('removed files leave the library on rescan', async () => {
    fs.rmSync(path.join(media, 'Shows', 'Sample Show', 'Season 1', 'Sample.Show.S01E02.mkv'));
    await call('/api/scan', { method: 'POST', cookie: deviceCookie });
    await app.scanner.idle();
    const shows = await (await call('/api/libraries/2', { cookie: deviceCookie })).json();
    assert.equal(shows.series[0].episodes, 1);
  });
});
