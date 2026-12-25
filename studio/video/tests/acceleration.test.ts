import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import {
  compareValidationFrames,
  decodeValidationFrames,
  validateFrameTiming,
} from '../scripts/lib/video-validation.js';
import { emptyProject, defaults, uid, type ProcessingStatus } from '../shared/model.js';
import {
  acceleration,
  initializeAcceleration,
  withAcceleration,
  hardwareFailure,
  type ProcessingPlan,
} from '../server/acceleration.js';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-gpu-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
const { run, ffmpeg, ffprobe, importFile, exportProject, probe } =
  await import('../server/process.js');
const { tempDir, exportDir, mediaDir } = await import('../server/store.js');
after(() => fs.rm(directory, { recursive: true, force: true }));

test('hardware failures are distinguished from invalid files and disk failures', () => {
  assert.equal(hardwareFailure('Cannot load nvEncodeAPI64.dll'), 'encode');
  assert.equal(hardwareFailure('Failed setup for format cuda'), 'decode');
  assert.equal(hardwareFailure('overlay_cuda CUDA_ERROR_OUT_OF_MEMORY'), 'filters');
  assert.equal(
    hardwareFailure(
      '[overlay_cuda @ 123] cu->cuCtxPushCurrent(ctx->cu_ctx) failed -> CUDA_ERROR_INVALID_VALUE\n[h264_nvenc @ 456] Could not open encoder before EOF'
    ),
    'filters'
  );
  assert.equal(
    hardwareFailure(
      'Impossible to convert cuda. Error reinitializing filters! h264_nvenc Could not open encoder before EOF'
    ),
    'filters'
  );
  for (const error of [
    'Permission denied',
    'No space left on device',
    'Invalid data found when processing input',
    'Error opening input: No such file',
  ])
    assert.equal(hardwareFailure(error), undefined);
});

test('retry removes failing stages, reports fallback, isolates failure, and cleans partial output', async () => {
  const saved = structuredClone(acceleration);
  Object.assign(acceleration, { decoding: true, filtering: true, encoding: true });
  const attempts: ProcessingPlan[] = [],
    status: ProcessingStatus[] = [];
  let cleaned = 0;
  try {
    await withAcceleration(
      async (plan) => {
        attempts.push(plan);
        if (plan.decode) throw Error('Failed setup for format cuda');
        if (plan.filters) throw Error('overlay_cuda CUDA failure');
        if (plan.encode) throw Error('nvenc OpenEncodeSession failed');
      },
      undefined,
      (s) => status.push(s),
      () => cleaned++
    );
    assert.deepEqual(attempts, [
      { decode: true, filters: true, encode: true },
      { decode: false, filters: true, encode: true },
      { decode: false, filters: false, encode: true },
      { decode: false, filters: false, encode: false },
    ]);
    assert.equal(cleaned, 3);
    assert.equal(status.at(-1)?.fallback.length, 3);
    assert.equal(acceleration.encoding, true);
    const subsequent: ProcessingPlan[] = [];
    await withAcceleration(
      async (plan) => {
        subsequent.push(plan);
      },
      undefined,
      undefined,
      () => {}
    );
    assert.deepEqual(subsequent, [{ decode: true, filters: true, encode: true }]);
  } finally {
    Object.assign(acceleration, saved);
  }
});

test('CUDA overlay failure keeps healthy NVIDIA decoding and encoding enabled', async () => {
  const saved = structuredClone(acceleration);
  Object.assign(acceleration, { decoding: true, filtering: true, encoding: true });
  const attempts: ProcessingPlan[] = [];
  try {
    await withAcceleration(
      async (plan) => {
        attempts.push(plan);
        if (plan.filters)
          throw Error(
            '[overlay_cuda @ 123] cu->cuCtxPushCurrent(ctx->cu_ctx) failed -> CUDA_ERROR_INVALID_VALUE\n[h264_nvenc @ 456] Could not open encoder before EOF'
          );
      },
      undefined,
      undefined,
      () => {}
    );
    assert.deepEqual(attempts, [
      { decode: true, filters: true, encode: true },
      { decode: true, filters: false, encode: true },
    ]);
    assert.equal(acceleration.encoding, true);
    assert.equal(acceleration.decoding, true);
  } finally {
    Object.assign(acceleration, saved);
  }
});

