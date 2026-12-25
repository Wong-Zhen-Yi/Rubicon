// End-to-end live browser test for Rubicon's 3D Studio, Photo Studio, Video Studio, and Compute & Link UI.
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

test('live browser E2E across 3D Studio, Photo Studio, Video Studio, and Compute & Link', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-studios-e2e-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const photosDir = path.join(tmp, 'media', 'Photos', 'Album');
  makeImage(path.join(photosDir, 'sunset.png'), 320, 200, 'darkorange');

  // Main server + peer worker server (to live-test Tailscale/HTTP Compute offloading right from the browser!)
  const app = await startServer({ dataDir: path.join(tmp, 'data-main'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const worker = await startServer({ dataDir: path.join(tmp, 'data-worker'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => worker.close());

  const base = `http://127.0.0.1:${app.port}`;
  // Add synthetic photo library so we can live-test Photo Viewer -> Photo Studio integration
  const libRes = await fetch(`${base}/api/libraries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Test Photos', type: 'photos', paths: [path.join(tmp, 'media', 'Photos')] }),
  });
  assert.equal(libRes.status, 200);
  await app.scanner.idle();

  const page = await openChrome(`${base}/#/studio/3d`, '1360,900', path.join(tmp, 'chrome-profile'), SOFTWARE_WEBGL);
  cleanup.defer(() => page.close());

  const shotDir = process.env.RUBICON_E2E_SHOT_DIR;
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

  // Get past Rubicon's local splash screen ("Open library") and install error collector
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
    const hud = document.querySelector('.st3-hud')?.textContent || '';
    const outRows = document.querySelectorAll('.st3-out-row').length;
    const pipeLen = document.querySelector('.st3-pipe-code')?.value?.length || 0;
    return {
      hud,
      outRows,
      pipeLen,
      hasCanvas: Boolean(document.querySelector('.st3-canvas')),
      hash: location.hash,
      bodyText: (document.body.textContent || '').slice(0, 400),
      errors: window.__e2eErrors,
    };
  `);
  assert.equal(s3d.hasCanvas, true, JSON.stringify(s3d));
  assert.ok(s3d.outRows >= 3, `expected >= 3 outliner rows, got ${s3d.outRows}`);
  assert.ok(s3d.pipeLen > 80, `expected compiled Bob-Pipe script, got len ${s3d.pipeLen}`);
  if (hasBob) {
    assert.match(s3d.hud, /Bob Engine/i);
    assert.match(s3d.hud, /Watertight Solid/i);
  }
  if (shotDir) await page.screenshot(path.join(shotDir, '01-studio-3d.png'));

  // Add a mesh in 3D Studio via the UI dropdown and trigger live Path-Trace render
  if (hasBob) {
    const afterRender = await page.run(`
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const addSel = document.querySelector('select[aria-label="Add primitive"]');
      addSel.value = 'box';
      addSel.dispatchEvent(new Event('change', { bubbles: true }));
      for (let i = 0; i < 40; i++) {
        if (document.querySelectorAll('.st3-out-row').length >= 4) break;
        await wait(150);
      }
      const rowsAfterAdd = document.querySelectorAll('.st3-out-row').length;
      const ptBtn = [...document.querySelectorAll('.st3-toolbar button')].find((b) => b.textContent?.includes('Path-Trace'));
      ptBtn.click();
      for (let i = 0; i < 200; i++) {
        const img = document.querySelector('.st3-render-img');
        if (img && img.complete && img.naturalWidth > 0) {
          return { rowsAfterAdd, renderW: img.naturalWidth, renderH: img.naturalHeight };
        }
        await wait(150);
      }
      return { rowsAfterAdd, renderW: 0, renderH: 0 };
    `);
    assert.ok(afterRender.rowsAfterAdd >= 4, 'adding box increases outliner rows');
    assert.ok(afterRender.renderW > 0 && afterRender.renderH > 0, `path-trace image rendered (${afterRender.renderW}x${afterRender.renderH})`);
    if (shotDir) await page.screenshot(path.join(shotDir, '02-studio-3d-pathtrace.png'));
  }

  // 2. Live test Photo Studio (#/studio/photo?photoId=1)
  const photoRes = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/studio/photo?photoId=1';
    for (let i = 0; i < 50; i++) {
      const img = document.querySelector('.stp-preview-img');
      if (img && img.complete && img.naturalWidth === 320) break;
      await wait(150);
    }
    const vividBtn = [...document.querySelectorAll('.stp-presets button')].find((b) => b.textContent === 'Vivid');
    vividBtn?.click();
    await wait(150);
    // Drag brightness slider then verify Undo actually restores brightness to 0.
    const brightSlider = [...document.querySelectorAll('.stp-slider')].find((l) => l.textContent?.includes('Brightness'))?.querySelector('input');
    let brightnessAfterDrag = '';
    let brightnessAfterUndo = '';
    if (brightSlider) {
      brightSlider.value = '40';
      brightSlider.dispatchEvent(new Event('input', { bubbles: true }));
      brightSlider.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(100);
      brightnessAfterDrag = [...document.querySelectorAll('.stp-slider')].find((l) => l.textContent?.includes('Brightness'))?.querySelector('input')?.value || '';
      const undoBtn = [...document.querySelectorAll('.st3-toolbar button')].find((b) => b.textContent === 'Undo');
      undoBtn?.click();
      await wait(100);
      brightnessAfterUndo = [...document.querySelectorAll('.stp-slider')].find((l) => l.textContent?.includes('Brightness'))?.querySelector('input')?.value || '';
    }
    const updatedImg = document.querySelector('.stp-preview-img');
    return {
      naturalWidth: updatedImg?.naturalWidth || 0,
      naturalHeight: updatedImg?.naturalHeight || 0,
      filter: updatedImg?.style?.filter || '',
      brightnessAfterDrag,
      brightnessAfterUndo,
    };
  `);
  assert.equal(photoRes.naturalWidth, 320);
  assert.equal(photoRes.naturalHeight, 200);
  assert.match(photoRes.filter, /saturate/);
  assert.equal(photoRes.brightnessAfterDrag, '40');
  assert.equal(photoRes.brightnessAfterUndo, '0');
  if (shotDir) await page.screenshot(path.join(shotDir, '03-studio-photo.png'));

  // 3. Live test Compute & Tailscale Link (#/studio/compute) — link worker node, probe, and run offloaded 3D render!
  const computeRes = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/studio/compute';
    for (let i = 0; i < 40; i++) {
      if (document.querySelector('.stc-grid')) break;
      await wait(150);
    }
    // Toggle Same-Tailscale linking checkbox
    const cb = document.querySelector('.stc-card input[type="checkbox"]');
    if (cb && !cb.disabled && !cb.checked) {
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(250);
    }
    // Link the synthetic worker node via API just as the manual form does, then reload view
    await fetch('/api/compute/peers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'rubicon' },
      body: JSON.stringify({
        name: 'Worker-Node',
        host: '127.0.0.1',
        rubiconPort: ${worker.port},
        transport: 'rubicon-http',
        via: 'auto',
      }),
    });
    location.hash = '#/studio/3d';
    await wait(150);
    location.hash = '#/studio/compute';
    for (let i = 0; i < 40; i++) {
      if (document.body.textContent?.includes('Worker-Node')) break;
      await wait(150);
    }
    // Click Probe
    const probeBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Probe');
    probeBtn?.click();
    for (let i = 0; i < 40; i++) {
      if (document.body.textContent?.includes('Rubicon HTTP')) break;
      await wait(150);
    }
    // Click Offload Now to run a real remote 3D Bob-Pipe render across the two servers!
    const offloadBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Offload Now');
    offloadBtn?.click();
    for (let i = 0; i < 80; i++) {
      const thumb = document.querySelector('.stc-thumb');
      if (thumb && thumb.complete && thumb.naturalWidth > 0) {
        return {
          hasWorker: document.body.textContent.includes('Worker-Node'),
          hasRubiconHttp: document.body.textContent.includes('Rubicon HTTP'),
          thumbW: thumb.naturalWidth,
          thumbH: thumb.naturalHeight,
        };
      }
      await wait(150);
    }
    return {
      hasWorker: document.body.textContent.includes('Worker-Node'),
      hasRubiconHttp: document.body.textContent.includes('Rubicon HTTP'),
      thumbW: 0,
      thumbH: 0,
    };
  `);
  assert.equal(computeRes.hasWorker, true);
  assert.equal(computeRes.hasRubiconHttp, true);
  if (hasBob) {
    assert.ok(computeRes.thumbW > 0 && computeRes.thumbH > 0, `offloaded render thumbnail loaded (${computeRes.thumbW}x${computeRes.thumbH})`);
  }
  if (shotDir) await page.screenshot(path.join(shotDir, '04-studio-compute.png'));

  // 4. Live test Video Studio (#/studio/video) — embeds OpenCutStudio lazily and cleanly shuts it down!
  const videoRes = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/studio/video';
    for (let i = 0; i < 100; i++) {
      const frame = document.querySelector('iframe.stv-frame');
      if (frame && frame.src && frame.src.startsWith('http://127.0.0.1:')) {
        await wait(800);
        return { iframeSrc: frame.src, hasCopyMcp: document.body.textContent.includes('Copy MCP Config') };
      }
      await wait(200);
    }
    return { iframeSrc: '', hasCopyMcp: false };
  `);
  assert.match(videoRes.iframeSrc, /^http:\/\/127\.0\.0\.1:\d+\//);
  assert.equal(videoRes.hasCopyMcp, true);
  if (shotDir) await page.screenshot(path.join(shotDir, '05-studio-video.png'));

  // Stop OpenCutStudio engine cleanly via API
  await fetch(`${base}/api/studio/video/stop`, { method: 'POST', headers: { 'X-Requested-With': 'test' } });

  const errors = await page.run(`return window.__e2eErrors;`);
  assert.deepEqual(errors, [], `unexpected browser errors: ${JSON.stringify(errors)}`);
});
