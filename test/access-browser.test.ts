// What the web app offers a paired device, before and after it may manage the server (synthetic scratch data only).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { cleanupStack } from './cleanup.ts';
import { chrome, openChrome, PRELUDE } from './chrome.ts';

test('a phone sees only what it may do', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-access-ui-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(root, { recursive: true, force: true }));
  const media = path.join(root, 'media');
  fs.mkdirSync(media);
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'tray' });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const post = async (url: string, method: string, body: unknown, headers = {}) => (await fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test', ...headers }, body: JSON.stringify(body),
  })).json();
  await post('/api/libraries', 'POST', { name: 'Test Movies', type: 'movies', paths: [media] });
  await app.scanner.idle();
  const { code } = await post('/api/control/pair', 'POST', {}, { Authorization: 'Bearer tray' });

  await (await fetch(`${base}/api/settings`)).json(); // Its first answer waits for a GPU probe, which is slow on a busy computer.
  app.store.update({ trustLocal: false });
  const page = await openChrome(`${base}/#/pair/${code.replace('-', '')}`, '390,844', path.join(root, 'profile'));
  cleanup.defer(() => page.close());

  const LOOK = `${PRELUDE}
    const failed = [];
    const realFetch = window.fetch;
    window.fetch = async (...args) => {
      const res = await realFetch(...args);
      if (res.status >= 400) failed.push(res.status + ' ' + new URL(args[0]?.url ?? args[0], location.href).pathname);
      return res;
    };
    const open = async (hash, sel) => { location.hash = hash; return wait(() => document.querySelector(sel), hash); };
    const section = (id) => open('#/settings/' + id, '.s-nav-item[aria-current="page"][data-tab="' + id + '"]');
    await section('devices');
    const picker = document.querySelector('.phone-settings-title select');
    if (!inView(picker)) throw new Error('Section picker is missing');
    const tabs = [...picker.options].map(option => option.value);
    const deviceButtons = [...document.querySelectorAll('#set-paired button')].map((b) => b.textContent);
    await section('captions');
    const captions = !!document.getElementById('set-captions');
    await section('locks');
    const lockAny = [...document.querySelectorAll('.s-content button')].some((b) => b.textContent === 'Lock a folder');
    await section('libraries');
    await wait(() => document.querySelector('.s-content .list-item'), 'the library');
    const libraryButtons = [...document.querySelectorAll('.s-content .list-item button')].map((b) => b.textContent);
    const add = [...document.querySelectorAll('.s-content button')].some((b) => b.textContent === 'Add library');
    await open('#/search', '.search-field');
    const files = !!document.querySelector('.tabs');
    location.hash = '#/settings/server';
    await wait(() => document.querySelector('.s-nav-item[aria-current="page"]')?.dataset.tab === (tabs.includes('server') ? 'server' : 'devices'), 'the section it may open');
    window.fetch = realFetch;
    return { tabs, deviceButtons, captions, libraryButtons, add, files, lockAny, failed };
  `;
  await page.run(`${PRELUDE}
    const enter = await wait(() => document.querySelector('.rail') || [...document.querySelectorAll('button')].find((b) => /open library|continue|start/i.test(b.textContent)), 'the library after pairing');
    if (enter.matches('button')) enter.click();
    await wait(() => document.querySelector('.rail'), 'the library');
  `);
  assert.deepEqual(await page.run(LOOK), {
    tabs: ['devices', 'appearance', 'locks', 'libraries', 'captions'],
    deviceButtons: ['Unpair this device'],
    captions: false, libraryButtons: ['Hide', 'Scan', 'Lock'], add: false, files: false, lockAny: false, failed: [],
  });

  app.store.update({ trustLocal: true });
  const [device] = await (await fetch(`${base}/api/devices`)).json();
  await post(`/api/devices/${device.id}`, 'PUT', { canManage: true });
  app.store.update({ trustLocal: false });
  await page.run(`setTimeout(() => location.reload(), 0); await new Promise((r) => setTimeout(r, 50));`).catch(() => {});
  await page.run(`${PRELUDE} await wait(() => document.querySelector('.rail'), 'the library again');`);
  const managing = await page.run(LOOK);
  assert.deepEqual(managing.failed, []);
  assert.ok(['drives', 'playback', 'language', 'server'].every((tab) => managing.tabs.includes(tab)));
  assert.deepEqual([managing.captions, managing.add, managing.files, managing.lockAny], [true, true, true, true]);
  assert.deepEqual(managing.libraryButtons, ['Hide', 'Scan', 'Edit', 'Lock', 'Remove']);
});
