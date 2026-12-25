import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { applyOperation, emptyProject, uid } from '../shared/model.js';
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-compositor-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
const { mediaDir } = await import('../server/store.js');
const { renderVisualProject } = await import('../server/compositor.js');
after(() => fs.rm(directory, { recursive: true, force: true }));
const exec = promisify(execFile);
test(
  'streaming export renders an actual image transition and animated caption frames',
  { timeout: 30000 },
  async () => {
    let p = emptyProject();
    p.settings = { width: 256, height: 256, fps: '30' };
    for (const [name, color] of [
      ['red', '#ff0000'],
      ['blue', '#0000ff'],
    ]) {
      await sharp({ create: { width: 64, height: 64, channels: 4, background: color } })
        .png()
        .toFile(path.join(mediaDir, `${name}.png`));
      const m = {
        id: uid(),
        name,
        kind: 'image' as const,
        file: `${name}.png`,
        width: 64,
        height: 64,
        duration: 5,
        size: 100,
        hasAudio: false,
      };
      p.media.push(m);
      p = applyOperation(p, {
        type: 'addClip',
        mediaId: m.id,
        trackId: p.tracks[1].id,
        start: p.clips.length,
        duration: 1,
      });
    }
    p = applyOperation(p, {
      type: 'addTransition',
      fromId: p.clips[0].id,
      toId: p.clips[1].id,
      effect: 'crossfade',
      duration: 0.5,
    });
    p = applyOperation(p, { type: 'addText', start: 0, duration: 0.5, text: 'Hi' });
    p = applyOperation(p, {
      type: 'updateClip',
      clipId: p.selectedId!,
      patch: {
        fontSize: 48,
        textAnimation: {
          entrance: 'fade',
          exit: 'none',
          continuous: 'none',
          duration: 0.2,
          spread: 'all',
          order: 'forward',
          delay: 0,
        },
      },
    });
    const target = path.join(directory, 'output.mkv');
    await renderVisualProject(
      p,
      { width: 64, height: 64 },
      8,
      target,
      new AbortController().signal,
      () => {}
    );
    const { stdout } = await exec(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      ['-v', 'error', '-i', target, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
      { windowsHide: true, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }
    );
    const bytes = 64 * 64 * 4,
      pixel = (frame: number, x: number, y: number) => [
        ...stdout.subarray(frame * bytes + (y * 64 + x) * 4, frame * bytes + (y * 64 + x) * 4 + 4),
      ];
    assert.equal(stdout.length / bytes, 16);
    assert.deepEqual(pixel(0, 0, 0), [255, 0, 0, 255]);
    assert.deepEqual(pixel(8, 0, 0), [128, 0, 128, 255]);
    assert.deepEqual(pixel(12, 0, 0), [0, 0, 255, 255]);
    const first = stdout.subarray(0, bytes),
      titleFrame = stdout.subarray(bytes * 2, bytes * 3);
    assert.notDeepEqual(
      first,
      titleFrame,
      'The animated caption becomes visible in its own time interval'
    );
  }
);
test('cancelling the compositor removes partial output and stops its child processes', async () => {
  const p = applyOperation(emptyProject(), { type: 'addText', text: 'Cancelled', start: 0 });
  const controller = new AbortController();
  controller.abort();
  const target = path.join(directory, 'cancelled.mkv');
  await assert.rejects(
    renderVisualProject(p, { width: 64, height: 64 }, 8, target, controller.signal, () => {}),
    /Cancelled/
  );
  await assert.rejects(fs.stat(target), /ENOENT/);
});
test(
  'video-mask exports sample mask footage and use its red channel',
  { timeout: 30000 },
  async () => {
    let p = emptyProject();
    p.settings = { width: 256, height: 256, fps: '30' };
    for (const [name, color] of [
      ['mask-red', '#ff0000'],
      ['mask-blue', '#0000ff'],
    ]) {
      await sharp({ create: { width: 64, height: 64, channels: 4, background: color } })
        .png()
        .toFile(path.join(mediaDir, `${name}.png`));
      const m = {
        id: uid(),
        name,
        kind: 'image' as const,
        file: `${name}.png`,
        width: 64,
        height: 64,
        duration: 5,
        size: 100,
        hasAudio: false,
      };
      p.media.push(m);
      p = applyOperation(p, {
        type: 'addClip',
        mediaId: m.id,
        trackId: p.tracks[1].id,
        start: p.clips.length,
        duration: 1,
      });
    }
    await exec(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=white:s=64x64:r=8:d=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        path.join(mediaDir, 'mask.mp4'),
      ],
      { windowsHide: true }
    );
    const mask = {
      id: uid(),
      name: 'White mask',
      kind: 'video' as const,
      file: 'mask.mp4',
      width: 64,
      height: 64,
      duration: 1,
      size: 100,
      hasAudio: false,
    };
    p.media.push(mask);
    p = applyOperation(p, {
      type: 'addTransition',
      fromId: p.clips[0].id,
      toId: p.clips[1].id,
      effect: 'mask',
      duration: 0.5,
      maskMediaId: mask.id,
    });
    const target = path.join(directory, 'masked.mkv');
    await renderVisualProject(
      p,
      { width: 64, height: 64 },
      8,
      target,
      new AbortController().signal,
      () => {}
    );
    const { stdout } = await exec(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      ['-v', 'error', '-i', target, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
      { windowsHide: true, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }
    );
    assert.deepEqual([...stdout.subarray(8 * 64 * 64 * 4, 8 * 64 * 64 * 4 + 4)], [0, 0, 255, 255]);
  }
);
