// 3D model files, their textures, thumbnails and Blender conversions from a real server on a random port, with
// made-up models only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { startServer } from '../src/main.ts';
import { cleanupStack } from './cleanup.ts';
import { asciiStl, blendFile, glbTriangle, gltfWithSidecars, png, threeMf } from './model-fixtures.ts';
import { hasFfmpeg, jpegBytes } from './photo-fixtures.ts';

const hasBlender = spawnSync('blender', ['--background', '--factory-startup', '--version'], { stdio: 'ignore', timeout: 60000 }).status === 0;

function request(base: string, url: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const raw = Buffer.isBuffer(opts.body);
    const req = http.request(base + url, {
      method: opts.method ?? 'GET',
      headers: { 'X-Requested-With': 'test', ...(raw ? {} : { 'Content-Type': 'application/json' }), ...opts.headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(opts.body === undefined ? undefined : raw ? opts.body : JSON.stringify(opts.body));
  });
}

/** The colour of one pixel of a JPEG, decoded by ffmpeg. */
function pixel(file: string, x: number, y: number) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', `format=rgb24,crop=2:2:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  return [...r.stdout.subarray(0, 3)];
}

test('models are served with the files beside them, and nothing else from the disk', { skip: !hasFfmpeg }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-api-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'Models');
  const ships = path.join(root, 'Ships');
  fs.mkdirSync(path.join(ships, 'textures'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Prints'), { recursive: true });
  const { gltf, bin } = gltfWithSidecars();
  fs.writeFileSync(path.join(ships, 'raft.gltf'), gltf);
  fs.writeFileSync(path.join(ships, 'scene.bin'), bin);
  fs.writeFileSync(path.join(ships, 'textures', 'wood.png'), png(4, 4, [120, 80, 40, 255]));
  fs.writeFileSync(path.join(ships, 'notes.txt'), 'not for the viewer');
  fs.writeFileSync(path.join(tmp, 'secret.png'), png(2, 2, [0, 0, 0, 255]));
  fs.symlinkSync(path.join(tmp, 'secret.png'), path.join(ships, 'link.png'));
  fs.writeFileSync(path.join(root, 'Prints', 'bracket.stl'), asciiStl());
  fs.writeFileSync(path.join(root, 'Prints', 'clip.3mf'), threeMf(png(32, 32, [0, 200, 0, 255])));
  const thumb = { width: 64, height: 64, top: [255, 0, 0, 255] as [number, number, number, number], bottom: [0, 0, 255, 255] as [number, number, number, number] };
  fs.writeFileSync(path.join(root, 'scene.blend'), zlib.zstdCompressSync(blendFile({ header: 'v5', thumb })));

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const json = async (url: string, opts = {}) => JSON.parse((await request(base, url, opts)).body.toString());

  const lib = await json('/api/libraries', { method: 'POST', body: { name: 'Models', type: 'models', paths: [root] } });
  assert.equal(lib.type, 'models');
  await app.scanner.idle();
  const { models } = await json(`/api/libraries/${lib.id}/models`);
  const byName = Object.fromEntries(models.map((m: any) => [m.name, m]));
  assert.deepEqual(Object.keys(byName).sort(), ['bracket.stl', 'clip.3mf', 'raft.gltf', 'scene.blend']);
  const raft = byName['raft.gltf'];

  // The model and the files it names, by the relative paths it uses.
  const own = await request(base, raft.view);
  assert.equal(own.status, 200);
  assert.equal(own.headers['content-type'], 'model/gltf+json');
  assert.equal(own.body.toString(), gltf);
  const files = `/api/models/${raft.id}/files`;
  assert.deepEqual((await request(base, `${files}/scene.bin`)).body, bin);
  const texture = await request(base, `${files}/textures/wood.png`);
  assert.equal(texture.status, 200);
  assert.equal(texture.headers['content-type'], 'image/png');
  assert.equal((await request(base, `${files}/textures%2Fwood.png`)).status, 200);
  // Only the last part may differ in case, unless the disk itself ignores case, as Windows does.
  const shouted = await request(base, `${files}/TEXTURES/WOOD.PNG`);
  if (fs.existsSync(path.join(ships, 'TEXTURES'))) assert.deepEqual(shouted.body, texture.body);
  else assert.equal(shouted.status, 404, 'only the last part may differ in case');
  assert.equal((await request(base, `${files}/textures/WOOD.PNG`)).status, 200);

  // Nothing else: other kinds of file, files above the folder, links out of it.
  for (const url of [
    `${files}/notes.txt`, `${files}/..%2F..%2Fsecret.png`, `${files}/%2e%2e/%2e%2e/secret.png`, `${files}/../../secret.png`,
    `${files}/${encodeURIComponent(path.join(tmp, 'secret.png'))}`, `${files}/link.png`, `${files}/missing.png`,
    `/api/models/${byName['bracket.stl'].id}/files/scene.bin`, `/api/models/999/files/raft.gltf`,
  ]) {
    const r = await request(base, url);
    // 400 when the server refuses the address itself, 404 when the file isn't one the model may read.
    assert.ok(r.status === 404 || r.status === 400, `${url}: ${r.status}`);
    assert.ok(!r.body.includes(Buffer.from('IHDR')), `${url} sends no picture`);
  }

  const download = await request(base, `/api/models/${raft.id}/download`);
  assert.equal(download.status, 200);
  assert.match(String(download.headers['content-disposition']), /^attachment; filename\*=UTF-8''raft\.gltf$/);
  assert.equal((await request(base, `/api/models/${raft.id}/view.glb`)).status, 404, 'only Blender files are converted');

  // Thumbnails: from the preview a Blender or 3MF file carries, the right way up.
  const blendThumb = await request(base, byName['scene.blend'].thumb);
  assert.equal(blendThumb.status, 200);
  assert.equal(blendThumb.headers['content-type'], 'image/jpeg');
  const saved = path.join(tmp, 'blend-thumb.jpg');
  fs.writeFileSync(saved, blendThumb.body);
  const [top, bottom] = [pixel(saved, 30, 4), pixel(saved, 30, 58)];
  assert.ok(top[0] > 200 && top[2] < 60, `the top is red: ${top}`);
  assert.ok(bottom[2] > 200 && bottom[0] < 60, `the bottom is blue: ${bottom}`);
  const mfThumb = await request(base, byName['clip.3mf'].thumb);
  assert.equal(mfThumb.status, 200);
  assert.equal(mfThumb.body[0], 0xff);
  assert.equal((await json(`/api/models/${byName['clip.3mf'].id}`)).hasThumb, true);

  // Others are drawn by a browser, which sends either a static JPEG or a turntable frame sequence for a GIF.
  const stl = byName['bracket.stl'];
  assert.equal((await request(base, stl.thumb)).status, 404);
  assert.equal((await request(base, `${stl.thumb}&animated=1`)).status, 404);
  assert.equal((await json(`/api/models/${stl.id}`)).hasThumb, false);
  const picture = jpegBytes(tmp, 64, 64, 'green');
  const put = (body: Buffer, type = 'image/jpeg') => request(base, `/api/models/${stl.id}/thumb`, { method: 'PUT', body, headers: { 'Content-Type': type } });
  assert.equal((await put(Buffer.from('<svg onload=alert(1)>'))).status, 400, 'only a JPEG');
  assert.equal((await put(Buffer.from('not a gif'), 'image/gif')).status, 400, 'only a GIF');
  assert.equal((await put(Buffer.from('not frames'), 'video/x-motion-jpeg')).status, 400, 'only JPEG frames');
  assert.equal((await put(picture, 'image/svg+xml')).status, 415);
  assert.equal((await put(Buffer.concat([picture, Buffer.alloc(1024 * 1024)]))).status, 413, 'at most 1 MB');
  assert.equal((await request(base, `/api/models/999/thumb`, { method: 'PUT', body: picture, headers: { 'Content-Type': 'image/jpeg' } })).status, 404);
  assert.equal((await put(picture)).status, 200);
  const drawn = await request(base, stl.thumb);
  assert.equal(drawn.status, 200);
  assert.deepEqual(drawn.body, picture);
  assert.equal(drawn.headers['cache-control'], 'private, max-age=604800, immutable');
  assert.equal((await json(`/api/models/${stl.id}`)).hasThumb, true);

  // Marking a model with an existing thumbnail as failed is ignored; marking one without shifts the folder cover until uploaded.
  assert.equal((await request(base, `/api/models/${stl.id}/thumb-failed`, { method: 'POST' })).status, 200);
  assert.equal((await request(base, `/api/models/${raft.id}/thumb-failed`, { method: 'POST' })).status, 200);
  assert.equal((await request(base, `/api/models/999/thumb-failed`, { method: 'POST' })).status, 404);

  // Turntable frames (concatenated JPEGs) produce a looping GIF served on ?animated=1, and also populate the static JPEG.
  const frameA = jpegBytes(tmp, 64, 64, 'red');
  const frameB = jpegBytes(tmp, 64, 64, 'blue');
  const mjpeg = Buffer.concat([frameA, frameB, frameA, frameB]);
  assert.equal((await request(base, `${stl.thumb}&animated=1`, { method: 'HEAD' })).status, 404);
  assert.equal((await put(mjpeg, 'video/x-motion-jpeg')).status, 200);
  const gifHead = await request(base, `${stl.thumb}&animated=1`, { method: 'HEAD' });
  assert.equal(gifHead.status, 200);
  assert.equal(gifHead.headers['content-type'], 'image/gif');
  assert.equal(gifHead.body.length, 0);
  const gif = await request(base, `${stl.thumb}&animated=1`);
  assert.equal(gif.status, 200);
  assert.equal(gif.headers['content-type'], 'image/gif');
  assert.equal(gif.body.subarray(0, 6).toString('latin1'), 'GIF89a');
  assert.equal(gif.headers['cache-control'], 'private, max-age=604800, immutable');
  // A model without a static JPEG yet also gets frame 0 as its static thumbnail from the turntable upload.
  assert.equal((await request(base, `/api/models/${raft.id}/thumb`, { method: 'PUT', body: mjpeg, headers: { 'Content-Type': 'video/x-motion-jpeg' } })).status, 200);
  assert.equal((await request(base, `${raft.thumb}&animated=1`)).headers['content-type'], 'image/gif');
  assert.equal((await request(base, raft.thumb)).headers['content-type'], 'image/jpeg');

  // A model that changes or goes away takes its cached thumbnails (JPEG and GIF) with it.
  const cache = path.join(tmp, 'data', 'cache', 'models');
  assert.equal(fs.readdirSync(cache).filter((n) => n.startsWith(`${stl.id}-`)).length, 2);
  fs.rmSync(path.join(root, 'Prints', 'bracket.stl'));
  await json(`/api/libraries/${lib.id}/scan`, { method: 'POST', body: {} });
  await app.scanner.idle();
  for (let i = 0; i < 50 && fs.readdirSync(cache).some((n) => n.startsWith(`${stl.id}-`)); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fs.readdirSync(cache).filter((n) => n.startsWith(`${stl.id}-`)), []);
  assert.equal((await request(base, stl.thumb)).status, 404);
  assert.equal((await request(base, `${stl.thumb}&animated=1`)).status, 404);

  assert.equal((await request(base, `/api/libraries/${lib.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await request(base, `/api/models/${raft.id}`)).status, 404);
});

test('Blender files open in 3D through Blender, and say so when there is none', { skip: (!hasBlender || !hasFfmpeg) && 'needs Blender and ffmpeg' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-blender-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'Models');
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'cube.blend');
  // Blender's starting scene (a cube), saved by Blender itself.
  const made = spawnSync('blender', [
    '--background', '--factory-startup', '-noaudio', '--python-expr', `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(file)})`,
  ], { timeout: 120000 });
  assert.equal(made.status, 0, made.stderr.toString());
  assert.ok(fs.existsSync(file));

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const json = async (url: string, opts = {}) => JSON.parse((await request(base, url, opts)).body.toString());
  const lib = await json('/api/libraries', { method: 'POST', body: { name: 'Models', type: 'models', paths: [root] } });
  await app.scanner.idle();
  const [cube] = (await json(`/api/libraries/${lib.id}/models`)).models;
  assert.equal(cube.format, 'blend');
  assert.equal((await request(base, cube.thumb)).status, 404, 'saved from a script, so it has no preview');

  // With no Blender to be found, the viewer is told so.
  assert.equal((await request(base, '/api/settings', { method: 'PUT', body: { blenderPath: path.join(tmp, 'no-blender') } })).status, 200);
  assert.equal((await json(`/api/models/${cube.id}`)).canView, false);
  const refused = await request(base, cube.view);
  assert.equal(refused.status, 415);
  assert.match(JSON.parse(refused.body.toString()).error, /Install Blender/);

  assert.equal((await request(base, '/api/settings', { method: 'PUT', body: { blenderPath: '' } })).status, 200);
  assert.equal((await json(`/api/models/${cube.id}`)).canView, true);
  const glb = await request(base, cube.view);
  assert.equal(glb.status, 200, glb.body.toString().slice(0, 200));
  assert.equal(glb.headers['content-type'], 'model/gltf-binary');
  assert.equal(glb.body.toString('latin1', 0, 4), 'glTF');
  assert.match(glb.body.toString('latin1', 20, 20 + glb.body.readUInt32LE(12)), /"meshes"/);
  const started = Date.now();
  assert.equal((await request(base, cube.view)).status, 200);
  assert.ok(Date.now() - started < 1000, 'the conversion is kept');
});

test('a whole-computer 3D models library needs no folders', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-whole-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  // Pause scanning first: this test must never walk the real disk.
  app.scanner.setPaused(true);
  cleanup.defer(() => app.scanner.stop());
  const made = await request(base, '/api/libraries', { method: 'POST', body: { name: 'Everything', type: 'models', wholeComputer: true } });
  assert.equal(made.status, 200, made.body.toString());
  const lib = JSON.parse(made.body.toString());
  assert.deepEqual([lib.type, lib.wholeComputer, lib.paths], ['models', true, []]);
  assert.equal((await request(base, '/api/libraries', { method: 'POST', body: { name: 'X', type: 'music', paths: [tmp] } })).status, 400);
});
