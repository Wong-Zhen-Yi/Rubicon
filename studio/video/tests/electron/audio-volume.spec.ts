import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { emptyProject, applyOperation, type EditorState } from '../../shared/model.js';

test('volume controls change audible video and audio gain during adjustment and commit once for undo', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-preview-volume-'));
  let desktop: ElectronApplication | undefined;
  try {
    const mediaDirectory = path.join(directory, 'data', 'media');
    await fs.mkdir(mediaDirectory, { recursive: true });
    await promisify(execFile)(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=160x90:r=24:d=30',
        '-f',
        'lavfi',
        '-i',
        'aevalsrc=0.04*sin(2*PI*440*t):s=48000:d=30',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        path.join(mediaDirectory, 'tone.mp4'),
      ],
      { windowsHide: true }
    );
    let project = emptyProject();
    project.media.push({
      id: 'tone',
      name: 'Quiet tone.mp4',
      file: 'tone.mp4',
      kind: 'video',
      duration: 30,
      width: 160,
      height: 90,
      size: 1,
      hasAudio: true,
      preparation: 'ready',
      waveformPreparation: 'cancelled',
    });
    project = applyOperation(project, {
      type: 'addClip',
      mediaId: 'tone',
      trackId: project.tracks.find((track) => track.kind === 'video')!.id,
      start: 0,
    });
    project.clips[0].volume = 0.5;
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
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/, { timeout: 30000 });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    // Observe real PCM after each gain node, without replacing Web Audio or media playback.
    await page.addInitScript(() => {
      const observed = window as unknown as { previewAnalysers: AnalyserNode[] };
      observed.previewAnalysers = [];
      const createGain = AudioContext.prototype.createGain;
      AudioContext.prototype.createGain = function () {
        const gain = createGain.call(this);
        const analyser = this.createAnalyser();
        analyser.fftSize = 2048;
        gain.connect(analyser);
        observed.previewAnalysers.push(analyser);
        return gain;
      };
    });
    await page.reload();
    await page.getByRole('button', { name: 'Return to editor', exact: true }).click();
    const state = (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
    const rms = () =>
      page.evaluate(async () => {
        let power = 0;
        const analysers = (window as unknown as { previewAnalysers: AnalyserNode[] })
          .previewAnalysers;
        for (let frame = 0; frame < 8; frame++) {
          await new Promise(requestAnimationFrame);
          for (const analyser of analysers) {
            const samples = new Float32Array(analyser.fftSize);
            analyser.getFloatTimeDomainData(samples);
            power += samples.reduce((sum, value) => sum + value * value, 0) / samples.length;
          }
        }
        return Math.sqrt(power / 8);
      });
    for (const kind of ['video', 'audio']) {
      if (kind === 'audio') {
        await page.getByRole('button', { name: 'Detach audio', exact: true }).click();
        await expect.poll(async () => (await state()).project.clips.length).toBe(2);
      } else {
        await page
          .locator('.inspector-tabs')
          .getByRole('button', { name: 'Audio', exact: true })
          .click();
      }
      const clipId = (await state()).project.selectedId!;
      const volume = page.getByRole('slider', { name: 'Volume', exact: true });
      await expect(volume).toHaveValue('0.5');
      await page.getByRole('button', { name: 'Play', exact: true }).click();
      await expect.poll(rms).toBeGreaterThan(0.005);
      const baseline = await rms();
      const revision = (await state()).project.revision;
      await volume.focus();
      await page.keyboard.down('End');
      await expect(volume).toHaveValue('2');
      await expect.poll(rms).toBeGreaterThan(baseline * 3.7);
      expect((await state()).project.clips.find((clip) => clip.id === clipId)!.volume).toBe(0.5);
      await page.keyboard.up('End');
      await expect
        .poll(async () => (await state()).project.clips.find((clip) => clip.id === clipId)!.volume)
        .toBe(2);
      await expect.poll(rms).toBeGreaterThan(baseline * 3.7);
      expect((await state()).project.revision).toBe(revision + 1);
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(volume).toHaveValue('0.5');
      await expect.poll(rms).toBeLessThan(baseline * 1.1);

      const bounds = (await volume.boundingBox())!;
      const beforeDrag = (await state()).project.revision;
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await expect.poll(rms).toBeGreaterThan(baseline * 1.8);
      expect((await state()).project.revision).toBe(beforeDrag);
      await page.mouse.up();
      await expect.poll(async () => (await state()).project.revision).toBe(beforeDrag + 1);
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(volume).toHaveValue('0.5');
      await page.getByRole('button', { name: 'Mute preview', exact: true }).click();
      await expect.poll(rms).toBeLessThan(0.0001);
      await page.getByRole('button', { name: 'Unmute preview', exact: true }).click();
      await expect.poll(rms).toBeGreaterThan(0.005);
      await page.getByRole('button', { name: 'Pause', exact: true }).click();
    }
    expect(errors).toEqual([]);
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-preview-volume-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});
