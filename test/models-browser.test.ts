// The 3D model pages and viewer in headless Chrome with software WebGL, against a scratch server holding made-up
// models only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { asciiStl, blendFile, glbEmpty, glbRigged, glbTriangle, gltfWithSidecars, objWithMaterial, png, threeMf } from './model-fixtures.ts';
import { hasFfmpeg } from './photo-fixtures.ts';

const hasBlender = spawnSync('blender', ['--background', '--factory-startup', '--version'], { stdio: 'ignore', timeout: 60000 }).status === 0;

/** How many pixels of a PNG are clearly red: the test models are red, the stage around them grey. */
function redPixels(file: string) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', 'scale=320:-2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  assert.equal(r.status, 0, r.stderr.toString());
  let n = 0;
  for (let i = 0; i + 2 < r.stdout.length; i += 3) if (r.stdout[i] > 120 && r.stdout[i] > r.stdout[i + 1] + 50 && r.stdout[i] > r.stdout[i + 2] + 50) n++;
  return n;
}

/** How many pixels of a PNG are clearly cyan/gold from the armature and rigging overlay. */
function rigPixels(file: string) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', 'scale=320:-2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  assert.equal(r.status, 0, r.stderr.toString());
  let n = 0;
  for (let i = 0; i + 2 < r.stdout.length; i += 3) {
    const R = r.stdout[i], G = r.stdout[i + 1], B = r.stdout[i + 2];
    if (B > 150 && G > 140 && B - R > 40) n++;
  }
  return n;
}

