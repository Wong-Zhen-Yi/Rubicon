// Locking a folder with a PIN in headless Chrome, against a scratch server holding made-up 3D models only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { asciiStl, glbTriangle } from './model-fixtures.ts';

const hash = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test('a folder locks from its page, unlocks with the PIN pad and closes when locked again', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-browser-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  fs.mkdirSync(path.join(models, 'Ships'), { recursive: true });
  fs.mkdirSync(path.join(models, 'Okapi Parts'), { recursive: true });
  fs.writeFileSync(path.join(models, 'Ships', 'boat.glb'), glbTriangle());
  const okapiFile = path.join(models, 'Okapi Parts', 'okapi.stl');
  fs.writeFileSync(okapiFile, asciiStl());
  const before = { hash: hash(okapiFile), stat: fs.statSync(okapiFile) };

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const add = await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  });
  const lib = await add.json();
  await app.scanner.idle();
  const folders = (await (await fetch(`${base}/api/libraries/${lib.id}`)).json()).albums;
  const okapiAlbum = folders.find((a: any) => a.name === 'Okapi Parts').id;
  const okapi = (await (await fetch(`${base}/api/albums/${okapiAlbum}`)).json()).models[0].id;

  /** Types a PIN into the open PIN pad one digit at a time, as a keyboard would. */
  const TYPE = `
    const typePin = async (pin) => {
      const boxes = await wait(() => { const b = document.querySelectorAll('dialog[open] .pin-box'); return b.length === 6 && b; }, 'the PIN pad');
      for (const [i, d] of [...pin].entries()) {
        boxes[i].focus();
        boxes[i].value = d;
        boxes[i].dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    const pastePin = async (pin) => {
      const boxes = await wait(() => { const b = document.querySelectorAll('dialog[open] .pin-box'); return b.length === 6 && b; }, 'the PIN pad');
      const data = new DataTransfer();
      data.setData('text/plain', pin);
      boxes[0].dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    };
    const folderNames = () => [...document.querySelectorAll('.album-card .card-title')].map((x) => x.textContent).filter((n) => n !== 'All Models');
    const lockEntry = () => document.querySelector('.rail a[data-lock]');
  `;

  // The desktop locks the folder from its page.
  const desktop = await openChrome(`${base}/#/album/${okapiAlbum}`, '1280,800', path.join(root, 'profile-desktop'), SOFTWARE_WEBGL);
  try {
    const out = await desktop.run(`${PRELUDE}${TYPE}
      location.hash = '#/album/${okapiAlbum}';
      const lock = await wait(() => [...document.querySelectorAll('.page-head button')].find((b) => b.textContent.includes('Lock this folder')), 'the lock button');
      lock.click();
      await typePin('48291');
      document.querySelector('dialog[open] form').requestSubmit();
      const short = await wait(() => document.querySelector('dialog[open] .error-text:not([hidden])')?.textContent, 'the short PIN message');
      await typePin('482913');
      await wait(() => document.querySelector('dialog[open] h1')?.textContent.includes('again'), 'the second PIN pad');
      await typePin('000000');
      const mismatch = await wait(() => document.querySelector('dialog[open] .error-text:not([hidden])')?.textContent, 'the mismatch message');
      const asked = [];
      const { fetch } = window;
      window.fetch = (url, init) => { asked.push([url, init?.headers?.['If-None-Match'] ?? null]); return fetch(url, init); };
      await typePin('482913');
      await wait(() => location.hash === '#/' && !document.querySelector('dialog[open]'), 'Home, after the folder hid');
      const list = await wait(() => asked.find(([url]) => url === '/api/libraries'), 'the side bar asking again');
      location.hash = '#/library/${lib.id}';
      await wait(() => folderNames().length === 1, 'one folder left');
      const hidden = folderNames();
      const entry = lockEntry().textContent;
      const railHasDot = lockEntry().dataset.hasLocked === 'true';
      const noticeShown = !!(await wait(() => document.querySelector('.lock-notice:not([hidden])'), 'locked-folder notice on library'));

      // Settings → Locked folders shows the hidden count and allows toggling reminders off/on.
      location.hash = '#/settings/locks';
      const locksAlert = await wait(() => document.querySelector('.s-alert.warn')?.textContent, 'locked folders status alert');
      const toggle = (await wait(() => document.getElementById('set-lock-reminders'), 'reminders toggle')).querySelector('input');
      toggle.click();
      await wait(() => lockEntry().dataset.hasLocked !== 'true', 'rail dot hidden when reminders off');
      toggle.click();
      await wait(() => lockEntry().dataset.hasLocked === 'true', 'rail dot restored when reminders on');
      location.hash = '#/library/${lib.id}';
      await wait(() => folderNames().length === 1, 'back to library');

      // Unlock: a wrong PIN, then the right one pasted.
      lockEntry().click();
      await typePin('111111');
      const wrong = await wait(() => document.querySelector('dialog[open] .error-text:not([hidden])')?.textContent, 'the wrong PIN message');
      await pastePin('48-29-13');
      await wait(() => folderNames().length === 2, 'the folder shown again');
      const shown = folderNames();
      await wait(() => lockEntry().textContent.includes('Lock now'), 'Lock now in the rail');

      // A model open from the folder closes when it locks again.
      location.hash = '#/model/${okapi}';
      await wait(() => document.querySelector('.model-viewer')?.dataset.loaded, 'the model viewer');
      lockEntry().click();
      await wait(() => !document.querySelector('.model-viewer') && location.hash === '#/', 'the viewer closed');
      await wait(() => lockEntry().textContent.includes('Unlock'), 'Unlock in the rail');
      return { short, mismatch, hidden, entry, railHasDot, noticeShown, locksAlert, wrong, shown, keptTag: list[1] };
    `);
    assert.equal(out.short, 'Enter all 6 digits.');
    assert.match(out.mismatch, /don’t match/);
    assert.deepEqual(out.hidden, ['Ships']);
    assert.equal(out.keptTag, null, 'the page dropped the listings it kept when the folder locked');
    assert.equal(out.entry, 'Unlock');
    assert.equal(out.railHasDot, true, 'sidebar marks Unlock when locked folders exist');
    assert.equal(out.noticeShown, true, 'library page shows subtle locked-folder reminder');
    assert.match(out.locksAlert, /1 locked folder currently hidden/);
    assert.match(out.wrong, /doesn’t open any folder/);
    assert.deepEqual(out.shown.sort(), ['Okapi Parts', 'Ships']);
  } finally {
    await desktop.close();
  }

  // A phone-sized window unlocks from the More menu, and sees the folder in Settings → Locked folders.
  const phone = await openChrome(`${base}/#/library/${lib.id}`, '390,844', path.join(root, 'profile-phone'));
  try {
    const out = await phone.run(`${PRELUDE}${TYPE}
      location.hash = '#/library/${lib.id}';
      await wait(() => folderNames().length === 1, 'one folder');
      document.querySelector('.rail details:last-of-type summary').click();
      await wait(() => lockEntry()?.offsetParent, 'the Unlock entry in More');
      lockEntry().click();
      await typePin('482913');
      await wait(() => folderNames().length === 2, 'both folders');
      location.hash = '#/settings/locks';
      const row = await wait(() => document.querySelector('.panel .list-item'), 'the unlocked folder in Settings');
      const name = row.querySelector('.grow > div').textContent;
      const fits = [...document.querySelectorAll('.panel .list-item button')].every((b) => inView(b) || b.getBoundingClientRect().right <= innerWidth + 1);
      [...row.querySelectorAll('button')].find((b) => b.textContent === 'Lock').click();
      await wait(() => !document.querySelector('.panel .list-item'), 'locked again');
      location.hash = '#/library/${lib.id}';
      await wait(() => folderNames().length === 1, 'hidden again');
      return { name, fits, wide: document.documentElement.scrollWidth <= innerWidth };
    `);
    assert.equal(out.name, 'Okapi Parts');
    assert.ok(out.fits, 'the Settings buttons fit a phone');
    assert.ok(out.wide, 'nothing scrolls sideways');
  } finally {
    await phone.close();
  }

  const after = fs.statSync(okapiFile);
  assert.equal(hash(okapiFile), before.hash, 'the file on disk is unchanged');
  assert.deepEqual([after.mode, after.mtimeMs, after.size], [before.stat.mode, before.stat.mtimeMs, before.stat.size]);
});

