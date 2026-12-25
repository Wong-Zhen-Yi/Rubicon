import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  exportDimensions,
  exportSchema,
  exportPresets,
  presetArgs,
  type ExportPreset,
} from '../shared/export.js';
import { emptyProject, applyOperation, type Job } from '../shared/model.js';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-processing-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
process.env.VIDEO_EDITOR_NO_DEMO = '1';
process.env.VIDEO_EDITOR_ACCELERATION = 'cpu';
const { run, ffmpeg, probe, importFile, prepareMedia, prepareWaveform, exportProject, JobQueue } =
  await import('../server/process.js');
const { EditorStore, mediaDir, exportDir } = await import('../server/store.js');
after(() => fs.rm(directory, { recursive: true, force: true }));
const options = { resolution: '480', fps: '24', quality: 'balanced' } as const;

test('shared export validation retains legacy defaults, dimensions, device selection and fixed formats', () => {
  const settings = emptyProject().settings;
  const defaults = exportSchema.parse({});
  assert.deepEqual(defaults, { resolution: 'project', fps: '60', quality: 'high' });
  assert.deepEqual(exportSchema.parse(options), options);
  assert.deepEqual(exportDimensions({ ...settings, width: 3840, height: 2160 }, defaults), {
    width: 3840,
    height: 2160,
  });
  assert(presetArgs(defaults, false, 0).join(' ').includes('-crf 18'));
  assert(presetArgs(defaults, true, 0).join(' ').includes('-cq 18'));
  assert.equal(exportSchema.parse(options).preset, undefined);
  assert.deepEqual(exportDimensions(settings, options), { width: 854, height: 480 });
  assert.deepEqual(
    exportDimensions({ ...settings, width: 1080, height: 1920 }, { ...options, preset: 'mp4' }),
    {
      width: 480,
      height: 854,
    }
  );
  assert.deepEqual(
    exportDimensions({ ...settings, width: 1080, height: 1080 }, { ...options, preset: 'mp4' }),
    {
      width: 480,
      height: 480,
    }
  );
  assert.deepEqual(exportDimensions(settings, { ...options, resolution: '2160' }), {
    width: 3840,
    height: 2160,
  });
  assert.throws(() => exportDimensions(settings, { ...options, width: 640 }), /both/);
  assert.equal(exportSchema.safeParse({ ...options, width: 641, height: 480 }).success, false);
  assert.equal(exportSchema.safeParse({ ...options, preset: 'avi' }).success, false);
  assert(
    presetArgs({ ...options, preset: 'hevc' }, true, 3)
      .join(' ')
      .includes('-gpu 3')
  );
  assert(!presetArgs({ ...options, preset: 'mov' }, false, 0).includes('-crf'));
});

test('stalled and cancelled processes terminate before their promises reject', async () => {
  const start = Date.now();
  await assert.rejects(
    run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], undefined, undefined, {
      watchdogMs: 100,
    }),
    /stalled/
  );
  assert(Date.now() - start < 5000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    await assert.rejects(
      run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], controller.signal),
      /Cancelled/
    );
  } finally {
    clearTimeout(timer);
  }
});

test('export priority interrupts and requeues preparation with a single heavy worker', async () => {
  const store = { jobs: [] as Job[], jobChanged() {} } as unknown as InstanceType<
    typeof EditorStore
  >;
  const queue = new JobQueue(store);
  const events: string[] = [];
  let attempts = 0;
  const preview = queue.enqueue('prepare', 'preview', async (signal) => {
    events.push('preview');
    if (++attempts === 1)
      await new Promise<void>((_, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            events.push('stopped');
            reject(Error('Cancelled'));
          },
          { once: true }
        )
      );
  });
  const exported = queue.enqueue('export', 'export', async () => {
    events.push('export');
  });
  for (let i = 0; i < 100 && preview.status !== 'done'; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(events, ['preview', 'stopped', 'export', 'preview']);
  assert.equal(exported.status, 'done');
  assert.equal(preview.status, 'done');
  await queue.shutdown();
});

test('cancellation stays active until work has actually stopped', async () => {
  const store = { jobs: [] as Job[], jobChanged() {} } as unknown as InstanceType<
    typeof EditorStore
  >;
  const queue = new JobQueue(store);
  let stopped = false;
  const job = queue.enqueue('export', 'cancel', async (signal) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => setTimeout(resolve, 50), { once: true })
    );
    stopped = true;
  });
  queue.cancel(job.id);
  assert.equal(job.status, 'running');
  assert.equal(stopped, false);
  await queue.shutdown();
  assert.equal(job.status, 'cancelled');
  assert.equal(stopped, true);
});

