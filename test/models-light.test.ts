// Lighter copies of big GLB files, and Blender files shown from the GLB exported beside them, with made-up models.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { writeLightGlb } from '../src/media/glb-light.ts';
import { chrome, openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { cleanupStack } from './cleanup.ts';
import { blendFile, glbTextured, glbTriangle, noisePng, png } from './model-fixtures.ts';
import { hasFfmpeg } from './photo-fixtures.ts';

function parse(glb: Buffer) {
  assert.equal(glb.toString('latin1', 0, 4), 'glTF');
  assert.equal(glb.readUInt32LE(8), glb.length, 'the header gives the real length');
  const n = glb.readUInt32LE(12);
  const json = JSON.parse(glb.toString('utf8', 20, 20 + n));
  assert.equal(glb.readUInt32LE(20 + n), glb.length - 28 - n);
  assert.equal(json.buffers[0].byteLength, glb.length - 28 - n);
  const view = (i: number) => glb.subarray(28 + n + (json.bufferViews[i].byteOffset ?? 0)).subarray(0, json.bufferViews[i].byteLength);
  return { json, view };
}

function imageInfo(dir: string, data: Buffer) {
  const file = path.join(dir, 'probe.img');
  fs.writeFileSync(file, data);
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height,pix_fmt', '-of', 'csv=p=0', file]);
  return r.stdout.toString().trim();
}

test('a light copy shrinks textures and leaves the rest of the model alone', { skip: !hasFfmpeg && 'needs ffmpeg' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-glb-light-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = async (glb: Buffer) => {
    const [src, out] = [path.join(dir, 'in.glb'), path.join(dir, 'out.glb')];
    fs.rmSync(out, { force: true });
    fs.writeFileSync(src, glb);
    return (await writeLightGlb('ffmpeg', src, out)) ? fs.readFileSync(out) : null;
  };

  const original = glbTextured(noisePng(2560, 64), { clips: ['Walk', 'Run'] });
  const small = await make(original);
  assert.ok(small && small.length < original.length);
  const [a, b] = [parse(original), parse(small)];
  assert.equal(imageInfo(dir, b.view(1)), 'mjpeg,2048,51,yuvj444p');
  assert.equal(b.json.images[0].mimeType, 'image/jpeg');
  assert.equal(b.json.asset.extras.rubiconLight, true);
  for (const i of [0, 2, 3, 4]) assert.deepEqual(b.view(i), a.view(i), `data ${i} is untouched`);
  for (const key of ['accessors', 'meshes', 'materials', 'animations']) assert.deepEqual(b.json[key], a.json[key]);

  const glass = await make(glbTextured(noisePng(2560, 64, true), { alphaMode: 'BLEND' }));
  assert.match(imageInfo(dir, parse(glass!).view(1)), /^png,2048,51,rgba/, 'transparency is kept');

  const flat = await make(glbTextured(png(4096, 32, [90, 90, 90, 255])));
  assert.match(imageInfo(dir, parse(flat!).view(1)), /^mjpeg,2048,16/, 'a plain texture is small on disk but not in graphics memory');

  assert.equal(await make(glbTextured(noisePng(256, 256))), null, 'light already');
  assert.equal(await make(glbTriangle()), null, 'no textures');
  assert.equal(await make(Buffer.from('not a model at all, just some text')), null);
});

test('light copies are cached, and Blender files open from an up-to-date GLB beside them', { skip: !hasFfmpeg && 'needs ffmpeg' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-light-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'Models');
  fs.mkdirSync(root);
  const big = glbTextured(noisePng(2560, 64));
  const plain = glbTriangle();
  fs.writeFileSync(path.join(root, 'big.glb'), big);
  fs.writeFileSync(path.join(root, 'ship.blend'), blendFile({ header: 'v5' }));
  fs.writeFileSync(path.join(root, 'ship.glb'), plain);
  fs.writeFileSync(path.join(root, 'alone.blend'), blendFile({ header: 'v5' }));
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  app.store.update({ blenderPath: path.join(tmp, 'no-blender') });
  const base = `http://127.0.0.1:${app.port}`;
  const get = async (url: string, headers = {}) => {
    const r = await fetch(base + url, { headers });
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
  };
  const json = async (url: string, init = {}) => (await fetch(base + url, { headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' }, ...init })).json();
  const lib = await json('/api/libraries', { method: 'POST', body: JSON.stringify({ name: 'Models', type: 'models', paths: [root] }) });
  await app.scanner.idle();
  const byName = Object.fromEntries((await json(`/api/libraries/${lib.id}/models`)).models.map((m: any) => [m.name, m]));

  const url = `/api/models/${byName['big.glb'].id}/view.glb?light=1`;
  const [one, two] = await Promise.all([get(url), get(url)]);
  assert.equal(one.status, 200);
  assert.ok(one.body.length < big.length);
  assert.deepEqual(two.body, one.body);
  assert.equal((await get(url, { 'If-None-Match': one.headers.get('etag')! })).status, 304);
  const cache = path.join(tmp, 'data', 'cache', 'models');
  assert.deepEqual(fs.readdirSync(cache).filter((n) => !/-light-\d+\.glb$/.test(n)), [], 'nothing left half-written');
  assert.equal(fs.readdirSync(cache).length, 1);
  assert.deepEqual((await get(byName['big.glb'].view)).body, big, 'the file itself is still there to ask for');
  assert.equal((await get(`/api/models/${byName['big.glb'].id}/view.glb`)).status, 404);

  // No Blender here: only the Blender file with a GLB beside it can be shown.
  const ship = byName['ship.blend'];
  assert.equal((await json(`/api/models/${ship.id}`)).canView, true);
  assert.deepEqual((await get(ship.view)).body, plain);
  assert.deepEqual((await get(`${ship.view}&light=1&quick=1`)).body, plain, 'light already, so sent as it is');
  assert.equal((await json(`/api/models/${byName['alone.blend'].id}`)).canView, false);
  assert.equal((await get(byName['alone.blend'].view)).status, 415);

  // An old export still beats nothing when Blender isn't installed.
  fs.utimesSync(path.join(root, 'ship.glb'), new Date(0), new Date(0));
  assert.deepEqual((await get(ship.view)).body, plain);

  // A scan keeps the copy, and removes it with the model.
  await json(`/api/libraries/${lib.id}/scan`, { method: 'POST', body: '{}' });
  await app.scanner.idle();
  assert.equal(fs.readdirSync(cache).length, 1);
  fs.rmSync(path.join(root, 'big.glb'));
  await json(`/api/libraries/${lib.id}/scan`, { method: 'POST', body: '{}' });
  await app.scanner.idle();
  for (let i = 0; i < 50 && fs.readdirSync(cache).length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fs.readdirSync(cache), []);
});

test('the viewer opens big models light, switches textures and picks animations', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-light-browser-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  fs.mkdirSync(models);
  // Over 50 MB, the size past which thumbnails were not drawn before.
  fs.writeFileSync(path.join(models, 'robot.glb'), glbTextured(noisePng(4300, 4300), { clips: ['Walk', 'Run', 'Jump'] }));
  assert.ok(fs.statSync(path.join(models, 'robot.glb')).size > 50 * 1024 * 1024);
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const lib = await (await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  })).json();
  await app.scanner.idle();
  // Mobile/tablet thumbnails ask for compact=1: a >50 MB GLB still succeeds once its light copy shrinks under 50 MB.
  const [robot] = (await (await fetch(`${base}/api/libraries/${lib.id}/models`)).json()).models;
  const compact = await fetch(`${base}/api/models/${robot.id}/view.glb?light=1&quick=1&compact=1`);
  assert.equal(compact.status, 200);
  assert.ok((await compact.arrayBuffer()).byteLength < 50 * 1024 * 1024);
  const page = await openChrome(`${base}/#/models/${lib.id}`, '1280,800', path.join(root, 'profile'), SOFTWARE_WEBGL);
  try {
    const out = await page.run(`${PRELUDE}
      await wait(() => document.querySelector('.model-tile img.loaded'), 'a thumbnail of a big model', 60000);
      document.querySelector('.model-tile').click();
      const el = await wait(() => document.querySelector('.model-viewer[data-loaded]'), 'the model', 40000);
      const full = document.querySelector('[aria-label="Full-size textures"]');
      const play = el.querySelector('[aria-label="Play animation"]');
      const startsPaused = Boolean(play && !play.hidden);
      play?.click();
      const playsOnRequest = Boolean(el.querySelector('[aria-label="Pause animation"]'));
      const clips = document.querySelector('.mv-clips select');
      const names = [...clips.options].map((o) => o.textContent);
      const before = { full: !full.hidden && full.getAttribute('aria-pressed'), shown: inView(clips) };
      clips.value = '2';
      clips.dispatchEvent(new Event('change', { bubbles: true }));
      full.click();
      await wait(() => full.getAttribute('aria-pressed') === 'true' && !document.querySelector('.mv-status').textContent, 'full-size textures', 40000);
      const loads = performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname.split('/').at(-1));
      return { names, before, startsPaused, playsOnRequest, clip: clips.value, original: loads.includes('robot.glb'), light: loads.includes('view.glb') };
    `);
    assert.deepEqual(out, {
      names: ['Walk', 'Run', 'Jump'], before: { full: 'false', shown: true }, startsPaused: true, playsOnRequest: true,
      clip: '2', original: true, light: true,
    });
    if (process.env.RUBICON_SHOT) await page.screenshot(process.env.RUBICON_SHOT);
  } finally {
    await page.close();
  }
});
