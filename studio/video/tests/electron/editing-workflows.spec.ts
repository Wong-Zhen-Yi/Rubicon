import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { EditorState } from '../../shared/model.js';

test('local speed, color presets, canvas and titles share undoable editing state', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-workflows-'));
  let desktop: ElectronApplication | undefined;
  try {
    const source = path.join(directory, 'source.mp4');
    await promisify(execFile)(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=320x240:d=4:r=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=4',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-shortest',
        source,
      ],
      { windowsHide: true }
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && entry[0] !== 'ELECTRON_RUN_AS_NODE'
      )
    );
    desktop = await _electron.launch({
      args: [path.resolve('.')],
      cwd: directory,
      env: {
        ...env,
        PORT: '0',
        VIDEO_EDITOR_NO_DEMO: '1',
        VIDEO_EDITOR_ACCELERATION: 'cpu',
        VIDEO_EDITOR_DATA_DIR: path.join(directory, 'data'),
        VIDEO_EDITOR_USER_DATA_DIR: path.join(directory, 'profile'),
      },
    });
    const page = await desktop.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/, { timeout: 30000 });
    await page.getByRole('button', { name: 'Open Untitled project', exact: true }).click();
    const base = new URL(page.url()).origin;
    const state = async () => (await (await fetch(`${base}/api/state`)).json()) as EditorState;
    await page.locator('input[type=file][multiple]').setInputFiles(source);
    await expect.poll(async () => (await state()).project.media.length, { timeout: 20000 }).toBe(1);
    await page.locator('.media-card').filter({ hasText: 'source.mp4' }).dblclick();
    await expect(page.getByLabel('Canvas aspect ratio', { exact: true })).toHaveValue('4:3');
    await expect(page.getByText('We matched your media size.', { exact: true })).toBeVisible();
    await page.getByRole('status').getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.getByLabel('Canvas aspect ratio', { exact: true })).toHaveValue('16:9');
    expect((await state()).project.clips).toHaveLength(1);
    expect((await state()).project.settings.aspectRatioManuallyUpdated).toBe(true);
    await expect(page.getByLabel('Playback speed', { exact: true })).toBeVisible();
    await page.getByLabel('Playback speed', { exact: true }).selectOption('2');
    await expect.poll(async () => (await state()).project.clips[0].duration).toBe(2);
    await expect
      .poll(() =>
        page.locator('.preview-frame video').evaluate((el: HTMLVideoElement) => el.playbackRate)
      )
      .toBe(2);
    await page.getByRole('button', { name: 'Go to start', exact: true }).click();
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await expect
      .poll(() =>
        page.locator('.preview-frame video').evaluate((el: HTMLVideoElement) => el.currentTime)
      )
      .toBeGreaterThan(0.1);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('button', { name: 'Go to start', exact: true }).click();
    await page.keyboard.press('Space');
    await expect
      .poll(() =>
        page.locator('.preview-frame video').evaluate((el: HTMLVideoElement) => el.currentTime)
      )
      .toBeGreaterThan(0.1);
    await page.keyboard.press('Space');
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Color', exact: true }).click();
    await page.getByLabel('Color preset', { exact: true }).selectOption('monochrome');
    await expect.poll(async () => (await state()).project.clips[0].saturation).toBe(0);
    await expect(page.locator('.preview-frame feColorMatrix').first()).toHaveAttribute(
      'values',
      '0'
    );
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(async () => (await state()).project.clips[0].saturation).toBe(1);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByLabel('Project canvas', { exact: true }).selectOption('1080x1350');
    await expect
      .poll(async () => (await state()).project.settings)
      .toEqual({
        width: 1080,
        height: 1350,
        fps: '30',
        aspectRatio: '4:5',
        aspectRatioManuallyUpdated: true,
      });
    await expect(page.getByLabel('Canvas aspect ratio', { exact: true })).toHaveValue('4:5');
    await expect(
      page.getByLabel('Canvas aspect ratio', { exact: true }).locator('option')
    ).toHaveCount(7);
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Alt+r');
    await expect(page.getByLabel('Canvas aspect ratio', { exact: true })).toBeFocused();
    const clipsBeforeRatio = (await state()).project.clips;
    await page.getByLabel('Canvas aspect ratio', { exact: true }).selectOption('4:3');
    await expect.poll(async () => (await state()).project.settings.aspectRatio).toBe('4:3');
    expect((await state()).project.clips).toEqual(clipsBeforeRatio);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.getByLabel('Canvas aspect ratio', { exact: true })).toHaveValue('4:5');
    await page.getByRole('button', { name: 'Text', exact: true }).click();
    await page.getByRole('button', { name: 'Add a title', exact: true }).click();
    await expect.poll(async () => (await state()).project.clips.length).toBe(2);
    await expect(page.locator('.preview-frame .preview-text')).toHaveCount(1);
    await page.getByLabel('Title text', { exact: true }).fill('Offline title');
    await page.getByLabel('Title text', { exact: true }).blur();
    await expect
      .poll(async () => (await state()).project.clips.find((c) => c.kind === 'text')?.text)
      .toBe('Offline title');
    await page.screenshot({ path: 'test-results/local-editing-workflows.png' });
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-workflows-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});
