// What the web app offers a paired device, before and after it may manage the server (synthetic scratch data only).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { cleanupStack } from './cleanup.ts';
import { chrome, openChrome, PRELUDE } from './chrome.ts';

test('a paired phone finds Storage before and after the host lets it manage', { skip: !chrome && 'needs Chrome' }, async (t) => {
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
  await page.phoneViewport(390, 844);

  const LOOK = `${PRELUDE}
    const failed = [];
    const storageRequests = [];
    const realFetch = window.fetch;
    window.fetch = async (...args) => {
      const pathname = new URL(args[0]?.url ?? args[0], location.href).pathname;
      if (pathname.startsWith('/api/fs') || pathname.startsWith('/api/tailscale')) storageRequests.push(pathname);
      if (pathname === '/api/tailscale/drives') return Response.json({ drives: [] });
      const res = await realFetch(...args);
      if (res.status >= 400) failed.push(res.status + ' ' + pathname);
      return res;
    };
    const open = async (hash, sel) => { location.hash = hash; return wait(() => document.querySelector(sel), hash); };
    const section = (id) => open('#/settings/' + id, '.s-nav-item[aria-current="page"][data-tab="' + id + '"]');
    await section('devices');
    const picker = document.querySelector('.phone-settings-title select');
    if (!inView(picker)) throw new Error('Section picker is missing');
    const tabs = [...picker.options].map(option => option.value);
    const deviceButtons = [...document.querySelectorAll('#set-paired button')].map((b) => b.textContent);
    const permission = document.querySelector('#set-paired .s-pill:last-child').textContent;
    picker.value = 'drives';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    const mount = await wait(() => document.getElementById('set-mount-drive'), 'Storage from the picker');
    const mountButton = [...mount.querySelectorAll('button')].find((b) => b.textContent === 'Mount drive');
    const managePath = mount.innerText.includes('Server management required') &&
      mount.innerText.includes('On the computer running Rubicon, open Settings → Devices') &&
      mount.innerText.includes('Let it manage');
    const storageVisible = inView(mount) && (!mountButton || inView(mountButton));
    const settingsSearch = document.querySelector('.s-search input');
    settingsSearch.value = 'mount drive';
    settingsSearch.dispatchEvent(new Event('input', { bubbles: true }));
    const storageHit = document.querySelector('.s-search-hit-title')?.textContent;
    const requests = storageRequests.slice();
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
    return { tabs, deviceButtons, permission, mountButton: !!mountButton, managePath, storageVisible, storageHit, requests,
      captions, libraryButtons, add, files, lockAny, failed };
  `;
  await page.run(`${PRELUDE}
    const enter = await wait(() => document.querySelector('.rail') || [...document.querySelectorAll('button')].find((b) => /open library|continue|start/i.test(b.textContent)), 'the library after pairing');
    if (enter.matches('button')) enter.click();
    await wait(() => document.querySelector('.rail'), 'the library');
    const more = [...document.querySelectorAll('.rail summary')].find((menu) => menu.textContent === 'More');
    more.click();
    const settings = more.parentElement.querySelector('a[href="#/settings"]');
    if (!inView(settings)) throw new Error('Settings is missing from More');
    settings.click();
    await wait(() => document.querySelector('.phone-settings-title select')?.value === 'devices', 'the default Settings section');
  `);
  const watching = {
    tabs: ['devices', 'appearance', 'locks', 'libraries', 'drives', 'captions'],
    deviceButtons: ['Unpair this device'],
    permission: 'Watch only', mountButton: false, managePath: true, storageVisible: true, storageHit: 'Mount drive', requests: [],
    captions: false, libraryButtons: ['Hide', 'Scan', 'Lock'], add: false, files: false, lockAny: false, failed: [],
  };
  assert.deepEqual(await page.run(LOOK), watching);
  await page.phoneViewport(320, 740);
  assert.equal(await page.run('return innerWidth;'), 320);
  assert.deepEqual(await page.run(LOOK), watching);

  app.store.update({ trustLocal: true });
  const host = await openChrome(`${base}/#/settings`, '1280,820', path.join(root, 'host-profile'));
  try {
    assert.deepEqual(await host.run(`${PRELUDE}
      const realFetch = window.fetch;
      window.fetch = (...args) => args[0]?.startsWith?.('/api/tailscale/drives')
        ? Promise.resolve(Response.json({ drives: [] })) : realFetch(...args);
      const shortcut = await wait(() => document.querySelector('.s-head-actions a[href="#/settings/drives"]'), 'Open Storage');
      const nav = document.querySelector('.s-nav-item[data-tab="drives"]');
      const pathsVisible = inView(shortcut) && inView(nav);
      shortcut.click();
      const storage = await wait(() => document.getElementById('set-mount-drive'), 'Storage on desktop');
      const mountVisible = inView(storage.querySelector('button'));
      document.querySelector('.s-nav-item[data-tab="devices"]').click();
      const grant = await wait(() => document.querySelector('[data-manage]'), 'host permission control');
      if (grant.textContent !== 'Let it manage') throw new Error('The new device should start with watch-only access');
      grant.click();
      const prompt = await wait(() => document.querySelector('dialog[open]'), 'access confirmation');
      [...prompt.querySelectorAll('button')].find((b) => b.textContent === 'Let it manage').click();
      await wait(() => document.querySelector('[data-manage]')?.textContent === 'Only watch', 'granted access');
      return { pathsVisible, mountVisible };
    `), { pathsVisible: true, mountVisible: true });
  } finally {
    await host.close();
  }
  app.store.update({ trustLocal: false });
  await page.phoneViewport(390, 844);
  await page.run(`setTimeout(() => location.reload(), 0); await new Promise((r) => setTimeout(r, 50));`).catch(() => {});
  await page.run(`${PRELUDE} await wait(() => document.querySelector('.rail'), 'the library again');`);
  const managing = await page.run(LOOK);
  assert.deepEqual(managing.failed, []);
  assert.ok(['drives', 'playback', 'language', 'server'].every((tab) => managing.tabs.includes(tab)));
  assert.deepEqual([managing.permission, managing.mountButton, managing.managePath, managing.storageVisible, managing.storageHit],
    ['Can manage', true, false, true, 'Mount drive']);
  assert.deepEqual([managing.captions, managing.add, managing.files, managing.lockAny], [true, true, true, true]);
  assert.deepEqual(managing.libraryButtons, ['Hide', 'Scan', 'Edit', 'Lock', 'Remove']);

  await page.phoneViewport(320, 740);
  assert.equal(await page.run(`${PRELUDE}
    const realFetch = window.fetch;
    window.fetch = (...args) => {
      // Only show the synthetic library as a location. Never enumerate host drives for the picker.
      if (args[0] === '/api/fs/locations') return Promise.resolve(Response.json({ roots: [], mounts: [] }));
      if (args[0]?.startsWith?.('/api/tailscale/drives')) return Promise.resolve(Response.json({ drives: [] }));
      return realFetch(...args);
    };
    const search = document.querySelector('.s-search input');
    search.value = 'mount drive';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.s-search-hit').click();
    const card = await wait(() => document.activeElement?.id === 'set-mount-drive' && document.activeElement, 'Mount drive search result');
    card.querySelector('button').click();
    const dialog = await wait(() => document.querySelector('dialog[open].storage-dialog'), 'mount dialog');
    const folder = await wait(() => dialog.querySelector('.picker-list button'), 'the synthetic location');
    if (!folder.textContent.includes('Test Movies')) throw new Error('Expected the synthetic library');
    folder.click();
    const submit = await wait(() => dialog.querySelector('.dialog-actions .primary:enabled'), 'folder selected');
    await wait(() => inView(dialog) && inView(submit), 'mount dialog in the phone viewport', 1000);
    submit.click();
    const mounted = await wait(() => document.querySelector('#set-mount-drive .s-path'), 'saved mount');
    return mounted.textContent;
  `), media);
});