test('cancelled and non-hardware failures never retry', async () => {
  for (const cancelled of [true, false]) {
    const controller = new AbortController();
    let attempts = 0,
      cleaned = 0;
    await assert.rejects(
      withAcceleration(
        async () => {
          attempts++;
          if (cancelled) controller.abort();
          throw Error(cancelled ? 'CUDA failed' : 'No space left on device');
        },
        controller.signal,
        undefined,
        () => cleaned++,
        { decode: true, filters: true, encode: true }
      )
    );
    assert.equal(attempts, 1);
    assert.equal(cleaned, 0);
  }
});

test('startup capability checks use real operations, cache results, and tolerate missing hardware', async () => {
  const isolated = await import(
    new URL('../server/acceleration.ts?unavailable', import.meta.url).href
  );
  isolated.acceleration.mode = 'auto';
  const commands: string[][] = [];
  const unavailable = async (_binary: string, args: string[]) => {
    commands.push(args);
    throw Error('CUDA driver unavailable');
  };
  await isolated.initializeAcceleration(unavailable, ffmpeg, tempDir);
  const count = commands.length;
  await isolated.initializeAcceleration(unavailable, ffmpeg, tempDir);
  assert.equal(commands.length, count);
  assert.equal(isolated.acceleration.encoding, false);
  assert.equal(isolated.acceleration.filtering, false);
  assert.ok(isolated.acceleration.reasons.encoding);
  assert.ok(commands.some((args) => args.includes('h264_nvenc')));
  assert.ok(commands.some((args) => args.join(' ').includes('overlay_cuda')));
});

test('CPU mode skips all NVIDIA probes', async () => {
  const isolated = await import(new URL('../server/acceleration.ts?cpu', import.meta.url).href);
  isolated.acceleration.mode = 'cpu';
  await isolated.initializeAcceleration(
    async () => {
      throw Error('Should not probe');
    },
    ffmpeg,
    tempDir
  );
  assert.equal(isolated.acceleration.encoding, false);
  assert.equal(isolated.acceleration.reasons.encoding, 'CPU mode selected.');
});

test('alternate NVIDIA selection reaches device initialization, decoding and both encoders', async () => {
  const isolated = await import(
    new URL('../server/acceleration.ts?alternate-device', import.meta.url).href
  );
  const calls: string[][] = [];
  await isolated.configureAcceleration(
    'auto',
    3,
    async (_binary: string, args: string[]) => {
      calls.push(args);
      return '3, Test NVIDIA\n';
    },
    ffmpeg,
    tempDir
  );
  assert(isolated.deviceArgs.includes('cuda=editor:3'));
  assert(isolated.decodeArgs.join(' ').includes('-extra_hw_frames 16'));
  const decodeChecks = calls.filter((args) => args.includes('-hwaccel'));
  assert.equal(decodeChecks.length, 2);
  for (const args of decodeChecks) {
    const input = args.indexOf('-i');
    assert(args.slice(0, input).join(' ').includes('-threads 2'));
  }
  for (const encoder of ['h264_nvenc', 'hevc_nvenc'])
    assert(calls.some((args) => args.includes(encoder) && args.join(' ').includes('-gpu 3')));
  const before = calls.length;
  await isolated.configureAcceleration(
    'cpu',
    3,
    async () => {
      calls.push([]);
      return '';
    },
    ffmpeg,
    tempDir
  );
  assert.equal(calls.length, before);
});

