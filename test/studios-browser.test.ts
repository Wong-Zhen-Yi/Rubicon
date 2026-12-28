// End-to-end live browser test for Rubicon's 3D Studio, Paint 3D Photo Studio, Native Video Studio, Broadcast Studio, and Tailscale Settings.
// Runs strictly against isolated synthetic mkdtemp Rubicon servers on ephemeral ports (never port 8420).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { findBobBinary } from '../src/studio3d/engine.ts';
import { chrome, openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { cleanupStack } from './cleanup.ts';
import { hasFfmpeg, makeImage } from './photo-fixtures.ts';

const hasBob = Boolean(findBobBinary());

test('live browser E2E across 3D Studio, Paint 3D Photo Studio, Native Video Studio, Broadcast Studio, and Tailscale', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-studios-e2e-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const photosDir = path.join(tmp, 'media', 'Photos', 'Album');
  makeImage(path.join(photosDir, 'sunset.png'), 320, 200, 'darkorange');

  const app = await startServer({ dataDir: path.join(tmp, 'data-main'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());

  const base = `http://127.0.0.1:${app.port}`;
  const libRes = await fetch(`${base}/api/libraries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Test Photos', type: 'photos', paths: [path.join(tmp, 'media', 'Photos')] }),
  });
  assert.equal(libRes.status, 200);
  await app.scanner.idle();

  const page = await openChrome(`${base}/#/studio/3d`, '1360,900', path.join(tmp, 'chrome-profile'), SOFTWARE_WEBGL);
  cleanup.defer(() => page.close());

  await page.run(`
    window.__e2eErrors = [];
    window.addEventListener('error', (e) => window.__e2eErrors.push(e.message || String(e)));
    window.addEventListener('unhandledrejection', (e) => window.__e2eErrors.push(String(e.reason)));
    ${PRELUDE}
    location.hash = '#/studio/3d';
  `);

  // 1. Live test 3D Studio (#/studio/3d)
  const s3d = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 60; i++) {
      const hud = document.querySelector('.st3-hud')?.textContent || '';
      if (hud.includes('part') && document.querySelectorAll('.st3-out-row').length >= 3) break;
      await wait(150);
    }
    return {
      outRows: document.querySelectorAll('.st3-out-row').length,
      hasCanvas: Boolean(document.querySelector('.st3-canvas')),
      hasLiveNav: Boolean(document.querySelector('.rail a[href="#/studio/live"]')),
      hasComputeNav: Boolean(document.querySelector('.rail a[href="#/studio/compute"]')),
    };
  `);
  assert.equal(s3d.hasCanvas, true);
  assert.ok(s3d.outRows >= 3);
  assert.equal(s3d.hasLiveNav, false, 'Live Builds nav must be removed');
  assert.equal(s3d.hasComputeNav, false, 'Compute & Link nav must be removed');

  // 2. Live test Photo Studio · Paint / Snipping Tool / Photos / Paint 3D (#/studio/photo?photoId=1)
  const photoRes = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/studio/photo?photoId=1';
    for (let i = 0; i < 50; i++) {
      const c = document.querySelector('.p3d-paint');
      if (c && c.width === 320 && c.height === 200) break;
      await wait(150);
    }
    const c = document.querySelector('.p3d-paint');
    const tabLabels = [...document.querySelectorAll('.p3d-tabbar button')].map((b) => b.textContent);
    const startW = c?.width || 0;
    const startH = c?.height || 0;

    // Test interactive Crop (opens on Crop tab for loaded photo): pick 1:1 Square and Apply Crop
    const sqBtn = [...document.querySelectorAll('.stp-presets button')].find((b) => b.textContent === '1:1 Square');
    sqBtn?.click();
    await wait(60);
    const applyCropBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Apply Crop');
    applyCropBtn?.click();
    await wait(80);
    const croppedW = c?.width || 0;
    const croppedH = c?.height || 0;

    // Test 2D Layers (+ Layer)
    const addLayerBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === '+ Layer');
    addLayerBtn?.click();
    await wait(60);
    const hasTwoLayers = document.body.textContent?.includes('Layers (2)');

    // Test Snipping Tool Ruler toggle in bottom HUD
    const rulerBtn = [...document.querySelectorAll('.p3d-hud button')].find((b) => b.textContent?.includes('Ruler'));
    rulerBtn?.click();
    await wait(60);
    const rulerOn = document.body.textContent?.includes('Ruler: On');

    // Switch to 3D shapes tab and add a 3D Cube!
    const tab3d = [...document.querySelectorAll('.p3d-tabbar button')].find((b) => b.textContent?.includes('3D shapes'));
    tab3d?.click();
    await wait(100);
    const cubeBtn = [...document.querySelectorAll('.stp-presets button')].find((b) => b.textContent === 'Cube');
    cubeBtn?.click();
    await wait(100);
    return {
      width: startW,
      height: startH,
      croppedW,
      croppedH,
      tabCount: tabLabels.length,
      hasTwoLayers,
      rulerOn,
      hasMagicSelect: document.body.textContent?.includes('Magic Select'),
      hasCubeInList: document.body.textContent?.includes('3D Objects (1)'),
    };
  `);
  assert.equal(photoRes.width, 320);
  assert.equal(photoRes.height, 200);
  assert.equal(photoRes.croppedW, 200, '1:1 interactive crop should crop 320x200 to 200x200');
  assert.equal(photoRes.croppedH, 200);
  assert.ok(photoRes.tabCount >= 9, 'all Photo Studio tool tabs rendered');
  assert.equal(photoRes.hasTwoLayers, true);
  assert.equal(photoRes.rulerOn, true);
  assert.equal(photoRes.hasMagicSelect, true);
  assert.equal(photoRes.hasCubeInList, true);

  // 3. Live test Native Video Studio (#/studio/video) — no iframe, native timeline + add title!
  const videoRes = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/studio/video';
    for (let i = 0; i < 50; i++) {
      if (document.querySelector('.vs-preview-canvas') && document.querySelector('.vs-tracks-inner')) break;
      await wait(150);
    }
    const addTitleBtn = [...document.querySelectorAll('.stp-presets button')].find((b) => b.textContent?.includes('Headline Title'));
    addTitleBtn?.click();
    for (let i = 0; i < 30; i++) {
      if (document.querySelectorAll('.vs-clip').length >= 1) break;
      await wait(100);
    }
    return {
      hasIframe: Boolean(document.querySelector('iframe.stv-frame')),
      hasPreviewCanvas: Boolean(document.querySelector('.vs-preview-canvas')),
      clipCount: document.querySelectorAll('.vs-clip').length,
    };
  `);
  assert.equal(videoRes.hasIframe, false, 'Video Studio must be rebuilt natively with no iframe');
  assert.equal(videoRes.hasPreviewCanvas, true);
  assert.equal(videoRes.clipCount, 1);

  // 4. Live test Streamlined Broadcast Studio (#/studio/obs)
  const obsRes = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/studio/obs';
    for (let i = 0; i < 50; i++) {
      if (document.querySelector('.obs-canvas') && document.querySelector('.obs-simple-mixer')) break;
      await wait(150);
    }
    return {
      hasCanvas: Boolean(document.querySelector('.obs-canvas')),
      hasSimpleMixer: Boolean(document.querySelector('.obs-simple-mixer')),
      hasPickWindow: document.body.textContent?.includes('Window / Screen'),
    };
  `);
  assert.equal(obsRes.hasCanvas, true);
  assert.equal(obsRes.hasSimpleMixer, true);
  assert.equal(obsRes.hasPickWindow, true);

  // 5. Live test Tailscale Settings (#/settings/tailscale)
  const tsRes = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/settings/tailscale';
    for (let i = 0; i < 50; i++) {
      if (document.body.textContent?.includes('Sync drives over Tailscale')) break;
      await wait(150);
    }
    return {
      hasTailscaleSync: document.body.textContent?.includes('Sync drives over Tailscale'),
    };
  `);
  assert.equal(tsRes.hasTailscaleSync, true);

  const errors = await page.run(`return window.__e2eErrors;`);
  assert.deepEqual(errors, [], `unexpected browser errors: ${JSON.stringify(errors)}`);
  void hasBob;
});
