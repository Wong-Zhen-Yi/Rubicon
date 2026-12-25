import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { EditorState } from '../../shared/model.js';
import { emptyProject, applyOperation } from '../../shared/model.js';
import { ProjectLibrary } from '../../server/projects.js';

test('front page shows project thumbnails, searches, sorts, and separates Projects from Home', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-project-home-'));
  let desktop: ElectronApplication | undefined;
  try {
    const library = new ProjectLibrary(path.join(directory, 'profile', 'projects.json'));
    for (const [index, name] of [
      'Zulu video',
      'Alpha video',
      'Summer trip',
      'Market update',
      'Gameplay edit',
      'Next episode',
    ].entries()) {
      const folder = await library.create(directory, name);
      const file = path.join(folder, 'media', 'cover.png');
      await sharp({
        create: {
          width: 640,
          height: 400,
          channels: 3,
          background: ['#dfd8ef', '#c9dce8', '#e7ded5'][index % 3],
        },
      })
        .png()
        .toFile(file);
      const saved = JSON.parse(await fs.readFile(path.join(folder, 'autosave.json'), 'utf8'));
      saved.project.media = [
        {
          id: 'cover',
          name: 'cover.png',
          kind: 'image',
          file: 'cover.png',
          duration: 5,
          width: 640,
          height: 400,
          size: (await fs.stat(file)).size,
          hasAudio: false,
        },
      ];
      saved.project = applyOperation(saved.project, {
        type: 'addClip',
        mediaId: 'cover',
        trackId: saved.project.tracks.find((t: any) => t.kind === 'video').id,
        start: 0,
      });
      await fs.writeFile(path.join(folder, 'autosave.json'), JSON.stringify(saved));
      await fs.writeFile(path.join(folder, 'catalog.json'), JSON.stringify(saved.project.media));
      library.remember(folder);
    }
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    await expect(page.getByRole('heading', { name: 'Your videos', exact: true })).toBeVisible();
    await expect(page.locator('.home-project-card')).toHaveCount(7);
    await expect(page.locator('.home-project-preview img')).toHaveCount(6);
    await expect
      .poll(() =>
        page
          .locator('.home-project-preview img')
          .first()
          .evaluate((img: HTMLImageElement) => img.naturalWidth)
      )
      .toBe(640);
    await expect(page.getByRole('button', { name: 'Templates', exact: true })).toHaveCount(0);
    await expect(page.getByLabel('New project name')).toHaveCount(0);
    await page.getByLabel('Search projects').fill('Alpha');
    await expect(page.locator('.home-project-card')).toHaveCount(1);
    await expect(page.locator('.home-project-card')).toContainText('Alpha video');
    await page.getByLabel('Search projects').fill('missing title');
    await expect(page.getByText('No matching projects')).toBeVisible();
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();
    await page.getByLabel('Sort projects').selectOption('name');
    await expect(page.locator('.home-project-card').first()).toContainText('Alpha video');
    await page.getByRole('button', { name: 'Projects', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your projects', exact: true })).toBeVisible();
    await expect(page.locator('.home-project-card').first()).toContainText(
      '1 clips · 1 media files'
    );
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.screenshot({ path: 'test-results/project-home.png' });
    await page.getByRole('button', { name: 'New project', exact: true }).click();
    await expect(page.getByLabel('New project name')).toBeVisible();
    await page.getByRole('button', { name: 'Close new project form', exact: true }).click();
    await page.getByRole('button', { name: 'Open Alpha video', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('Alpha video');
    await page.getByRole('link', { name: 'OpenCutStudio home' }).click();
    await expect(page.getByRole('heading', { name: 'Your videos', exact: true })).toBeVisible();
  } finally {
    await desktop?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('opening a named saved file loads its cuts instead of the folder autosave and survives restart', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-saved-cuts-'));
  let desktop: ElectronApplication | undefined;
  try {
    const workspace = path.join(directory, 'Saved project');
    await fs.mkdir(path.join(workspace, 'media'), { recursive: true });
    const image = path.join(workspace, 'media', 'source.png');
    await sharp({ create: { width: 80, height: 60, channels: 3, background: '#d18354' } })
      .png()
      .toFile(image);
    let original = emptyProject();
    original.name = 'Original timeline';
    original.media.push({
      id: 'source',
      name: 'source.png',
      kind: 'image',
      file: 'source.png',
      duration: 10,
      width: 80,
      height: 60,
      size: (await fs.stat(image)).size,
      hasAudio: false,
    });
    original = applyOperation(original, {
      type: 'addClip',
      mediaId: 'source',
      trackId: original.tracks.find((t) => t.kind === 'video')!.id,
      start: 0,
      duration: 10,
    });
    let edited = applyOperation(original, {
      type: 'splitClip',
      clipId: original.clips[0].id,
      time: 4,
    });
    edited = applyOperation(edited, {
      type: 'updateClip',
      clipId: edited.clips[0].id,
      patch: { duration: 2, in: 1 },
    });
    edited.name = 'My saved cuts';
    const savedFile = path.join(workspace, 'My saved cuts.ocut');
    const savedContents = JSON.stringify(edited);
    await fs.writeFile(savedFile, savedContents);
    await fs.writeFile(path.join(workspace, 'catalog.json'), JSON.stringify(original.media));
    await fs.writeFile(
      path.join(workspace, 'autosave.json'),
      JSON.stringify({ project: original, undo: [], redo: [], cleanExit: true })
    );
    desktop = await launchEditor(directory);
    let page = await desktop.firstWindow();
    await expect(page.getByRole('dialog')).toContainText('Your videos');
    await desktop.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, savedFile);
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.getByRole('button', { name: 'Open saved project file…', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('My saved cuts');
    const opened: EditorState = await page.evaluate(async () => (await fetch('/api/state')).json());
    expect(opened.project.clips).toEqual(edited.clips);
    expect(opened.projectDirectory).toBe(await fs.realpath(workspace));
    await expect(page.locator('.toast')).toContainText('My saved cuts.ocut · 2 clips');
    expect(await fs.readFile(savedFile, 'utf8')).toBe(savedContents);
    await desktop.close();
    desktop = await launchEditor(directory, true, true);
    page = await desktop.firstWindow();
    await page.locator('.recent-project').filter({ hasText: 'My saved cuts' }).click();
    const reopened: EditorState = await page.evaluate(async () =>
      (await fetch('/api/state')).json()
    );
    expect(reopened.project.clips).toEqual(edited.clips);
    expect(await fs.readFile(savedFile, 'utf8')).toBe(savedContents);
  } finally {
    await desktop?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function launchEditor(directory: string, noDemo = true, useRememberedFolder = false) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && !['ELECTRON_RUN_AS_NODE', 'VIDEO_EDITOR_NO_DEMO'].includes(key))
      env[key] = value;
  Object.assign(env, {
    PORT: '0',
    VIDEO_EDITOR_DATA_DIR: path.join(directory, 'data'),
    VIDEO_EDITOR_USER_DATA_DIR: path.join(directory, 'profile'),
  });
  if (noDemo) env.VIDEO_EDITOR_NO_DEMO = '1';
  if (useRememberedFolder) delete env.VIDEO_EDITOR_DATA_DIR;
  return _electron.launch({
    args: process.env.ELECTRON_TEST_EXECUTABLE ? [] : [path.resolve('.')],
    executablePath: process.env.ELECTRON_TEST_EXECUTABLE,
    cwd: directory,
    env,
    timeout: 30000,
  });
}

test('video waveforms backfill, reveal silence, and follow timeline edits without replacing thumbnails', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-waveform-'));
  const mediaDirectory = path.join(directory, 'data', 'media');
  let desktop: ElectronApplication | undefined;
  let releaseWaveform: (() => void) | undefined;
  try {
    await fs.mkdir(mediaDirectory, { recursive: true });
    const source = path.join(mediaDirectory, 'speech.mp4');
    await promisify(execFile)(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=320x180:r=30:d=6',
        '-f',
        'lavfi',
        '-i',
        "aevalsrc='if(between(t,2,4),0,0.5*sin(2*PI*1200*t))|-if(between(t,2,4),0,0.5*sin(2*PI*1200*t))':s=16000:d=6",
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        source,
      ],
      { windowsHide: true }
    );
    await fs.copyFile(source, path.join(mediaDirectory, 'proxy.mp4'));
    await promisify(execFile)(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-i',
        source,
        '-an',
        '-c:v',
        'copy',
        path.join(mediaDirectory, 'silent.mp4'),
      ],
      { windowsHide: true }
    );
    await sharp({ create: { width: 160, height: 90, channels: 3, background: '#347abb' } })
      .jpeg()
      .toFile(path.join(mediaDirectory, 'thumb.jpg'));
    let project = emptyProject();
    project.name = 'Waveform silence verification';
    project.media.push({
      id: 'speech',
      name: 'Speech and pauses.mp4',
      file: 'speech.mp4',
      kind: 'video',
      duration: 6,
      width: 320,
      height: 180,
      size: (await fs.stat(source)).size,
      hasAudio: true,
      thumbnail: 'thumb.jpg',
      proxy: 'proxy.mp4',
      preparation: 'ready',
    });
    project.media.push({
      id: 'silent',
      name: 'Video without audio.mp4',
      file: 'silent.mp4',
      kind: 'video',
      duration: 6,
      width: 320,
      height: 180,
      size: 1,
      hasAudio: false,
      thumbnail: 'thumb.jpg',
      preparation: 'ready',
    });
    project.media.push({
      id: 'image',
      name: 'Still image.jpg',
      file: 'thumb.jpg',
      kind: 'image',
      duration: 10,
      width: 160,
      height: 90,
      size: 1,
      hasAudio: false,
      thumbnail: 'thumb.jpg',
      preparation: 'ready',
    });
    for (const [mediaId, start] of [
      ['speech', 0],
      ['silent', 8],
      ['image', 14],
    ] as const)
      project = applyOperation(project, {
        type: 'addClip',
        mediaId,
        start,
        trackId: project.tracks[1].id,
      });
    const originalClipId = project.clips[0].id;
    await fs.writeFile(
      path.join(directory, 'data', 'autosave.json'),
      JSON.stringify({ project, undo: [], redo: [], cleanExit: true })
    );
    await fs.writeFile(path.join(directory, 'data', 'catalog.json'), JSON.stringify(project.media));
    const thumbnail = await fs.readFile(path.join(mediaDirectory, 'thumb.jpg'));
    const proxy = await fs.readFile(path.join(mediaDirectory, 'proxy.mp4'));
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    let gate = new Promise<void>((resolve) => {
      releaseWaveform = resolve;
    });
    let waveformRequests = 0;
    await page.route('**/*-waveform-v1-*.bin', async (route) => {
      waveformRequests++;
      await gate;
      await route.continue();
    });
    await page.locator('.recent-project').first().click();
    const state = (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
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
    const video = page.locator('.timeline-clip.video.has-waveform');
    const waveform = video.locator('.clip-waveform');
    await expect(waveform).toHaveAttribute('data-state', 'loading');
    await expect(waveform).toContainText('Loading waveform');
    releaseWaveform!();
    await expect(waveform).toHaveAttribute('data-state', 'ready');
    await expect(page.locator('.clip-waveform')).toHaveCount(1);
    expect(
      await video.locator('.filmstrip').evaluate((el) => el.getBoundingClientRect().height)
    ).toBeGreaterThan(25);
    expect(await waveform.evaluate((el) => el.getBoundingClientRect().height)).toBe(22);
    expect(
      await page
        .locator('.timeline-clip.video:not(.has-waveform)')
        .evaluate((el) => el.getBoundingClientRect().height)
    ).toBe(57);
    expect(
      await page.locator('.timeline-clip.image').evaluate((el) => el.getBoundingClientRect().height)
    ).toBe(57);
    const pathData = () => waveform.locator('.waveform-peaks').getAttribute('d');
    const columns = (drawing: string) =>
      [...drawing.matchAll(/M([\d.]+) /g)].map((match) => Number(match[1]));
    const initialPath = (await pathData())!;
    expect(columns(initialPath).some((x) => x < 80)).toBe(true);
    expect(columns(initialPath).some((x) => x > 2.2 * 48 && x < 3.8 * 48)).toBe(false);
    expect(columns(initialPath).some((x) => x > 4.2 * 48)).toBe(true);
    await page.screenshot({ path: 'test-results/timeline-waveform.png' });
    await operate({ type: 'updateClip', clipId: originalClipId, patch: { muted: true } });
    await expect(video).toHaveClass(/clip-muted/);
    expect(await pathData()).toBe(initialPath);

    // Drag directly on the waveform strip, then trim through it using the existing handles.
    let box = (await video.boundingBox())!;
    await page.mouse.move(box.x + 40, box.y + box.height - 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 88, box.y + box.height - 10, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(
        async () => (await state()).project.clips.find((clip) => clip.id === originalClipId)!.start
      )
      .toBe(1);
    const left = (await video.locator('.trim-handle.left').boundingBox())!;
    await page.mouse.move(left.x + 3, left.y + 30);
    await page.mouse.down();
    await page.mouse.move(left.x + 3 + 2.2 * 48, left.y + 30, { steps: 6 });
    await expect(waveform).toHaveAttribute('data-state', 'ready');
    expect(columns((await pathData())!).some((x) => x < 1.6 * 48)).toBe(false);
    await page.mouse.up();
    const right = (await video.locator('.trim-handle.right').boundingBox())!;
    await page.mouse.move(right.x + 3, right.y + 30);
    await page.mouse.down();
    await page.mouse.move(right.x + 3 - 2.2 * 48, right.y + 30, { steps: 6 });
    await page.mouse.up();
    await expect.poll(pathData).toBe('');
    for (const speed of [4, 0.25, 1]) {
      await operate({ type: 'setClipSpeed', clipId: originalClipId, speed });
      await expect(waveform).toHaveAttribute('data-state', 'ready');
      expect(await pathData()).toBe('');
    }
    const trimmed = (await state()).project.clips.find((clip) => clip.id === originalClipId)!;
    expect(trimmed.in).toBeCloseTo(2.2, 5);
    expect(trimmed.duration).toBeCloseTo(1.6, 5);
    await page.locator('.ruler').click({ position: { x: (trimmed.start + 0.8) * 48, y: 10 } });
    await page.getByRole('button', { name: 'Split clip', exact: true }).click();
    await expect(page.locator('.timeline-clip.video.has-waveform')).toHaveCount(2);
    await expect
      .poll(async () =>
        page
          .locator('.waveform-peaks')
          .evaluateAll((paths) => paths.every((path) => path.getAttribute('d') === ''))
      )
      .toBe(true);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.locator('.timeline-clip.video.has-waveform')).toHaveCount(1);
    await operate({ type: 'updateClip', clipId: originalClipId, patch: { muted: false } });
    await operate({ type: 'detachAudio', clipId: originalClipId });
    await expect(page.locator('.timeline-clip.audio .clip-waveform')).toHaveAttribute(
      'data-state',
      'ready'
    );
    expect(waveformRequests).toBe(1);

    // Restore an untrimmed source to inspect clipping and peak positions while zooming and scrolling.
    await operate({
      type: 'updateClip',
      clipId: originalClipId,
      patch: { start: 0, in: 0, duration: 6 },
    });
    await page.getByLabel('Timeline zoom', { exact: true }).fill('160');
    await page.locator('.timeline-scroll').evaluate((el) => {
      el.scrollLeft = 320;
    });
    await expect(waveform).toHaveAttribute('data-state', 'ready');
    await expect
      .poll(async () =>
        waveform
          .locator('.clip-waveform-visible')
          .evaluate((el) => parseFloat((el as HTMLElement).style.left))
      )
      .toBe(320);
    const visibleWidth = await page.locator('.timeline-scroll').evaluate((el) => el.clientWidth);
    expect(
      await waveform.locator('svg').evaluate((el) => el.getBoundingClientRect().width)
    ).toBeLessThanOrEqual(visibleWidth);
    expect(columns((await pathData())!).some((x) => x > 20 && x < 280)).toBe(false);
    expect(columns((await pathData())!).some((x) => x > 360)).toBe(true);
    expect(await fs.readFile(path.join(mediaDirectory, 'thumb.jpg'))).toEqual(thumbnail);
    expect(await fs.readFile(path.join(mediaDirectory, 'proxy.mp4'))).toEqual(proxy);
    gate = new Promise<void>((resolve) => {
      releaseWaveform = resolve;
    });
    await page.evaluate(async () => {
      const { project } = await (await fetch('/api/state')).json();
      project.id = 'another-waveform-project';
      const response = await fetch('/api/project/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(project),
      });
      if (!response.ok) throw Error(await response.text());
    });
    await expect(waveform).toHaveAttribute('data-state', 'loading');
    await expect.poll(() => waveformRequests).toBe(2);
    releaseWaveform!();
    await expect(waveform).toHaveAttribute('data-state', 'ready');
    await page.route('**/*-waveform-v1-*.bin', (route) =>
      route.fulfill({ status: 503, body: 'Unavailable' })
    );
    await page.reload();
    await page.locator('.recent-project').first().click();
    await expect(waveform).toHaveAttribute('data-state', 'unavailable');
    await expect(waveform).toContainText('Waveform unavailable');
    await expect(waveform.locator('.waveform-peaks')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    releaseWaveform?.();
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-waveform-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('export defaults preserve project resolution at High quality and 60 fps across entry points', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-export-defaults-'));
  let desktop: ElectronApplication | undefined;
  try {
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    await expect(page.getByLabel('Project name', { exact: true })).toBeVisible();
    await page.evaluate(async () => {
      const state = await (await fetch('/api/state')).json();
      const response = await fetch('/api/operation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'settings',
          settings: { ...state.project.settings, width: 3840, height: 2160, fps: '30' },
        }),
      });
      if (!response.ok) throw Error(await response.text());
    });
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await expect(page.getByLabel('Export resolution')).toHaveValue('project');
    await expect(page.getByLabel('Export frame rate')).toHaveValue('60');
    await expect(page.getByLabel('Export quality')).toHaveValue('high');
    await expect(page.getByText('Output: 3840 × 2160 pixels')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'File', exact: true }).click();
    await page.getByRole('button', { name: 'Export video', exact: true }).click();
    await expect(page.getByLabel('Export frame rate')).toHaveValue('60');
    await expect(page.getByLabel('Export quality')).toHaveValue('high');
    await page.getByLabel('Export frame rate').selectOption('24');
    await page.getByLabel('Export quality').selectOption('small');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await expect(page.getByLabel('Export frame rate')).toHaveValue('24');
    await expect(page.getByLabel('Export quality')).toHaveValue('small');
  } finally {
    await desktop?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('desktop import, preview, project download, export, and clean restart', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-electron-'));
  const dataDir = path.join(directory, 'data');
  let desktop: ElectronApplication | undefined;
  const launch = () => launchEditor(directory);
  try {
    const image = path.join(directory, 'source.png');
    await sharp({ create: { width: 800, height: 600, channels: 3, background: '#d18354' } })
      .png()
      .toFile(image);
    desktop = await launch();
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await expect(page.getByLabel('Project name', { exact: true })).toBeVisible();
    await expect(page).toHaveTitle('OpenCutStudio — Video editor');
    await expect(page.getByRole('link', { name: 'OpenCutStudio home', exact: true })).toBeVisible();
    expect(await desktop.evaluate(({ app }) => app.getName())).toBe('OpenCutStudio');
    await expect.poll(() => page.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(
      await page.evaluate(() => ({
        node: typeof (window as any).require,
        process: typeof (window as any).process,
      }))
    ).toEqual({ node: 'undefined', process: 'undefined' });
    const base = new URL(page.url()).origin;
    await page.getByRole('button', { name: 'File', exact: true }).click();
    await page.getByRole('button', { name: 'Project folder', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText(await fs.realpath(dataDir));
    await desktop.evaluate(({ dialog }) => {
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    });
    await page.getByRole('button', { name: 'Choose folder…', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Choose folder…', exact: true })).toBeEnabled();
    await expect(page.getByRole('dialog')).toContainText(await fs.realpath(dataDir));
    await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
    const state = async () => (await (await fetch(`${base}/api/state`)).json()) as EditorState;
    expect((await state()).mcp.endpoint).toBe(`${base}/mcp`);
    expect((await state()).ffmpegAvailable).toBe(true);
    const acceleration = (await state()).acceleration;
    expect(acceleration.device).toBe(0);
    expect(acceleration.desktop?.adapters.length).toBeGreaterThan(0);
    expect(acceleration.desktop?.features.gpu_compositing).toBeTruthy();
    await page.getByLabel('Project name', { exact: true }).fill('Electron verification');
    await page.getByLabel('Project name', { exact: true }).press('Enter');
    await expect.poll(async () => (await state()).project.name).toBe('Electron verification');
    await page.locator('input[type=file][multiple]').setInputFiles(image);
    await expect.poll(async () => (await state()).project.media.length, { timeout: 20000 }).toBe(1);
    await page.locator('.media-card').filter({ hasText: 'source.png' }).dblclick();
    await expect.poll(async () => (await state()).project.clips.length).toBe(1);
    await expect.poll(async () => page.locator('.preview-frame img').count()).toBeGreaterThan(0);
    await expect
      .poll(async () =>
        page
          .locator('.preview-frame img')
          .first()
          .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)
      )
      .toBe(true);

    await page.getByRole('button', { name: 'Transitions', exact: true }).click();
    await page.getByRole('button', { name: /Fade to black · End/ }).click();
    await expect(page.getByLabel('Beginning transition', { exact: true })).toHaveValue('cut');
    await expect(page.getByLabel('End transition', { exact: true })).toHaveValue('fade');
    await expect(page.locator('.timeline-clip .clip-fade.in')).toHaveCount(0);
    await expect(page.locator('.timeline-clip .clip-fade.out')).toHaveCount(1);
    await page.getByLabel('End transition length', { exact: true }).fill('1.2');
    await page.getByLabel('End transition length', { exact: true }).press('Enter');
    await expect.poll(async () => (await state()).project.clips[0].transitionOutDuration).toBe(1.2);
    await page.getByRole('button', { name: /Fade from black · Beginning/ }).click();
    await expect(page.getByLabel('Beginning transition', { exact: true })).toHaveValue('fade');
    await expect(page.getByLabel('End transition length', { exact: true })).toHaveValue('1.2');
    await page.getByLabel('Beginning transition length', { exact: true }).fill('0.8');
    await page.getByLabel('Beginning transition length', { exact: true }).press('Enter');
    await expect.poll(async () => (await state()).project.clips[0].transitionDuration).toBe(0.8);
    await page.getByLabel('Beginning transition', { exact: true }).selectOption('cut');
    await expect(page.getByLabel('End transition', { exact: true })).toHaveValue('fade');
    await page.getByLabel('Beginning transition', { exact: true }).selectOption('fade');
    await page.getByRole('button', { name: 'Media', exact: true }).click();

    const video = path.join(directory, 'source.mp4');
    await promisify(execFile)(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=640x360:d=2:r=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        video,
      ],
      { windowsHide: true }
    );
    await page.locator('input[type=file][multiple]').setInputFiles(video);
    await expect.poll(async () => (await state()).project.media.length, { timeout: 20000 }).toBe(2);
    await page.locator('.media-card').filter({ hasText: 'source.mp4' }).dblclick();
    await expect.poll(async () => (await state()).project.clips.length).toBe(2);
    await expect
      .poll(async () =>
        page
          .locator('.preview-frame video')
          .evaluate((element: HTMLVideoElement) => element.readyState)
      )
      .toBeGreaterThanOrEqual(2);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await expect
      .poll(async () =>
        page
          .locator('.preview-frame video')
          .evaluate((element: HTMLVideoElement) => element.currentTime)
      )
      .toBeGreaterThan(0.1);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();

    // Select a destination without displaying the native dialog during automation.
    const projectFile = path.join(directory, 'saved.ocut');
    await desktop.evaluate(({ BrowserWindow }, destination) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once('will-download', (_event, item) =>
        item.setSavePath(destination)
      );
    }, projectFile);
    await page.getByRole('button', { name: 'File', exact: true }).click();
    await page.getByRole('button', { name: /Save project/ }).click();
    await expect
      .poll(async () => {
        try {
          return JSON.parse(await fs.readFile(projectFile, 'utf8')).name;
        } catch {
          return '';
        }
      })
      .toBe('Electron verification');
    const projectBefore = (await state()).project;
    await page.locator('input[type=file][accept=".ocut,.json"]').setInputFiles(projectFile);
    await expect
      .poll(async () => (await state()).project.revision)
      .toBeGreaterThan(projectBefore.revision);

    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await desktop.evaluate(({ dialog }) => {
      dialog.showSaveDialog = async () => ({ canceled: true, filePath: '' });
    });
    const previousJobs = (await state()).jobs.length;
    await page.getByRole('button', { name: 'Export video', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Export video', exact: true })).toBeEnabled();
    expect((await state()).jobs).toHaveLength(previousJobs);
    const chosenFile = path.join(directory, 'My chosen video.mp4');
    await fs.writeFile(chosenFile, 'Existing video');
    await desktop.evaluate(({ dialog }, destination) => {
      dialog.showSaveDialog = async (...args: unknown[]) => {
        const options = args.at(-1) as import('electron').SaveDialogOptions;
        if (!options?.properties?.includes('showOverwriteConfirmation'))
          throw Error('The save dialog must confirm overwrites.');
        return { canceled: false, filePath: destination };
      };
    }, chosenFile);
    await page.getByRole('button', { name: 'Choose save location…', exact: true }).click();
    await expect(page.locator('.export-location')).toContainText(chosenFile);
    await page.getByLabel('Export resolution').selectOption('480');
    await page.getByLabel('Export frame rate').selectOption('24');
    await expect(page.getByLabel('Export bitrate mode')).toHaveValue('standard');
    await page.getByLabel('Export bitrate mode').selectOption('teams');
    await page.getByLabel('Export video bitrate').fill('0');
    await expect(page.getByRole('button', { name: 'Export video', exact: true })).toBeDisabled();
    await page.getByLabel('Export video bitrate').fill('2');
    await expect(page.getByText('Video target: 2.00 Mbps', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Export video', exact: true }).click();
    await expect.poll(async () => (await state()).jobs.length).toBe(previousJobs + 1);
    const job = (await state()).jobs.at(-1)!;
    await expect
      .poll(async () => (await state()).jobs.find((j) => j.id === job.id)?.status, {
        timeout: 30000,
      })
      .toBe('done');
    const exported = (await state()).jobs.find((j) => j.id === job.id)!;
    expect(exported.savedTo).toBe(chosenFile);
    await expect(page.getByRole('dialog')).toContainText(`Saved to ${chosenFile}`);
    expect(await fs.readFile(chosenFile)).toEqual(
      await fs.readFile(path.join(dataDir, 'exports', exported.result!))
    );
    await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
    expect(exported.processing?.encoding).toBe(acceleration.encoding ? 'nvidia' : 'cpu');
    expect(exported.processing?.fallback).toEqual([]);
    const exportFile = path.join(directory, 'download.mp4');
    await desktop.evaluate(({ BrowserWindow }, destination) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once('will-download', (_event, item) =>
        item.setSavePath(destination)
      );
    }, exportFile);
    await page.evaluate((result) => {
      const link = document.createElement('a');
      link.href = `/exports/${result}`;
      link.download = 'desktop-test.mp4';
      link.click();
    }, exported.result!);
    await expect
      .poll(async () => {
        try {
          return (await fs.stat(exportFile)).size;
        } catch {
          return 0;
        }
      })
      .toBeGreaterThan(1000);
    expect(errors).toEqual([]);
    await page.screenshot({ path: 'test-results/electron-editor.png' });
    await desktop.close();
    desktop = undefined;
    expect(
      JSON.parse(await fs.readFile(path.join(dataDir, 'autosave.json'), 'utf8')).cleanExit
    ).toBe(true);
    await expect
      .poll(async () => {
        try {
          await fetch(`${base}/api/state`);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
    desktop = await launch();
    const reopened = await desktop.firstWindow();
    await expect(reopened.getByRole('dialog')).toContainText('Your videos');
    await reopened.locator('.recent-project').filter({ hasText: 'Electron verification' }).click();
    await expect(reopened.getByLabel('Project name', { exact: true })).toHaveValue(
      'Electron verification'
    );
    const restored: EditorState = await reopened.evaluate(async () =>
      (await fetch('/api/state')).json()
    );
    expect(restored.recovered).toBe(false);
    expect(restored.project.clips).toHaveLength(2);
  } catch (error) {
    if (desktop) {
      const failedPage = await desktop.firstWindow();
      console.log('Editor state at failure:', await failedPage.locator('body').innerText());
      await failedPage.screenshot({ path: 'test-results/electron-failure.png' });
    }
    throw error;
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-electron-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('file drops import once anywhere in the editor and preserve timeline media dragging', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-electron-drop-'));
  let desktop: ElectronApplication | undefined;
  try {
    const image = await sharp({
      create: { width: 80, height: 60, channels: 3, background: '#d18354' },
    })
      .png()
      .toBuffer();
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    await expect(page.getByLabel('Project name', { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).toBeHidden();
    const editorURL = page.url();
    const state = async (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
    let uploads = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/media/import') uploads++;
    });
    const files = async (names: string[]) =>
      page.evaluateHandle(
        ({ base64, names }) => {
          const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
          const transfer = new DataTransfer();
          for (const name of names)
            transfer.items.add(new File([bytes], name, { type: 'image/png' }));
          return transfer;
        },
        { base64: image.toString('base64'), names }
      );
    const overlay = page.getByText('Drop files to import', { exact: true });
    const cancelled = await files(['cancelled.png']);
    await page.locator('.library-panel').dispatchEvent('dragenter', { dataTransfer: cancelled });
    await page.getByLabel('Search media').dispatchEvent('dragenter', { dataTransfer: cancelled });
    await page.locator('.library-panel').dispatchEvent('dragleave', { dataTransfer: cancelled });
    await expect(overlay).toBeVisible();
    await page.getByLabel('Search media').dispatchEvent('dragleave', { dataTransfer: cancelled });
    await expect(overlay).toBeHidden();
    expect(uploads).toBe(0);
    await cancelled.dispose();

    const targets = [
      { selector: '.library-top .import-button', names: ['library.png', 'batch.png'] },
      { selector: '.viewer-stage', names: ['preview.png'] },
      { selector: '.track-lane.video', names: ['timeline.png'] },
      { selector: '.app-header', names: ['hidden-library.png'] },
    ];
    let mediaCount = 0;
    for (const [index, target] of targets.entries()) {
      if (index === 3) {
        await page.getByRole('button', { name: 'Hide library', exact: true }).click();
        await expect(page.locator('.library-panel')).toHaveCount(0);
      }
      const transfer = await files(target.names);
      const destination = page.locator(target.selector).first();
      await destination.dispatchEvent('dragenter', { dataTransfer: transfer });
      await destination.dispatchEvent('dragover', { dataTransfer: transfer });
      await expect(overlay).toBeVisible();
      await destination.dispatchEvent('drop', { dataTransfer: transfer });
      await expect(overlay).toBeHidden();
      mediaCount += target.names.length;
      await expect
        .poll(async () => (await state()).project.media.length, { timeout: 20000 })
        .toBe(mediaCount);
      expect(uploads).toBe(index + 1);
      expect(page.url()).toBe(editorURL);
      await expect(page.locator('.library-panel')).toBeVisible();
      for (const name of target.names)
        await expect(page.locator('.media-card').filter({ hasText: name })).toBeVisible();
      await transfer.dispose();
    }
    expect((await state()).project.clips).toHaveLength(1);
    expect((await state()).project.clips[0].name).toBe('timeline.png');
    const mediaId = (await state()).project.media[0].id;
    const internal = await page.evaluateHandle((id) => {
      const transfer = new DataTransfer();
      transfer.setData('application/opencutstudio-media', id);
      return transfer;
    }, mediaId);
    const lane = page.locator('.track-lane.video').first();
    const bounds = (await lane.boundingBox())!;
    await lane.dispatchEvent('dragenter', { dataTransfer: internal });
    await lane.dispatchEvent('dragover', { dataTransfer: internal });
    await expect(overlay).toBeHidden();
    await lane.dispatchEvent('drop', {
      dataTransfer: internal,
      clientX: bounds.x + 96,
      clientY: bounds.y + 10,
    });
    await expect.poll(async () => (await state()).project.clips.length).toBe(2);
    expect((await state()).project.clips[1].mediaId).toBe(mediaId);
    expect((await state()).project.media).toHaveLength(mediaCount);
    expect(uploads).toBe(targets.length);
    await internal.dispose();
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-electron-drop-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('timeline file drops place image batches at the pointer and preserve intrinsic proportions', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-image-drop-'));
  let desktop: ElectronApplication | undefined;
  try {
    const shapes = [
      { name: 'portrait.png', width: 120, height: 240, ratio: 0.5 },
      { name: 'square.png', width: 160, height: 160, ratio: 1 },
      { name: 'wide.png', width: 320, height: 80, ratio: 4 },
      { name: 'oriented.jpg', width: 240, height: 120, ratio: 0.5 },
    ];
    const assets = await Promise.all(
      shapes.map(async (shape) => {
        const image = sharp({
          create: {
            width: shape.width,
            height: shape.height,
            channels: 4,
            background: '#d18354',
          },
        });
        const buffer = shape.name.endsWith('.jpg')
          ? await image.withMetadata({ orientation: 6 }).jpeg().toBuffer()
          : await image.png().toBuffer();
        return { name: shape.name, base64: buffer.toString('base64') };
      })
    );
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    const state = (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
    const transfer = await page.evaluateHandle((assets) => {
      const transfer = new DataTransfer();
      for (const asset of assets) {
        const bytes = Uint8Array.from(atob(asset.base64), (c) => c.charCodeAt(0));
        transfer.items.add(
          new File([bytes], asset.name, {
            type: asset.name.endsWith('.jpg') ? 'image/jpeg' : 'image/png',
          })
        );
      }
      return transfer;
    }, assets);
    const lane = page.locator('.track-lane.video').first();
    const zoom = Number(await page.getByLabel('Timeline zoom', { exact: true }).inputValue());
    await page.locator('.timeline-scroll').evaluate((el) => {
      el.scrollLeft = 80;
    });
    const bounds = (await lane.boundingBox())!;
    await lane.dispatchEvent('drop', {
      dataTransfer: transfer,
      clientX: bounds.x + 4 * zoom,
      clientY: bounds.y + 20,
    });
    await expect.poll(async () => (await state()).project.clips.length, { timeout: 30000 }).toBe(4);
    const imported = await state();
    expect(
      imported.project.clips.map((c) => ({ name: c.name, start: c.start, duration: c.duration }))
    ).toEqual(shapes.map((s, i) => ({ name: s.name, start: 4 + 5 * i, duration: 5 })));
    expect(imported.project.clips.every((c) => c.scale === 100 && c.x === 50 && c.y === 50)).toBe(
      true
    );
    const seekImage = async (index: number) => {
      const time = 5 + index * 5;
      await page.locator('.timeline-scroll').evaluate(
        (el, left) => {
          el.scrollLeft = left;
        },
        (time - 1) * zoom
      );
      const ruler = (await page.locator('.ruler').boundingBox())!;
      await page.mouse.click(ruler.x + time * zoom, ruler.y + 10);
    };
    for (const [index, shape] of shapes.entries()) {
      await seekImage(index);
      const preview = page.locator('.preview-frame').getByAltText(shape.name, { exact: true });
      await expect
        .poll(() =>
          preview.evaluate((el: HTMLImageElement) => {
            const box = el.getBoundingClientRect();
            return box.width / box.height;
          })
        )
        .toBeCloseTo(shape.ratio, 2);
    }
    await page.getByRole('button', { name: 'Lock Video 1', exact: true }).click();
    await lane.dispatchEvent('drop', { dataTransfer: transfer, clientX: bounds.x + 4 * zoom });
    await expect(page.getByRole('alert')).toContainText('unlocked video or audio track');
    expect((await state()).project.media).toHaveLength(4);
    expect((await state()).project.clips).toHaveLength(4);
    await transfer.dispose();
    // Older project files may lack dimensions. Loading the image must still recover its ratio.
    await page.evaluate(async () => {
      const current = await (await fetch('/api/state')).json();
      for (const media of current.project.media) {
        media.width = 0;
        media.height = 0;
      }
      await fetch('/api/project/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(current.project),
      });
    });
    await page.reload();
    await page.locator('.recent-project').first().click();
    for (const [index, shape] of shapes.entries()) {
      await seekImage(index);
      await expect
        .poll(() =>
          page
            .locator('.preview-frame')
            .getByAltText(shape.name, { exact: true })
            .evaluate((el: HTMLImageElement) => {
              const box = el.getBoundingClientRect();
              return box.width / box.height;
            })
        )
        .toBeCloseTo(shape.ratio, 2);
    }
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-image-drop-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('gap trash bin closes split-clip gaps, respects locks, and supports undo and redo', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-gaps-'));
  let desktop: ElectronApplication | undefined;
  try {
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    const source = path.join(directory, 'source.png');
    await sharp({ create: { width: 80, height: 60, channels: 3, background: '#d18354' } })
      .png()
      .toFile(source);
    await page.locator('input[type=file][multiple]').setInputFiles(source);
    const state = (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
    await expect.poll(async () => (await state()).jobs.at(-1)?.status).toBe('done');
    const initial = await state();
    const trackId = initial.project.tracks.find((t) => t.kind === 'video')!.id;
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
    let next = await operate({
      type: 'addClip',
      mediaId: initial.project.media[0].id,
      trackId,
      start: 0,
      duration: 6,
    });
    next = await operate({ type: 'splitClip', clipId: next.project.selectedId, time: 2 });
    const middleId = next.project.selectedId!;
    next = await operate({ type: 'splitClip', clipId: middleId, time: 4 });
    const rightId = next.project.selectedId!;
    await operate({ type: 'deleteClip', clipId: middleId });
    next = await operate({
      type: 'addClip',
      mediaId: initial.project.media[0].id,
      trackId,
      start: 8,
      duration: 2,
    });
    const laterId = next.project.selectedId!;
    next = await operate({ type: 'addText', text: 'Keep this timing', start: 5, duration: 1 });
    const titleId = next.project.selectedId!;
    const gap = page.getByRole('button', {
      name: 'Delete gap on Video 1 at 00:00:02:00',
      exact: true,
    });
    await expect(gap).toBeVisible();
    await expect(page.locator('.track-lane.video .timeline-gap')).toHaveCount(2);
    await operate({ type: 'updateTrack', trackId, patch: { locked: true } });
    await expect(gap).toBeDisabled();
    await operate({ type: 'updateTrack', trackId, patch: { locked: false } });
    await expect(gap).toBeEnabled();
    await page.locator('.ruler').click({ position: { x: 5 * 48, y: 10 } });
    await page.screenshot({ path: 'test-results/timeline-gap.png' });
    await gap.click();
    await expect
      .poll(async () => (await state()).project.clips.find((c) => c.id === rightId)!.start)
      .toBe(2);
    const joined = await state();
    expect(joined.project.clips.find((c) => c.id === rightId)!.in).toBe(4);
    expect(joined.project.clips.find((c) => c.id === laterId)!.start).toBe(6);
    expect(joined.project.clips.find((c) => c.id === titleId)!.start).toBe(5);
    await expect(gap).toHaveCount(0);
    await expect(page.locator('.track-lane.video .timeline-gap')).toHaveCount(1);
    await expect(page.locator('.playhead')).toHaveCSS('left', '144px');
    await page.locator('.timeline-toolbar').getByRole('button', { name: 'Undo', exact: true }).click();
    await expect
      .poll(async () => (await state()).project.clips.find((c) => c.id === rightId)!.start)
      .toBe(4);
    await expect(gap).toBeVisible();
    await page.getByRole('button', { name: 'Redo', exact: true }).click();
    await expect
      .poll(async () => (await state()).project.clips.find((c) => c.id === rightId)!.start)
      .toBe(2);
    await expect(gap).toHaveCount(0);
    // A one-frame gap still has a visible, clickable trash button.
    await operate({ type: 'updateClip', clipId: laterId, patch: { start: 4 + 1 / 30 } });
    const tinyGap = page.getByRole('button', {
      name: 'Delete gap on Video 1 at 00:00:04:00',
      exact: true,
    });
    await expect(tinyGap).toBeVisible();
    expect((await tinyGap.boundingBox())!.width).toBeGreaterThanOrEqual(20);
    await tinyGap.click();
    await expect
      .poll(async () => (await state()).project.clips.find((c) => c.id === laterId)!.start)
      .toBe(4);
    await desktop.close();
    desktop = await launchEditor(directory);
    const reopened = await desktop.firstWindow();
    await reopened.locator('.recent-project').first().click();
    const saved: EditorState = await reopened.evaluate(async () =>
      (await fetch('/api/state')).json()
    );
    expect(saved.project.clips.find((c) => c.id === rightId)!.start).toBe(2);
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-gaps-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('timeline toolbar and shortcuts edit the clip under the playhead without selection', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-tools-'));
  let desktop: ElectronApplication | undefined;
  try {
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    const state = (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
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
    const split = page.getByRole('button', { name: 'Split clip', exact: true });
    const duplicate = page.getByRole('button', { name: 'Duplicate clip', exact: true });
    const remove = page.getByRole('button', { name: 'Delete clip', exact: true });
    const toolbar = page.locator('.timeline-toolbar');
    const undo = toolbar.getByRole('button', { name: 'Undo', exact: true });
    // When a playhead cut is unavailable, the same button toggles the Razor tool.
    const toggleRazor = async () => {
      const before = (await state()).project;
      await split.click();
      await expect(split).toHaveAttribute('title', /Razor mode active/);
      await split.click();
      await expect(split).not.toHaveAttribute('title', /Razor mode active/);
      expect((await state()).project.revision).toBe(before.revision);
    };
    await toggleRazor();
    await expect(undo).toBeDisabled();
    const source = path.join(directory, 'source.png');
    await sharp({ create: { width: 80, height: 60, channels: 3, background: '#d18354' } })
      .png()
      .toFile(source);
    await page.locator('input[type=file][multiple]').setInputFiles(source);
    await expect.poll(async () => (await state()).jobs.at(-1)?.status).toBe('done');
    const initial = await state();
    const trackId = initial.project.tracks.find((t) => t.kind === 'video')!.id;
    await operate({
      type: 'addClip',
      mediaId: initial.project.media[0].id,
      trackId,
      start: 0,
      duration: 6,
    });
    await operate({ type: 'select', clipId: null });
    await expect(duplicate).toBeEnabled();
    await expect(split).toHaveAttribute('title', /Razor tool/);
    await split.click();
    await expect(split).toHaveAttribute('title', /Razor mode active/);
    expect((await state()).project.clips).toHaveLength(1);
    await page.locator('.timeline-clip').click();
    const durations = async () => (await state()).project.clips.map((clip) => clip.duration);
    await expect.poll(durations).toEqual([3, 3]);
    await split.click(); // Leave Razor mode before testing the playhead action.
    await undo.click();
    await expect.poll(durations).toEqual([6]);
    await operate({ type: 'select', clipId: null });
    const zoom = Number(await page.getByLabel('Timeline zoom', { exact: true }).inputValue());
    await page.locator('.ruler').click({ position: { x: 2 * zoom, y: 10 } });
    await expect(split).toHaveAttribute('title', /Split at playhead/);
    await split.click();
    await expect.poll(durations).toEqual([2, 4]);
    await operate({ type: 'select', clipId: null });
    await duplicate.click();
    await expect.poll(async () => (await state()).project.clips.length).toBe(3);
    await operate({ type: 'select', clipId: null });
    await remove.click();
    await expect.poll(async () => (await state()).project.clips.length).toBe(2);
    await undo.click();
    await expect.poll(async () => (await state()).project.clips.length).toBe(3);
    await toolbar.getByRole('button', { name: 'Redo', exact: true }).click();
    await expect.poll(async () => (await state()).project.clips.length).toBe(2);
    await page.locator('.ruler').click({ position: { x: zoom, y: 10 } });
    await page.getByRole('button', { name: 'Selection tool', exact: true }).click();
    await expect.poll(async () => (await state()).project.selectedId).not.toBeNull();
    await operate({ type: 'select', clipId: null });
    await operate({ type: 'updateTrack', trackId, patch: { locked: true } });
    await expect(duplicate).toBeDisabled();
    await expect(remove).toBeDisabled();
    await expect(remove).toHaveAttribute('title', 'Unlock this track to edit its clips');
    await toggleRazor();
    await page.keyboard.press('s');
    await page.keyboard.press('Delete');
    expect((await state()).project.clips).toHaveLength(2);
    await operate({ type: 'updateTrack', trackId, patch: { locked: false } });
    await expect(split).toHaveAttribute('title', /Split at playhead/);
    await page.keyboard.press('s');
    await expect.poll(async () => (await state()).project.clips.length).toBe(3);
    await operate({ type: 'select', clipId: null });
    await page.keyboard.press('Control+d');
    await expect.poll(async () => (await state()).project.clips.length).toBe(4);
    await operate({ type: 'select', clipId: null });
    await page.keyboard.press('Delete');
    await expect.poll(async () => (await state()).project.clips.length).toBe(3);
    const snap = page.getByRole('button', { name: 'Toggle snapping', exact: true });
    await expect(snap).toHaveAttribute('aria-pressed', 'true');
    await snap.click();
    await expect(snap).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('n');
    await expect(snap).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({ path: 'test-results/timeline-tools.png' });
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-tools-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('fullscreen preview keeps its exit button and scrollable timeline, then restores the editor', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-fullscreen-'));
  let desktop: ElectronApplication | undefined;
  try {
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    await page.evaluate(async () => {
      const response = await fetch('/api/operation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'addText',
          text: 'Fullscreen preview',
          start: 0,
          duration: 120,
        }),
      });
      if (!response.ok) throw Error(await response.text());
    });
    await expect(page.locator('.timeline-clip')).toHaveCount(1);
    const fullscreen = () => page.evaluate(() => document.fullscreenElement?.className ?? null);
    const timeline = page.getByRole('region', { name: 'Timeline tracks', exact: true });
    const horizontal = () => timeline.evaluate((el) => el.scrollLeft);
    await page.getByRole('button', { name: 'Expand preview', exact: true }).click();
    await expect.poll(fullscreen).toBe('app-shell');
    const exit = page.getByRole('button', { name: 'Exit fullscreen preview', exact: true });
    await expect(exit).toBeVisible();
    await expect(page.locator('.app-header')).toBeHidden();
    await expect(page.locator('.library-panel')).toBeHidden();
    await expect(page.locator('.inspector')).toBeHidden();
    await expect(timeline).toBeVisible();
    await timeline.hover();
    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, 500);
    await page.keyboard.up('Shift');
    await expect.poll(horizontal).toBeGreaterThan(0);
    await timeline.evaluate((el) => {
      el.scrollLeft = 0;
    });
    await page.evaluate(async () => {
      for (let index = 0; index < 8; index++) {
        const response = await fetch('/api/operation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'addTrack', kind: 'video' }),
        });
        if (!response.ok) throw Error(await response.text());
      }
    });
    await expect(page.locator('.track-header')).toHaveCount(11);
    await timeline.hover();
    await page.mouse.wheel(0, 300);
    await expect
      .poll(() => page.locator('.timeline-body').evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);
    await page.screenshot({ path: 'test-results/fullscreen-preview.png' });
    await exit.click();
    await expect.poll(fullscreen).toBeNull();
    await expect(page.getByRole('button', { name: 'Expand preview', exact: true })).toBeVisible();
    await expect(page.locator('.app-header')).toBeVisible();
    await expect(page.locator('.library-panel')).toBeVisible();
    await expect(page.locator('.inspector')).toBeVisible();
    await page.getByRole('button', { name: 'Expand preview', exact: true }).click();
    await expect(exit).toBeVisible();
    await page.keyboard.press('Escape');
    await expect.poll(fullscreen).toBeNull();
    await expect(page.getByRole('button', { name: 'Expand preview', exact: true })).toBeVisible();
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-fullscreen-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('first launch creates the complete sample using bundled media', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-electron-demo-'));
  let desktop: ElectronApplication | undefined;
  try {
    desktop = await launchEditor(directory, false);
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('Coastline', {
      timeout: 60000,
    });
    const state: EditorState = await page.evaluate(async () => (await fetch('/api/state')).json());
    expect(state.project.media).toHaveLength(4);
    expect(state.project.clips).toHaveLength(6);
    expect(state.ffmpegAvailable).toBe(true);
    await page.screenshot({ path: 'test-results/electron-demo.png' });
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-electron-demo-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('startup projects, named folders, isolated edits and media survive switching and restart', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-projects-'));
  let desktop: ElectronApplication | undefined;
  try {
    desktop = await launchEditor(directory);
    let page = await desktop.firstWindow();
    await expect(page.getByRole('dialog')).toContainText('Your videos');
    await page.getByRole('button', { name: 'New project', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Create project', exact: true })).toBeDisabled();
    await desktop.evaluate(({ dialog }) => {
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    });
    await page.getByRole('button', { name: 'Choose project location…', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Choose project location…', exact: true })
    ).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Create project', exact: true })).toBeDisabled();
    await desktop.evaluate(({ dialog }, parent) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [parent] });
    }, directory);
    await page.getByRole('button', { name: 'Choose project location…', exact: true }).click();
    await page.getByLabel('New project name').fill('First project');
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('First project');
    const state = (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
    const firstId = (await state()).project.id;
    const connectionToken = await page.evaluate(
      async () => (await (await fetch('/api/connection')).json()).token
    );
    const firstFolder = path.join(directory, 'First project');
    expect((await fs.readdir(firstFolder)).sort()).toEqual(
      ['autosave.json', 'catalog.json', 'demo-initialized', 'exports', 'media', 'temp'].sort()
    );
    const image = path.join(directory, 'original.png');
    await sharp({ create: { width: 80, height: 60, channels: 3, background: '#d18354' } })
      .png()
      .toFile(image);
    await page.locator('input[type=file][multiple]').setInputFiles(image);
    await expect.poll(async () => (await state()).jobs.at(-1)?.status).toBe('done');
    await page.locator('.media-card').filter({ hasText: 'original.png' }).dblclick();
    await expect.poll(async () => (await state()).project.clips.length).toBe(1);
    const firstMedia = (await state()).project.media[0];
    expect((await fs.stat(path.join(firstFolder, 'media', firstMedia.file))).size).toBeGreaterThan(
      0
    );
    const showProjects = async () => {
      await page.getByRole('button', { name: 'File', exact: true }).click();
      await page.getByRole('button', { name: 'Open project', exact: false }).click();
      await expect(page.getByRole('dialog')).toContainText('Your videos');
    };
    await showProjects();
    await page.getByRole('button', { name: 'New project', exact: true }).click();
    await page.getByLabel('New project name').fill('../escape');
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('without special filename characters');
    expect((await state()).project.id).toBe(firstId);
    await page.getByLabel('New project name').fill('First project');
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('already exists');
    await page.getByLabel('New project name').fill('Second project');
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('Second project');
    const secondId = (await state()).project.id;
    expect(secondId).not.toBe(firstId);
    expect((await state()).project.media).toHaveLength(0);
    expect((await state()).project.clips).toHaveLength(0);
    expect((await state()).canUndo).toBe(false);
    await showProjects();
    await page.locator('.recent-project').filter({ hasText: 'First project' }).click();
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('First project');
    expect((await state()).project.clips).toHaveLength(1);
    expect((await state()).project.media[0].id).toBe(firstMedia.id);
    expect((await state()).canUndo).toBe(true);
    await expect(page.locator('.preview-frame img').first()).toBeVisible();
    await page.screenshot({ path: 'test-results/project-switch-editor.png' });
    await desktop.close();
    desktop = await launchEditor(directory, true, true);
    page = await desktop.firstWindow();
    await expect(page.getByRole('dialog')).toContainText('Your videos');
    expect(
      await page.evaluate(async () => (await (await fetch('/api/connection')).json()).token)
    ).toBe(connectionToken);
    await expect(
      page.locator('.recent-project').filter({ hasText: 'First project' })
    ).toBeVisible();
    await expect(
      page.locator('.recent-project').filter({ hasText: 'Second project' })
    ).toBeVisible();
    await page.screenshot({ path: 'test-results/project-startup.png' });
    await page.locator('.recent-project').filter({ hasText: 'Second project' }).click();
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('Second project');
    expect((await state()).project.id).toBe(secondId);
    expect((await state()).project.clips).toHaveLength(0);
    await showProjects();
    await page.locator('.recent-project').filter({ hasText: 'First project' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    expect((await state()).project.id).toBe(firstId);
    expect((await state()).project.clips).toHaveLength(1);
    expect((await state()).recovered).toBe(false);
    // Disconnected drives are visible but cannot be selected.
    await fs.rename(path.join(directory, 'Second project'), path.join(directory, 'Disconnected'));
    await showProjects();
    await expect(
      page.locator('.recent-project').filter({ hasText: 'Second project' })
    ).toBeDisabled();
    await expect(page.getByRole('dialog')).toContainText('Drive unavailable');
    // A copied folder may share a project ID but have an older revision.
    const copiedFolder = path.join(directory, 'Earlier version');
    await fs.cp(firstFolder, copiedFolder, { recursive: true });
    const copiedAutosave = path.join(copiedFolder, 'autosave.json');
    const saved = JSON.parse(await fs.readFile(copiedAutosave, 'utf8'));
    saved.project.name = 'Earlier version';
    saved.project.revision = 0;
    saved.project.clips = [];
    saved.project.selectedId = null;
    saved.undo = [];
    saved.redo = [];
    saved.cleanExit = true;
    await fs.writeFile(copiedAutosave, JSON.stringify(saved));
    await desktop.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, copiedFolder);
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.getByRole('button', { name: 'Open another project folder…', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('Earlier version');
    expect((await state()).project.id).toBe(firstId);
    expect((await state()).project.clips).toHaveLength(0);
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-projects-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});

test('native media picker and every export preset use managed originals and format-specific save dialogs', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-native-formats-'));
  let desktop: ElectronApplication | undefined;
  try {
    const source = path.join(directory, 'native.mkv');
    await promisify(execFile)(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=320x180:r=24:d=0.5',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=0.5',
        '-c:v',
        'ffv1',
        '-c:a',
        'pcm_s16le',
        source,
      ],
      { windowsHide: true }
    );
    const image = path.join(directory, 'native.tiff');
    await sharp({ create: { width: 120, height: 80, channels: 3, background: '#d18354' } })
      .tiff()
      .toFile(image);
    const original = await fs.readFile(source);
    desktop = await launchEditor(directory);
    const page = await desktop.firstWindow();
    await page.locator('.recent-project').first().click();
    const state = (): Promise<EditorState> =>
      page.evaluate(async () => (await fetch('/api/state')).json());
    await desktop.evaluate(
      ({ dialog }, paths) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
      },
      [source, image]
    );
    let uploaded = false;
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/media/import') uploaded = true;
    });
    await page.locator('.library-top .import-button').click();
    await expect.poll(async () => (await state()).project.media.length).toBe(2);
    await expect
      .poll(async () => (await state()).project.media.every((m) => m.preparation === 'ready'), {
        timeout: 20000,
      })
      .toBe(true);
    expect(uploaded).toBe(false);
    expect((await state()).project.media[0].proxy).toBeTruthy();
    expect(await fs.readFile(source)).toEqual(original);
    await page.locator('.media-card').first().dblclick();
    await expect.poll(async () => (await state()).project.clips.length).toBe(1);
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    for (const [preset, extension] of [
      ['mp4', 'mp4'],
      ['hevc', 'mp4'],
      ['webm', 'webm'],
      ['mov', 'mov'],
      ['wav', 'wav'],
    ] as const) {
      await page.getByLabel('Export format', { exact: true }).selectOption(preset);
      if (preset === 'wav') {
        await expect(page.getByLabel('Export resolution')).toBeHidden();
        await expect(page.getByLabel('Export quality')).toBeHidden();
      } else {
        await page.getByLabel('Export resolution').selectOption('480');
        await expect(page.getByText('Output: 854 × 480 pixels')).toBeVisible();
        if (preset === 'mov') await expect(page.getByLabel('Export quality')).toBeHidden();
      }
      const destination = path.join(directory, 'native-' + preset + '.' + extension);
      await desktop.evaluate(
        ({ dialog }, { destination, extension }) => {
          dialog.showSaveDialog = async (...args: unknown[]) => {
            const options = args.at(-1) as import('electron').SaveDialogOptions;
            if (options.filters?.[0].extensions[0] !== extension)
              throw Error('Incorrect save-dialog filter');
            if (!options.defaultPath?.endsWith('.' + extension))
              throw Error('Incorrect default extension');
            return { canceled: false, filePath: destination };
          };
        },
        { destination, extension }
      );
      const previousExports = (await state()).jobs.filter((j) => j.kind === 'export').length;
      await page
        .getByRole('button', {
          name: preset === 'wav' ? 'Export audio' : 'Export video',
          exact: true,
        })
        .click();
      await expect
        .poll(async () => (await state()).jobs.filter((j) => j.kind === 'export').length)
        .toBe(previousExports + 1);
      const jobId = (await state()).jobs.filter((j) => j.kind === 'export').at(-1)!.id;
      await expect
        .poll(async () => (await state()).jobs.find((j) => j.id === jobId)?.status, {
          timeout: 30000,
        })
        .toBe('done');
      const exported = (await state()).jobs.find((j) => j.id === jobId)!;
      expect(exported.savedTo).toBe(destination);
      expect((await fs.stat(destination)).size).toBeGreaterThan(100);
      const download = await page.request.get(
        new URL('/exports/' + exported.result, page.url()).href
      );
      expect(download.ok()).toBe(true);
      expect(download.headers()['content-disposition']).toContain('.' + extension);
    }
    await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByLabel('Media processing', { exact: true }).selectOption('cpu');
    await expect.poll(async () => (await state()).acceleration.mode).toBe('cpu');
    await expect(page.getByLabel('NVIDIA device', { exact: true })).toBeDisabled();
  } finally {
    await desktop?.close();
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-native-formats-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});
