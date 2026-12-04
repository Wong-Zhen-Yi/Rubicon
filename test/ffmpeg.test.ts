import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { ConfigStore } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { FFmpeg, buildTranscodeArgs, extractInitCodecs } from '../src/ffmpeg.ts';
import { MediaService } from '../src/media.ts';
import { Scanner } from '../src/scanner.ts';

const hasFfmpeg =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

function runFfmpeg(args: string[]) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'pipe' });
}

test('ffmpeg transcoding and thumbnails handle mobile and container edge cases', { skip: !hasFfmpeg }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-ffmpeg-test-'));
  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'movies');
  fs.mkdirSync(libDir, { recursive: true });

  const tsFile = path.join(libDir, 'Broadcast (2024).ts');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', tsFile,
  ]);

  const oddFile = path.join(libDir, 'Odd Height (2024).mkv');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=4:size=640x361:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-c:a', 'aac', oddFile,
  ]);

  const opusFile = path.join(libDir, 'Opus Track (2024).mkv');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p',
    '-c:a', 'libopus', opusFile,
  ]);

  const coverFile = path.join(root, 'cover.jpg');
  runFfmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=300x300:d=1', '-frames:v', '1', coverFile]);
  const picFile = path.join(libDir, 'With Cover (2024).mp4');
  runFfmpeg([
    '-i', coverFile,
    '-f', 'lavfi', '-i', 'testsrc=duration=4:size=640x360:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-map', '0:v', '-map', '1:v', '-map', '2:a',
    '-c:v:0', 'mjpeg', '-disposition:v:0', 'attached_pic',
    '-c:v:1', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', picFile,
  ]);

  const store = new ConfigStore(dataDir);
  const db = openDb(store.path('library.db'));
  const catalog = new Catalog(db);
  const ff = new FFmpeg(() => store.config);
  const media = new MediaService(catalog, ff, store);
  const scanner = new Scanner(catalog, ff);

  const lib = catalog.createLibrary('Movies', 'movies', [libDir]);
  scanner.enqueue([lib.id]);
  await scanner.idle();

  const itemByPath = (p: string) => {
    const row = catalog.listLibraryFiles(lib.id).get(p);
    assert.ok(row, `scanned item for ${path.basename(p)}`);
    return catalog.findItem(row.id)!;
  };

  try {
    await t.test('MPEG-TS ADTS AAC copies cleanly to HLS and thumbnail falls back when seeking fails', async () => {
      const item = itemByPath(tsFile);
      const q = new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4');
      const d = media.decide(item, q);
      assert.equal(d.copyVideo, true);
      assert.equal(d.copyAudio, true);
      assert.equal(d.aacAdtsToAsc, true);

      const hlsDir = path.join(root, 'hls-ts');
      fs.mkdirSync(hlsDir, { recursive: true });
      const args = buildTranscodeArgs({ input: item.path, ...d, hlsDir }, store.config);
      runFfmpeg(args);
      const playlist = fs.readFileSync(path.join(hlsDir, 'index.m3u8'), 'utf8');
      assert.match(playlist, /#EXTINF:/);

      const thumb = path.join(root, 'ts-thumb.jpg');
      await ff.thumbnail(item.path, 1.2, thumb);
      assert.ok(fs.existsSync(thumb));
      assert.ok(fs.statSync(thumb).size > 500);
    });

    await t.test('odd-height non-4:2:0 H.264 re-encodes to even dimensions in HLS', async () => {
      const item = itemByPath(oddFile);
      const q = new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4&maxHeight=4320');
      const d = media.decide(item, q);
      assert.equal(d.direct, false);
      assert.equal(d.copyVideo, false);

      const hlsDir = path.join(root, 'hls-odd');
      fs.mkdirSync(hlsDir, { recursive: true });
      const args = buildTranscodeArgs({ input: item.path, ...d, hlsDir }, store.config);
      runFfmpeg(args);
      const playlist = fs.readFileSync(path.join(hlsDir, 'index.m3u8'), 'utf8');
      assert.match(playlist, /#EXTINF:/);
    });

    await t.test('HLS does not copy unsupported codecs and forceTranscode re-encodes audio too', async () => {
      const opusItem = itemByPath(opusFile);
      const hlsCaps = new URLSearchParams('format=hls&vc=h264,hevc,vp9,av1&ac=aac,opus,flac,mp3&containers=mp4');
      const d = media.decide(opusItem, hlsCaps);
      assert.equal(d.copyVideo, false);
      assert.equal(d.copyAudio, false);

      const tsItem = itemByPath(tsFile);
      const forced = media.decide(tsItem, new URLSearchParams('format=hls&vc=h264&ac=aac&forceTranscode=1'));
      assert.equal(forced.copyVideo, false);
      assert.equal(forced.copyAudio, false);
      assert.equal(forced.aacAdtsToAsc, false);
    });

    await t.test('attached cover art is skipped for thumbnails and transcoding', async () => {
      const item = itemByPath(picFile);
      const d = media.decide(item, new URLSearchParams('format=hls&vc=h264&ac=aac&forceTranscode=1'));
      assert.equal(d.videoStream, 0);

      const thumb = path.join(root, 'pic-thumb.jpg');
      await ff.thumbnail(item.path, 1, thumb);
      const dims = execFileSync(
        'ffprobe',
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', thumb],
        { encoding: 'utf8' },
      ).trim();
      assert.equal(dims, '640,360');
    });

    await t.test('extractInitCodecs reads H.264/AAC and video-only fMP4 init segments accurately', async () => {
      const tsItem = itemByPath(tsFile);
      const d = media.decide(tsItem, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4'), 'mse');
      assert.equal(d.copyVideo, true);
      assert.equal(d.copyAudio, true);
      const hlsDir = path.join(root, 'hls-codecs');
      fs.mkdirSync(hlsDir, { recursive: true });
      runFfmpeg(buildTranscodeArgs({ input: tsItem.path, ...d, hlsDir }, store.config));
      const parsed = extractInitCodecs(fs.readFileSync(path.join(hlsDir, 'init.mp4')));
      assert.match(parsed.video ?? '', /^avc1\.[0-9a-f]{6}$/);
      assert.match(parsed.audio ?? '', /^mp4a\.40\.\d+$/);
      assert.equal(parsed.codecs.length, 2);

      // MSE HLS only stream-copies H.264+AAC; AC3/Opus audio is transcoded to AAC.
      const opusItem = itemByPath(opusFile);
      const mse = media.decide(opusItem, new URLSearchParams('format=hls&vc=h264,hevc&ac=aac,ac3,opus'), 'mse');
      assert.equal(mse.copyVideo, false);
      assert.equal(mse.copyAudio, false);
    });

    await t.test('HLS automatically falls back to CPU when a hardware encoder fails at runtime', async () => {
      const oddItem = itemByPath(oddFile);
      const prevHw = store.config.hwAccel;
      const origUsable = ff.usableHwAccel.bind(ff);
      store.update({ hwAccel: 'amf' });
      // Simulate an encoder that passed startup checks but fails on a real video (e.g. NVENC session limit or unsupported input).
      ff.usableHwAccel = async () => 'amf';
      let sessionId = '';
      try {
        const plan = await media.createPlaySession(oddItem, {
          transport: 'hls-mse', format: 'hls', vc: ['h264'], ac: ['aac'], containers: ['mp4'], forceTranscode: true,
        }, null);
        sessionId = plan.sessionId;
        const chunks: Buffer[] = [];
        let statusCode = 0;
        const fakeReq = { method: 'GET', headers: {} } as http.IncomingMessage;
        const fakeRes = {
          writeHead(code: number) { statusCode = code; return this; },
          end(body?: string | Buffer) { if (body) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body)); },
        } as unknown as http.ServerResponse;
        await media.playFile(fakeReq, fakeRes, sessionId, 'index.m3u8');
        assert.equal(statusCode, 200);
        const playlist = Buffer.concat(chunks).toString('utf8');
        assert.match(playlist, /#EXTINF:/);
        const status = media.playStatus(sessionId);
        assert.equal(status.hwFallback, true);
        assert.equal(status.hwAccel, 'none');
        assert.equal(status.error, null);
      } finally {
        if (sessionId) await media.stopSession(sessionId);
        ff.usableHwAccel = origUsable;
        store.update({ hwAccel: prevHw });
      }
    });
  } finally {
    await media.stopAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
