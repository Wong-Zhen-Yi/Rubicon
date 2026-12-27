// Tests for Rubicon Broadcast Studio (OBS Suite):
//   - Scene collections CRUD, templates, undo/redo, OBS Studio JSON import/export
//   - Broadcast profiles CRUD, stream key masking, URL validation, host-only protection
//   - Studio assets upload/serve/delete and traversal rejection
//   - Recordings & Replay Vault: upload, ffprobe metadata + thumbnail, FFmpeg remux to MP4/GIF
//   - Real FFmpeg Live Broadcast ingest (chunked pipe -> local MP4 recording + Rubicon Live HLS)
//   - SSE event stream and Stream Deck remote command dispatch
import { cleanupStack } from './cleanup.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { exportObsStudioJson, importObsStudioJson, validateStreamUrl } from '../src/studio-obs.ts';
import { chrome, openChrome } from './chrome.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

function makeSyntheticWebm(tmpDir: string): Buffer {
  const file = path.join(tmpDir, 'synthetic-clip.webm');
  const r = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '1.5',
    '-c:v', 'libvpx', '-b:v', '400k',
    '-c:a', 'libopus', '-b:a', '64k',
    file,
  ]);
  assert.equal(r.status, 0, r.stderr.toString());
  return fs.readFileSync(file);
}

