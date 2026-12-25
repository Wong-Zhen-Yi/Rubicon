import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import sharp from 'sharp';
import { photoSchema, screenshotSchema } from '../shared/photo.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocs-photo-tests-'));
Object.assign(process.env, {
  VIDEO_EDITOR_DATA_DIR: root,
  VIDEO_EDITOR_ALLOW_RECORDING: '0',
  VIDEO_EDITOR_NO_DEMO: '1',
  VIDEO_EDITOR_ACCELERATION: 'cpu',
});
const { renderPhoto } = await import('../server/photos.js');
const { startEditorServer } = await import('../server/app.js');
after(() => fs.rm(root, { recursive: true, force: true }));

test('photo transformations use upright pixel coordinates, crop before rotating and preserve transparency', async () => {
  const file = path.join(root, 'fixture.png');
  const raw = Buffer.from([
    255, 0, 0, 255, 0, 255, 0, 150, 0, 0, 255, 100, 200, 100, 70, 255, 100, 100, 0, 200, 0, 50, 210,
    255,
  ]);
  await sharp(raw, { raw: { width: 3, height: 2, channels: 4 } })
    .png()
    .toFile(file);
  const initial = await fs.readFile(file);
  const options = photoSchema.parse({
    mediaId: 'fixture',
    crop: { left: 1, top: 0, width: 2, height: 1 },
    flipX: true,
    rotate: 90,
  });
  const { result, width, height } = await renderPhoto(file, options);
  assert.deepEqual([width, height], [1, 2]);
  const output = await result.toBuffer();
  assert.deepEqual(
    await sharp(output).raw().toBuffer(),
    Buffer.from([0, 0, 255, 100, 0, 255, 0, 150])
  );
  const adjusted = await renderPhoto(file, {
    ...options,
    saturation: -100,
    brightness: 8,
    contrast: -20,
  });
  const pixels = await sharp(await adjusted.result.toBuffer())
    .raw()
    .toBuffer();
  assert.equal(pixels[3], 100);
  assert.ok(Math.abs(pixels[0] - pixels[2]) < 3);
  assert.deepEqual(await fs.readFile(file), initial);
  await assert.rejects(
    renderPhoto(file, { ...options, crop: { left: 2, top: 0, width: 2, height: 1 } }),
    /outside/
  );
  await assert.rejects(renderPhoto(file, { ...options, width: 16384 }), /Reduce/);
  assert.equal(photoSchema.safeParse({ mediaId: 'm', rotate: 35 }).success, false);
  assert.equal(screenshotSchema.safeParse({ source: 'desktop', delay: 15 }).success, false);
});

test('authenticated CLI and MCP save project frames and independent edits without permitting screen capture or overwrites', async () => {
  const server = await startEditorServer({ port: 0 });
  try {
    const cli = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['scripts/photo.mjs', ...args],
        { env: { ...process.env, VIDEO_EDITOR_MCP_URL: server.url + '/mcp' } }
      );
      return JSON.parse(stdout);
    };
    const post = (url: string, body: object) =>
      fetch(server.url + url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await post('/api/photos/screenshot', { source: 'desktop' })).status, 401);
    await assert.rejects(cli('screenshot', '--source', 'desktop'));
    await assert.rejects(cli('edit', '--id', 'unknown'), /still image/);
    const response = await post('/api/operation', {
      type: 'addText',
      start: 0,
      duration: 2,
      text: 'OpenCutStudio',
    });
    assert.ok(response.ok);
    const { project } = await response.json();
    const original = await cli('screenshot', '--source', 'timeline', '--time', '1');
    assert.equal(original.media.width, project.settings.width);
    const before = await fs.readFile(original.file);
    const stats = await sharp(before).stats();
    assert.ok(stats.channels[0].max > 100, 'The screenshot should include the title');
    const args = [
      'edit',
      '--id',
      original.mediaId,
      '--width',
      '256',
      '--output',
      path.join(root, 'copy.jpg'),
    ];
    const edited = await cli(...args);
    assert.notEqual(edited.mediaId, original.mediaId);
    assert.equal((await sharp(edited.output).metadata()).width, 256);
    assert.equal((await sharp(edited.output).metadata()).format, 'jpeg');
    await assert.rejects(cli(...args), /EEXIST/);
    assert.deepEqual(await fs.readFile(original.file), before);
    assert.deepEqual(await fs.readdir(path.join(root, 'temp')), []);
  } finally {
    await server.close();
  }
});