test('registration moves temporary uploads, retains originals on failed previews, and restores canonical metadata on undo/restart', async () => {
  const source = path.join(directory, 'original.mkv');
  await run(ffmpeg, [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=160x90:d=0.5',
    '-c:v',
    'ffv1',
    source,
  ]);
  const bytes = await fs.readFile(source);
  const upload = path.join(directory, 'upload');
  await fs.copyFile(source, upload);
  const media = await importFile(upload, 'recording.mkv', undefined, undefined, undefined, {
    move: true,
    registerOnly: true,
  });
  assert.equal(media.preparation, 'queued');
  assert.equal(media.previewRequired, true);
  assert.equal(media.proxy, undefined);
  await assert.rejects(fs.access(upload));
  assert.deepEqual(await fs.readFile(source), bytes);
  const store = new EditorStore();
  store.addMedia(media, store.project.id);
  store.operate({ type: 'rename', name: 'Edited' });
  const prepared = await prepareMedia(media);
  store.updateMedia(prepared);
  store.undo();
  assert.equal(store.project.media[0].proxy, prepared.proxy);
  assert.equal(new EditorStore().state().project.media[0].preparation, 'ready');
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(prepareMedia(media, cancelled.signal), /Cancelled/);
  assert.deepEqual(await fs.readFile(path.join(mediaDir, media.file)), bytes);
});

test('full-recording waveform includes audio beyond five minutes', async () => {
  const source = path.join(directory, 'long.wav');
  await run(ffmpeg, [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "aevalsrc='if(gt(t,301),0.5*sin(2*PI*40*t),0)':s=8000:d=305",
    source,
  ]);
  const media = await importFile(source, 'long.wav');
  assert.equal(media.preparation, 'ready', media.preparationError);
  assert(media.waveform!.slice(-2).some((peak) => peak > 0.3));
  assert(media.waveform!.slice(0, 90).every((peak) => peak < 0.01));
  const detailed = await fs.readFile(path.join(mediaDir, media.waveformDetail!.file));
  assert.equal(detailed.length, 30500);
  assert(detailed.subarray(0, 30000).every((peak) => peak === 0));
  assert(detailed.subarray(30200).some((peak) => peak > 75));
});

test('detailed audio peaks preserve speech-frequency tones, stereo polarity and real silence', async () => {
  const source = path.join(directory, 'speech-stereo.wav');
  await run(ffmpeg, [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "aevalsrc='if(between(t,1,2),0,0.5*sin(2*PI*1200*t))|-if(between(t,1,2),0,0.5*sin(2*PI*1200*t))':s=16000:d=3",
    '-c:a',
    'pcm_s16le',
    source,
  ]);
  const media = await importFile(source, 'speech-stereo.wav');
  assert.equal(media.preparation, 'ready', media.preparationError);
  assert.equal(media.waveform?.length, 100);
  assert.equal(media.waveformDetail?.samplesPerSecond, 100);
  const peaks = await fs.readFile(path.join(mediaDir, media.waveformDetail!.file));
  assert.equal(peaks.length, 300);
  assert(peaks.subarray(0, 90).every((peak) => peak >= 120));
  assert(peaks.subarray(110, 190).every((peak) => peak === 0));
  assert(peaks.subarray(210).every((peak) => peak >= 120));

  const silent = path.join(directory, 'silence.wav');
  await run(ffmpeg, [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=16000:cl=mono',
    '-t',
    '0.2',
    silent,
  ]);
  const quiet = await importFile(silent, 'silence.wav');
  assert.equal(quiet.preparation, 'ready', quiet.preparationError);
  assert(quiet.waveform!.every((peak) => peak === 0));
  const quietPeaks = await fs.readFile(path.join(mediaDir, quiet.waveformDetail!.file));
  assert.equal(quietPeaks.length, 20);
  assert(quietPeaks.every((peak) => peak === 0));

  const delayed = path.join(directory, 'delayed.mkv');
  await run(ffmpeg, [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=160x90:r=30:d=2',
    '-itsoffset',
    '0.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1200:sample_rate=16000:duration=0.5',
    '-c:v',
    'libx264',
    '-c:a',
    'pcm_s16le',
    delayed,
  ]);
  const offset = await importFile(delayed, 'delayed.mkv');
  assert.equal(offset.preparation, 'ready', offset.preparationError);
  const offsetPeaks = await fs.readFile(path.join(mediaDir, offset.waveformDetail!.file));
  assert(offsetPeaks.subarray(0, 45).every((peak) => peak === 0));
  assert(offsetPeaks.subarray(55, 95).every((peak) => peak > 20));
  assert(offsetPeaks.subarray(110).every((peak) => peak === 0));

  const before = await fs.readdir(mediaDir);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(prepareWaveform(media, controller.signal), /Cancelled/);
  assert.deepEqual(await fs.readdir(mediaDir), before);
});

