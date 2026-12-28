// Settings in a real browser, on desktop and phone sizes (synthetic scratch data only).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE } from './chrome.ts';

const TABS = ['devices', 'appearance', 'locks', 'libraries', 'drives', 'playback', 'captions', 'language', 'server'];

const HELPERS = `${PRELUDE}
  const open = async (tab) => {
    location.hash = '#/settings/' + tab;
    await wait(() => document.querySelector('.s-nav-item[aria-current="page"]')?.dataset.tab === tab, tab + ' section');
  };
  const row = (id) => wait(() => document.getElementById(id), id);
  const arrow = (el) => { const b = el.querySelector('.s-reset'); return !!b && !b.hidden; };
  const config = async () => (await (await fetch('/api/settings')).json()).config;
  const saved = async (key, value) => {
    for (let i = 0; i < 100; i++) {
      if ((await config())[key] === value) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(key + ' was not saved as ' + value + ', it is ' + (await config())[key]);
  };
  const type = (input, value) => { input.focus(); input.value = value; input.dispatchEvent(new Event('change', { bubbles: true })); input.blur(); };
`;

async function scratch(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-settings-ui-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  await (await fetch(`http://127.0.0.1:${app.port}/api/settings`)).json(); // Its first answer waits for a GPU probe, which is slow on a busy computer.
  t.after(() => app.close());
  return { root, base: `http://127.0.0.1:${app.port}/#/settings/devices` };
}