test('3D model pages, thumbnails and the viewer work on a desktop and a phone', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-browser-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  const write = (rel: string, data: Buffer | string) => {
    fs.mkdirSync(path.dirname(path.join(models, rel)), { recursive: true });
    fs.writeFileSync(path.join(models, rel), data);
  };
  const red: [number, number, number] = [0.9, 0.02, 0.02];
  write('Ships/boat.glb', glbTriangle(red));
  const { gltf, bin } = gltfWithSidecars();
  write('Ships/raft.gltf', gltf);
  write('Ships/scene.bin', bin);
  write('Ships/textures/wood.png', png(8, 8, [230, 20, 20, 255]));
  write('Prints/bracket.stl', asciiStl());
  const { obj, mtl } = objWithMaterial();
  write('Prints/square.obj', obj);
  write('Prints/square.mtl', mtl);
  write('Prints/clip.3mf', threeMf(png(32, 32, [0, 200, 0, 255])));
  write('scene.blend', zlib.zstdCompressSync(blendFile({ header: 'v5', thumb: { width: 32, height: 32, top: [200, 200, 0, 255], bottom: [0, 0, 200, 255] } })));
  if (hasBlender) {
    // Blender's starting cube, saved as glTF with Draco-compressed meshes: the decoder must run under the page's CSP.
    const made = spawnSync('blender', ['--background', '--factory-startup', '-noaudio', '--python-expr',
      `import bpy; bpy.ops.export_scene.gltf(filepath=${JSON.stringify(path.join(models, 'Ships', 'zz-draco.glb'))}, export_format='GLB', export_draco_mesh_compression_enable=True)`,
    ], { timeout: 120000 });
    assert.equal(made.status, 0, made.stderr.toString());
  }
  const total = hasBlender ? 7 : 6;

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const add = await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  });
  assert.equal(add.status, 200);
  const lib = await add.json();
  await app.scanner.idle();
  const all = (await (await fetch(`${base}/api/libraries/${lib.id}/models`)).json()).models;
  const id = (name: string) => all.find((m: any) => m.name === name).id;
  const folders = (await (await fetch(`${base}/api/libraries/${lib.id}`)).json()).albums;
  const ships = folders.find((a: any) => a.name === 'Ships').id;

  for (const [size, phone] of [['1280,800', false], ['390,844', true]] as const) {
    const page = await openChrome(`${base}/#/library/${lib.id}`, size, path.join(root, `profile-${phone}`), SOFTWARE_WEBGL);
    try {
      const grid = await page.run(`${PRELUDE}
        location.hash = '#/';
        await wait(() => [...document.querySelectorAll('.shelf h2')].some((x) => x.textContent.includes('Models')), 'the Home models shelf');
        location.hash = '#/library/${lib.id}';
        await wait(() => document.querySelectorAll('.album-card').length === 4, 'folder cards');
        // Folder cards draw static cover posters by default, including the embedded Blender preview.
        await wait(() => document.querySelectorAll('.album-card img.loaded').length === 4, 'folder cover posters', 60000);
        const albums = [...document.querySelectorAll('.album-card .card-title')].map((x) => x.textContent);
        const animated = (selector) => [...document.querySelectorAll(selector)].some((img) => new URL(img.src).searchParams.has('animated'));
        const animatedCovers = animated('.album-card img.loaded');

        // All Models: every model gets a thumbnail, drawn here for those without one of their own.
        location.hash = '#/models/${lib.id}';
        await wait(() => document.querySelectorAll('.model-tile').length === ${total}, 'model tiles');
        await wait(() => document.querySelectorAll('.model-tile img.loaded').length === ${total}, 'every thumbnail', 90000);
        const tile = document.querySelector('.model-thumb');
        return {
          albums, animatedCovers, animatedTiles: animated('.model-tile img.loaded'),
          square: Math.abs(tile.offsetWidth - tile.offsetHeight) <= 1,
          noSideScroll: document.documentElement.scrollWidth <= innerWidth,
          names: [...document.querySelectorAll('.model-name')].map((x) => x.textContent),
        };
      `);
      assert.deepEqual(grid.albums, ['All Models', 'Models', 'Prints', 'Ships']);
      assert.equal(grid.animatedCovers, false, 'folder covers are still by default');
      assert.equal(grid.animatedTiles, false, 'model thumbnails are still by default');
      assert.ok(grid.square, 'square thumbnails');
      assert.ok(grid.noSideScroll, 'nothing wider than the screen');
      assert.equal(grid.names.length, total);

      // The viewer: the model is drawn, the details count it, and keys step and close.
      const viewer = await page.run(`${PRELUDE}
        location.hash = '#/album/${ships}';
        await wait(() => document.querySelectorAll('.model-tile').length === ${hasBlender ? 3 : 2}, 'the Ships folder');
        document.querySelector('[data-model="${id('boat.glb')}"]').click();
        await wait(() => document.querySelector('.model-viewer')?.dataset.loaded === '${id('boat.glb')}', 'the model to be drawn', 30000);
        await settle();
        const el = document.querySelector('.model-viewer');
        const canvas = document.querySelector('.mv-canvas');
        const fills = Math.abs(el.offsetWidth - innerWidth) <= 1 && Math.abs(el.offsetHeight - innerHeight) <= 1;
        const canvasSize = [canvas.clientWidth, canvas.clientHeight];
        document.querySelector('[aria-label="Model details"]').click();
        const info = document.querySelector('.pv-info');
        await wait(() => info.textContent.includes('Triangles'), 'model details');
        return {
          fills, canvasSize, infoShown: inView(info), triangles: info.textContent.match(/Triangles(\\d+)/)?.[1],
          status: document.querySelector('.mv-status').textContent, title: document.title,
          sides: [...document.querySelectorAll('.pv-side')].map((b) => !b.hidden && inView(b)),
        };
      `);
      assert.ok(viewer.fills, 'the viewer covers the page');
      assert.ok(viewer.canvasSize[0] > 300 && viewer.canvasSize[1] > 300, `the drawing fills the stage: ${viewer.canvasSize}`);
      assert.ok(viewer.infoShown, 'details on screen');
      assert.equal(viewer.triangles, '1');
      assert.equal(viewer.status, '');
      assert.equal(viewer.title, 'Rubicon', 'no file names in the window title');
      // boat.glb is first in its folder: no previous model, a next one, both reachable on a phone too.
      assert.deepEqual(viewer.sides, [false, true]);
      await page.run(`document.querySelector('[aria-label="Model details"]').click(); await new Promise((r) => setTimeout(r, 400));`);
      const shot = path.join(root, `viewer-${phone}.png`);
      await page.screenshot(shot);
      assert.ok(redPixels(shot) > 200, 'the red triangle is drawn');

      const stepped = await page.run(`${PRELUDE}
        const el = document.querySelector('.model-viewer');
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        await wait(() => el.dataset.loaded === '${id('raft.gltf')}', 'the next model, with its texture', 30000);
        const position = document.querySelector('.pv-position').textContent;
        const status = document.querySelector('.mv-status').textContent;
        ${hasBlender ? `
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        // Loaded, or failed: progress ("Loading… 40%") is neither.
        const failed = () => { const s = document.querySelector('.mv-status').textContent; return s && !s.startsWith('Loading'); };
        await wait(() => el.dataset.loaded === '${hasBlender ? id('zz-draco.glb') : 0}' || failed(), 'the Draco model', 60000);
        const draco = document.querySelector('.mv-status').textContent;` : 'const draco = "";'}
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(() => !document.querySelector('.model-viewer') && location.hash.startsWith('#/album/'), 'the viewer to close');
        return { position, status, draco, tiles: document.querySelectorAll('.model-tile').length };
      `);
      assert.equal(stepped.position, `2 of ${hasBlender ? 3 : 2}`);
      assert.equal(stepped.status, '', 'the glTF with a separate buffer and texture loads');
      assert.equal(stepped.draco, '', 'Draco-compressed meshes decode');
      assert.equal(stepped.tiles, hasBlender ? 3 : 2, 'back on the folder');

      if (!phone) {
        const optIn = await page.run(`${PRELUDE}
          location.hash = '#/settings/appearance';
          const toggle = await wait(() => document.querySelector('#set-modelTurntables input'), 'the turntable preference');
          const offByDefault = !toggle.checked;
          toggle.click();
          location.hash = '#/album/${ships}';
          await wait(() => {
            const img = document.querySelector('[data-model="${id('boat.glb')}"] img.loaded');
            return img && new URL(img.src).searchParams.get('animated') === '1';
          }, 'the opted-in turntable thumbnail', 60000);
          return offByDefault;
        `);
        assert.equal(optIn, true);
      }
    } finally {
      await page.close();
    }
  }

  // The server keeps still thumbnails by default and makes a GIF when a browser requests one.
  const cache = path.join(root, 'data', 'cache', 'models');
  const cached = fs.readdirSync(cache);
  for (const name of ['boat.glb', 'raft.gltf', 'bracket.stl', 'square.obj', 'clip.3mf']) {
    assert.ok(cached.some((f) => f.startsWith(`${id(name)}-`) && f.endsWith('.jpg')), `${name} has a static thumbnail`);
  }
  assert.ok(cached.some((f) => f.startsWith(`${id('scene.blend')}-`) && f.endsWith('.jpg')), 'scene.blend falls back to its embedded preview');
  const boatGif = path.join(cache, cached.find((f) => f.startsWith(`${id('boat.glb')}-`) && f.endsWith('.gif'))!);
  assert.equal(fs.readFileSync(boatGif).subarray(0, 6).toString('latin1'), 'GIF89a', 'boat.glb poster is a GIF');
  const probed = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'default=noprint_wrappers=1:nokey=1', boatGif]);
  assert.equal(probed.status, 0, probed.stderr.toString());
  assert.equal(Number(probed.stdout.toString().trim()), 30, 'turntable GIF has 30 smooth orbit frames');
  const boatJpg = path.join(cache, cached.find((f) => f.startsWith(`${id('boat.glb')}-`) && f.endsWith('.jpg'))!);
  assert.ok(redPixels(boatJpg) > 100, 'the drawn thumbnail shows the red triangle');
});

