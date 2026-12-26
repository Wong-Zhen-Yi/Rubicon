// A live (EVENT) HLS playlist must keep growing while the viewer plays it: RFC 8216 section 6.2.1 gives the
// server 1.5 target durations to add a segment, and Apple's player (Safari, iPhone, iPad) freezes when the
// playlist sits unchanged. The server pauses ffmpeg once it is far enough ahead, so this checks that the
// playlist the player sees still grows with every segment it fetches while ffmpeg is paused.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startServer } from '../src/main.ts';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
// The pause only exists where ffmpeg can be stopped with SIGSTOP.
const skip = !hasFfmpeg ? 'ffmpeg not installed' : process.platform === 'win32' ? 'ffmpeg is not paused on Windows' : false;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pacing-'));
let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
let itemId = 0;

async function call(p: string, init: { method?: string; body?: unknown } = {}) {
  return fetch(base + p, {
    method: init.method ?? 'GET',
    headers: { 'X-Requested-With': 'test', 'Content-Type': 'application/json' },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

function segmentsIn(playlist: string) {
  return [...playlist.matchAll(/^seg(\d{5})\.m4s$/gm)].map((m) => Number(m[1]));
}

async function until<T>(get: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

before(async () => {
  if (skip) return;
  const dir = path.join(tmp, 'media', 'Movies', 'Pacing Test (2001)');
  fs.mkdirSync(dir, { recursive: true });
  // Seven minutes of video: ten seconds, encoded once and repeated.
  const part = path.join(tmp, 'part.mp4');
  for (const args of [
    ['-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-pix_fmt', 'yuv420p', '-c:a', 'aac', part],
    ['-stream_loop', '41', '-i', part, '-c', 'copy', path.join(dir, 'Pacing Test (2001).mp4')],
  ]) {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    if (r.status !== 0) throw new Error(r.stderr.toString());
  }
  app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'x' });
  base = `http://127.0.0.1:${app.port}`;
  await call('/api/libraries', { method: 'POST', body: { name: 'Movies', type: 'movies', paths: [path.join(tmp, 'media', 'Movies')] } });
  await app.scanner.idle();
  const libs = await (await call('/api/libraries')).json();
  const browse = await (await call(`/api/libraries/${libs[0].id}`)).json();
  itemId = browse.items[0].id;
});

after(async () => {
  await app?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the native HLS playlist grows with every segment played while ffmpeg is paused ahead', { skip }, async () => {
  const plan = await (await call(`/api/items/${itemId}/play`, {
    method: 'POST',
    body: { transport: 'hls-native', format: 'hls', vc: ['h264'], ac: ['aac'], containers: [], forceTranscode: true },
  })).json();
  const playlistUrl = plan.playlistUrl as string;
  const segUrl = (n: number) => playlistUrl.replace('index.m3u8', `seg${String(n).padStart(5, '0')}.m4s`);
  try {
    assert.equal((await call(plan.url)).status, 200);
    // Let ffmpeg run ahead until the server pauses it, as it does a few minutes into a real stream.
    await until(async () => (await call(plan.statusUrl)).json(), (st) => st.throttled === true, 'ffmpeg to be paused');

    let last = Math.max(...segmentsIn(await (await call(playlistUrl)).text()));
    const stale: number[] = [];
    for (let seg = 0; seg < 30; seg++) {
      await (await call(segUrl(seg))).arrayBuffer();
      // Give ffmpeg time to write a segment after being resumed, well under 1.5 target durations.
      const text = await until(
        async () => (await call(playlistUrl)).text(),
        (t) => t.includes('#EXT-X-ENDLIST') || Math.max(...segmentsIn(t)) > last,
        'the playlist to grow',
        3000,
      ).catch(() => null);
      if (!text) {
        stale.push(seg);
        break;
      }
      last = Math.max(...segmentsIn(text));
    }
    assert.deepEqual(stale, [], `the playlist stopped growing after fetching segments ${stale.join(', ')}`);
  } finally {
    await (await call(plan.stopUrl, { method: 'DELETE' })).arrayBuffer();
  }
});
