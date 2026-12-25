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
import { encoderFor } from '../src/encoders.ts';
import { FFmpeg, buildTranscodeArgs, escapeFilterPath, extractInitCodecs, upscaleFilter, type TranscodeRequest } from '../src/ffmpeg.ts';
import { formatHlsPlaylist, MediaService } from '../src/media.ts';
import { decide } from '../src/media/decision.ts';
import { Transcoder } from '../src/media/transcoder.ts';
import { Scanner } from '../src/scanner.ts';
import { parseM3u8 } from '../web/hls.js';

const hasFfmpeg =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

function runFfmpeg(args: string[]) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'pipe' });
}

test('buildTranscodeArgs builds libplacebo upscale filter chains', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-upscale-args-'));
  const store = new ConfigStore(path.join(root, 'data'));
  store.update({ hwAccel: 'none' });
  const baseReq: TranscodeRequest = {
    input: '/fake/movie.mkv',
    format: 'hls',
    hlsDir: path.join(root, 'hls'),
    start: 0,
    videoStream: 0,
    audioStream: 1,
    burnSubtitle: null,
    copyVideo: false,
    copyAudio: true,
    maxHeight: 1080,
    videoKbps: 8000,
    hevcTag: false,
  };
  const filterOf = (args: string[]) => {
    const idx = args.indexOf('-filter_complex');
    assert.ok(idx >= 0, 'expected -filter_complex');
    return args[idx + 1];
  };

  try {
    await t.test('upscale args use libplacebo inside the box, normalize color/SAR, and init Vulkan before the input', () => {
      const args = buildTranscodeArgs({ ...baseReq, upscaleTo: { width: 1920, height: 1080 } }, store.config);
      assert.ok(args.indexOf('-init_hw_device') >= 0, 'expected -init_hw_device');
      assert.ok(args.indexOf('-init_hw_device') < args.indexOf('-i'), '-init_hw_device must precede -i');
      const filter = filterOf(args);
      assert.match(filter, /libplacebo=/);
      assert.match(filter, /w=1920:h=1080/);
      assert.match(filter, /force_original_aspect_ratio=decrease/);
      assert.match(filter, /reset_sar=true/);
      assert.match(filter, /colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv/);
      assert.match(filter, /upscaler=ewa_lanczossharp/);
      assert.match(filter, /deband=true/);
      assert.doesNotMatch(filter, /scale=-2/);
      assert.doesNotMatch(filter, /,format=yuv420p/, 'libplacebo already outputs yuv420p without redundant format filter');
      const joined = args.join(' ');
      assert.match(joined, /-color_primaries bt709 -color_trc bt709 -colorspace bt709/);
    });

    await t.test('upscaleFilter configures all 4 presets, HDR GPU tonemapping, shader cache escaping, and shader fallback', () => {
      const box = { width: 1920, height: 1080 };

      const balanced = upscaleFilter(box, { preset: 'balanced' });
      assert.match(balanced, /upscaler=ewa_lanczossharp:downscaler=hermite:antiringing=0\.8:deband=true:deband_iterations=1:deband_threshold=3\.0:deband_radius=16:deband_grain=4/);
      assert.doesNotMatch(balanced, /custom_shader_path=/);

      const cinematic = upscaleFilter(box, { preset: 'cinematic', shadersAvailable: true });
      assert.match(cinematic, /upscaler=ewa_lanczos:downscaler=mitchell:antiringing=0\.7:deband=true:deband_iterations=1:deband_threshold=3\.0:deband_radius=16:deband_grain=5/);
      assert.match(cinematic, /custom_shader_path=.*cas\.glsl/);

      const sharp = upscaleFilter(box, { preset: 'sharp', shadersAvailable: true });
      assert.match(sharp, /upscaler=ewa_lanczossharp:downscaler=ewa_lanczos:antiringing=0\.8:deband=true:deband_iterations=1:deband_threshold=3\.5:deband_radius=16:deband_grain=3/);
      assert.match(sharp, /custom_shader_path=.*sharp-sr\.glsl/);

      const anime = upscaleFilter(box, { preset: 'anime', shadersAvailable: true });
      assert.match(anime, /upscaler=spline36:downscaler=hermite:antiringing=1\.0:deband=true:deband_iterations=2:deband_threshold=4\.5:deband_radius=16:deband_grain=2/);
      assert.match(anime, /custom_shader_path=.*anime-restore\.glsl/);

      // shadersAvailable: false gracefully falls back to built-in kernels + deband.
      for (const preset of ['cinematic', 'sharp', 'anime'] as const) {
        const fallback = upscaleFilter(box, { preset, shadersAvailable: false });
        assert.doesNotMatch(fallback, /custom_shader_path=/);
      }

      // HDR + upscale uses libplacebo GPU tonemapping instead of software zscale.
      const hdrArgs = buildTranscodeArgs({ ...baseReq, hdrTonemap: true, upscaleTo: box }, store.config);
      const hdrFilter = filterOf(hdrArgs);
      assert.match(hdrFilter, /tonemapping=bt\.2390:gamut_mode=perceptual:peak_detect=true/);
      assert.doesNotMatch(hdrFilter, /zscale/);

      // Windows path escaping for shader_cache and custom_shader_path.
      const winPath = "C:\\Users\\Alice's Media\\AppData\\Roaming\\Rubicon\\cache\\placebo";
      assert.equal(escapeFilterPath(winPath), String.raw`C\\:/Users/Alice\\\'s Media/AppData/Roaming/Rubicon/cache/placebo`);
      const withCache = upscaleFilter(box, { preset: 'balanced', shaderCacheDir: winPath });
      assert.ok(withCache.includes(`:shader_cache=${escapeFilterPath(winPath)}:`));
    });

    await t.test('no upscale keeps the downscale-only scale step', () => {
      const args = buildTranscodeArgs({ ...baseReq, upscaleTo: null }, store.config);
      assert.equal(args.indexOf('-init_hw_device'), -1);
      const filter = filterOf(args);
      assert.doesNotMatch(filter, /libplacebo/);
      assert.match(filter, /scale=-2:/);
    });

    await t.test('burn-in upscales video first, then scales bitmap subtitles with scale2ref and overlays', () => {
      const args = buildTranscodeArgs({ ...baseReq, burnSubtitle: 3, upscaleTo: { width: 1920, height: 1080 } }, store.config);
      const filter = filterOf(args);
      assert.match(filter, /^\[0:0\]libplacebo=.*\[up\];\[0:3\]\[up\]scale2ref=flags=lanczos\[sub\]\[up2\];\[up2\]\[sub\]overlay\[v\]$/);

      const vaapiCfg = { ...store.config, hwAccel: 'vaapi' as const };
      const vaapiArgs = buildTranscodeArgs({ ...baseReq, burnSubtitle: 3, upscaleTo: { width: 1920, height: 1080 } }, vaapiCfg);
      assert.match(filterOf(vaapiArgs), /\[up2\]\[sub\]overlay,format=nv12,hwupload\[v\]$/);
    });

    await t.test('vaapi uploads after the upscale without redundant yuv420p format conversion', () => {
      const vaapiCfg = { ...store.config, hwAccel: 'vaapi' as const };
      const args = buildTranscodeArgs({ ...baseReq, upscaleTo: { width: 1920, height: 1080 } }, vaapiCfg);
      const filter = filterOf(args);
      assert.match(filter, /libplacebo=.*format=yuv420p,format=nv12,hwupload\[v\]$/);
      assert.doesNotMatch(filter, /,format=yuv420p,/);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ffmpeg opens an escaped path inside a filter: a drive colon, quotes, commas and brackets', { skip: !hasFfmpeg }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-filter-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // On Windows the path starts with a drive; elsewhere a colon has to be made up.
  const dir = path.join(root, process.platform === 'win32' ? "Alice's [new], old; set=1" : "C: Alice's [new], old; set=1");
  fs.mkdirSync(dir);
  const file = path.join(dir, 'frame.png');
  runFfmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=32x32', '-frames:v', '1', file]);
  runFfmpeg(['-filter_complex', `movie=filename=${escapeFilterPath(file)}:format_name=png_pipe,format=yuv420p[v]`, '-map', '[v]', '-frames:v', '1', '-f', 'null', '-']);
});

test('HLS audio sample counts stay aligned with timestamps as playback progresses', { skip: !hasFfmpeg }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-hls-drift-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'clock-drift.mkv');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=60',
    '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=59.5',
    '-af', 'asetpts=1.008*PTS', '-c:v', 'libx264', '-g', '100', '-c:a', 'pcm_s16le', input,
  ]);

  const store = new ConfigStore(path.join(root, 'data'));
  const hlsDir = path.join(root, 'hls');
  fs.mkdirSync(hlsDir);
  runFfmpeg(buildTranscodeArgs({
    input, hlsDir, format: 'hls', start: 0, audioStream: 1, burnSubtitle: null,
    copyVideo: true, copyAudio: false, maxHeight: 90, videoKbps: 400, hevcTag: false,
  }, store.config));

  const segments = fs.readdirSync(hlsDir).filter((name) => name.endsWith('.m4s')).sort();
  const joined = path.join(root, 'joined.mp4');
  fs.writeFileSync(joined, Buffer.concat(
    ['init.mp4', ...segments].map((name) => fs.readFileSync(path.join(hlsDir, name))),
  ));
  const { packets } = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=dts',
    '-of', 'json', joined,
  ], { encoding: 'utf8' })) as { packets: { dts: number }[] };
  const samplesPerFrame = 1024; // AAC-LC frames on the 48 kHz output clock.
  const actual = packets.at(-1)!.dts - packets[0].dts;
  assert.ok(actual > 55 * 48_000, 'fixture must cover nearly a minute');
  const expected = (packets.length - 1) * samplesPerFrame;
  const drift = Math.abs(actual - expected) / 48_000;
  assert.ok(drift < 0.02, `audio sample clock drifted by ${drift.toFixed(3)} s`);
});