test('folder covers fall back to the next largest working model when the primary cover cannot render', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-cover-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  const write = (rel: string, data: Buffer | string, mtimeSec?: number) => {
    const file = path.join(models, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    if (mtimeSec) fs.utimesSync(file, mtimeSec, mtimeSec);
  };
  const red: [number, number, number] = [0.9, 0.02, 0.02];
  // Folder 1: largest file is an empty GLB (no geometry), next largest is a red triangle, smallest is newer.
  write('EmptyFirst/empty-scene.glb', glbEmpty(8000), 1_600_000_000);
  write('EmptyFirst/main-red.glb', glbTriangle(red), 1_500_000_000);
  // Folder 2: largest file is a .blend with no preview and no Blender, next largest is a renderable GLB.
  write('BlendFirst/project.blend', Buffer.concat([blendFile({ header: 'v5' }), Buffer.alloc(4000)]), 1_600_000_000);
  write('BlendFirst/export.glb', glbTriangle(red), 1_500_000_000);

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  app.store.update({ blenderPath: path.join(root, 'no-blender') });
  const base = `http://127.0.0.1:${app.port}`;
  const add = await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  });
  assert.equal(add.status, 200);
  const lib = await add.json();
  await app.scanner.idle();
  const all = (await (await fetch(`${base}/api/libraries/${lib.id}/models`)).json()).models;
  const id = (name: string) => all.find((m: any) => m.name === name).id;

  const page = await openChrome(`${base}/#/library/${lib.id}`, '1280,800', path.join(root, 'profile'), SOFTWARE_WEBGL);
  try {
    const covers = await page.run(`${PRELUDE}
      await wait(() => document.querySelectorAll('.album-card').length === 3, 'folder cards');
      await wait(() => document.querySelectorAll('.album-card img.loaded').length === 3, 'all fallback covers loaded', 60000);
      return [...document.querySelectorAll('.album-card')].map((card) => ({
        title: card.querySelector('.card-title').textContent,
        src: card.querySelector('img')?.getAttribute('src'),
      }));
    `);
    const byTitle = Object.fromEntries(covers.map((c: any) => [c.title, c.src]));
    assert.match(byTitle.EmptyFirst, new RegExp(`^/api/models/${id('main-red.glb')}/thumb\\b`), 'EmptyFirst falls back past empty GLB');
    assert.match(byTitle.BlendFirst, new RegExp(`^/api/models/${id('export.glb')}/thumb\\b`), 'BlendFirst falls back past unviewable .blend');
    assert.ok(
      new RegExp(`^/api/models/(${id('main-red.glb')}|${id('export.glb')})/thumb\\b`).test(byTitle['All Models']),
      `All Models falls back to a working model: ${byTitle['All Models']}`,
    );
  } finally {
    await page.close();
  }

  // Empty GLB must never cache a blank thumbnail.
  const cache = path.join(root, 'data', 'cache', 'models');
  const cached = fs.readdirSync(cache);
  assert.equal(cached.some((f) => f.startsWith(`${id('empty-scene.glb')}-`)), false, 'no blank thumbnail cached for empty GLB');

  // Permanent failures were persisted on the server, so the next library load returns the working fallback directly.
  const browseAfter = await (await fetch(`${base}/api/libraries/${lib.id}`)).json();
  const serverCovers = Object.fromEntries(browseAfter.albums.map((a: any) => [a.name, a.cover]));
  assert.match(serverCovers.EmptyFirst, new RegExp(`^/api/models/${id('main-red.glb')}/thumb\\b`), 'server persists skip past empty GLB');
  assert.match(serverCovers.BlendFirst, new RegExp(`^/api/models/${id('export.glb')}/thumb\\b`), 'server persists skip past unviewable .blend');
  assert.ok(
    new RegExp(`^/api/models/(${id('main-red.glb')}|${id('export.glb')})/thumb\\b`).test(browseAfter.allModels.cover),
    `server persists All Models fallback: ${browseAfter.allModels.cover}`,
  );
});

