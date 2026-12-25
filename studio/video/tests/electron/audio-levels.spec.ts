import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { emptyProject, applyOperation, type EditorState } from '../../shared/model.js';

test('audio levels compare clips, match target, detect edits, undo and locate a clip', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-audio-ui-'));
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
        'aevalsrc=0.2*sin(2*PI*440*t):s=48000:d=3',
        path.join(mediaDirectory, 'tone.wav'),
      ],
      { windowsHide: true }
    );
    let project = emptyProject();
    project.name = 'Audio comparison';
    project.media.push({
      id: 'tone',
      name: 'Tone.wav',
      file: 'tone.wav',
      kind: 'audio',
      duration: 3,
      width: 0,
      height: 0,
      size: 1,
      hasAudio: true,
      preparation: 'ready',
      waveformPreparation: 'cancelled',
    });
    const trackId = project.tracks.find((track) => track.kind === 'audio')!.id;
    for (const [name, start, volume] of [
      ['Quiet interview', 0, 0.25],
      ['Loud interview', 3, 1],
    ] as const) {
      project = applyOperation(project, { type: 'addClip', mediaId: 'tone', trackId, start });
      project = applyOperation(project, {
        type: 'updateClip',
        clipId: project.selectedId!,
        patch: { name, volume },
      });
    }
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
      timeout: 30000,
    });
    const page = await desktop.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.getByRole('button', { name: 'Return to editor', exact: true }).click();
    const state = (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
    await page.getByRole('button', { name: 'Audio levels', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Audio levels' })).toBeVisible();
    await page.getByRole('button', { name: 'Analyze timeline', exact: true }).click();
    await expect(page.locator('.audio-level-table tbody tr')).toHaveCount(2);
    await expect(page.locator('.audio-level-summary')).toContainText('LUFS');
    const quiet = page
      .locator('.audio-level-table tbody tr')
      .filter({ hasText: 'Quiet interview' });
    const loud = page.locator('.audio-level-table tbody tr').filter({ hasText: 'Loud interview' });
    const quietLevel = parseFloat(await quiet.locator('td').nth(1).innerText());
    const loudLevel = parseFloat(await loud.locator('td').nth(1).innerText());
    expect(loudLevel - quietLevel).toBeGreaterThan(11.8);
    await page.getByLabel('Target loudness').fill('-24');
    await page.screenshot({ path: 'test-results/audio-levels.png' });
    await loud.getByRole('button', { name: 'Match target' }).click();
    await expect(page.getByText('Timeline audio changed.', { exact: false })).toBeVisible();
    await expect(loud.getByRole('button', { name: 'Match target' })).toBeDisabled();
    await expect(quiet.getByRole('button', { name: 'Match target' })).toBeEnabled();
    expect((await state()).project.clips[1].volume).toBeLessThan(1);
    await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(async () => (await state()).project.clips[1].volume).toBe(1);
    await page.getByRole('button', { name: 'Mute preview', exact: true }).click();
    await page.getByRole('button', { name: 'Audio levels', exact: true }).click();
    await expect(page.locator('.audio-level-summary')).not.toHaveClass(/stale/);
    await page.getByRole('button', { name: 'Analyze again', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await state()).jobs.filter((job) => job.kind === 'analysis' && job.status === 'done')
            .length
      )
      .toBe(2);
    await page.getByRole('button', { name: /Loud interview/ }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect.poll(async () => (await state()).project.selectedId).toBe(project.clips[1].id);
    expect(errors).toEqual([]);
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-audio-ui-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});
