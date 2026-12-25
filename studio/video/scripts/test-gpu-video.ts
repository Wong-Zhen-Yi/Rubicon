import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { emptyProject, defaults, uid, type ProcessingStatus } from '../shared/model.js';
import {
  compareValidationFrames,
  decodeValidationFrames,
  validateFrameTiming,
} from './lib/video-validation.js';

const source = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw Error('Usage: npx tsx scripts/test-gpu-video.ts <video path>');
const before = await fs.stat(source);
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-user-video-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
const { run, ffmpeg, ffprobe, importFile, exportProject, probe } =
  await import('../server/process.js');
const { acceleration, initializeAcceleration } = await import('../server/acceleration.js');
const { tempDir, mediaDir, exportDir } = await import('../server/store.js');
const output = path.resolve('release', 'gpu-video-validation');
await fs.mkdir(output, { recursive: true });
// A failed run must not leave an old success report beside new samples.
await fs.writeFile(
  path.join(output, 'report.json'),
  JSON.stringify({ status: 'running', source }, null, 2)
);
let timer: ReturnType<typeof setInterval> | undefined;
let sample: Promise<void> | undefined;
let peaks = [0, 0, 0];
function monitor() {
  peaks = [0, 0, 0];
  timer = setInterval(() => {
    if (sample) return;
    sample = promisify(execFile)(
      'nvidia-smi',
      [
        '--query-gpu=utilization.gpu,utilization.encoder,utilization.decoder',
        '--format=csv,noheader,nounits',
        '--id=' + acceleration.device,
      ],
      { timeout: 2000, windowsHide: true }
    )
      .then((result) => {
        result.stdout
          .trim()
          .split(',')
          .map(Number)
          .forEach((value, i) => {
            peaks[i] = Math.max(peaks[i], value);
          });
      })
      .catch(() => {})
      .finally(() => {
        sample = undefined;
      });
  }, 500);
}
async function stopMonitor() {
  if (timer) clearInterval(timer);
  await sample;
  return [...peaks];
}
try {
  await initializeAcceleration(run, ffmpeg, tempDir);
  assert.ok(
    acceleration.decoding && acceleration.filtering && acceleration.encoding,
    JSON.stringify(acceleration)
  );
  monitor();
  const importStatuses: ProcessingStatus[] = [];
  const started = performance.now();
  const media = await importFile(
    source,
    path.basename(source),
    undefined,
    (progress) => console.log(`Import stage: ${progress}%`),
    (status) => {
      importStatuses.push(status);
      console.log(`Processing: ${JSON.stringify(status)}`);
    }
  );
  const importMs = Math.round(performance.now() - started);
  const importUtilization = await stopMonitor();
  assert.ok(media.proxy && media.thumbnail);
  assert.ok(
    importStatuses.every((status) => !status.fallback.length),
    JSON.stringify(importStatuses)
  );
  const proxyInfo = await probe(path.join(mediaDir, media.proxy));
  assert.ok(proxyInfo.streams.find((s: any) => s.codec_type === 'video').width <= 960);
  assert.ok(Math.abs(Number(proxyInfo.format.duration) - media.duration) < 0.2);
  const project = emptyProject();
  project.name = 'User video GPU verification';
  project.media = [media];
  const start = media.duration > 90 ? 60 : 0;
  const duration = Math.min(30, media.duration - start);
  project.clips = [
    {
      ...defaults(),
      id: uid(),
      kind: 'video',
      name: media.name,
      trackId: project.tracks[1].id,
      mediaId: media.id,
      start: 0,
      in: start,
      duration,
    },
  ];
  const options = { resolution: '1080' as const, fps: '60' as const, quality: 'balanced' as const };
  const gpuStatuses: ProcessingStatus[] = [];
  monitor();
  const gpuStarted = performance.now();
  const gpu = await exportProject(
    project,
    { ...options, name: 'nvidia' },
    new AbortController().signal,
    () => {},
    (status) => gpuStatuses.push(status)
  );
  const gpuMs = Math.round(performance.now() - gpuStarted);
  const exportUtilization = await stopMonitor();
  assert.ok(
    gpuStatuses.every((status) => !status.fallback.length),
    JSON.stringify(gpuStatuses)
  );
  Object.assign(acceleration, { decoding: false, filtering: false, encoding: false });
  const cpuStarted = performance.now();
  const cpu = await exportProject(
    project,
    { ...options, name: 'cpu' },
    new AbortController().signal,
    () => {}
  );
  const cpuMs = Math.round(performance.now() - cpuStarted);
  await fs.mkdir(output, { recursive: true });
  // Retain both samples and timings even when a later fidelity check fails.
  await fs.copyFile(path.join(exportDir, gpu), path.join(output, 'nvidia-1080p60.mp4'));
  await fs.copyFile(path.join(exportDir, cpu), path.join(output, 'cpu-1080p60.mp4'));
  await fs.writeFile(
    path.join(output, 'processing.json'),
    JSON.stringify(
      { importMs, gpuMs, cpuMs, importStatuses, gpuStatuses, importUtilization, exportUtilization },
      null,
      2
    )
  );
  const outputs = await Promise.all([gpu, cpu].map((file) => probe(path.join(exportDir, file))));
  for (const info of outputs) {
    const video = info.streams.find((s: any) => s.codec_type === 'video');
    assert.equal(video.width, 1920);
    assert.equal(video.height, 1080);
    assert.equal(video.avg_frame_rate, '60/1');
    assert.equal(video.codec_name, 'h264');
    assert.equal(video.pix_fmt, 'yuv420p');
    assert.ok(Math.abs(Number(info.format.duration) - duration) < 0.1);
    if (media.hasAudio)
      assert.equal(info.streams.find((s: any) => s.codec_type === 'audio').codec_name, 'aac');
  }
  const expectedFrames = Math.round(duration * Number(options.fps));
  const [gpuFrames, cpuFrames] = await Promise.all(
    [gpu, cpu].map((file) =>
      decodeValidationFrames(ffmpeg, path.join(exportDir, file), expectedFrames)
    )
  );
  const frameValidation = compareValidationFrames(gpuFrames, cpuFrames);
  await Promise.all(
    [gpu, cpu].map((file) =>
      validateFrameTiming(ffprobe, path.join(exportDir, file), expectedFrames, Number(options.fps))
    )
  );
  if (media.hasAudio) {
    const audio = async (file: string) =>
      (
        await promisify(execFile)(
          ffmpeg,
          ['-v', 'error', '-i', path.join(exportDir, file), '-map', '0:a', '-f', 's16le', '-'],
          { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 }
        )
      ).stdout;
    const [a, b] = await Promise.all([audio(gpu), audio(cpu)]);
    assert.ok(a.equals(b), 'Audio timing and samples must match');
  }
  const after = await fs.stat(source);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  await fs.copyFile(path.join(exportDir, gpu), path.join(output, 'nvidia-1080p60.mp4'));
  const report = {
    status: 'passed',
    source,
    sourceBytes: media.size,
    sourceDurationSeconds: media.duration,
    gpu: acceleration.name,
    importMs,
    proxyDurationSeconds: Number(proxyInfo.format.duration),
    importStatuses,
    sampleSourceStartSeconds: start,
    sampleDurationSeconds: duration,
    gpuMs,
    cpuMs,
    gpuStatuses,
    ...frameValidation,
    frameTimingMatches: true,
    audioSamplesMatch: media.hasAudio ? true : null,
    utilizationColumns: ['GPU %', 'encoder %', 'decoder %'],
    importPeakUtilization: importUtilization,
    exportPeakUtilization: exportUtilization,
    originalUnmodified: true,
  };
  await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(`Verified sample: ${path.join(output, 'nvidia-1080p60.mp4')}`);
} catch (error) {
  await fs.writeFile(
    path.join(output, 'report.json'),
    JSON.stringify({ status: 'failed', source, error: String(error) }, null, 2)
  );
  throw error;
} finally {
  await stopMonitor();
  await fs.rm(directory, { recursive: true, force: true });
}