test('server-side background pre-warming caches unlocked folder covers and skips locked folders', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-prewarm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  const write = (rel: string, data: Buffer | string) => {
    const file = path.join(models, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  const red: [number, number, number] = [0.9, 0.02, 0.02];
  write('Ships/boat.glb', glbTriangle(red));
  write('Fallback/empty.glb', glbEmpty(8000));
  write('Fallback/real.glb', glbTriangle(red));
  write('Private/secret.glb', glbTriangle(red));

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true, prewarmModels: true, coversMayRun: async () => true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const req = (url: string, init: RequestInit = {}) => fetch(base + url, {
    ...init,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test', ...(init.headers as Record<string, string>) },
  });

  // Lock the Private folder before adding/scanning the library so the pre-warmer must never touch it.
  const locked = await req('/api/lock/folders', { method: 'POST', body: JSON.stringify({ path: path.join(models, 'Private'), pin: '123456' }) });
  assert.equal(locked.status, 200);
  // Also turn off trustLocal after creating the library to prove the internal pre-warm token works without trustLocal.
  const lib = await (await req('/api/libraries', { method: 'POST', body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }) })).json();
  app.store.update({ trustLocal: false });
  await app.scanner.idle();
  await app.modelThumbs.idle();
  app.store.update({ trustLocal: true });

  const all = (await (await fetch(`${base}/api/libraries/${lib.id}/models`)).json()).models;
  const id = (name: string) => all.find((m: any) => m.name === name).id;
  const cache = path.join(root, 'data', 'cache', 'models');
  const cached = fs.readdirSync(cache);
  for (const name of ['boat.glb', 'real.glb']) {
    assert.ok(cached.some((f) => f.startsWith(`${id(name)}-`) && f.endsWith('.gif')), `${name} pre-warmed GIF`);
    assert.ok(cached.some((f) => f.startsWith(`${id(name)}-`) && f.endsWith('.jpg')), `${name} pre-warmed JPEG`);
  }
  assert.equal(cached.some((f) => f.startsWith(`${id('empty.glb')}-`)), false, 'empty GLB not cached');

  // Unlock Private and confirm its model was never pre-warmed and serves with no-store if fetched.
  const unlock = await req('/api/lock/unlock', { method: 'POST', body: JSON.stringify({ pin: '123456' }) });
  const cookie = unlock.headers.get('set-cookie')!.split(';')[0];
  const unlockedAll = (await (await fetch(`${base}/api/libraries/${lib.id}/models`, { headers: { Cookie: cookie } })).json()).models;
  const secretId = unlockedAll.find((m: any) => m.name === 'secret.glb').id;
  assert.equal(cached.some((f) => f.startsWith(`${secretId}-`)), false, 'locked folder was skipped by pre-warmer');

  // Server cover for Fallback already points straight to real.glb on the first API fetch.
  const browse = await (await fetch(`${base}/api/libraries/${lib.id}`)).json();
  const fallbackAlbum = browse.albums.find((a: any) => a.name === 'Fallback');
  assert.match(fallbackAlbum.cover, new RegExp(`^/api/models/${id('real.glb')}/thumb\\b`));

  // Activity reports the completed pre-warm run.
  const activity = await (await fetch(`${base}/api/activity`)).json();
  assert.equal(activity.modelThumbs.running, false);
  assert.equal(activity.modelThumbs.completed, 2);
});