test('Settings on a computer: search, and controls that save as they change', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const { root, base } = await scratch(t);
  const page = await openChrome(base, '1280,820', path.join(root, 'profile'));
  t.after(() => page.close());

  // The arrows compare with a copy of the server's defaults, so on a new server there must be none.
  assert.deepEqual(await page.run(`${HELPERS}
    const arrows = [];
    for (const tab of ${JSON.stringify(TABS)}) {
      await open(tab);
      arrows.push(...[...document.querySelectorAll('.s-reset:not([hidden])')].map((b) => tab + ': ' + b.getAttribute('aria-label')));
    }
    return arrows;
  `), [], 'a new server has nothing to reset');

  const device = await page.run(`${HELPERS}
    await open('devices');
    (await row('set-autoplay')).querySelector('label').click();
    const autoplay = JSON.parse(localStorage.getItem('rubicon.autoplay'));

    // "/" goes to the search box, and a result opens its page at that setting.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    const search = document.querySelector('.s-search input');
    const slash = document.activeElement === search;
    search.value = 'mint';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const hits = [...document.querySelectorAll('.s-search-hit-title')].map((x) => x.textContent);
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await wait(() => document.activeElement?.id === 'set-accent', 'the setting that was searched for');

    const root = document.documentElement.dataset;
    const press = (text) => [...document.querySelectorAll('.s-content button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === text).click();
    press('OLED black');
    press('Mint');
    press('Compact');
    const chosen = [root.theme, root.accent, root.density];
    const accent = await row('set-accent');
    const before = arrow(accent);
    accent.querySelector('.s-reset').click();
    const reset = [root.accent, before, arrow(accent)];
    press('Restore defaults');
    const restored = [root.theme, root.accent, root.density];

    await open('captions');
    const size = await wait(() => document.querySelector('input[type="range"][aria-label="Size"]'), 'size slider');
    const sample = document.querySelector('.s-sub-sample');
    const small = sample.style.fontSize;
    size.value = '150';
    size.dispatchEvent(new Event('input', { bubbles: true }));
    return { autoplay, slash, hits, chosen, reset, restored, small, large: sample.style.fontSize };
  `);
  assert.deepEqual(device, {
    autoplay: false,
    slash: true,
    hits: ['Accent color'],
    chosen: ['OLED black', 'Mint', 'Compact'],
    reset: ['Amber', true, false],
    restored: ['Dark', 'Amber', 'Comfortable'],
    small: '16px',
    large: '24px',
  });

  const server = await page.run(`${HELPERS}
    await open('playback');
    const streams = await row('set-transcodes');
    const more = streams.querySelector('button[aria-label^="Increase"]');
    more.click();
    more.click();
    await saved('maxTranscodes', 6);
    await wait(() => arrow(streams), 'reset arrow');
    streams.querySelector('.s-reset').click();
    await saved('maxTranscodes', 4);
    await wait(() => streams.querySelector('input').value === '4' && !arrow(streams), 'default shown again');
    // A press still waiting to be sent is not lost by leaving the page.
    more.click();
    await open('server');
    await saved('maxTranscodes', 5);

    const scan = await row('set-scan');
    const every = scan.querySelector('select');
    every.value = '360';
    every.dispatchEvent(new Event('change', { bubbles: true }));
    await saved('scanIntervalMinutes', 360);
    every.value = 'custom';
    every.dispatchEvent(new Event('change', { bubbles: true }));
    type(scan.querySelector('input'), '45');
    await saved('scanIntervalMinutes', 45);

    // Organizing moves files on disk, so it asks first.
    const organize = (await row('set-organize')).querySelector('input');
    organize.click();
    const ask = await wait(() => document.querySelector('dialog[open]'), 'the question');
    [...ask.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
    await wait(() => !organize.checked, 'the switch back off');
    const cancelled = (await config()).organizeShows;
    organize.click();
    [...(await wait(() => document.querySelector('dialog[open]'), 'the question again')).querySelectorAll('button')].find((b) => b.textContent === 'Organize folders').click();
    await saved('organizeShows', true);

    // What the server refuses goes back to what it has.
    await open('language');
    const endpoint = await wait(() => document.querySelector('input[aria-label="Endpoint"]'), 'endpoint');
    const was = endpoint.value;
    type(endpoint, 'http://example.com:11434');
    await wait(() => endpoint.value === was, 'the refused address put back');
    return { cancelled, endpoint: (await config()).ollamaUrl === was };
  `);
  assert.deepEqual(server, { cancelled: false, endpoint: true });

  assert.equal(await page.run(`${HELPERS}
    await open('libraries');
    (await wait(() => document.querySelector('.empty button'), 'Add library')).click();
    await wait(() => document.querySelector('dialog[open] .s-type-card'), 'the library dialog');
    const types = document.querySelectorAll('dialog[open] .s-type-card').length;
    document.querySelector('dialog[open] button.ghost:not(.small)').click();
    return types;
  `), 4);
});

