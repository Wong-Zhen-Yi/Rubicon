import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { acceleration, initializeAcceleration } from '../server/acceleration.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  applyOperation,
  emptyProject,
  clipSpeed,
  clipSourceDuration,
  clipSourceTime,
  clipAvailableDuration,
  projectSchema,
  validateProject,
} from '../shared/model.js';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-speed-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
const { exportProject, run, ffmpeg, probe } = await import('../server/process.js');
const { mediaDir, exportDir } = await import('../server/store.js');
const exec = promisify(execFile);
after(() => fs.rm(directory, { recursive: true, force: true }));

before(async () => {
  await run(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=320x240:r=30:d=1',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=320x240:r=30:d=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=3',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map',
    '[v]',
    '-map',
    '2:a',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    '-colorspace',
    'bt709',
    '-color_range',
    'tv',
    path.join(mediaDir, 'source.mp4'),
  ]);
});

function fixture() {
  const p = emptyProject();
  p.media.push({
    id: 'source',
    name: 'source.mp4',
    file: 'source.mp4',
    kind: 'video',
    duration: 3,
    width: 320,
    height: 240,
    size: 100,
    hasAudio: true,
  });
  return applyOperation(p, {
    type: 'addClip',
    mediaId: 'source',
    trackId: p.tracks[1].id,
    start: 1,
    duration: 2,
  });
}

test('speed preserves source span and timeline start, including legacy projects and repeated edits', () => {
  const p = fixture(),
    c = p.clips[0],
    original = structuredClone(p);
  assert.equal(clipSpeed(projectSchema.parse(p).clips[0]), 1);
  const next = applyOperation(p, { type: 'setClipSpeed', clipId: c.id, speed: 0.25 });
  assert.equal(next.clips[0].duration, 8);
  assert.equal(next.clips[0].start, 1);
  assert.equal(clipSourceDuration(next.clips[0]), 2);
  assert.equal(clipSourceTime(next.clips[0], 5), 1);
  assert.equal(clipAvailableDuration(next.clips[0], p.media[0]), 12);
  const faster = applyOperation(next, { type: 'setClipSpeed', clipId: c.id, speed: 4 });
  assert.equal(faster.clips[0].duration, 0.5);
  assert.equal(clipSourceDuration(faster.clips[0]), 2);
  assert.deepEqual(p, original);
  assert.deepEqual(projectSchema.parse(JSON.parse(JSON.stringify(faster))), faster);
});

test('retimed splits, detach and source bounds use source seconds', () => {
  let p = fixture();
  p = applyOperation(p, { type: 'updateClip', clipId: p.selectedId!, patch: { in: 0.5 } });
  p = applyOperation(p, { type: 'setClipSpeed', clipId: p.selectedId!, speed: 2 });
  p = applyOperation(p, { type: 'splitClip', clipId: p.selectedId!, time: 1.25 });
  assert.equal(p.clips[0].duration, 0.25);
  assert.equal(p.clips[1].in, 1);
  assert.equal(p.clips[1].duration, 0.75);
  const detached = applyOperation(p, { type: 'detachAudio', clipId: p.selectedId! }).clips[2];
  assert.equal(clipSpeed(detached), 2);
  assert.equal(detached.in, 1);
  assert.equal(detached.duration, 0.75);
  assert.throws(
    () =>
      applyOperation(p, { type: 'updateClip', clipId: p.selectedId!, patch: { duration: 1.1 } }),
    /beyond/
  );
  p.clips[1].duration = 1;
  assert.doesNotThrow(() => validateProject(p));
});

test('speed edits reject invalid rates, non-temporal clips, locked tracks and ambiguous patches atomically', () => {
  const p = fixture(),
    c = p.clips[0],
    original = structuredClone(p);
  for (const speed of [0, 0.24, 4.01, Infinity, NaN])
    assert.throws(() => applyOperation(p, { type: 'setClipSpeed', clipId: c.id, speed }));
  assert.throws(() =>
    applyOperation(p, { type: 'updateClip', clipId: c.id, patch: { speed: 2 } } as any)
  );
  const locked = applyOperation(p, {
    type: 'updateTrack',
    trackId: c.trackId,
    patch: { locked: true },
  });
  assert.throws(
    () => applyOperation(locked, { type: 'setClipSpeed', clipId: c.id, speed: 2 }),
    /Unlock/
  );
  const title = applyOperation(p, { type: 'addText', text: 'Title', start: 0 });
  assert.throws(
    () => applyOperation(title, { type: 'setClipSpeed', clipId: title.selectedId!, speed: 2 }),
    /only/
  );
  assert.deepEqual(p, original);
});