test('3D model organization: project grouping, smart shelves, format/pin/helper filters, and inspector overrides', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-org-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  const write = (rel: string, data: Buffer | string) => {
    const file = path.join(models, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  const red: [number, number, number] = [0.9, 0.02, 0.02];
  const blue: [number, number, number] = [0.05, 0.2, 0.9];
  // Project "Orbital": two subfolders, one with a >100 KB main STL + tiny helper GLB.
  write('Orbital/Ships/hero-cruiser.stl', asciiStl() + ' '.repeat(130 * 1024));
  write('Orbital/Ships/alt-scout.glb', glbTriangle(blue));
  write('Orbital/Units/mech.glb', glbTriangle(red));
  // Project "Tabletop": one subfolder with only a tiny STL.
  write('Tabletop/Prints/tower.stl', asciiStl());

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const lib = await (await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  })).json();
  await app.scanner.idle();

  const page = await openChrome(`${base}/#/library/${lib.id}`, '1280,900', path.join(root, 'profile'), SOFTWARE_WEBGL);
  try {
    const result = await page.run(`${PRELUDE}
      await wait(() => document.querySelectorAll('.model-project').length === 2, 'project groups');
      const projects = [...document.querySelectorAll('.model-project-title')].map((x) => x.textContent);

      // Focus into Orbital project and back out.
      document.querySelector('.model-project button.btn').click();
      await wait(() => !document.querySelector('.model-crumb-bar').hidden, 'project breadcrumb bar');
      const focusedCards = [...document.querySelectorAll('.album-card .card-title')].map((x) => x.textContent);
      document.querySelector('.model-crumb-bar button').click();
      await wait(() => document.querySelector('.model-crumb-bar').hidden, 'back to all projects');

      // Open Inspector on Ships, pin it, add a tag, and override cover to alt-scout.glb.
      document.querySelector('[aria-label="Inspect Ships"]').click();
      await wait(() => !document.querySelector('.model-inspector').hidden && document.querySelectorAll('.mi-file').length >= 1, 'inspector files');
      // Expand tiny helper mesh (alt-scout.glb is <100 KB beside >130 KB hero-cruiser.stl) and set it as cover.
      document.querySelector('.mi-helper-toggle').click();
      await wait(() => document.querySelectorAll('.mi-file').length === 2, 'helper mesh revealed');
      const useBtn = [...document.querySelectorAll('.mi-file')].find((row) => row.textContent.includes('alt-scout.glb')).querySelector('button');
      useBtn.click();
      await wait(() => document.querySelector('.mi-reset'), 'cover override active');

      // Pin Ships and add a custom tag.
      [...document.querySelectorAll('.mi-actions button')].find((b) => b.textContent.includes('Pin')).click();
      await wait(() => document.querySelector('.mi-actions')?.textContent.includes('Pinned'), 'Ships pinned');
      const tagInput = document.querySelector('.mi-tag-input');
      tagInput.value = 'hero';
      tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await wait(() => document.querySelector('.mi-tags').textContent.includes('#hero'), 'tag added');

      // Mute Units folder, verify it disappears until Muted toggle is clicked.
      document.querySelector('[aria-label="Inspect Units"]').click();
      await wait(() => document.querySelector('.mi-head h2')?.textContent === 'Units', 'Units inspector');
      const muteBtn = [...document.querySelectorAll('.mi-actions button')].find((b) => b.textContent.includes('Mute'));
      muteBtn.click();
      await wait(() => [...document.querySelectorAll('.model-chip')].some((c) => c.textContent.includes('Muted (1)')), 'Muted chip shown');
      const titlesAfterMute = [...document.querySelectorAll('.album-card .card-title')].map((x) => x.textContent);

      // Switch to Smart Shelves and verify Pinned shelf appears.
      [...document.querySelectorAll('.model-view-switch button')].find((b) => b.textContent === 'Smart Shelves').click();
      await wait(() => document.querySelectorAll('.model-shelf').length >= 2, 'smart shelves');
      const shelves = [...document.querySelectorAll('.model-shelf h2')].map((x) => x.textContent);

      // Switch to Assets view and test Hide helpers filter (Tabletop/Prints only has <100 KB files, Ships has >130 KB).
      [...document.querySelectorAll('.model-view-switch button')].find((b) => b.textContent === 'Assets').click();
      await wait(() => document.querySelectorAll('.model-shelf').length === 0, 'assets view');
      [...document.querySelectorAll('.model-chip')].find((b) => b.textContent === 'Hide helpers').click();
      const titlesHideHelpers = [...document.querySelectorAll('.album-card .card-title')].map((x) => x.textContent);

      return { projects, focusedCards, titlesAfterMute, shelves, titlesHideHelpers, noSideScroll: document.documentElement.scrollWidth <= innerWidth };
    `);
    assert.deepEqual(result.projects, ['Orbital', 'Tabletop']);
    assert.deepEqual(result.focusedCards, ['Ships', 'Units']);
    assert.ok(!result.titlesAfterMute.includes('Units'), 'muted folder hidden from default view');
    assert.ok(result.shelves.includes('★ Pinned folders'), 'Pinned shelf shown');
    assert.deepEqual(result.titlesHideHelpers, ['Ships'], 'Hide helpers hides helper-only folders');
    assert.ok(result.noSideScroll, 'no horizontal scroll');

    // Verify all changes persisted on the server across fresh API reads.
    const after = await (await fetch(`${base}/api/libraries/${lib.id}`)).json();
    const ships = after.albums.find((a: any) => a.name === 'Ships');
    const units = after.albums.find((a: any) => a.name === 'Units');
    assert.equal(ships.coverName, 'alt-scout.glb');
    assert.equal(ships.coverOverride, true);
    assert.equal(ships.pinned, true);
    assert.deepEqual(ships.tags, ['hero']);
    assert.equal(units.hidden, true);
  } finally {
    await page.close();
  }
});

