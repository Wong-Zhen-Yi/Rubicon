import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { exportSchema, exportSettings, type ExportOptions } from '../shared/export.js';
import { checkExportEncoding, exportEncodingArgs, videoExportArgs } from '../server/encoding.js';
import { emptyProject, defaults, uid } from '../shared/model.js';
import { acceleration } from '../server/acceleration.js';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-encoding-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
const { exportProject, probe, run, ffprobe } = await import('../server/process.js');
const { exportDir, tempDir } = await import('../server/store.js');
after(() => fs.rm(directory, { recursive: true, force: true }));
const options: ExportOptions = { resolution: '1080', fps: '30', quality: 'balanced' };
const canvas = { width: 1920, height: 1080 };

test('report presets scale by output dimensions and FPS; explicit bitrate wins', () => {
  assert.equal(exportSettings(canvas, options).videoBitrate, 20_000_000);
  assert.equal(exportSettings(canvas, { ...options, resolution: '720' }).videoBitrate, 8_888_889);
  assert.equal(exportSettings(canvas, { ...options, fps: '60' }).videoBitrate, 40_000_000);
  assert.equal(
    exportSettings(canvas, { ...options, bitratePreset: 'teams' }).videoBitrate,
    2_500_000
  );
  assert.equal(
    exportSettings(canvas, { ...options, bitratePreset: 'quality' }).videoBitrate,
    undefined
  );
  assert.equal(
    exportSettings(canvas, { ...options, bitratePreset: 'quality', videoBitrate: 123456 })
      .videoBitrate,
    123456
  );
  const portrait = exportSettings({ width: 9, height: 16 }, options);
  assert.equal(portrait.width % 2, 0);
  assert.equal(portrait.height % 2, 0);
  for (const videoBitrate of [0, -1, NaN, Infinity, 200_000_001, 1.5])
    assert.equal(exportSchema.safeParse({ ...options, videoBitrate }).success, false);
});

test('CPU and NVIDIA use bitrate control without conflicting CRF/CQ settings', () => {
  for (const gpu of [true, false]) {
    const settings = exportSettings(canvas, options);
    const args = videoExportArgs(options, settings, gpu);
    assert.equal(args.includes('-crf'), false);
    assert.equal(args.includes('-cq'), false);
    assert.equal(args[args.indexOf('-b:v') + 1], '20000000');
    assert.equal(args[args.indexOf('-g') + 1], '150');
    assert.equal(args[args.indexOf('-profile:v') + 1], 'main');
    const qualityOptions = { ...options, bitratePreset: 'quality' as const };
    assert.ok(
      videoExportArgs(qualityOptions, exportSettings(canvas, qualityOptions), gpu).includes(
        gpu ? '-cq' : '-crf'
      )
    );
  }
});

test('Linux caps the software HEVC worker pool independently of NVIDIA encoding', () => {
  const hevc = { ...options, preset: 'hevc' as const };
  const settings = exportSettings(canvas, hevc);
  const software = exportEncodingArgs(hevc, settings, false).join(' ');
  assert.equal(software.includes('-x265-params pools=2'), process.platform === 'linux');
  assert.ok(!exportEncodingArgs(hevc, settings, true).includes('-x265-params'));
});

test('operational probes cache successes, clean failures, and honor cancellation', async () => {
  let calls = 0;
  const runner = async (_binary: string, args: string[], signal?: AbortSignal) => {
    calls++;
    assert.equal(signal?.aborted, false);
    assert.ok(args.includes('aac'));
    assert.ok(args.includes('30'));
    await fs.writeFile(args.at(-1)!, 'partial output');
    return '';
  };
  const settings = exportSettings(canvas, options);
  const signal = new AbortController().signal;
  for (let i = 0; i < 2; i++)
    await checkExportEncoding(runner, 'fake-success', tempDir, options, settings, false, signal);
  assert.equal(calls, 1);
  const failure = async (binary: string, args: string[], signal?: AbortSignal) => {
    await runner(binary, args, signal);
    throw Error('NVENC unavailable');
  };
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      checkExportEncoding(failure, 'fake-failure', tempDir, options, settings, true, signal),
      /NVENC/
    );
  assert.equal(calls, 3, 'Failures must not be cached as successes');
  await assert.rejects(
    checkExportEncoding(
      runner,
      'fake-success',
      tempDir,
      options,
      settings,
      false,
      AbortSignal.abort()
    ),
    /Cancelled/
  );
  assert.equal(calls, 3);
  assert.deepEqual(
    (await fs.readdir(tempDir)).filter((name) => name.startsWith('encode-probe-')),
    []
  );
});

test(
  'native export produces Main H.264, bounded GOP, stereo 48 kHz AAC and even dimensions',
  { timeout: 60_000 },
  async () => {
    const saved = structuredClone(acceleration);
    Object.assign(acceleration, { decoding: false, filtering: false, encoding: false });
    try {
      const project = emptyProject();
      project.settings = { width: 1080, height: 1920, fps: '30' };
      project.clips = [
        {
          ...defaults(),
          id: uid(),
          trackId: project.tracks[0].id,
          kind: 'text',
          name: 'Title',
          start: 0,
          in: 0,
          duration: 6.2,
          text: 'Codec check',
        },
      ];
      const output = await exportProject(
        project,
        { ...options, resolution: '480', videoBitrate: 1_000_000 },
        new AbortController().signal,
        () => {}
      );
      const file = path.join(exportDir, output);
      const info = await probe(file);
      const video = info.streams.find((s: any) => s.codec_type === 'video');
      assert.equal(video.codec_name, 'h264');
      assert.equal(video.profile, 'Main');
      assert.equal(video.pix_fmt, 'yuv420p');
      assert.equal(video.width, 540);
      assert.equal(video.height, 960);
      const frames = JSON.parse(
        await run(ffprobe, [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-skip_frame',
          'nokey',
          '-show_frames',
          '-show_entries',
          'frame=best_effort_timestamp_time',
          '-of',
          'json',
          file,
        ])
      ).frames;
      const times = frames.map((f: any) => Number(f.best_effort_timestamp_time));
      assert.ok(times.length >= 2);
      for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] <= 5.01);
      // The capability probe exercises AAC even for a silent timeline.
      // An audio-only clip verifies the final export's audio mapping as well.
      const { mediaDir } = await import('../server/store.js');
      const { ffmpeg, importFile } = await import('../server/process.js');
      const source = path.join(directory, 'audio.wav');
      await run(ffmpeg, [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=duration=1:sample_rate=44100',
        source,
      ]);
      const media = await importFile(source, 'audio.wav');
      assert.ok(await fs.stat(path.join(mediaDir, media.file)));
      project.media = [media];
      project.clips = [
        {
          ...defaults(),
          id: uid(),
          trackId: project.tracks.find((t) => t.kind === 'audio')!.id,
          mediaId: media.id,
          kind: 'audio',
          name: 'Audio',
          start: 0,
          in: 0,
          duration: 1,
        },
      ];
      const audioOutput = await exportProject(
        project,
        { ...options, resolution: '480', bitratePreset: 'teams' },
        new AbortController().signal,
        () => {}
      );
      const audioInfo = await probe(path.join(exportDir, audioOutput));
      const audio = audioInfo.streams.find((s: any) => s.codec_type === 'audio');
      assert.equal(audio.codec_name, 'aac');
      assert.equal(audio.sample_rate, '48000');
      assert.equal(audio.channels, 2);
      assert.deepEqual(
        (await fs.readdir(tempDir)).filter((name) => name.startsWith('encode-probe-')),
        []
      );
    } finally {
      Object.assign(acceleration, saved);
    }
  }
);
