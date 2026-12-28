// The 3D previews draw a frame when something changes, not sixty times a second. A page left open must not keep the
// graphics card, or on a PC without one several processor cores, busy with a picture that stays the same.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { cleanupStack } from './cleanup.ts';
import { glbTriangle } from './model-fixtures.ts';

/**
 * `during(act)` says in how many of the next 20 animation frames something was drawn. Counting frames instead of time
 * gives the same answer on a busy computer.
 */
const COUNT_FRAMES = `
  const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
  if (!window.__drawn) {
    window.__drawn = 0;
    const real = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (...args) { window.__drawn++; return real.apply(this, args); };
  }
  const during = async (act = () => {}) => {
    let drawn = 0;
    act();
    for (let i = 0; i < 20; i++) { const before = window.__drawn; await nextFrame(); if (window.__drawn > before) drawn++; }
    return drawn;
  };
  /** Waits until nothing is drawn any more. */
  const still = async () => { for (let i = 0; i < 6; i++) if (await during() === 0) return true; return false; };
`;

test('3D previews rest while nothing changes, and draw again when it does', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-viewport-idle-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const page = await openChrome(`http://127.0.0.1:${app.port}/#/studio/3d`, '900,700', path.join(tmp, 'chrome'), SOFTWARE_WEBGL);
  cleanup.defer(() => page.close());

  const studio = await page.run(`${PRELUDE}
    location.hash = '#/studio/3d';
    ${COUNT_FRAMES}
    const pill = (name) => [...document.querySelectorAll('.st3-pill')].find((b) => b.textContent === name);
    await wait(() => pill('Front') && document.querySelector('.st3-canvas')?.width > 300, 'the 3D Studio');
    const out = { rested: await still() };
    if (!out.rested) return out;
    const canvas = document.querySelector('.st3-canvas');
    out.view = await during(() => pill('Front').click());
    await still();
    out.zoom = await during(() => canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true })));
    await still();
    // A made-up pointer can't be captured by the page.
    canvas.setPointerCapture = canvas.releasePointerCapture = () => {};
    const pointer = (type, x) => canvas.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, clientX: x, clientY: 200, bubbles: true }));
    out.turn = await during(() => { pointer('pointerdown', 200); pointer('pointermove', 260); pointer('pointerup', 260); });
    await still();
    out.resize = await during(() => { canvas.parentElement.style.maxWidth = '200px'; });
    out.restedAgain = await still();
    return out;
  `);
  assert.equal(studio.rested, true, 'the 3D Studio stops drawing once its model is shown');
  assert.ok(studio.view >= 1, 'another view is drawn');
  assert.ok(studio.zoom >= 1, 'zooming is drawn');
  assert.ok(studio.turn >= 5, `turning glides over several frames (${studio.turn})`);
  assert.equal(studio.resize >= 1, true, 'a new size is drawn');
  assert.equal(studio.restedAgain, true);

  const workspaces = await page.run(`${PRELUDE}
    const workspace = (name) => document.querySelector('.st3-workspaces [data-workspace="' + name + '"]');
    const project = () => document.querySelector('.st3-toolbar [aria-label="Project"]').value;
    const inspector = () => document.querySelector('.st3-inspector .st3-panel-head').textContent;
    const modelTools = () => Boolean(document.querySelector('[aria-label="Add primitive"]'))
      && Boolean(document.querySelector('[aria-label="Export 3D"]'))
      && !document.querySelector('.st3-pipe-drawer').hidden;
    const orbit = () => document.querySelector('.st3-inspector input[type="checkbox"]');
    const frames = () => document.querySelector('.st3-inspector input[type="number"]').value;
    const originalProject = project();
    const canvas = document.querySelector('.st3-canvas');
    const startedInModeling = workspace('modeling').getAttribute('aria-pressed') === 'true' && modelTools() && !orbit();
    workspace('animation').click();
    const animationOpened = workspace('animation').getAttribute('aria-pressed') === 'true' && inspector() === 'Turntable';
    const modelingToolsHidden = !document.querySelector('[aria-label="Add primitive"], [aria-label="Export 3D"], .st3-out-row')
      && document.querySelector('.st3-pipe-drawer').hidden;
    const orbitOff = !orbit().checked && frames() === '1';
    orbit().click();
    await wait(() => orbit().checked && frames() === '24', 'the enabled turntable');
    workspace('modeling').click();
    const modelingRestored = modelTools() && inspector() === 'Object Inspector';
    workspace('animation').click();
    return {
      startedInModeling, animationOpened, modelingToolsHidden, orbitOff, modelingRestored,
      sameProject: project() === originalProject,
      sameViewport: document.querySelector('.st3-canvas') === canvas,
      animationRetained: orbit().checked && frames() === '24',
    };
  `);
  assert.deepEqual(workspaces, {
    startedInModeling: true, animationOpened: true, modelingToolsHidden: true, orbitOff: true, modelingRestored: true,
    sameProject: true, sameViewport: true, animationRetained: true,
  });
});