test('armature and rigging toggle works on desktop and mobile', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-rig-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  const write = (rel: string, data: Buffer) => {
    const file = path.join(models, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  write('Characters/hero.glb', glbRigged());
  write('Characters/prop.glb', glbTriangle([0.85, 0.05, 0.05]));

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const lib = await (await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  })).json();
  await app.scanner.idle();
  const all = (await (await fetch(`${base}/api/libraries/${lib.id}/models`)).json()).models;
  const id = (name: string) => all.find((m: any) => m.name === name).id;

  for (const [size, phone] of [['1280,800', false], ['390,844', true]] as const) {
    const page = await openChrome(`${base}/#/model/${id('hero.glb')}?in=all`, size, path.join(root, `profile-${phone}`), SOFTWARE_WEBGL);
    try {
      const initial = await page.run(`${PRELUDE}
        const el = await wait(() => document.querySelector('.model-viewer[data-loaded="${id('hero.glb')}"]'), 'rigged model', 30000);
        await settle();
        const rigBtn = document.querySelector('[aria-label="Armature and rigging"]');
        const title = document.querySelector('.pv-title');
        const btnRect = rigBtn.getBoundingClientRect();
        const actions = [...document.querySelectorAll('.pv-actions .pv-btn:not([hidden])')].filter((b) => getComputedStyle(b).display !== 'none');
        return {
          hidden: rigBtn.hidden,
          pressed: rigBtn.getAttribute('aria-pressed'),
          inView: inView(rigBtn),
          touchSize: [Math.round(btnRect.width), Math.round(btnRect.height)],
          titleWidth: Math.round(title.getBoundingClientRect().width),
          allActionsInView: actions.every((b) => inView(b)),
          noSideScroll: document.documentElement.scrollWidth <= innerWidth,
        };
      `);
      assert.equal(initial.hidden, false, `rig button visible (${phone ? 'mobile' : 'desktop'})`);
      assert.equal(initial.pressed, 'false', 'rig starts off');
      assert.ok(initial.inView, `rig button in viewport (${phone ? 'mobile' : 'desktop'})`);
      assert.ok(initial.touchSize[0] >= 44 && initial.touchSize[1] >= 44, `rig button >= 44px touch target: ${initial.touchSize}`);
      assert.ok(initial.titleWidth >= 120, `title not crushed (${phone ? 'mobile' : 'desktop'}): ${initial.titleWidth}px`);
      assert.ok(initial.allActionsInView, `all viewer action buttons fit on screen (${phone ? 'mobile' : 'desktop'})`);
      assert.ok(initial.noSideScroll, `no horizontal overflow (${phone ? 'mobile' : 'desktop'})`);

      const offShot = path.join(root, `rig-off-${phone}.png`);
      await page.screenshot(offShot);
      assert.equal(rigPixels(offShot), 0, 'no rig pixels before toggling on');

      // Toggle rig on via toolbar button and verify overlay draws + Details panel syncs.
      const turnedOn = await page.run(`${PRELUDE}
        const rigBtn = document.querySelector('[aria-label="Armature and rigging"]');
        rigBtn.click();
        await wait(() => rigBtn.getAttribute('aria-pressed') === 'true', 'rig pressed');
        await wait(() => {
          const c = document.querySelector('.mv-canvas');
          return c && c.width >= c.clientWidth && c.height >= c.clientHeight;
        }, 'canvas restored after poster capture', 15000);
        await new Promise((r) => setTimeout(r, 250));
        return { pressed: rigBtn.getAttribute('aria-pressed') };
      `);
      assert.equal(turnedOn.pressed, 'true');
      const onShot = path.join(root, `rig-on-${phone}.png`);
      await page.screenshot(onShot);
      assert.ok(rigPixels(onShot) > 40, `rig overlay drawn (${phone ? 'mobile' : 'desktop'}): got ${rigPixels(onShot)} pixels`);

      // Details panel reports Bone count and has a synced toggle button; toggling via Details or B turns it back off.
      const toggledOff = await page.run(`${PRELUDE}
        document.querySelector('[aria-label="Model details"]').click();
        const info = document.querySelector('.pv-info');
        await wait(() => info.textContent.includes('Bones'), 'bone count in details');
        const infoToggle = info.querySelector('.mv-rig-toggle');
        const beforeInfo = {
          bones: info.textContent.match(/Bones(\\d+)/)?.[1],
          pressed: infoToggle.getAttribute('aria-pressed'),
          label: infoToggle.textContent,
        };
        if (${phone}) {
          infoToggle.click();
        } else {
          document.querySelector('.model-viewer').dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }));
        }
        await wait(() => document.querySelector('[aria-label="Armature and rigging"]').getAttribute('aria-pressed') === 'false', 'rig toggled off');
        const afterInfo = {
          toolbarPressed: document.querySelector('[aria-label="Armature and rigging"]').getAttribute('aria-pressed'),
          infoPressed: info.querySelector('.mv-rig-toggle').getAttribute('aria-pressed'),
          infoLabel: info.querySelector('.mv-rig-toggle').textContent,
        };
        // Stepping to an unrigged model hides the rig toggle and Bones detail.
        location.hash = '#/model/${id('prop.glb')}?in=all';
        await wait(() => document.querySelector('.model-viewer')?.dataset.loaded === '${id('prop.glb')}', 'unrigged model', 30000);
        const propState = {
          rigHidden: document.querySelector('[aria-label="Armature and rigging"]').hidden,
          hasInfoToggle: !!info.querySelector('.mv-rig-toggle'),
          hasBones: info.textContent.includes('Bones'),
        };
        return { beforeInfo, afterInfo, propState };
      `);
      assert.equal(toggledOff.beforeInfo.bones, '3');
      assert.equal(toggledOff.beforeInfo.pressed, 'true');
      assert.match(toggledOff.beforeInfo.label, /Hide armature/);
      assert.equal(toggledOff.afterInfo.toolbarPressed, 'false');
      assert.equal(toggledOff.afterInfo.infoPressed, 'false');
      assert.match(toggledOff.afterInfo.infoLabel, /Show armature/);
      assert.equal(toggledOff.propState.rigHidden, true, 'rig button hidden on unrigged model');
      assert.equal(toggledOff.propState.hasInfoToggle, false, 'details rig toggle absent on unrigged model');
      assert.equal(toggledOff.propState.hasBones, false, 'Bones row absent on unrigged model');
    } finally {
      await page.close();
    }
  }
});