test('legacy waveform backfill, queued cancellation and retry preserve thumbnails, proxies and edits', async () => {
  const source = path.join(directory, 'legacy.mkv');
  await run(ffmpeg, [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=160x90:d=0.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1200:duration=0.5',
    '-c:v',
    'libx264',
    '-c:a',
    'pcm_s16le',
    source,
  ]);
  const media = await importFile(source, 'legacy.mkv');
  assert.equal(media.preparation, 'ready', media.preparationError);
  const thumbnail = await fs.readFile(path.join(mediaDir, media.thumbnail!));
  const proxy = await fs.readFile(path.join(mediaDir, media.proxy!));
  await fs.rm(path.join(mediaDir, media.waveformDetail!.file));
  delete media.waveformDetail;
  delete media.waveformPreparation;
  const store = new EditorStore();
  store.addMedia(media, store.project.id);
  const queue = new JobQueue(store);
  const blocker = queue.enqueue('export', 'Hold heavy lane', async (signal) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true })
    );
  });
  queue.recover();
  const cancelled = store.jobs.find((job) => job.mediaId === media.id)!;
  assert.equal(cancelled.status, 'queued');
  queue.cancel(cancelled.id);
  assert.equal(store.catalog.find((item) => item.id === media.id)!.preparation, 'ready');
  assert.equal(
    store.catalog.find((item) => item.id === media.id)!.waveformPreparation,
    'cancelled'
  );
  const retry = queue.prepare(media.id);
  queue.cancel(blocker.id);
  for (let attempt = 0; attempt < 400 && ['queued', 'running'].includes(retry.status); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(retry.status, 'done', retry.error);
  const prepared = store.catalog.find((item) => item.id === media.id)!;
  assert.equal(prepared.thumbnail, media.thumbnail);
  assert.equal(prepared.proxy, media.proxy);
  assert.equal(prepared.waveformPreparation, 'ready');
  assert.deepEqual(await fs.readFile(path.join(mediaDir, prepared.thumbnail!)), thumbnail);
  assert.deepEqual(await fs.readFile(path.join(mediaDir, prepared.proxy!)), proxy);
  store.operate({ type: 'rename', name: 'Waveform migration' });
  store.undo();
  assert.deepEqual(
    store.project.media.find((item) => item.id === media.id)!.waveformDetail,
    prepared.waveformDetail
  );
  assert.deepEqual(
    new EditorStore().project.media.find((item) => item.id === media.id)!.waveformDetail,
    prepared.waveformDetail
  );
  // An export can interrupt waveform-only work and let it resume without dropping previews.
  await fs.rm(path.join(mediaDir, prepared.waveformDetail!.file));
  queue.recover();
  const resumed = store.jobs.filter((job) => job.mediaId === media.id).at(-1)!;
  const priority = queue.enqueue('export', 'Priority export', async () => {});
  for (let attempt = 0; attempt < 400 && ['queued', 'running'].includes(resumed.status); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(priority.status, 'done', priority.error);
  assert.equal(resumed.status, 'done', resumed.error);
  assert.equal(store.catalog.find((item) => item.id === media.id)!.preparation, 'ready');
  assert.deepEqual(await fs.readFile(path.join(mediaDir, media.thumbnail!)), thumbnail);
  assert.deepEqual(await fs.readFile(path.join(mediaDir, media.proxy!)), proxy);
  await queue.shutdown();
});