test(
  'real GPU import and CPU/GPU composition preserve frames and audio',
  { timeout: 600000 },
  async (t) => {
    await initializeAcceleration(run, ffmpeg, tempDir);
    if (!acceleration.encoding || !acceleration.filtering || !acceleration.decoding) {
      t.skip(`NVIDIA unavailable: ${JSON.stringify(acceleration.reasons)}`);
      return;
    }
    const available = structuredClone(acceleration);
    const source = path.join(directory, 'source.mp4');
    await run(ffmpeg, [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=1600x900:r=60:d=3',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=3',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-color_range',
      'tv',
      '-c:a',
      'aac',
      source,
    ]);
    const importedStatus: ProcessingStatus[] = [];
    const media = await importFile(source, 'source.mp4', undefined, undefined, (s) =>
      importedStatus.push(s)
    );
    assert.ok(media.proxy);
    assert.equal(importedStatus.at(-1)?.encoding, 'nvidia');
    assert.equal(importedStatus.at(-1)?.decoding, 'nvidia');
    assert.equal(importedStatus.at(-1)?.filtering, 'nvidia');
    assert.ok(
      importedStatus.every((s) => s.fallback.length === 0),
      JSON.stringify(importedStatus)
    );
    const imageFile = path.join(directory, 'transparent.png');
    await sharp({
      create: {
        width: 160,
        height: 90,
        channels: 4,
        background: { r: 200, g: 100, b: 20, alpha: 0.5 },
      },
    })
      .png()
      .toFile(imageFile);
    const image = await importFile(imageFile, 'transparent.png');
    const untaggedSource = path.join(directory, 'untagged.mp4');
    await run(ffmpeg, [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=640x360:r=30:d=3',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=3',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      untaggedSource,
    ]);
    const untaggedMedia = await importFile(untaggedSource, 'untagged.mp4');
    const longFile = `${uid()}.mp4`;
    await run(ffmpeg, [
      '-y',
      '-v',
      'error',
      '-stream_loop',
      '-1',
      '-i',
      source,
      '-t',
      '65',
      '-c',
      'copy',
      path.join(mediaDir, longFile),
    ]);
    const longMedia = { ...media, id: uid(), file: longFile, duration: 65 };
    const frame = async (file: string, time: number) => {
      const result = await promisify(execFile)(
        ffmpeg,
        [
          '-v',
          'error',
          '-ss',
          String(time),
          '-i',
          path.join(exportDir, file),
          '-frames:v',
          '1',
          '-vf',
          'scale=160:90',
          '-pix_fmt',
          'rgb24',
          '-f',
          'rawvideo',
          '-',
        ],
        { encoding: 'buffer', maxBuffer: 1024 * 1024 }
      );
      return result.stdout;
    };
    try {
      for (const variant of [
        'direct',
        'effects',
        'portrait',
        'untagged',
        'long-trim',
        'untrimmed',
        'sustained',
        'many-clips',
      ]) {
        Object.assign(acceleration, available);
        const project = emptyProject();
        if (variant === 'portrait') project.settings = { width: 1080, height: 1920, fps: '30' };
        const videoMedia =
          variant === 'untagged'
            ? untaggedMedia
            : variant === 'long-trim' || variant === 'sustained' || variant === 'many-clips'
              ? longMedia
              : media;
        const duration = variant === 'sustained' ? 10 : 2;
        project.media = [videoMedia, image];
        project.clips = [
          {
            ...defaults(),
            id: uid(),
            trackId: project.tracks[1].id,
            mediaId: videoMedia.id,
            kind: 'video',
            name: 'Video',
            start: 0,
            in:
              variant === 'long-trim'
                ? 60
                : variant === 'untrimmed' || variant === 'sustained'
                  ? 0
                  : 0.3,
            duration,
          },
        ];
        if (variant === 'many-clips') {
          project.clips = Array.from({ length: 20 }, (_, i) => ({
            ...project.clips[0],
            id: uid(),
            start: i / 10,
            in: 60 + i / 10,
            duration: 0.1,
          }));
          project.clips.push({
            ...defaults(),
            id: uid(),
            trackId: project.tracks[1].id,
            mediaId: image.id,
            kind: 'image',
            name: 'Title overlay',
            start: 0.3,
            in: 0,
            duration: 1,
            scale: 40,
            x: 65,
          });
        }
        if (variant === 'effects' || variant === 'portrait') {
          Object.assign(project.clips[0], {
            cropLeft: 8,
            cropTop: 5,
            rotation: 12,
            scale: 85,
            brightness: 0.05,
            contrast: 1.1,
            saturation: 0.8,
            fadeIn: 0.2,
            fadeOut: 0.2,
          });
          project.clips.push({
            ...defaults(),
            id: uid(),
            trackId: project.tracks[0].id,
            kind: 'text',
            name: 'Title',
            start: 0.3,
            in: 0,
            duration: 1.2,
            text: 'GPU title',
            fontSize: 100,
            fadeIn: 0.2,
          });
          project.clips.push({
            ...defaults(),
            id: uid(),
            trackId: project.tracks[1].id,
            mediaId: image.id,
            kind: 'image',
            name: 'Overlay',
            start: 0.5,
            in: 0,
            duration: 1,
            transition: 'dissolve',
            transitionDuration: 0.2,
            scale: 40,
            x: 65,
          });
          project.tracks.push({
            id: uid(),
            name: 'Muted',
            kind: 'video',
            muted: true,
            locked: false,
          });
          project.clips.push({
            ...project.clips[0],
            id: uid(),
            trackId: project.tracks.at(-1)!.id,
          });
        }
        const statuses: ProcessingStatus[] = [];
        const options = {
          resolution: ['sustained', 'many-clips'].includes(variant)
            ? ('1080' as const)
            : ('480' as const),
          fps: ['long-trim', 'untrimmed', 'sustained', 'many-clips'].includes(variant)
            ? ('60' as const)
            : ('30' as const),
          quality: 'high' as const,
        };
        const gpuStart = performance.now();
        const gpu = await exportProject(
          project,
          { ...options, name: `${variant}-gpu` },
          new AbortController().signal,
          () => {},
          (s) => statuses.push(s)
        );
        const gpuMs = performance.now() - gpuStart;
        assert.ok(
          statuses.every((s) => !s.fallback.length),
          JSON.stringify(statuses)
        );
        assert.equal(statuses.at(-1)?.filtering, 'nvidia');
        Object.assign(acceleration, { decoding: false, filtering: false, encoding: false });
        const cpuStart = performance.now();
        const cpu = await exportProject(
          project,
          { ...options, name: `${variant}-cpu` },
          new AbortController().signal,
          () => {}
        );
        t.diagnostic(
          `${variant}: GPU ${Math.round(gpuMs)} ms; CPU ${Math.round(performance.now() - cpuStart)} ms`
        );
        for (const time of [0.1, 0.7, 1.3, 1.9]) {
          const [a, b] = await Promise.all([frame(gpu, time), frame(cpu, time)]);
          assert.equal(a.length, b.length);
          const meanError = a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / a.length;
          assert.ok(meanError < 12, `${variant} at ${time}s: mean pixel error ${meanError}`);
        }
        for (const file of [gpu, cpu]) {
          const info = await probe(path.join(exportDir, file));
          assert.equal(info.streams.find((s: any) => s.codec_type === 'video').codec_name, 'h264');
          assert.equal(info.streams.find((s: any) => s.codec_type === 'audio').codec_name, 'aac');
          assert.ok(Math.abs(Number(info.format.duration) - duration) < 0.1);
        }
        const expectedFrames = Math.round(duration * Number(options.fps));
        const [gpuFrames, cpuFrames] = await Promise.all(
          [gpu, cpu].map((file) =>
            decodeValidationFrames(ffmpeg, path.join(exportDir, file), expectedFrames)
          )
        );
        compareValidationFrames(gpuFrames, cpuFrames);
        await Promise.all(
          [gpu, cpu].map((file) =>
            validateFrameTiming(
              ffprobe,
              path.join(exportDir, file),
              expectedFrames,
              Number(options.fps)
            )
          )
        );
        const audio = async (file: string) =>
          (
            await promisify(execFile)(
              ffmpeg,
              ['-v', 'error', '-i', path.join(exportDir, file), '-map', '0:a', '-f', 's16le', '-'],
              { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }
            )
          ).stdout;
        const [gpuAudio, cpuAudio] = await Promise.all([audio(gpu), audio(cpu)]);
        assert.deepEqual(gpuAudio, cpuAudio, 'Audio samples and timing must match');
      }
      Object.assign(acceleration, available);
      const unsupported = path.join(directory, 'unsupported.mkv');
      await run(ffmpeg, [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=640x360:d=1',
        '-c:v',
        'ffv1',
        unsupported,
      ]);
      const fallbackStatuses: ProcessingStatus[] = [];
      const fallbackMedia = await importFile(
        unsupported,
        'unsupported.mkv',
        undefined,
        undefined,
        (s) => fallbackStatuses.push(s)
      );
      assert.ok(fallbackMedia.proxy);
      assert.ok(
        fallbackStatuses.some((s) => s.fallback.length > 0),
        JSON.stringify(fallbackStatuses)
      );
      assert.equal(fallbackStatuses.at(-1)?.encoding, 'nvidia');
      assert.equal(fallbackStatuses.at(-1)?.decoding, 'cpu');
      const subsequent: ProcessingStatus[] = [];
      await importFile(source, 'subsequent.mp4', undefined, undefined, (status) =>
        subsequent.push(status)
      );
      assert.equal(subsequent.at(-1)?.decoding, 'nvidia');
      assert.equal(subsequent.at(-1)?.encoding, 'nvidia');
      assert(subsequent.every((status) => status.fallback.length === 0));
    } finally {
      Object.assign(acceleration, available);
    }
    assert.ok((await fs.readdir(mediaDir)).length > 0);
  }
);