const gpu = process.env.VIDEO_EDITOR_TEST_SPEED_GPU === '1';
test(`real ${gpu ? 'NVIDIA' : 'CPU'} exports retime video and retain tone pitch at 0.25x, 0.5x, 1.5x and 4x`, async () => {
  if (gpu) {
    await initializeAcceleration(run, ffmpeg, directory);
    assert.ok(
      acceleration.decoding && acceleration.filtering && acceleration.encoding,
      'GPU verification requires NVIDIA decode, filter and encode support'
    );
  }
  for (const speed of [0.25, 0.5, 1.5, 4]) {
    let p = fixture();
    p = applyOperation(p, {
      type: 'updateClip',
      clipId: p.selectedId!,
      patch: { start: 0, in: 0.5 },
    });
    p = applyOperation(p, { type: 'setClipSpeed', clipId: p.selectedId!, speed });
    const duration = 2 / speed;
    const file = path.join(
      exportDir,
      await exportProject(
        p,
        { resolution: '480', fps: '30', quality: 'small', name: `speed-${speed}` },
        new AbortController().signal,
        () => {},
        gpu
          ? (status) => {
              assert.equal(status.decoding, 'nvidia');
              assert.equal(status.filtering, 'nvidia');
              assert.equal(status.encoding, 'nvidia');
              assert.deepEqual(status.fallback, []);
            }
          : undefined
      )
    );
    assert.ok(Math.abs(Number((await probe(file)).format.duration) - duration) < 0.08);
    for (const [sourceOffset, expected] of [
      [0.25, 'red'],
      [0.75, 'blue'],
    ] as const) {
      const { stdout } = await exec(
        ffmpeg,
        [
          '-v',
          'error',
          '-ss',
          String(sourceOffset / speed),
          '-i',
          file,
          '-frames:v',
          '1',
          '-vf',
          'scale=1:1',
          '-pix_fmt',
          'rgb24',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        { encoding: 'buffer', windowsHide: true }
      );
      assert.equal(stdout.length, 3);
      assert.ok(
        expected === 'red' ? stdout[0] > stdout[2] + 100 : stdout[2] > stdout[0] + 100,
        `${speed}x frame at source offset ${sourceOffset} should be ${expected}`
      );
    }
    const { stdout } = await exec(
      ffmpeg,
      ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'],
      { encoding: 'buffer', windowsHide: true, maxBuffer: 4000000 }
    );
    // Measure frequency away from codec/filter transients; changing pitch would yield 440*speed.
    const start = Math.floor(duration * 0.2 * 48000),
      end = Math.floor(duration * 0.7 * 48000);
    let crossings = 0,
      energy = 0;
    for (let i = start + 1; i < end; i++) {
      const value = stdout.readFloatLE(i * 4);
      energy += value * value;
      if (stdout.readFloatLE((i - 1) * 4) <= 0 && value > 0) crossings++;
    }
    assert.ok(energy / (end - start) > 0.001, `${speed}x audio should be audible`);
    assert.ok(
      Math.abs((crossings * 48000) / (end - start) - 440) < 12,
      `${speed}x audio should retain 440 Hz pitch`
    );
  }
});

test('public MCP speed operations persist and undo through the shared editor engine', async () => {
  process.env.VIDEO_EDITOR_NO_DEMO = '1';
  const { startEditorServer } = await import('../server/app.js');
  const backend = await startEditorServer({
    port: 0,
    projectsFile: path.join(directory, 'projects.json'),
  });
  const connection = await (await fetch(backend.url + '/api/connection')).json();
  const client = new Client({ name: 'speed-test', version: '1' });
  const decode = (result: any) => {
    assert.ok(
      !result.isError,
      result.content?.[0]?.text ?? 'MCP returned an error without details'
    );
    assert.equal(result.content?.[0]?.type, 'text');
    return JSON.parse(result.content[0].text);
  };
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(backend.url + '/mcp'), {
        requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
      })
    );
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });
    const imported = decode(
      await call('import_media', { path: path.join(mediaDir, 'source.mp4') })
    );
    let job;
    for (let i = 0; i < 200; i++) {
      job = decode(await call('get_job', { jobId: imported.id }));
      if (['done', 'failed', 'cancelled'].includes(job.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(job?.status, 'done', job?.error);
    const context = decode(await call('get_editor_context', {}));
    const added = decode(
      await call('edit_project', {
        operation: {
          type: 'addClip',
          mediaId: job.result,
          trackId: context.project.tracks.find((track: any) => track.kind === 'video').id,
          start: 2,
        },
      })
    );
    const clipId = added.project.selectedId;
    const original = added.project.clips[0];
    const sped = await call('edit_project', {
      operation: { type: 'setClipSpeed', clipId, speed: 2 },
    });
    assert.ok(!sped.isError);
    assert.equal(decode(sped).project.clips[0].duration, original.duration / 2);
    assert.equal(decode(sped).project.clips[0].start, 2);
    assert.equal(
      JSON.parse(await fs.readFile(path.join(directory, 'autosave.json'), 'utf8')).project.clips[0]
        .speed,
      2
    );
    assert.deepEqual(decode(await call('undo', {})).project.clips[0], original);
    assert.equal(decode(await call('redo', {})).project.clips[0].speed, 2);
  } finally {
    await client.close();
    await backend.close();
  }
});
