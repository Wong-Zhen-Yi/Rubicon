import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { audioEditSchema, audioRegion } from '../shared/audioedit.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencut-audioedit-'));
process.env.VIDEO_EDITOR_DATA_DIR = root;
const { EditorStore, mediaDir, tempDir } = await import('../server/store.js');
const { ffmpeg, run, JobQueue, importFile } = await import('../server/process.js');
const { editAudio, previewAudio } = await import('../server/audioedit.js');
after(() => fs.rm(root, { recursive: true, force: true }));

test('audio edit ranges and automation parameters are bounded', () => {
  const edit = audioEditSchema.parse({ mediaId: 'source', start: 2, end: 4, speed: 2 });
  assert.deepEqual(audioRegion(edit, 5), { sourceDuration: 2, duration: 1 });
  for (const bad of [
    { speed: 0 },
    { end: -1 },
    { pan: 2 },
    { gainDb: 25 },
    { format: 'mp4' },
    { file: 'elsewhere' },
    { filter: 'arbitrary' },
  ]) {
    assert.equal(audioEditSchema.safeParse({ ...edit, ...bad }).success, false);
  }
  for (const change of [{ start: 4 }, { end: 6 }, { fadeIn: 1, fadeOut: 1 }])
    assert.throws(() => audioRegion({ ...edit, ...change }, 5));
});

test('audio preview and saved copy share the same samples, fades and channel balance', async () => {
  const store = new EditorStore();
  store.ffmpegAvailable = true;
  const queue = new JobQueue(store);
  try {
    const file = path.join(root, 'tone.wav');
    await run(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=3',
      '-ac',
      '2',
      '-ar',
      '48000',
      file,
    ]);
    const original = await importFile(file, 'tone.wav', undefined, undefined, undefined, {
      registerOnly: true,
    });
    store.addMedia(original, store.project.id);
    const options = {
      mediaId: original.id,
      start: 0.5,
      end: 2.5,
      fadeIn: 0.3,
      fadeOut: 0.3,
      gainDb: -6,
      pan: -1,
    };
    assert.throws(
      () => editAudio(store, queue, { ...options, mediaId: 'unknown' }),
      /active project/
    );
    const preview = await previewAudio(store, options, new AbortController().signal);
    const job = editAudio(store, queue, options);
    for (let i = 0; i < 400 && ['queued', 'running'].includes(job.status); i++) await sleep(25);
    assert.equal(job.status, 'done', job.error);
    const audio = store.project.media.find((m) => m.id === job.result)!;
    assert.equal(audio.kind, 'audio');
    assert.equal(audio.duration, 2);
    assert.equal(store.project.media.length, 2);
    assert.deepEqual(
      await fs.readFile(path.join(mediaDir, original.file)),
      await fs.readFile(file)
    );
    const pcm = (b: Buffer) => b.subarray(b.indexOf('data') + 8);
    const samples = pcm(await fs.readFile(job.savedTo!));
    assert.deepEqual(pcm(preview), samples);
    let peak = 0;
    for (let i = 0; i < samples.length; i += 4) {
      assert.equal(samples.readInt16LE(i + 2), 0);
      const left = Math.abs(samples.readInt16LE(i));
      if (i < 1920 || i >= samples.length - 1920) assert.ok(left < 60);
      peak = Math.max(peak, left);
    }
    assert.ok(peak > 1400 && peak < 1500);
    const cancelled = editAudio(store, queue, options);
    queue.cancel(cancelled.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(store.project.media.length, 2);
  } finally {
    await queue.shutdown();
  }
  assert.deepEqual(await fs.readdir(tempDir), []);
});
