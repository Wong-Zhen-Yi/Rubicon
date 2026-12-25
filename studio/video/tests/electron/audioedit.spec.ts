import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('trim a waveform, audition both versions and save an independent audio copy', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocs-audio-ui-'));
  const env = {
    ...process.env,
    PORT: '0',
    VIDEO_EDITOR_DATA_DIR: path.join(root, 'project'),
    VIDEO_EDITOR_USER_DATA_DIR: path.join(root, 'profile'),
    VIDEO_EDITOR_NO_DEMO: '1',
    VIDEO_EDITOR_ACCELERATION: 'cpu',
  };
  Reflect.deleteProperty(env, 'ELECTRON_RUN_AS_NODE');
  let desktop: ElectronApplication | undefined;
  try {
    desktop = await _electron.launch({
      args: process.env.ELECTRON_TEST_EXECUTABLE ? [] : [path.resolve('.')],
      executablePath: process.env.ELECTRON_TEST_EXECUTABLE,
      cwd: root,
      env,
    });
    const page = await desktop.firstWindow();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.locator('.home-project-card').first().click();
    await page.locator('.nav-rail').getByText('Audio', { exact: true }).click();
    await button('Record audio').click();
    const source = page.getByRole('combobox', { name: 'Capture' });
    await expect(source).toHaveValue('microphone');
    await expect(page.getByRole('dialog').getByText('Frame rate')).toHaveCount(0);
    await source.selectOption('system');
    await expect(page.getByRole('dialog')).toContainText('48 kHz WAV');
    if (
      process.env.VIDEO_EDITOR_TEST_AUDIO === '1' &&
      process.env.VIDEO_EDITOR_MICROPHONE_INPUT === 'testSink.monitor' &&
      process.env.PULSE_SERVER?.startsWith('unix:')
    ) {
      await source.selectOption('microphone');
      await button('Start recording').click();
      const stop = button('Stop recording');
      await expect(stop).toContainText('Stop 00:0', { timeout: 15000 });
      await stop.click();
      await expect(page.locator('.media-card')).toHaveCount(1);
      await expect(page.locator('.media-card').first()).toContainText('Microphone');
    } else await button('Close dialog').click();
    const file = path.join(root, 'tone.wav');
    await promisify(execFile)(process.env.FFMPEG_PATH ?? 'ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:duration=6',
      file,
    ]);
    await page.locator('input[type=file][multiple]').setInputFiles(file);
    await button('Edit audio tone.wav').click();
    const wave = page.locator('.sound-wave');
    await expect(wave.locator('line').first()).toBeAttached();
    const box = (await wave.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + 40);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 6, box.y + 40, { steps: 6 });
    await page.mouse.up();
    const field = (name: string) => page.getByRole('spinbutton', { name });
    expect(Number(await field('Start (s)').inputValue())).toBeCloseTo(1, 1);
    await field('End (s)').fill('4');
    await field('Fade in (s)').fill('5');
    await expect(button('Save a copy')).toBeDisabled();
    await field('Fade in (s)').fill('0.4');
    await page.getByRole('dialog').getByRole('slider', { name: 'Gain' }).press('ArrowLeft');
    await page.getByLabel('Noise reduction').check();
    await page.getByLabel('Audio format').selectOption('flac');
    for (const mode of ['Original', 'Edited']) {
      await button(mode).click();
      await expect(wave.locator('i')).toBeVisible();
      await button(mode).click();
    }
    await page.screenshot({ path: 'test-results/audio-edit.png' });
    await button('Save a copy').click();
    await expect(button('Edit audio tone · Edited.flac')).toBeVisible();
    await expect(button('Edit audio tone.wav')).toBeVisible();
    const state = await (await page.request.get(new URL('/api/state', page.url()).href)).json();
    expect(state.project.media.at(-1).duration).toBeCloseTo(3, 1);
    expect(state.project.clips).toHaveLength(0);
    await button('Background jobs').click();
    const download = page.getByTitle('Download edited audio');
    await expect(download).toHaveAttribute('download', 'tone · Edited.flac');
    await expect(download).toHaveAttribute('href', '/media/' + state.project.media.at(-1).file);
  } finally {
    await desktop?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