function httpReq(
  port: number,
  method: string,
  route: string,
  opts: { body?: unknown; rawBody?: Buffer; headers?: Record<string, string> } = {},
) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; json: any }>((resolve, reject) => {
    const payload = opts.rawBody ?? (opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body)) : undefined);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: route,
      method,
      headers: {
        'X-Requested-With': 'rubicon',
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(payload ? { 'Content-Length': String(payload.length) } : {}),
        ...opts.headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json: any = null;
        if ((res.headers['content-type'] || '').includes('json')) {
          try { json = JSON.parse(buf.toString('utf8')); } catch {}
        }
        resolve({ status: res.statusCode!, headers: res.headers, body: buf, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('validateStreamUrl accepts rtmp/rtmps/srt and rejects unsafe URLs', () => {
  assert.equal(validateStreamUrl('rtmp://live.twitch.tv/app'), 'rtmp://live.twitch.tv/app');
  assert.equal(validateStreamUrl('rtmps://ingest.example.com:443/live'), 'rtmps://ingest.example.com:443/live');
  assert.equal(validateStreamUrl('srt://127.0.0.1:9000?mode=caller'), 'srt://127.0.0.1:9000?mode=caller');
  for (const bad of ['http://example.com', 'file:///etc/passwd', 'rtmp://host/app; rm -rf /', 'rtmp://host/a b']) {
    assert.throws(() => validateStreamUrl(bad));
  }
});

test('OBS Studio JSON import/export round-trips scenes and sources', () => {
  const sampleObs = {
    name: 'Imported Live Rig',
    current_program_scene: 'Gameplay',
    transition_duration: 450,
    sources: [
      { id: 'display_capture', name: 'Main Monitor', muted: false, volume: 0.9, settings: {} },
      { id: 'video_capture_device', name: 'Webcam', muted: true, volume: 1, settings: {} },
      { id: 'text_ft2_source_v2', name: 'Title', muted: true, volume: 1, settings: { text: 'Hello OBS', font: { size: 52 } } },
      {
        id: 'scene',
        name: 'Gameplay',
        settings: {
          items: [
            { name: 'Main Monitor', visible: true, locked: false, pos: { x: 0, y: 0 }, bounds: { x: 1920, y: 1080 } },
            { name: 'Webcam', visible: true, locked: false, pos: { x: 1400, y: 700 }, bounds: { x: 420, y: 300 } },
            { name: 'Title', visible: true, locked: false, pos: { x: 40, y: 40 }, bounds: { x: 500, y: 90 } },
          ],
        },
      },
    ],
  };

  const imported = importObsStudioJson(sampleObs);
  assert.equal(imported.name, 'Imported Live Rig');
  assert.equal(imported.transition.durationMs, 450);
  assert.equal(imported.scenes.length, 1);
  assert.deepEqual(imported.scenes[0].sources.map((s) => s.type), ['screen', 'camera', 'text']);
  assert.equal(imported.scenes[0].sources[2].settings.text, 'Hello OBS');

  const exported = exportObsStudioJson(imported);
  assert.equal(exported.name, 'Imported Live Rig');
  assert.equal(exported.current_program_scene, 'Gameplay');
  assert.equal(exported.scene_order.length, 1);
  assert.ok(exported.sources.some((s: any) => s.id === 'scene' && s.name === 'Gameplay'));
});

test('OBS Studio API handles collections, undo/redo, profiles with key masking, assets, recordings, and live broadcast', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-obs-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'test-tray' });
  cleanup.defer(() => app.close());

  // 1. Initial status & starter collections/profiles
  const stRes = await httpReq(app.port, 'GET', '/api/studio/obs/status');
  assert.equal(stRes.status, 200);
  assert.equal(stRes.json.available, true);
  assert.ok(stRes.json.collectionCount >= 1);
  assert.ok(stRes.json.profileCount >= 5);

  // 2. Scene collection create, update, undo, redo, export-obs, import-obs
  const created = await httpReq(app.port, 'POST', '/api/studio/obs/collections', {
    body: { name: 'Podcast Rig', template: 'podcast' },
  });
  assert.equal(created.status, 200);
  const col = created.json.collection;
  assert.equal(col.name, 'Podcast Rig');
  assert.equal(col.revision, 1);

  const updated = await httpReq(app.port, 'PUT', `/api/studio/obs/collections/${col.id}`, {
    body: { ...col, name: 'Podcast Rig v2', transition: { type: 'slide_left', durationMs: 400 } },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.collection.name, 'Podcast Rig v2');
  assert.equal(updated.json.canUndo, true);

  const undone = await httpReq(app.port, 'POST', `/api/studio/obs/collections/${col.id}/undo`);
  assert.equal(undone.status, 200);
  assert.equal(undone.json.collection.name, 'Podcast Rig');
  assert.equal(undone.json.canRedo, true);

  const redone = await httpReq(app.port, 'POST', `/api/studio/obs/collections/${col.id}/redo`);
  assert.equal(redone.status, 200);
  assert.equal(redone.json.collection.name, 'Podcast Rig v2');

  const exported = await httpReq(app.port, 'GET', `/api/studio/obs/collections/${col.id}/export-obs`);
  assert.equal(exported.status, 200);
  assert.equal(exported.json.name, 'Podcast Rig v2');

  const reimported = await httpReq(app.port, 'POST', '/api/studio/obs/collections/import-obs', { body: exported.json });
  assert.equal(reimported.status, 200);
  assert.equal(reimported.json.collection.scenes.length, col.scenes.length);

  // 3. Profiles + stream key masking + host-only protection for stream destinations
  const profCreated = await httpReq(app.port, 'POST', '/api/studio/obs/profiles', {
    body: { name: 'Test 720p', video: { baseWidth: 1280, baseHeight: 720, outputWidth: 1280, outputHeight: 720, fps: 30 } },
  });
  assert.equal(profCreated.status, 200);
  const profId = profCreated.json.profile.id;

  const secretKey = 'live_99999_super_secret_token_1234';
  const profUpdated = await httpReq(app.port, 'PUT', `/api/studio/obs/profiles/${profId}`, {
    body: {
      streamDestinations: [
        { name: 'Twitch Test', service: 'twitch', url: 'rtmp://live.twitch.tv/app', key: secretKey, enabled: true },
      ],
    },
  });
  assert.equal(profUpdated.status, 200);
  const dest = profUpdated.json.profile.streamDestinations[0];
  assert.equal(dest.hasKey, true);
  assert.equal(dest.keyHint, '••••1234');
  assert.ok(!JSON.stringify(profUpdated.json).includes(secretKey), 'raw stream key must never be returned by API');

  // Verify GET /api/studio/obs/profiles also masks the stream key
  const profList = await httpReq(app.port, 'GET', '/api/studio/obs/profiles');
  assert.ok(!profList.body.toString('utf8').includes(secretKey));

  // Verify remote paired client cannot edit stream destinations or start broadcast
  const { json: pairCode } = await httpReq(app.port, 'POST', '/api/control/pair', {
    body: {},
    headers: { Authorization: 'Bearer test-tray' },
  });
  const redeemed = await httpReq(app.port, 'POST', '/api/pair/redeem', {
    body: { code: pairCode.code },
    headers: { Host: `rubicon.test:${app.port}` },
  });
  assert.equal(redeemed.status, 200);
  const phoneCookie = redeemed.headers['set-cookie']?.[0].split(';')[0] || '';
  assert.ok(phoneCookie, 'paired device receives auth cookie');
  app.store.update({ trustLocal: false });
  try {
    const remoteDest = await httpReq(app.port, 'PUT', `/api/studio/obs/profiles/${profId}`, {
      body: { streamDestinations: [] },
      headers: { Host: `rubicon.test:${app.port}`, Cookie: phoneCookie },
    });
    assert.equal(remoteDest.status, 403);
    const remoteStart = await httpReq(app.port, 'POST', '/api/studio/obs/broadcast/start', {
      body: { mode: 'stream' },
      headers: { Host: `rubicon.test:${app.port}`, Cookie: phoneCookie },
    });
    assert.equal(remoteStart.status, 403);
  } finally {
    app.store.update({ trustLocal: true });
  }

  // 4. Assets upload, serve, path traversal rejection, delete
  const pngStub = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const astUp = await httpReq(app.port, 'POST', '/api/studio/obs/assets/upload?name=logo.png', { rawBody: pngStub });
  assert.equal(astUp.status, 200);
  const astName = astUp.json.asset.name;
  const astGet = await httpReq(app.port, 'GET', `/api/studio/obs/assets/${encodeURIComponent(astName)}`);
  assert.equal(astGet.status, 200);
  assert.deepEqual(astGet.body, pngStub);
  const traversal = await httpReq(app.port, 'GET', '/api/studio/obs/assets/..%2Fstate.json');
  assert.equal(traversal.status, 404);
  assert.equal((await httpReq(app.port, 'DELETE', `/api/studio/obs/assets/${encodeURIComponent(astName)}`)).status, 200);

  // 5. SSE event stream receives remote Stream Deck command
  const sseEvent = await new Promise<any>((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port: app.port,
      path: '/api/studio/obs/events',
      headers: { 'X-Requested-With': 'rubicon' },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const m = /data: (.+)\n\n/.exec(buf);
        if (m) {
          req.destroy();
          resolve(JSON.parse(m[1]));
        }
      });
      // Dispatch a Stream Deck command once connected
      void httpReq(app.port, 'POST', '/api/studio/obs/command', {
        body: { action: 'transition', transitionType: 'fade' },
      });
    });
    req.on('error', reject);
  });
  assert.equal(sseEvent.type, 'command');
  assert.equal(sseEvent.payload.command.action, 'transition');

  // 6. Real FFmpeg Recordings Vault, Remux & Live Broadcast Pipe (when ffmpeg is installed)
  if (hasFfmpeg) {
    const webmBuf = makeSyntheticWebm(tmp);

    // Upload replay clip -> ffprobe + thumbnail
    const recUp = await httpReq(app.port, 'POST', '/api/studio/obs/recordings/upload?ext=webm&kind=replay', { rawBody: webmBuf });
    assert.equal(recUp.status, 200);
    const rec = recUp.json.recording;
    assert.equal(rec.kind, 'replay');
    assert.equal(rec.width, 320);
    assert.equal(rec.height, 180);
    assert.equal(rec.hasThumb, true);

    const thumbRes = await httpReq(app.port, 'GET', rec.thumbUrl);
    assert.equal(thumbRes.status, 200);
    assert.ok(thumbRes.body.length > 200);

    // Remux replay clip to MP4 via FFmpeg
    const remuxRes = await httpReq(app.port, 'POST', `/api/studio/obs/recordings/${rec.id}/remux`, {
      body: { format: 'mp4' },
    });
    assert.equal(remuxRes.status, 200);
    assert.equal(remuxRes.json.recording.format, 'mp4');
    assert.ok(remuxRes.json.recording.bytes > 1000);

    // Live FFmpeg Broadcast ingest (mode: 'both', localHls: true) using clean profile without external RTMP
    const bStart = await httpReq(app.port, 'POST', '/api/studio/obs/broadcast/start', {
      body: { mode: 'both', profileId: 'prof_720p60', localHls: true },
    });
    assert.equal(bStart.status, 200);
    const sid = bStart.json.stats.sessionId;
    assert.ok(sid);
    assert.equal(bStart.json.stats.localHlsUrl, '/api/studio/obs/live/index.m3u8');

    // Stream chunks into FFmpeg stdin
    const mid = Math.floor(webmBuf.length / 2);
    const c1 = await httpReq(app.port, 'POST', `/api/studio/obs/broadcast/${sid}/chunk`, { rawBody: webmBuf.subarray(0, mid) });
    assert.equal(c1.status, 200);
    const c2 = await httpReq(app.port, 'POST', `/api/studio/obs/broadcast/${sid}/chunk`, { rawBody: webmBuf.subarray(mid) });
    assert.equal(c2.status, 200);
    assert.equal(c2.json.bytesIn, webmBuf.length);

    // Stop broadcast -> flushes FFmpeg, writes recording & HLS playlist
    const bStop = await httpReq(app.port, 'POST', `/api/studio/obs/broadcast/${sid}/stop`);
    assert.equal(bStop.status, 200);
    assert.ok(bStop.json.recording, 'live broadcast in mode=both produces a finalized Vault recording');
    assert.ok(bStop.json.recording.bytes > 1000);

    const hlsRes = await httpReq(app.port, 'GET', '/api/studio/obs/live/index.m3u8');
    assert.equal(hlsRes.status, 200);
    assert.ok(hlsRes.body.toString('utf8').includes('#EXTM3U'));
  }
});

