import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { emptyProject, applyOperation, type EditorState } from '../../shared/model.js';

test('live dBFS meter measures stereo playback gain, overlaps, silence and latched clipping', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-decibel-meter-'));
  let desktop: ElectronApplication | undefined;
  try {
    const mediaDirectory = path.join(directory, 'data', 'media');
    await fs.mkdir(mediaDirectory, { recursive: true });
    let project = emptyProject();
    const trackId = project.tracks.find((track) => track.kind === 'audio')!.id;
    for (const [id, frequency, muted] of [
      ['primary', 880, false],
      ['overlap', 660, true],
    ] as const) {
      const file = `${id}.wav`;
      await promisify(execFile)(
        process.env.FFMPEG_PATH ?? 'ffmpeg',
        [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          `aevalsrc=0.2*sin(2*PI*${frequency}*t)|0.4*sin(2*PI*${frequency}*t):s=48000:d=30`,
          '-c:a',
          'pcm_f32le',
          path.join(mediaDirectory, file),
        ],
        { windowsHide: true }
      );
      project.media.push({
        id,
        name: file,
        file,
        kind: 'audio',
        duration: 30,
        width: 0,
        height: 0,
        size: 1,
        hasAudio: true,
        preparation: 'ready',
        waveformPreparation: 'cancelled',
      });
      project = applyOperation(project, { type: 'addClip', mediaId: id, trackId, start: 0 });
      project = applyOperation(project, {
        type: 'updateClip',
        clipId: project.selectedId!,
        patch: { muted },
      });
    }
    const primary = project.clips[0].id;
    const overlap = project.clips[1].id;
    project.selectedId = primary;
    await fs.writeFile(
      path.join(directory, 'data', 'autosave.json'),
      JSON.stringify({ project, undo: [], redo: [], cleanExit: true })
    );
    await fs.writeFile(path.join(directory, 'data', 'catalog.json'), JSON.stringify(project.media));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key, value]) => value !== undefined && key !== 'ELECTRON_RUN_AS_NODE'
      )
    ) as Record<string, string>;
    Object.assign(env, {
      PORT: '0',
      VIDEO_EDITOR_DATA_DIR: path.join(directory, 'data'),
      VIDEO_EDITOR_USER_DATA_DIR: path.join(directory, 'profile'),
      VIDEO_EDITOR_NO_DEMO: '1',
      VIDEO_EDITOR_ACCELERATION: 'cpu',
    });
    desktop = await _electron.launch({
      args: process.env.ELECTRON_TEST_EXECUTABLE ? [] : [path.resolve('.')],
      executablePath: process.env.ELECTRON_TEST_EXECUTABLE,
      cwd: directory,
      env,
    });
    const page = await desktop.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.getByRole('button', { name: 'Return to editor', exact: true }).click();
    const meter = page.getByRole('region', { name: 'Live decibel meter' });
    const left = page.getByRole('meter', { name: 'Left audio level' });
    const right = page.getByRole('meter', { name: 'Right audio level' });
    const peak = async (side: typeof left) => Number(await side.getAttribute('data-peak-db'));
    const operate = (operation: unknown): Promise<EditorState> =>
      page.evaluate(async (operation) => {
        const response = await fetch('/api/operation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(operation),
        });
        if (!response.ok) throw Error(await response.text());
        return response.json();
      }, operation);
    await expect(meter).toContainText('dBFS');
    await expect(left).toHaveAttribute('data-peak-db', '-Infinity');
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await expect.poll(() => peak(left)).toBeGreaterThan(-14.2);
    await expect.poll(() => peak(right)).toBeGreaterThan(-8.2);
    expect(await peak(left)).toBeLessThan(-13.8);
    expect(await peak(right)).toBeLessThan(-7.8);
    const rms = Number(await right.getAttribute('data-rms-db'));
    expect(Math.abs(rms - (await peak(right)) + 3.01)).toBeLessThan(0.2);
    await page.getByRole('slider', { name: 'Volume', exact: true }).focus();
    await page.keyboard.down('End');
    await expect.poll(() => peak(right)).toBeGreaterThan(-2.2);
    expect(await peak(right)).toBeLessThan(-1.8);
    await page.keyboard.up('End');
    await operate({ type: 'updateClip', clipId: overlap, patch: { muted: false, volume: 2 } });
    await expect(meter.getByRole('status')).toHaveText('CLIP');
    await expect.poll(() => peak(right)).toBeGreaterThan(0);
    await page.screenshot({ path: 'test-results/decibel-meter.png' });
    await operate({ type: 'updateClip', clipId: overlap, patch: { muted: true } });
    await operate({ type: 'updateClip', clipId: primary, patch: { volume: 1 } });
    await expect.poll(() => peak(right)).toBeLessThan(-7.8);
    await expect(meter.getByRole('status')).toHaveText('CLIP');
    await page.getByRole('button', { name: 'Reset audio peaks' }).click();
    await expect(meter.getByRole('status')).toHaveText('No clipping');
    await page.getByRole('button', { name: 'Mute preview', exact: true }).click();
    await expect(left).toHaveAttribute('data-peak-db', '-Infinity');
    await expect(right).toHaveAttribute('data-rms-db', '-Infinity');
    await page.getByRole('button', { name: 'Unmute preview', exact: true }).click();
    await expect.poll(() => peak(right)).toBeGreaterThan(-8.2);
    await operate({ type: 'updateTrack', trackId, patch: { muted: true } });
    await expect.poll(() => peak(right)).toBe(-Infinity);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(left).toHaveAttribute('aria-valuenow', '-60');
    expect(errors).toEqual([]);
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-decibel-meter-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});
