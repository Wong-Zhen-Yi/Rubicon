import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';

test('capture a timeline still, crop and rotate it, save a copy and reopen it from the library', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencut-photo-'));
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
    const button = (name: string) =>
      (name === 'Take screenshot' || name.startsWith('Edit photo ')
        ? page
        : page.getByRole('dialog')
      ).getByRole('button', { name, exact: true });
    await page.locator('.home-project-card').first().click();
    await page
      .locator('input[type=file][multiple]')
      .setInputFiles(path.resolve('public/demo/shore.jpg'));
    await page.locator('.media-card').first().dblclick();
    await expect(page.locator('.timeline-clip')).toHaveCount(1);
    await button('Take screenshot').click();
    await expect(page.getByRole('combobox', { name: 'Screenshot source' })).toHaveValue('timeline');
    await button('Capture PNG').click();
    const img = page.getByAltText('Photo preview');
    await expect(img).toBeVisible({ timeout: 15000 });
    await page.screenshot({ path: 'test-results/photo-editor.png' });
    await button('Crop').click();
    const box = (await img.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.7, { steps: 8 });
    await page.mouse.up();
    await expect(page.locator('.photo-crop')).toBeVisible();
    await button('Apply crop').click();
    await button('Rotate clockwise').click();
    await button('Flip horizontally').click();
    await button('Undo edit').click();
    await expect(button('Flip horizontally')).toHaveAttribute('aria-pressed', 'false');
    await button('Redo edit').click();
    await page.getByRole('spinbutton', { name: 'Output width (px)' }).fill('360');
    await page.getByRole('combobox', { name: 'Image format' }).selectOption('webp');
    await page.getByRole('dialog').getByRole('slider', { name: 'saturation' }).press('Home');
    await expect(page.locator('.photo-caption strong')).toContainText('360 ×');
    await button('Show original').click();
    await button('Show edits').click();
    await button('Save a copy').click();
    await expect(page.locator('.media-card')).toHaveCount(3);
    const state = await (await page.request.get(new URL('/api/state', page.url()).href)).json();
    const [, still, copy] = state.project.media;
    expect(still.file).toMatch(/\.png$/);
    expect(copy.file).toMatch(/\.webp$/);
    expect(copy.width).toBe(360);
    expect(copy.height).toBeGreaterThan(600);
    const pixels = await sharp(path.join(root, 'project', 'media', copy.file)).stats();
    expect(pixels.channels[0].stdev).toBeGreaterThan(8);
    await button('Edit photo ' + copy.name).click();
    await expect(img).toBeVisible();
    expect(state.project.clips).toHaveLength(1);
  } finally {
    await desktop?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