test('ffmpeg transcoding and thumbnails handle mobile and container edge cases', { skip: !hasFfmpeg }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-ffmpeg-test-'));
  const dataDir = path.join(root, 'data');
  const libDir = path.join(root, 'movies');
  fs.mkdirSync(libDir, { recursive: true });

  const tsFile = path.join(libDir, 'Broadcast (2024).ts');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=18:size=320x240:rate=24000/1001',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=18',
    '-c:v', 'libx264', '-g', '96', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', tsFile,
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

  const itemByPath = (p: string, libraryId = lib.id) => {
    const row = catalog.listLibraryFiles(libraryId).get(p);
    assert.ok(row, `scanned item for ${path.basename(p)}`);
    return catalog.findItem(row.id)!;
  };

  try {
    await t.test('HLS cache checks stop when the last started session is discarded', async (st) => {
      const setInterval = globalThis.setInterval;
      const clearInterval = globalThis.clearInterval;
      const checks = new Set<NodeJS.Timeout>();
      st.mock.method(globalThis, 'setInterval', (callback: () => void, delay: number) => {
        const timer = setInterval(callback, delay);
        if (delay === 1000) checks.add(timer);
        return timer;
      });
      st.mock.method(globalThis, 'clearInterval', (timer: NodeJS.Timeout) => {
        checks.delete(timer);
        clearInterval(timer);
      });
      const service = new MediaService(catalog, ff, new ConfigStore(path.join(root, 'timer-data')));
      try {
        assert.equal(checks.size, 0, 'an idle server schedules no HLS cache checks');
        const item = itemByPath(tsFile);
        const plan = () => service.createPlaySession(item, { transport: 'hls-mse', vc: ['h264'], ac: ['aac'] }, null);
        const first = await plan();
        const second = await plan();
        assert.equal(checks.size, 0, 'planning alone schedules no HLS cache checks');

        const req = { method: 'GET', headers: {} } as http.IncomingMessage;
        const res = { writeHead(code: number) { assert.equal(code, 200); }, end() {} } as unknown as http.ServerResponse;
        await service.playFile(req, res, first.sessionId, 'index.m3u8');
        await service.playFile(req, res, second.sessionId, 'index.m3u8');
        assert.equal(checks.size, 1, 'conversions share one cache check');
        await service.stopSession(first.sessionId);
        assert.equal(checks.size, 1, 'the remaining session still needs cache checks');
        await service.stopSession(second.sessionId);
        assert.equal(checks.size, 0, 'the idle timer is cleared again');

        const next = await plan();
        await service.playFile(req, res, next.sessionId, 'index.m3u8');
        assert.equal(checks.size, 1, 'playback after idle restarts cache checks');
      } finally {
        await service.stopAll();
      }
      assert.equal(checks.size, 0, 'shutdown clears the timer');
    });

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

    await t.test('skipping forward in MPEG-TS starts HLS audio and video together', async (st) => {
      const item = itemByPath(tsFile);
      const plan = await media.createPlaySession(item, {
        transport: 'hls-mse', vc: ['h264'], ac: ['aac'], start: 10,
      }, null);
      st.after(() => media.stopSession(plan.sessionId));
      const response = {
        writeHead(code: number) { assert.equal(code, 200); return this; },
        end() {},
      } as unknown as http.ServerResponse;
      await media.playFile({ method: 'GET', headers: {} } as http.IncomingMessage, response, plan.sessionId, 'index.m3u8');

      const hlsDir = store.path('cache', 'hls', plan.sessionId);
      const firstFragment = path.join(root, 'ts-skip-first.mp4');
      fs.writeFileSync(firstFragment, Buffer.concat(
        ['init.mp4', 'seg00000.m4s'].map((name) => fs.readFileSync(path.join(hlsDir, name))),
      ));
      const { streams } = JSON.parse(execFileSync('ffprobe', [
        '-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', firstFragment,
      ], { encoding: 'utf8' })) as { streams: { codec_type: string; start_time: string }[] };
      const video = Number(streams.find((s) => s.codec_type === 'video')?.start_time);
      const audio = Number(streams.find((s) => s.codec_type === 'audio')?.start_time);
      assert.ok(Math.abs(video - audio) < 0.1, JSON.stringify(streams));
      assert.equal(plan.start, 10);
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

    await t.test('HLS seeks trim audio and video to the same start when video is re-encoded', () => {
      const item = itemByPath(oddFile);
      const d = media.decide(item, new URLSearchParams('format=hls&vc=h264&ac=aac&start=2'));
      const hlsDir = path.join(root, 'hls-seek-sync');
      fs.mkdirSync(hlsDir);
      runFfmpeg(buildTranscodeArgs({ input: item.path, ...d, hlsDir }, store.config));

      const firstFragment = path.join(hlsDir, 'first-fragment.mp4');
      fs.writeFileSync(firstFragment, Buffer.concat(
        ['init.mp4', 'seg00000.m4s'].map((name) => fs.readFileSync(path.join(hlsDir, name))),
      ));
      const { streams } = JSON.parse(execFileSync('ffprobe', [
        '-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', firstFragment,
      ], { encoding: 'utf8' }));
      const startOf = (type: string) => Number(streams.find((s: { codec_type: string }) => s.codec_type === type)?.start_time);
      assert.ok(Math.abs(startOf('video') - startOf('audio')) < 0.05, JSON.stringify(streams));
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

      // MSE HLS stream-copies H.264/VP9/AV1 when the browser lists them; Opus audio still becomes AAC.
      const opusItem = itemByPath(opusFile);
      const mseNoVp9 = media.decide(opusItem, new URLSearchParams('format=hls&vc=h264,hevc&ac=aac,ac3,opus'), 'mse');
      assert.equal(mseNoVp9.copyVideo, false);
      assert.equal(mseNoVp9.copyAudio, false);
      const mseVp9 = media.decide(opusItem, new URLSearchParams('format=hls&vc=h264,vp9,av1&ac=aac,opus'), 'mse');
      assert.equal(mseVp9.copyVideo, true);
      assert.equal(mseVp9.copyAudio, false);
      const plan = await media.createPlaySession(opusItem, {
        transport: 'hls-mse', format: 'hls', vc: ['h264', 'vp9', 'av1'], ac: ['aac', 'opus'], containers: ['mp4'],
      }, null);
      assert.match(plan.mimeType ?? '', /vp09/);
      await media.stopSession(plan.sessionId);
    });

    await t.test('HLS automatically falls back to CPU when a hardware encoder fails at runtime', async () => {
      const oddItem = itemByPath(oddFile);
      const prevHw = store.config.hwAccel;
      const pickEncoder = ff.pickEncoder.bind(ff);
      store.update({ hwAccel: 'amf' });
      // Simulate an encoder that passed startup checks but fails on a real video (e.g. NVENC session limit or unsupported input).
      ff.pickEncoder = async () => encoderFor('amf');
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
        ff.pickEncoder = pickEncoder;
        store.update({ hwAccel: prevHw });
      }
    });

    await t.test('sliding-window HLS playlists strip pruned segments and preserve sequence tracking for 3+ hour streams', () => {
      const raw = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:4',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:EVENT',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:4.000000,',
        'seg00000.m4s',
        '#EXTINF:4.000000,',
        'seg00001.m4s',
        '#EXTINF:4.000000,',
        'seg00002.m4s',
        '#EXTINF:4.000000,',
        'seg00003.m4s',
        '',
      ].join('\n');

      const unpruned = formatHlsPlaylist(raw, { copyVideo: false, prunedThrough: -1 });
      assert.match(unpruned, /#EXT-X-PLAYLIST-TYPE:EVENT/);
      assert.match(unpruned, /#EXT-X-MEDIA-SEQUENCE:0/);
      assert.match(unpruned, /seg00000\.m4s/);

      const pruned = formatHlsPlaylist(raw, { copyVideo: false, prunedThrough: 1 });
      assert.doesNotMatch(pruned, /#EXT-X-PLAYLIST-TYPE:EVENT/);
      assert.match(pruned, /#EXT-X-MEDIA-SEQUENCE:2/);
      assert.doesNotMatch(pruned, /seg00000\.m4s/);
      assert.doesNotMatch(pruned, /seg00001\.m4s/);
      assert.match(pruned, /seg00002\.m4s/);
      assert.match(pruned, /seg00003\.m4s/);

      // Segments past listThrough stay unlisted, and a cut-short playlist must not claim to be complete.
      const listed = formatHlsPlaylist(`${raw}#EXT-X-ENDLIST\n`, { copyVideo: false, prunedThrough: -1, listThrough: 1 });
      assert.match(listed, /seg00001\.m4s/);
      assert.doesNotMatch(listed, /seg00002\.m4s|seg00003\.m4s|#EXT-X-ENDLIST/);
      assert.equal(parseM3u8(listed, 'http://127.0.0.1:8420/api/play/abc/index.m3u8').segments.length, 2);
      const whole = formatHlsPlaylist(`${raw}#EXT-X-ENDLIST\n`, { copyVideo: false, prunedThrough: -1, listThrough: 3 });
      assert.match(whole, /seg00003\.m4s\n#EXT-X-ENDLIST/);

      const parsed = parseM3u8(pruned, 'http://127.0.0.1:8420/api/play/abc/index.m3u8');
      assert.equal(parsed.mediaSequence, 2);
      assert.equal(parsed.segments.length, 2);
      assert.deepEqual(parsed.segments.map((s) => s.seq), [2, 3]);
    });

    await t.test('long HLS streams prune watched segments instead of failing with HTTP 507 when cache budget is tight', async () => {
      // Generate a 28-second test video (7 segments of 4s) to exercise rolling cache eviction under a tight cap.
      const longFile = path.join(libDir, 'Long Stream (2024).mkv');
      runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc=duration=28:size=320x240:rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=28',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', longFile,
      ]);
      scanner.enqueue([lib.id]);
      await scanner.idle();
      const longItem = itemByPath(longFile);
      const prevBudget = store.config.maxHlsCacheBytes;
      let sessionId = '';
      try {
        const plan = await media.createPlaySession(longItem, {
          transport: 'hls-mse', format: 'hls', vc: ['h264'], ac: ['aac'], containers: ['mp4'], forceTranscode: true,
        }, null);
        sessionId = plan.sessionId;
        const readPlayFile = async (file: string) => {
          const chunks: Buffer[] = [];
          let statusCode = 0;
          const fakeReq = { method: 'GET', headers: {} } as http.IncomingMessage;
          const fakeRes = {
            writeHead(code: number) { statusCode = code; return this; },
            setHeader() {},
            on() {},
            once() {},
            emit() { return false; },
            write(chunk: Buffer) { chunks.push(Buffer.from(chunk)); return true; },
            end(body?: string | Buffer) { if (body) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body)); },
            destroy() {},
          } as unknown as http.ServerResponse;
          await media.playFile(fakeReq, fakeRes, sessionId, file);
          return { statusCode, body: Buffer.concat(chunks) };
        };

        // Start conversion and wait until ffmpeg finishes writing all ~7 segments.
        const initial = await readPlayFile('index.m3u8');
        assert.equal(initial.statusCode, 200);
        for (let i = 0; i < 200 && !media.playStatus(sessionId).done; i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        const fullPl = (await readPlayFile('index.m3u8')).body.toString('utf8');
        const segNames = fullPl.split('\n').filter((l) => /^seg\d{5}\.m4s$/.test(l));
        assert.ok(segNames.length >= 6, `expected >=6 segments, got ${segNames.length}`);

        // Simulate playback reaching the 6th segment, then tighten cache budget to ~60% of current dir size.
        const hlsDir = store.path('cache', 'hls', sessionId);
        const totalSize = fs.readdirSync(hlsDir).reduce((sum, n) => sum + fs.statSync(path.join(hlsDir, n)).size, 0);
        // Request seg00005.m4s so segments 0..3 become eligible for pruning under tight budget.
        await readPlayFile('seg00005.m4s');
        store.update({ maxHlsCacheBytes: Math.floor(totalSize * 0.65) });
        // Wait for the 1s budget check tick to prune watched segments.
        await new Promise((r) => setTimeout(r, 1300));

        const st = media.playStatus(sessionId);
        assert.equal(st.error, null, 'watched segment pruning should keep the stream healthy instead of 507');
        assert.ok(st.prunedThrough >= 0, `expected watched segments to be pruned, got prunedThrough=${st.prunedThrough}`);
        const prunedPl = (await readPlayFile('index.m3u8')).body.toString('utf8');
        assert.match(prunedPl, new RegExp(`#EXT-X-MEDIA-SEQUENCE:${st.prunedThrough + 1}`));
        assert.doesNotMatch(prunedPl, /seg00000\.m4s/);
      } finally {
        if (sessionId) await media.stopSession(sessionId);
        store.update({ maxHlsCacheBytes: prevBudget });
      }
    });

    await t.test('missing files and unplugged library drives fail fast without spawning ffmpeg', async () => {
      const offlineDir = path.join(root, 'offline-drive');
      fs.mkdirSync(offlineDir, { recursive: true });
      const offlineFile = path.join(offlineDir, 'Offline Movie (2024).mkv');
      runFfmpeg([
        '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', offlineFile,
      ]);
      const offlineLib = catalog.createLibrary('Offline', 'movies', [offlineDir]);
      scanner.enqueue([offlineLib.id]);
      await scanner.idle();
      const offlineItem = itemByPath(offlineFile, offlineLib.id);

      // Delete just the file while its library folder stays present -> 404 suggesting a rescan.
      fs.rmSync(offlineFile);
      await assert.rejects(
        () => media.createPlaySession(offlineItem, { transport: 'hls-mse', format: 'hls', vc: ['h264'], ac: ['aac'], containers: ['mp4'] }, null),
        (err: any) => err.status === 404 && /no longer on disk/i.test(err.message),
      );
      await assert.rejects(
        () => media.itemImage({} as http.IncomingMessage, {} as http.ServerResponse, offlineItem),
        (err: any) => err.status === 404,
      );

      // Remove the entire library folder (simulating an unmounted/disconnected drive) -> 503 with drive guidance.
      fs.rmSync(offlineDir, { recursive: true, force: true });
      await assert.rejects(
        () => media.createPlaySession(offlineItem, { transport: 'hls-mse', format: 'hls', vc: ['h264'], ac: ['aac'], containers: ['mp4'] }, null),
        (err: any) => err.status === 503 && /not connected/i.test(err.message),
      );
    });

    const upscaleProbe = await ff.upscaleWorks();
    await t.test('libplacebo upscales a 320x240 source to fit 1920x1080 across presets', { skip: !upscaleProbe.available }, async () => {
      const item = itemByPath(tsFile);
      const hlsDir = path.join(root, 'hls-upscale');
      fs.mkdirSync(hlsDir, { recursive: true });
      const args = buildTranscodeArgs(
        {
          input: item.path,
          format: 'hls',
          hlsDir,
          start: 0,
          videoStream: 0,
          audioStream: 1,
          burnSubtitle: null,
          copyVideo: false,
          copyAudio: true,
          maxHeight: 1080,
          videoKbps: 9200,
          hevcTag: false,
          aacAdtsToAsc: true,
          upscaleTo: { width: 1920, height: 1080 },
          upscalePreset: 'cinematic',
          shaderCacheDir: store.path('cache', 'placebo'),
          shadersAvailable: upscaleProbe.shaders,
        },
        { ...store.config, hwAccel: (await ff.pickEncoder()).id },
      );
      runFfmpeg(args);
      const playlist = fs.readFileSync(path.join(hlsDir, 'index.m3u8'), 'utf8');
      assert.match(playlist, /#EXTINF:/);
      const seg = path.join(hlsDir, 'seg00000.m4s');
      assert.ok(fs.existsSync(seg), 'expected first HLS segment');
      const init = fs.readFileSync(path.join(hlsDir, 'init.mp4'));
      const segBuf = fs.readFileSync(seg);
      const combined = path.join(hlsDir, 'probe.mp4');
      fs.writeFileSync(combined, Buffer.concat([init, segBuf]));
      const dims = execFileSync(
        'ffprobe',
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', combined],
        { encoding: 'utf8' },
      ).trim();
      assert.equal(dims, '1440,1080');

      // Verify all bundled shader presets compile and run a frame cleanly when shaders are supported.
      if (upscaleProbe.shaders) {
        for (const preset of ['balanced', 'cinematic', 'sharp', 'anime'] as const) {
          const chain = upscaleFilter(
            { width: 640, height: 360 },
            { preset, shaderCacheDir: store.path('cache', 'placebo'), shadersAvailable: true },
          );
          runFfmpeg([
            '-init_hw_device', 'vulkan',
            '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24',
            '-frames:v', '1',
            '-filter_complex', `[0:v]${chain}[v]`,
            '-map', '[v]', '-f', 'null', '-',
          ]);
        }
      }
    });

    await t.test('ff.version() caches results per binary path and resets on refreshPaths()', async () => {
      const v1 = await ff.version();
      assert.ok(v1.ffmpeg && v1.ffprobe);
      const origBin = ff.ffmpeg;
      // Same resolved path reuses cached promise without failing even if checked again.
      const v2 = await ff.version();
      assert.deepEqual(v2, v1);
      // Changing path via refreshPaths clears cache.
      store.update({ ffmpegPath: path.join(root, 'missing-ffmpeg') });
      ff.refreshPaths();
      try {
        const missing = await ff.version();
        assert.equal(missing.ffmpeg, null);
      } finally {
        store.update({ ffmpegPath: '' });
        ff.refreshPaths();
        assert.equal(ff.ffmpeg, origBin);
      }
    });

    await t.test('upscale decision rules and runtime fallback', async (st) => {
      const smallFile = path.join(libDir, 'Small (2024).mp4');
      const wideFile = path.join(libDir, 'Wide (2024).mp4');
      const midFile = path.join(libDir, 'Mid (2024).mp4');
      for (const [file, size] of [
        [smallFile, '640x480'],
        [wideFile, '1920x800'],
        [midFile, '1280x720'],
      ] as const) {
        runFfmpeg([
          '-f', 'lavfi', '-i', `testsrc=duration=2:size=${size}:rate=24`,
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
        ]);
      }
      scanner.enqueue([lib.id]);
      await scanner.idle();
      const small = itemByPath(smallFile);
      const wide = itemByPath(wideFile);
      const mid = itemByPath(midFile);

      const prevUpscale = store.config.upscale;
      const origUpscaleWorks = ff.upscaleWorks.bind(ff);
      const origSpawn = ff.spawnStream.bind(ff);
      try {
        ff.upscaleWorks = async () => ({ available: true, reason: null, shaders: true });
        await media.refreshUpscale();
        store.update({ upscale: true });

        await st.test('upscale on: small source is upscaled and loses direct play and copy', () => {
          const d = media.decide(small, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4'));
          assert.deepEqual(d.upscaleTo, { width: 1920, height: 1080 });
          assert.equal(d.copyVideo, false);
          assert.equal(d.direct, false);

          store.update({ upscale: false });
          const off = media.decide(small, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4&forceTranscode=1'));
          store.update({ upscale: true });
          assert.ok(d.videoKbps > off.videoKbps, `expected upscaled bitrate (${d.videoKbps}) > native (${off.videoKbps})`);
          assert.equal(d.baseVideoKbps, off.videoKbps);
        });

        await st.test('upscaleTarget 1080 / 1440 / 2160 and preset flow through decide()', () => {
          const d1080 = decide(mid, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4'), 'mse', { enabled: true, preset: 'sharp', target: 1080 });
          assert.deepEqual(d1080.upscaleTo, { width: 1920, height: 1080 });
          assert.equal(d1080.upscalePreset, 'sharp');
          assert.equal(d1080.baseVideoKbps, 4000);
          assert.equal(d1080.videoKbps, 9200);

          const d1440 = decide(mid, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4'), 'mse', { enabled: true, preset: 'anime', target: 1440 });
          assert.deepEqual(d1440.upscaleTo, { width: 2560, height: 1440 });
          assert.equal(d1440.upscalePreset, 'anime');
          assert.equal(d1440.baseVideoKbps, 4000);
          assert.equal(d1440.videoKbps, 13800);

          const d2160 = decide(wide, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4'), 'mse', { enabled: true, preset: 'cinematic', target: 2160 });
          assert.deepEqual(d2160.upscaleTo, { width: 3840, height: 2160 });
          assert.equal(d2160.upscalePreset, 'cinematic');
          assert.equal(d2160.videoKbps, 23000);

          // Explicit maxHeight caps upscaleTarget.
          const capped = decide(mid, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4&maxHeight=1080'), 'mse', { enabled: true, preset: 'sharp', target: 2160 });
          assert.deepEqual(capped.upscaleTo, { width: 1920, height: 1080 });
        });

        await st.test('widescreen 1080p is never upscaled at 1080p target', () => {
          const d = media.decide(wide, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4'));
          assert.equal(d.upscaleTo, null);
        });

        await st.test('maxHeight caps the box', () => {
          const d720 = media.decide(small, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4&maxHeight=720'));
          assert.deepEqual(d720.upscaleTo, { width: 1280, height: 720 });
          const d480 = media.decide(mid, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4&maxHeight=480'));
          assert.equal(d480.upscaleTo, null);
        });

        await st.test('setting off or probe failed keeps today\'s decision', async () => {
          store.update({ upscale: false });
          const off = media.decide(small, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4'));
          assert.equal(off.upscaleTo, null);
          assert.equal(off.copyVideo, true);

          store.update({ upscale: true });
          ff.upscaleWorks = async () => ({ available: false, reason: 'no Vulkan GPU', shaders: false });
          await media.refreshUpscale();
          const noGpu = media.decide(small, new URLSearchParams('format=hls&vc=h264&ac=aac&containers=mp4'));
          assert.equal(noGpu.upscaleTo, null);
          assert.equal(noGpu.copyVideo, true);

          ff.upscaleWorks = async () => ({ available: true, reason: null, shaders: true });
          await media.refreshUpscale();
        });

        await st.test('progressive upscale fallback restores baseVideoKbps and clears needs.upscale', async () => {
          const transcoder = new Transcoder(ff, store);
          const spawnedArgs: string[][] = [];
          ff.spawnStream = (args: string[]) => {
            spawnedArgs.push(args);
            const fcIdx = args.indexOf('-filter_complex');
            if (fcIdx >= 0 && args[fcIdx + 1]?.includes('libplacebo')) {
              const bad = [...args];
              bad[fcIdx + 1] = '[0:V:0]nonexistentfilter[v]';
              return origSpawn(bad);
            }
            return origSpawn(args);
          };
          const d = decide(small, new URLSearchParams('format=mp4&vc=h264&ac=aac'), 'mse', { enabled: true, preset: 'cinematic', target: 1080 });
          const sess: any = { hwAccelUsed: 'none', hwFallback: false, upscaleFallback: false, request: null };
          const req = { method: 'GET', headers: {} } as http.IncomingMessage;
          const res: any = {
            destroyed: false,
            writableEnded: false,
            writeHead() { return this; },
            write() { return true; },
            end() { this.writableEnded = true; },
            once() {},
            off() {},
            on() {},
            emit() { return false; },
          };
          try {
            await transcoder.streamProgressive(req, res, small.id, {
              input: small.path,
              format: 'mp4',
              start: 0,
              videoStream: d.videoStream,
              audioStream: d.audioStream,
              burnSubtitle: null,
              copyVideo: false,
              copyAudio: true,
              maxHeight: d.maxHeight,
              videoKbps: d.videoKbps,
              baseVideoKbps: d.baseVideoKbps,
              hevcTag: false,
              upscaleTo: d.upscaleTo,
              upscalePreset: d.upscalePreset,
              needs: d.needs,
            }, sess);
            assert.equal(sess.upscaleFallback, true);
            assert.equal(sess.request.upscaleTo, null);
            assert.equal(sess.request.videoKbps, d.baseVideoKbps);
            assert.equal(sess.request.needs.upscale, false);
            assert.equal(spawnedArgs.length, 2);
            assert.match(spawnedArgs[0].join(' '), /cas\.glsl/);
            assert.doesNotMatch(spawnedArgs[1].join(' '), /libplacebo/);
            assert.ok(spawnedArgs[1].includes(`${d.baseVideoKbps}k`), `expected fallback bitrate ${d.baseVideoKbps}k`);
          } finally {
            ff.spawnStream = origSpawn;
            for (const child of transcoder.transcodes) child.kill('SIGKILL');
          }
        });

        await st.test('failed upscale retries without upscaling', async () => {
          store.update({ upscale: true });
          ff.spawnStream = (args: string[]) => {
            const fcIdx = args.indexOf('-filter_complex');
            if (fcIdx >= 0 && args[fcIdx + 1]?.includes('libplacebo')) {
              const bad = [...args];
              bad[fcIdx + 1] = '[0:V:0]nonexistentfilter[v]';
              return origSpawn(bad);
            }
            return origSpawn(args);
          };
          let sessionId = '';
          try {
            const plan = await media.createPlaySession(small, {
              transport: 'hls-mse', format: 'hls', vc: ['h264'], ac: ['aac'], containers: ['mp4'],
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
            assert.equal(status.upscaleFallback, true);
            assert.equal(status.error, null);
          } finally {
            ff.spawnStream = origSpawn;
            if (sessionId) await media.stopSession(sessionId);
          }
        });
      } finally {
        ff.spawnStream = origSpawn;
        ff.upscaleWorks = origUpscaleWorks;
        store.update({ upscale: prevUpscale });
        await media.refreshUpscale();
      }
    });
  } finally {
    await media.stopAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