test('OBS Broadcast Studio web UI renders canvas, modes, source picker, filters, and settings cleanly', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-obs-ui-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());

  const page = await openChrome(`http://127.0.0.1:${app.port}/`, '1440,900', path.join(tmp, 'chrome'));
  cleanup.defer(() => page.close());

  const report = await page.run(`
    const wait = async (fn, label) => {
      for (let i = 0; i < 160; i++) {
        const v = fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('Timed out waiting for ' + label + ': ' + document.body.innerText.slice(0, 300));
    };
    const errors = [];
    window.addEventListener('error', (e) => errors.push(e.message));
    window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));

    const openBtn = await wait(() => [...document.querySelectorAll('button, a')].find((b) => b.textContent.includes('Open library')), 'Open library button');
    openBtn.click();
    const obsLink = await wait(() => [...document.querySelectorAll('.rail a')].find((a) => a.textContent.includes('Broadcast Studio')), 'Broadcast Studio rail link');
    obsLink.click();

    await wait(() => document.querySelector('.obs-root .obs-canvas'), 'OBS canvas');
    await wait(() => document.querySelectorAll('.obs-scene-row').length >= 5, 'starter scenes');

    // Verify Program canvas actually rendered non-zero pixels
    await new Promise((r) => setTimeout(r, 250));
    const canvas = document.querySelector('.obs-root .obs-canvas');
    const px = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data;
    const hasPixels = px[3] > 0 && (px[0] + px[1] + px[2]) > 0;

    // Switch to Studio Mode and verify dual Preview + Program + T-Bar
    const btn = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
    btn('Studio Mode').click();
    await wait(() => document.querySelector('.obs-studio-split') && document.querySelector('.obs-tbar'), 'Studio Mode split');
    const studioCanvases = document.querySelectorAll('.obs-studio-split canvas').length;

    // Switch to Multiview and verify scene grid tiles
    btn('Multiview').click();
    await wait(() => document.querySelectorAll('.obs-mv-tile').length >= 5, 'Multiview grid');
    const mvTiles = document.querySelectorAll('.obs-mv-tile').length;

    // Switch to Stream Deck and verify pads
    btn('Stream Deck').click();
    await wait(() => document.querySelectorAll('.obs-deck-pad').length >= 8, 'Stream Deck pads');
    const deckPads = document.querySelectorAll('.obs-deck-pad').length;

    // Switch back to Single, add a Text source, add a Color LUT filter, open Settings
    btn('Single').click();
    await wait(() => document.querySelector('.obs-single-stage canvas'), 'Single stage');
    btn('+ Source').click();
    await wait(() => document.querySelector('.obs-source-picker-grid'), 'Source picker');
    [...document.querySelectorAll('.obs-source-tile')].find((el) => el.textContent.includes('Text / Lower Third')).click();
    await wait(() => !document.querySelector('.obs-source-picker-grid'), 'Source picker close');

    btn('Filters').click();
    await wait(() => document.querySelector('.obs-filter-chips'), 'Filters tab');
    btn('+ Color LUT').click();
    await wait(() => document.querySelector('.st3-mod-card'), 'Added LUT filter');

    // Open Broadcast Settings modal
    document.querySelector('button[title*="Broadcast Settings"]').click();
    await wait(() => document.querySelector('.obs-settings-body'), 'Settings modal');
    const hasSettings = Boolean(document.querySelector('.obs-settings-body'));

    return { hasPixels, studioCanvases, mvTiles, deckPads, hasSettings, errors };
  `);

  assert.deepEqual(report.errors, []);
  assert.equal(report.hasPixels, true);
  assert.equal(report.studioCanvases, 2);
  assert.ok(report.mvTiles >= 5);
  assert.ok(report.deckPads >= 8);
  assert.equal(report.hasSettings, true);
});