test('a paired phone that may manage the server can set up a folder PIN from Settings → Locked folders', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-phone-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  fs.mkdirSync(path.join(models, 'Ships'), { recursive: true });
  fs.mkdirSync(path.join(models, 'Okapi Parts'), { recursive: true });
  fs.writeFileSync(path.join(models, 'Ships', 'boat.glb'), glbTriangle());
  fs.writeFileSync(path.join(models, 'Okapi Parts', 'okapi.stl'), asciiStl());

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'tray' });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const add = await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  });
  const lib = await add.json();
  await app.scanner.idle();
  const { code } = await (await fetch(base + '/api/control/pair', {
    method: 'POST', headers: { Authorization: 'Bearer tray', 'Content-Type': 'application/json' }, body: '{}',
  })).json();
  // Simulate a remote paired phone (not trusted as the local computer).
  app.store.update({ trustLocal: false });

  const phone = await openChrome(`${base}/#/pair/${code}`, '390,844', path.join(root, 'profile-phone'));
  try {
    // Choosing any folder on the server is for devices that may manage it. The app asks what it may do when it starts.
    await phone.run(`${PRELUDE} await wait(() => document.querySelector('.rail, .splash-card button, .auth-card button'), 'pairing');`);
    app.store.update({ trustLocal: true });
    const [{ id }] = await (await fetch(base + '/api/devices')).json();
    await fetch(`${base}/api/devices/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' }, body: '{"canManage":true}' });
    app.store.update({ trustLocal: false });
    await phone.run('setTimeout(() => location.reload(), 0); await new Promise((r) => setTimeout(r, 50));').catch(() => {});
    const out = await phone.run(`${PRELUDE}
      const typePin = async (pin) => {
        const boxes = await wait(() => { const b = document.querySelectorAll('dialog[open] .pin-box'); return b.length === 6 && b; }, 'the PIN pad');
        for (const [i, d] of [...pin].entries()) {
          boxes[i].focus();
          boxes[i].value = d;
          boxes[i].dispatchEvent(new Event('input', { bubbles: true }));
        }
      };
      const folderNames = () => [...document.querySelectorAll('.album-card .card-title')].map((x) => x.textContent).filter((n) => n !== 'All Models');

      // Wait until paired and inside the app (dismiss splash if shown).
      await wait(() => document.querySelector('.rail') || document.querySelector('.splash-card button'), 'paired shell');
      const openBtn = document.querySelector('.splash-card button') || [...document.querySelectorAll('.auth-card button')].find((b) => b.textContent.includes('Open library'));
      if (openBtn) openBtn.click();
      await wait(() => document.querySelector('.rail'), 'main shell');

      // Open Settings → Locked folders on the paired phone.
      location.hash = '#/settings/locks';
      const lockFolderBtn = await wait(() => [...document.querySelectorAll('.panel button')].find((b) => b.textContent.includes('Lock a folder')), 'Lock a folder button on phone');
      const hasForgot = [...document.querySelectorAll('.panel h2')].some((h) => h.textContent.includes('Forgot a PIN'));
      lockFolderBtn.click();

      // Choose Models → Okapi Parts from the storage browser.
      const modelsEntry = await wait(() => [...document.querySelectorAll('dialog.storage-dialog .picker-list button')].find((b) => b.textContent.includes('Models')), 'Models library shortcut');
      modelsEntry.click();
      const okapiEntry = await wait(() => [...document.querySelectorAll('dialog.storage-dialog .picker-list button')].find((b) => b.textContent.includes('Okapi Parts')), 'Okapi Parts folder');
      okapiEntry.click();
      const chooseBtn = await wait(() => {
        const b = [...document.querySelectorAll('dialog.storage-dialog .dialog-actions button')].find((x) => x.textContent.includes('Choose folder'));
        return b && !b.disabled && b;
      }, 'Choose folder button');
      chooseBtn.click();

      // Set and confirm the 6-digit PIN.
      await typePin('519283');
      await wait(() => document.querySelector('dialog[open] h1')?.textContent.includes('again'), 'PIN confirmation');
      await typePin('519283');
      await wait(() => !document.querySelector('dialog[open]'), 'PIN dialog closed');

      // Confirm Okapi Parts is hidden, then unlock it with the PIN just set.
      location.hash = '#/library/${lib.id}';
      await wait(() => folderNames().length === 1, 'Okapi Parts hidden');
      const hidden = folderNames();

      document.querySelector('.rail details:last-of-type summary').click();
      const unlockEntry = await wait(() => document.querySelector('.rail a[data-lock]'), 'Unlock entry');
      unlockEntry.click();
      await typePin('519283');
      await wait(() => folderNames().length === 2, 'Okapi Parts unlocked');
      const shown = folderNames();

      // Lock Okapi Parts again so the rail returns to Unlock before testing library-level lock.
      document.querySelector('.rail details:last-of-type summary').click();
      const lockAllEntry = await wait(() => document.querySelector('.rail a[data-lock="open"]'), 'Lock now entry');
      lockAllEntry.click();
      await wait(() => folderNames().length === 1, 'Okapi Parts locked again');

      // Lock an entire library directly from Settings → Libraries using the Lock button on its card.
      location.hash = '#/settings/libraries';
      const lockLibBtn = await wait(() => document.querySelector('.panel .list-item button[aria-label="Lock Models"]'), 'Lock button on library card');
      lockLibBtn.click();
      await typePin('654321');
      await wait(() => document.querySelector('dialog[open] h1')?.textContent.includes('again'), 'library PIN confirmation');
      await typePin('654321');
      await wait(() => !document.querySelector('.panel .list-item'), 'library hidden after locking');
      const hiddenInSettings = !document.querySelector('.panel .list-item');

      // Unlock the library again, verify it reappears with Unlocked status, then re-lock in one tap.
      document.querySelector('.rail details:last-of-type summary').click();
      const unlockAgain = await wait(() => document.querySelector('.rail a[data-lock="closed"]'), 'Unlock entry');
      unlockAgain.click();
      await typePin('654321');
      const relockBtn = await wait(() => document.querySelector('.panel .list-item button[aria-label="Lock Models again"]'), 're-lock button on unlocked library');
      const hasUnlockedBadge = document.querySelector('.panel .list-item').textContent.includes('Unlocked');
      relockBtn.click();
      await wait(() => !document.querySelector('.panel .list-item'), 'library re-locked in one tap');

      return { hasForgot, hidden, shown, hiddenInSettings, hasUnlockedBadge };
    `);
    assert.equal(out.hasForgot, false, 'Forgot a PIN recovery stays local-only');
    assert.deepEqual(out.hidden, ['Ships']);
    assert.deepEqual(out.shown.sort(), ['Okapi Parts', 'Ships']);
    assert.equal(out.hiddenInSettings, true);
    assert.equal(out.hasUnlockedBadge, true);
  } finally {
    await phone.close();
  }
});

test('folder pickers offer the libraries even when the library list loads slowly', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-slow-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  fs.mkdirSync(path.join(models, 'Ships'), { recursive: true });
  fs.writeFileSync(path.join(models, 'Ships', 'boat.glb'), glbTriangle());
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  });
  await app.scanner.idle();

  // The splash waits for a click, so the page can be given a slow library list before anything loads.
  const slowly = (hash: string) => `
    const ready = Date.now() + 15000;
    const enter = () => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Open library'));
    while (!enter() && Date.now() < ready) await new Promise((r) => setTimeout(r, 50));
    if (!enter()) throw new Error('No splash screen');
    const realFetch = window.fetch;
    window.fetch = async (...args) => {
      if (new URL(args[0]?.url ?? args[0], location.href).pathname === '/api/libraries') await new Promise((r) => setTimeout(r, 1500));
      return realFetch(...args);
    };
    location.hash = '${hash}';
    enter().click();
  `;
  const check = async (name: string, hash: string, body: string) => {
    const page = await openChrome(base, '1280,800', path.join(root, name));
    try {
      assert.equal(await page.run(`${slowly(hash)}${PRELUDE}${body}`), true);
    } finally {
      await page.close();
    }
  };
  await check('settings', '#/settings/locks', `
    (await wait(() => [...document.querySelectorAll('.panel button')].find((b) => b.textContent.includes('Lock a folder')), 'Lock a folder button')).click();
    return !!(await wait(() => [...document.querySelectorAll('dialog.storage-dialog .picker-list button')].find((b) => b.textContent.includes('Models')), 'Models in the picker', 5000));
  `);
  await check('search', '#/search?mode=files', `
    return !!(await wait(() => [...document.querySelectorAll('.storage-page .picker-list button')].find((b) => b.textContent.includes('Models')), 'Models in file search', 5000));
  `);
});

test('pages say which requests they make by themselves', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-lock-background-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  fs.mkdirSync(path.join(models, 'Ships'), { recursive: true });
  fs.writeFileSync(path.join(models, 'Ships', 'boat.glb'), glbTriangle());
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  });
  await app.scanner.idle();

  const page = await openChrome(base, '1280,800', path.join(root, 'profile'), SOFTWARE_WEBGL);
  try {
    const out = await page.run(`${PRELUDE}
      const asked = [];
      const real = window.fetch.bind(window);
      let running = false;
      window.fetch = (url, init) => {
        const pathname = new URL(url, location.origin).pathname;
        const background = new Headers(init?.headers).has('X-Rubicon-Background');
        if ((init?.method ?? 'GET') === 'GET') asked.push({ pathname, background });
        if (pathname === '/api/scan' && (init?.method ?? 'GET') === 'GET') {
          const status = { running, libraryName: 'Models', found: 1, processed: 1, added: 0, removed: 0, finishedAt: 1, errors: [], roots: [] };
          return Promise.resolve(new Response(JSON.stringify(status), { headers: { 'Content-Type': 'application/json' } }));
        }
        return real(url, init);
      };
      const of = (pathname) => asked.filter((x) => x.pathname === pathname).map((x) => x.background);

      // Opening a page is a person's doing. Drawing the list again when an automatic scan ends is not.
      running = true;
      location.hash = '#/settings/libraries';
      await wait(() => of('/api/scan').length, 'the scan status');
      const opened = of('/api/libraries');
      asked.length = 0;
      running = false;
      await wait(() => of('/api/libraries').length >= 2, 'the libraries, drawn again');
      const afterScan = of('/api/libraries');

      // Another device finished something: Home loads its shelves again.
      asked.length = 0;
      location.hash = '#/';
      await wait(() => of('/api/home').length, 'Home');
      const home = of('/api/home');
      await settle();
      const streams = [];
      window.EventSource = class extends EventTarget {
        constructor(url) { super(); this.url = url; streams.push(this); }
        close() {}
      };
      let hidden = true;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event('visibilitychange'));
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      const live = await wait(() => streams.find((x) => x.url.startsWith('/api/events')), 'the live stream');
      asked.length = 0;
      live.dispatchEvent(new MessageEvent('watch', { data: JSON.stringify({ items: [{ itemId: 1, position: 0, resume: 0, watched: true, updatedAt: 1 }] }) }));
      await wait(() => of('/api/home').length, 'Home again');
      return { opened, afterScan, home, live: of('/api/home') };
    `);
    assert.ok(out.opened.length && out.opened.every((b: boolean) => !b), 'opening Settings is use');
    assert.deepEqual(out.afterScan, [true, true]);
    assert.deepEqual(out.home, [false]);
    assert.deepEqual(out.live, [true]);
  } finally {
    await page.close();
  }
});