test('Add library reports an unavailable drop and accepts a folder the scanner can read', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const { root, base } = await scratch(t);
  const folder = path.join(root, 'Test Folder');
  const unavailable = path.join(folder, 'Unavailable Entry');
  fs.mkdirSync(path.join(folder, 'Visible Entry'), { recursive: true });
  fs.mkdirSync(unavailable);
  const error = Object.assign(new Error('Entry metadata is unavailable'), { code: 'EACCES', syscall: 'lstat' });
  const { opendir, readdir, lstat } = fs.promises;
  t.mock.method(fs.promises, 'opendir', (candidate: fs.PathLike) => candidate === folder ? Promise.reject(error) : opendir(candidate));
  t.mock.method(fs.promises, 'readdir', (candidate: fs.PathLike, options?: { withFileTypes: true }) =>
    candidate === folder && options?.withFileTypes ? Promise.reject(error) : options ? readdir(candidate, options) : readdir(candidate));
  t.mock.method(fs.promises, 'lstat', (entry: fs.PathLike) => entry === unavailable ? Promise.reject(error) : lstat(entry));
  const page = await openChrome(base, '1280,820', path.join(root, 'profile'));
  t.after(() => page.close());

  assert.equal(await page.run(`${HELPERS}
    window.rubiconFolderDrop = true;
    await open('libraries');
    (await wait(() => document.querySelector('.empty button'), 'Add library')).click();
    const dialog = await wait(() => document.querySelector('dialog[open]'), 'library dialog');
    const drop = (folder) => dialog.querySelector('[data-library-folder-drop]').dispatchEvent(
      new CustomEvent('library-folder-drop', { detail: [folder] }),
    );
    dialog.querySelector('input[required]').value = 'Test library';
    drop(${JSON.stringify(path.join(root, 'Unavailable Folder'))});
    const submit = dialog.querySelector('button[type="submit"]');
    submit.click();
    const error = await wait(() => dialog.querySelector('.error-text')?.textContent, 'folder validation');
    if (error.includes(${JSON.stringify(root)})) throw new Error('The error included the folder path');
    dialog.querySelector('input[aria-label="Folder path"]').value = '';
    drop(${JSON.stringify(folder)});
    const browse = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Browse');
    browse.click();
    const picker = await wait(() => document.querySelector('dialog[open].storage-dialog'), 'folder picker');
    await wait(() => picker.querySelector('.picker-list button')?.textContent === 'Visible Entry', 'the readable entry');
    if (picker.querySelector('.storage-status').textContent !== 'Some entries could not be read.') throw new Error('The partial listing needs a warning');
    picker.querySelector('.dialog-actions button.primary').click();
    await wait(() => !picker.open, 'the chosen folder');
    submit.click();
    await wait(() => !dialog.open, 'the corrected folder is saved');
    return error;
  `), 'Rubicon cannot open that folder. Check that the drive is connected and the folder exists on the computer running Rubicon.');
});

test('Settings on a phone: every section fits a 320px screen', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const { root, base } = await scratch(t);
  const page = await openChrome(base, '320,740', path.join(root, 'profile'));
  t.after(() => page.close());
  await page.phoneViewport(320, 740);
  assert.deepEqual(await page.run(`${HELPERS}
    const problems = [];
    for (const tab of ${JSON.stringify(TABS)}) {
      await open(tab);
      await settle();
      const nav = document.querySelector('.phone-settings-title select');
      if (nav.value !== tab || !inView(nav) || nav.getBoundingClientRect().right > 321) {
        problems.push(tab + ': section picker is missing or out of view');
      }
      for (const el of document.querySelectorAll('.s-content *')) {
        const r = el.getBoundingClientRect();
        if (r.width && r.right > 321 && !el.closest('.visually-hidden')) { problems.push(tab + ': ' + el.className + ' reaches ' + Math.round(r.right)); break; }
      }
    }
    return problems;
  `), []);
});

