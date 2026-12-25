import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { emptyProject, defaults, uid, type ProcessingStatus } from '../shared/model.js';

// This benchmark uses temporary storage and never opens the user's workspace.
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-gpu-benchmark-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
const { run, ffmpeg, importFile, prepareMedia, exportProject } =
  await import('../server/process.js');
const { initializeAcceleration, acceleration } = await import('../server/acceleration.js');
const { tempDir } = await import('../server/store.js');
let timer: ReturnType<typeof setInterval> | undefined;
let sample: Promise<void> | undefined;
const readings: string[] = [];
try {
  await initializeAcceleration(run, ffmpeg, tempDir);
  if (!acceleration.encoding || !acceleration.filtering || !acceleration.decoding)
    throw Error(JSON.stringify(acceleration));
  const source = path.join(directory, 'source.mp4');
  await run(ffmpeg, [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=1920x1080:r=60:d=20',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '20',
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-color_range',
    'tv',
    source,
  ]);
  const ingestionStart = performance.now();
  const registered = await importFile(source, 'source.mp4', undefined, undefined, undefined, {
    registerOnly: true,
  });
  const registrationMs = performance.now() - ingestionStart;
  const preparationStart = performance.now();
  let proxyStart = preparationStart;
  const media = await prepareMedia(registered, undefined, (progress) => {
    if (progress === 50) proxyStart = performance.now();
  });
  const preparationMs = performance.now() - preparationStart;
  const proxyMs = performance.now() - proxyStart;
  const project = emptyProject();
  project.media = [media];
  project.clips = [
    {
      ...defaults(),
      id: uid(),
      kind: 'video',
      name: 'Benchmark',
      mediaId: media.id,
      trackId: project.tracks[1].id,
      start: 0,
      in: 0,
      duration: 20,
    },
  ];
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
        readings.push(result.stdout.trim());
      })
      .catch(() => {})
      .finally(() => {
        sample = undefined;
      });
  }, 200);
  const statuses: ProcessingStatus[] = [];
  const options = { resolution: '1080' as const, fps: '60' as const, quality: 'balanced' as const };
  const gpuStart = performance.now();
  await exportProject(
    project,
    { ...options, name: 'gpu' },
    new AbortController().signal,
    () => {},
    (status) => statuses.push(status)
  );
  const gpuMs = performance.now() - gpuStart;
  clearInterval(timer);
  await sample;
  Object.assign(acceleration, { decoding: false, filtering: false, encoding: false });
  const cpuStart = performance.now();
  await exportProject(project, { ...options, name: 'cpu' }, new AbortController().signal, () => {});
  console.log(
    JSON.stringify(
      {
        gpu: acceleration.name,
        durationSeconds: 20,
        resolution: '1920x1080',
        fps: 60,
        registrationMs: Math.round(registrationMs),
        preparationMs: Math.round(preparationMs),
        proxyMs: Math.round(proxyMs),
        gpuMs: Math.round(gpuMs),
        cpuMs: Math.round(performance.now() - cpuStart),
        statuses,
        utilizationColumns: ['GPU %', 'encoder %', 'decoder %'],
        utilizationSamples: readings,
      },
      null,
      2
    )
  );
} finally {
  if (timer) clearInterval(timer);
  await sample;
  await fs.rm(directory, { recursive: true, force: true });
}
