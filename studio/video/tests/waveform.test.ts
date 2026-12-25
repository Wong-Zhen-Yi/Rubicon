import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WaveformAccumulator, pcmRate } from '../server/waveform.js';
import { waveformColumns, waveformPath } from '../shared/waveform.js';
import { applyOperation, emptyProject, mediaSchema } from '../shared/model.js';
import { WaveformCache } from '../src/waveform-cache.js';

test('streamed PCM preserves opposing stereo peaks across partial frames and silent bins', () => {
  const accumulator = new WaveformAccumulator(0.03, 2);
  const pcm = Buffer.alloc(pcmRate * 0.03 * 4);
  for (let frame = 0; frame < pcmRate * 0.01; frame++) {
    pcm.writeInt16LE(16384, frame * 4);
    pcm.writeInt16LE(-16384, frame * 4 + 2);
  }
  for (let offset = 0; offset < pcm.length; offset += 7)
    accumulator.push(pcm.subarray(offset, offset + 7));
  assert.deepEqual([...accumulator.peaks], [128, 0, 0]);
  assert.equal(Math.max(...accumulator.overview), 0.5);
});

test('screen columns aggregate peaks and align trimmed, retimed, moved and split clips', () => {
  const peaks = Uint8Array.from([255, 128, 0, 0, 0, 0, 64, 255]);
  assert.deepEqual(waveformColumns(peaks, 100, { in: 0.02 }, 100, 0, 4), [0, 0, 0, 0]);
  assert.deepEqual(waveformColumns(peaks, 100, { in: 0, speed: 4 }, 100, 0, 2), [1, 1]);
  assert.deepEqual(waveformColumns(peaks, 100, { in: 0, speed: 0.25 }, 25, 2, 4), [0, 0, 0, 0]);
  assert.deepEqual(waveformColumns(peaks, 100, { in: 0 }, 50, 0, 4), [1, 0, 0, 1]);
  assert.deepEqual(waveformColumns(peaks, 100, { in: 0.08 }, 100, 0, 2), [0, 0]);
  assert.equal(waveformPath([0, 0], 22), '');
  assert.equal(waveformPath([1, 0.1], 22), 'M0.5 1.00V21.00M1.5 10.00V12.00');

  let project = emptyProject();
  project.media.push({
    id: 'video',
    name: 'video.mp4',
    file: 'video.mp4',
    kind: 'video',
    duration: 1,
    width: 160,
    height: 90,
    size: 1,
    hasAudio: true,
  });
  project = applyOperation(project, {
    type: 'addClip',
    mediaId: 'video',
    trackId: project.tracks[1].id,
    start: 0,
  });
  project = applyOperation(project, {
    type: 'setClipSpeed',
    clipId: project.selectedId!,
    speed: 2,
  });
  project = applyOperation(project, {
    type: 'splitClip',
    clipId: project.selectedId!,
    time: 1 / 30,
  });
  const right = project.clips[1];
  const expected = waveformColumns(peaks, 100, { in: 1 / 15, speed: 2 }, 100, 0, 1);
  assert.deepEqual(waveformColumns(peaks, 100, right, 100, 0, 1), expected);
  const moved = { ...right, start: 5 };
  assert.deepEqual(waveformColumns(peaks, 100, moved, 100, 0, 1), expected);
  const detached = applyOperation(project, { type: 'detachAudio', clipId: right.id }).clips.at(-1)!;
  assert.deepEqual(waveformColumns(peaks, 100, detached, 100, 0, 1), expected);
});

test('waveform metadata remains optional and validates binary size and version', () => {
  const media = {
    id: 'source',
    name: 'source.wav',
    file: 'source.wav',
    kind: 'audio',
    duration: 1,
    width: 0,
    height: 0,
    size: 1,
    hasAudio: true,
  };
  assert(mediaSchema.safeParse(media).success);
  assert(
    mediaSchema.safeParse({
      ...media,
      waveformDetail: { file: 'peaks.bin', version: 1, samples: 100, samplesPerSecond: 100 },
    }).success
  );
  for (const detail of [
    { file: '../peaks.bin', version: 1, samples: 100, samplesPerSecond: 100 },
    { file: 'peaks.bin', version: 2, samples: 100, samplesPerSecond: 100 },
    { file: 'peaks.bin', version: 1, samples: 8640001, samplesPerSecond: 100 },
  ])
    assert.equal(mediaSchema.safeParse({ ...media, waveformDetail: detail }).success, false);
});

test('project cache shares requests, evicts least recently used buffers, and rejects incomplete data', async () => {
  const calls: string[] = [];
  const fetcher = (async (input) => {
    calls.push(String(input));
    return new Response(new Uint8Array(String(input).includes('bad') ? 1 : 4));
  }) as typeof fetch;
  const cache = new WaveformCache(8, fetcher);
  const detail = (file: string) => ({
    file,
    version: 1 as const,
    samples: 4,
    samplesPerSecond: 100 as const,
  });
  const [first, second] = await Promise.all([
    cache.load(detail('a.bin')),
    cache.load(detail('a.bin')),
  ]);
  assert.strictEqual(first, second);
  assert.equal(calls.length, 1);
  await cache.load(detail('b.bin'));
  await cache.load(detail('a.bin'));
  await cache.load(detail('c.bin'));
  await cache.load(detail('b.bin'));
  assert.deepEqual(calls, ['/media/a.bin', '/media/b.bin', '/media/c.bin', '/media/b.bin']);
  await assert.rejects(cache.load(detail('bad.bin')), /Incomplete waveform/);
  cache.dispose();
  const otherProject = new WaveformCache(8, fetcher);
  await otherProject.load(detail('a.bin'));
  assert.equal(calls.at(-1), '/media/a.bin');
  otherProject.dispose();
});

test('effect cleanup aborts requests and StrictMode reconnection cannot publish stale data', async () => {
  const signals: AbortSignal[] = [];
  const resolveRequests: ((value: Response) => void)[] = [];
  const cache = new WaveformCache(8, ((_input, init) => {
    signals.push(init!.signal as AbortSignal);
    return new Promise<Response>((resolve) => resolveRequests.push(resolve));
  }) as typeof fetch);
  const detail = {
    file: 'peaks.bin',
    version: 1 as const,
    samples: 4,
    samplesPerSecond: 100 as const,
  };
  const old = cache.load(detail);
  cache.dispose();
  const fresh = cache.load(detail);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  resolveRequests[0](new Response(new Uint8Array(4)));
  await assert.rejects(old, /closed/);
  assert.strictEqual(cache.load(detail), fresh);
  resolveRequests[1](new Response(Uint8Array.from([1, 2, 3, 4])));
  assert.deepEqual([...(await fresh)], [1, 2, 3, 4]);
  cache.dispose();
});