test('Settings pauses background polling while the tab is hidden and resumes on visible', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const { root, base } = await scratch(t);
  const page = await openChrome(base, '1280,820', path.join(root, 'profile'));
  t.after(() => page.close());

  const result = await page.run(`${HELPERS}
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
    const setHidden = (v) => {
      hidden = v;
      document.dispatchEvent(new Event('visibilitychange'));
    };

    const counts = { scan: 0, translate: 0, updates: 0, captions: 0, libraries: 0, settings: 0 };
    let scanState = { running: true, libraryName: 'Movies', found: 10, processed: 3, added: 0, removed: 0, finishedAt: null, errors: [], roots: [] };
    let translateState = { running: true, done: 1, total: 5, translated: 1, pending: 4, finishedAt: null, error: null };
    let updatesState = { available: true, automatic: true, commit: '1111111', target: null, phase: 'ready', checkedAt: null };
    let captionsState = { phase: 'installing', enabled: false, message: 'Downloading...' };

    const origFetch = window.fetch.bind(window);
    const jsonResp = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const pathname = new URL(url, location.origin).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && pathname === '/api/scan') { counts.scan++; return jsonResp(scanState); }
      if (method === 'GET' && pathname === '/api/translate') { counts.translate++; return jsonResp(translateState); }
      if (method === 'GET' && pathname === '/api/updates') { counts.updates++; return jsonResp(updatesState); }
      if (method === 'GET' && pathname === '/api/captions/setup') { counts.captions++; return jsonResp(captionsState); }
      if (method === 'GET' && pathname === '/api/libraries') { counts.libraries++; }
      if (method === 'GET' && pathname === '/api/settings') { counts.settings++; }
      return origFetch(input, init);
    };

    // 1. Libraries panel: /api/scan (1.5s) and /api/translate (1.5s)
    await open('libraries');
    await wait(() => counts.scan >= 1 && counts.translate >= 1, 'initial library polls');
    setHidden(true);
    const libHiddenStart = { scan: counts.scan, translate: counts.translate };
    await sleep(2200);
    const libWhileHidden = { scan: counts.scan - libHiddenStart.scan, translate: counts.translate - libHiddenStart.translate };

    // Finish both while hidden, then return to visible and verify immediate catch-up + transitions.
    scanState = { running: false, libraryName: null, found: 10, processed: 10, added: 1, removed: 0, finishedAt: Math.floor(Date.now() / 1000), errors: [], roots: [] };
    translateState = { running: false, done: 5, total: 5, translated: 5, pending: 0, finishedAt: Math.floor(Date.now() / 1000), error: null };
    const libsBeforeResume = counts.libraries;
    setHidden(false);
    await wait(() => counts.scan > libHiddenStart.scan && counts.translate > libHiddenStart.translate, 'immediate library resume', 1000);
    await wait(() => counts.libraries > libsBeforeResume, 'wasRunning triggers draw()', 1000);

    // Leave libraries tab and ensure cleanup removed listeners/timers.
    await open('devices');
    const libAfterCleanupStart = { scan: counts.scan, translate: counts.translate };
    setHidden(true);
    setHidden(false);
    await sleep(300);
    const libAfterCleanup = { scan: counts.scan - libAfterCleanupStart.scan, translate: counts.translate - libAfterCleanupStart.translate };

    // 2. Updates panel: /api/updates (2s)
    await open('server');
    await wait(() => counts.updates >= 1, 'initial updates fetch');
    setHidden(true);
    const updHiddenStart = counts.updates;
    await sleep(2600);
    const updWhileHidden = counts.updates - updHiddenStart;
    setHidden(false);
    await wait(() => counts.updates > updHiddenStart, 'immediate updates resume', 1000);

    await open('devices');
    const updAfterCleanupStart = counts.updates;
    setHidden(true);
    setHidden(false);
    await sleep(300);
    const updAfterCleanup = counts.updates - updAfterCleanupStart;

    // 3. Captions setup panel: /api/captions/setup (1s)
    await open('captions');
    await wait(() => counts.captions >= 1, 'initial captions fetch');
    setHidden(true);
    const capHiddenStart = counts.captions;
    await sleep(1600);
    const capWhileHidden = counts.captions - capHiddenStart;

    // Finish installation while hidden, verify resume triggers reload() (/api/settings).
    captionsState = { phase: 'ready', enabled: true, message: null };
    const settingsBeforeResume = counts.settings;
    setHidden(false);
    await wait(() => counts.captions > capHiddenStart, 'immediate captions resume', 1000);
    await wait(() => counts.settings > settingsBeforeResume, 'wasInstalling triggers reload()', 1000);

    await open('devices');
    const capAfterCleanupStart = counts.captions;
    setHidden(true);
    setHidden(false);
    await sleep(300);
    const capAfterCleanup = counts.captions - capAfterCleanupStart;

    return {
      libWhileHidden,
      libAfterCleanup,
      updWhileHidden,
      updAfterCleanup,
      capWhileHidden,
      capAfterCleanup,
    };
  `);

  assert.deepEqual(result, {
    libWhileHidden: { scan: 0, translate: 0 },
    libAfterCleanup: { scan: 0, translate: 0 },
    updWhileHidden: 0,
    updAfterCleanup: 0,
    capWhileHidden: 0,
    capAfterCleanup: 0,
  });
});
