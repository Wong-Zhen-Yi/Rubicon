import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { emptyProject, applyOperation, type Job } from '../shared/model.js';
import { audioSignature, clipAudioSignature, suggestedAudioVolume } from '../shared/audio.js';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-audio-levels-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
process.env.VIDEO_EDITOR_NO_DEMO = '1';
const { run, ffmpeg, JobQueue } = await import('../server/process.js');
const { analyzeProjectAudio, parseAudioMeasurement } = await import('../server/audio-analysis.js');
const { EditorStore, mediaDir } = await import('../server/store.js');
after(async () => {
  if (
    path.dirname(directory) === os.tmpdir() &&
    path.basename(directory).startsWith('opencutstudio-audio-levels-')
  )
    await fs.rm(directory, { recursive: true, force: true });
});
await run(ffmpeg, [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'aevalsrc=if(lt(t\\,2)\\,0.05\\,0.2)*sin(2*PI*440*t):s=48000:d=4',
  '-c:a',
  'pcm_f32le',
  path.join(mediaDir, 'tone.wav'),
]);
await run(ffmpeg, [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'anullsrc=r=48000:cl=stereo:d=2',
  path.join(mediaDir, 'silence.wav'),
]);

function project() {
  let p = emptyProject();
  p.media.push({
    id: 'tone',
    name: 'Tone',
    file: 'tone.wav',
    kind: 'audio',
    duration: 4,
    width: 0,
    height: 0,
    size: 1,
    hasAudio: true,
  });
  p = applyOperation(p, {
    type: 'addClip',
    mediaId: 'tone',
    trackId: p.tracks.find((track) => track.kind === 'audio')!.id,
    start: 0,
    duration: 2,
  });
  return p;
}
const analyze = (p: ReturnType<typeof project>) =>
  analyzeProjectAudio(p, new AbortController().signal, () => {});

test('measurements use source trims and gain, include summed overlaps, and ignore muted tracks', async () => {
  const p = project();
  const quiet = await analyze(p);
  assert(quiet.mix.integrated !== null && quiet.mix.truePeak !== null);
  p.clips[0].in = 2;
  const loud = await analyze(p);
  assert(Math.abs(loud.mix.integrated! - quiet.mix.integrated! - 12.04) < 0.2);
  p.clips[0].volume = 0.5;
  const reduced = await analyze(p);
  assert(Math.abs(loud.mix.integrated! - reduced.mix.integrated! - 6.02) < 0.2);
  p.tracks.push({
    id: 'overlap-track',
    name: 'Overlap',
    kind: 'audio',
    muted: false,
    locked: false,
  });
  const extra = { ...p.clips[0], id: 'overlap', trackId: 'overlap-track' };
  p.clips.push(extra);
  const overlap = await analyze(p);
  assert.equal(overlap.clips.length, 2);
  assert(Math.abs(overlap.mix.integrated! - reduced.mix.integrated! - 6.02) < 0.2);
  p.tracks.find((track) => track.id === 'overlap-track')!.muted = true;
  const muted = await analyze(p);
  assert.equal(muted.clips.length, 1);
  assert(Math.abs(muted.mix.integrated! - reduced.mix.integrated!) < 0.1);
});

test('speed, fades, timeline offsets and silent clips are measured without inventing loudness', async () => {
  const p = project();
  p.clips[0].in = 2;
  const baseline = await analyze(p);
  p.clips[0].speed = 0.5;
  p.clips[0].duration = 4;
  const slowed = await analyze(p);
  assert(Math.abs(slowed.clips[0].integrated! - baseline.clips[0].integrated!) < 0.2);
  p.clips[0].fadeIn = 2;
  p.clips[0].fadeOut = 2;
  const faded = await analyze(p);
  assert(faded.clips[0].integrated! < slowed.clips[0].integrated! - 2);
  p.clips[0].start = 3;
  const delayed = await analyze(p);
  assert(Math.abs(delayed.clips[0].integrated! - faded.clips[0].integrated!) < 0.1);
  p.media[0].file = 'silence.wav';
  p.clips[0].in = 0;
  p.clips[0].duration = 2;
  p.clips[0].speed = 1;
  const silent = await analyze(p);
  assert.equal(silent.mix.integrated, null);
  assert.equal(silent.mix.truePeak, null);
  assert.equal(silent.mix.range, null);
  assert.equal(suggestedAudioVolume(1, silent.mix, -16), null);
  assert.throws(() => parseAudioMeasurement('no summary'), /did not return/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    analyzeProjectAudio(p, controller.signal, () => {}),
    /Cancelled/
  );
});

test('matching caps gain and peaks, rejects stale results and locked clips, and supports undo', async () => {
  assert.deepEqual(suggestedAudioVolume(1, { integrated: -20, truePeak: -2, range: 1 }, -16), {
    volume: 10 ** (1 / 20),
    gainDb: 1,
    limited: true,
  });
  assert.equal(
    suggestedAudioVolume(1, { integrated: -40, truePeak: -30, range: 1 }, -16)!.volume,
    2
  );
  const store = new EditorStore();
  store.project = project();
  const queue = new JobQueue(store);
  try {
    const job = queue.analyzeAudio();
    assert.equal(queue.analyzeAudio().id, job.id);
    for (let i = 0; i < 300 && ['queued', 'running'].includes(job.status); i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(job.status, 'done', job.error);
    const clip = store.project.clips[0];
    const original = clip.volume;
    store.project.tracks.find((track) => track.id === clip.trackId)!.locked = true;
    assert.throws(() => queue.matchAudio(job.id, clip.id, -30), /unlock/i);
    store.project.tracks.find((track) => track.id === clip.trackId)!.locked = false;
    queue.matchAudio(job.id, clip.id, -30);
    assert.notEqual(store.project.clips[0].volume, original);
    assert.throws(() => queue.matchAudio(job.id, clip.id, -30), /changed/);
    store.undo();
    assert.equal(store.project.clips[0].volume, original);
    assert.equal(audioSignature(store.project), job.audioAnalysis!.signature);
    const signature = clipAudioSignature(store.project, store.project.clips[0]);
    store.operate({ type: 'select', clipId: null });
    assert.equal(clipAudioSignature(store.project, store.project.clips[0]), signature);
    assert.throws(() => queue.matchAudio(job.id, clip.id, NaN), /target/);
    const cancelled = queue.analyzeAudio();
    queue.cancel(cancelled.id);
    await queue.shutdown();
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    await queue.shutdown();
  }
});

test('empty and fully muted timelines report no measurable clips', async () => {
  await assert.rejects(analyze(emptyProject()), /unmuted/);
  const p = project();
  p.clips[0].muted = true;
  await assert.rejects(analyze(p), /unmuted/);
});
