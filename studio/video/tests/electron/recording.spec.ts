import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

test('record the editor, stop through the CLI and reopen the saved media', async () => {
  test.skip(process.env.VIDEO_EDITOR_TEST_CAPTURE !== '1', 'Requires an isolated display.');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencut-capture-'));
  const env = {
    ...process.env,
    PORT: '0',
    VIDEO_EDITOR_DATA_DIR: path.join(root, 'data'),
    VIDEO_EDITOR_USER_DATA_DIR: path.join(root, 'profile'),
    VIDEO_EDITOR_ALLOW_RECORDING: '1',
    VIDEO_EDITOR_NO_DEMO: '1',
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
    await page.locator('.home-project-card').first().click();
    await page.getByRole('button', { name: 'Record', exact: true }).click();
    await page.getByRole('combobox', { name: 'Capture' }).selectOption('editor');
    await page.getByRole('dialog').getByRole('combobox', { name: 'Frame rate' }).selectOption('60');
    await page.screenshot({ path: 'test-results/record-dialog.png' });
    await page.getByRole('button', { name: 'Start recording' }).click();
    const stop = page.getByRole('button', { name: 'Stop recording' });
    await expect(stop).toContainText('Stop 00:', { timeout: 15000 });
    const cli = async (...args: string[]) => {
      const result = await promisify(execFile)(
        process.execPath,
        [args[0] === 'screenshot' ? 'scripts/photo.mjs' : 'scripts/record.mjs', ...args],
        {
          env: {
            ...env,
            VIDEO_EDITOR_MCP_URL: new URL('/mcp', page.url()).href,
            VIDEO_EDITOR_MCP_TOKEN: await fs.readFile(
              path.join(root, 'profile', 'connection-token'),
              'utf8'
            ),
          },
        }
      );
      return JSON.parse(result.stdout);
    };
    const active = await cli('status');
    expect(active.options).toEqual({ source: 'editor', fps: 60, seconds: 3600, audio: false });
    await expect(cli('start')).rejects.toThrow(/already in progress/);
    expect(
      (await page.request.post(new URL('/api/project/new', page.url()).href, { data: {} })).ok()
    ).toBe(false);
    const file = path.join(root, 'take.mp4');
    const result = await cli('stop', '--id', active.id, '--output', file);
    expect(result.status).toBe('saved');
    await expect(stop).toHaveCount(0);
    const state = await (await page.request.get(new URL('/api/state', page.url()).href)).json();
    expect(state.project.media[0]).toMatchObject({
      id: result.mediaId,
      kind: 'video',
      hasAudio: false,
      codec: 'h264',
    });
    const { stdout } = await promisify(execFile)(process.env.FFPROBE_PATH ?? 'ffprobe', [
      '-v',
      'error',
      '-show_streams',
      '-of',
      'json',
      file,
    ]);
    expect(JSON.parse(stdout).streams[0].r_frame_rate).toBe('60/1');
    const { stderr } = await promisify(execFile)(process.env.FFMPEG_PATH ?? 'ffmpeg', [
      '-i',
      file,
      '-vf',
      'signalstats,metadata=print:key=lavfi.signalstats.YMAX',
      '-frames:v',
      '1',
      '-f',
      'null',
      '-',
    ]);
    expect(Number(stderr.match(/YMAX=(\d+)/)?.[1])).toBeGreaterThan(120);
    const shot = await cli(
      'screenshot',
      '--source',
      'editor',
      '--output',
      path.join(root, 'window.png')
    );
    expect(shot.media.kind).toBe('image');
    expect(shot.media.width).toBeGreaterThan(900);
    expect(shot.media.file).toMatch(/\.png$/);
    await desktop.close();
    desktop = undefined;
    const saved = JSON.parse(await fs.readFile(path.join(root, 'data', 'autosave.json'), 'utf8'));
    expect(saved.project.media[0].id).toBe(result.mediaId);
  } finally {
    await desktop?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