test(
  'all five presets mux and decode; project, portrait, square and 4K sizes validate; failures preserve destinations',
  { timeout: 120000 },
  async (t) => {
    const source = path.join(directory, 'source.mp4');
    await run(ffmpeg, [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=160x90:r=24:d=0.5',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=0.5',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      source,
    ]);
    const start = performance.now();
    const media = await importFile(source, 'source.mp4', undefined, undefined, undefined, {
      registerOnly: true,
    });
    const usable = performance.now() - start;
    const previewStart = performance.now();
    await prepareMedia(media);
    t.diagnostic(
      `Registration ${Math.round(usable)} ms; preparation ${Math.round(performance.now() - previewStart)} ms`
    );
    let p = emptyProject();
    p.media = [media];
    p = applyOperation(p, {
      type: 'addClip',
      mediaId: media.id,
      trackId: p.tracks[1].id,
      start: 0,
      duration: 0.5,
    });
    for (const preset of Object.keys(exportPresets) as ExportPreset[]) {
      const began = performance.now();
      const file = await exportProject(
        p,
        { ...options, preset, width: 160, height: 90, name: 'preset-' + preset },
        new AbortController().signal,
        () => {}
      );
      const info = await probe(path.join(exportDir, file));
      assert.equal(path.extname(file), '.' + exportPresets[preset].extension);
      assert(info.streams.some((s: any) => s.codec_type === 'audio'));
      assert.equal(
        info.streams.some((s: any) => s.codec_type === 'video'),
        preset !== 'wav'
      );
      t.diagnostic(`${preset} export and validation ${Math.round(performance.now() - began)} ms`);
    }
    for (const [name, width, height, resolution] of [
      ['portrait', 1080, 1920, '480'],
      ['square', 1080, 1080, '480'],
      ['project', 640, 480, 'project'],
      ['4k', 1920, 1080, '2160'],
    ] as const) {
      p.settings = { width, height, fps: '24' };
      for (const preset of ['mp4', 'hevc', 'webm', 'mov'] as const) {
        const file = await exportProject(
          p,
          { ...options, resolution, preset, name: name + '-' + preset },
          new AbortController().signal,
          () => {}
        );
        const video = (await probe(path.join(exportDir, file))).streams.find(
          (s: any) => s.codec_type === 'video'
        );
        const dimensions = exportDimensions(p.settings, { ...options, resolution, preset });
        assert.equal(video.width, dimensions.width);
        assert.equal(video.height, dimensions.height);
      }
    }
    const existing = path.join(exportDir, 'existing.mp4');
    await fs.writeFile(existing, 'keep');
    await assert.rejects(
      exportProject(p, { ...options, name: 'existing' }, new AbortController().signal, () => {}),
      /confirm/
    );
    const missing = structuredClone(p);
    missing.media[0].file = 'missing.mp4';
    await assert.rejects(
      exportProject(
        missing,
        { ...options, name: 'existing', overwriteConfirmed: true },
        new AbortController().signal,
        () => {}
      )
    );
    assert.equal(await fs.readFile(existing, 'utf8'), 'keep');
  }
);

test('preview failures retain library entries, retries succeed, and interrupted preparations recover', async () => {
  const source = path.join(directory, 'recovery.mkv');
  await run(ffmpeg, [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=160x90:d=0.5',
    '-c:v',
    'ffv1',
    source,
  ]);
  const media = await importFile(source, 'recovery.mkv', undefined, undefined, undefined, {
    registerOnly: true,
  });
  const originalBytes = await fs.readFile(source);
  const store = new EditorStore();
  store.addMedia(media, store.project.id);
  const queue = new JobQueue(store);
  const wait = async (job: Job) => {
    for (let i = 0; i < 300 && ['queued', 'running'].includes(job.status); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    return job;
  };
  // Simulate a disk read failure after successful registration, then restore the managed copy.
  await fs.writeFile(path.join(mediaDir, media.file), 'temporarily unreadable recording');
  const failed = await wait(queue.prepare(media.id));
  assert.equal(failed.status, 'failed');
  assert(store.project.media.some((m) => m.id === media.id));
  assert.equal(
    await fs.readFile(path.join(mediaDir, media.file), 'utf8'),
    'temporarily unreadable recording'
  );
  assert.deepEqual(await fs.readFile(source), originalBytes);
  await fs.writeFile(path.join(mediaDir, media.file), originalBytes);
  assert.equal((await wait(queue.prepare(media.id))).status, 'done');
  const prepared = store.catalog.find((m) => m.id === media.id)!;
  store.updateMedia({ ...prepared, preparation: 'running', proxy: undefined });
  await queue.shutdown();
  const restarted = new EditorStore();
  const recovery = new JobQueue(restarted);
  recovery.recover();
  const recovered = restarted.jobs.find((j) => j.kind === 'prepare' && j.mediaId === media.id)!;
  assert(recovered);
  assert.equal((await wait(recovered)).status, 'done');
  assert.equal(restarted.project.media.find((m) => m.id === media.id)?.preparation, 'ready');
  await recovery.shutdown();
});

test('native destination preflight rejects unwritable locations before rendering', async () => {
  const store = new EditorStore();
  store.operate({
    type: 'addClip',
    mediaId: store.project.media[0].id,
    trackId: store.project.tracks[1].id,
    start: 0,
    duration: 0.5,
  });
  const { startEditorServer } = await import('../server/app.js');
  const backend = await startEditorServer({
    port: 0,
    chooseExportFile: async () => path.join(directory, 'nonexistent-parent', 'output.mp4'),
  });
  try {
    const post = async (route: string, body: unknown) =>
      (
        await fetch(backend.url + route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).json();
    const location = await post('/api/export/location', {});
    const job = await post('/api/export', {
      ...options,
      name: 'unwritable',
      destinationId: location.destination.id,
    });
    let completed: Job | undefined;
    for (let i = 0; i < 100; i++) {
      const state = await (await fetch(backend.url + '/api/state')).json();
      completed = state.jobs.find((j: Job) => j.id === job.id);
      if (completed && ['done', 'failed'].includes(completed.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(completed?.status, 'failed');
    assert.equal(completed?.progress, 0);
    await assert.rejects(fs.access(path.join(exportDir, 'unwritable.mp4')));
  } finally {
    await backend.close();
  }
});
