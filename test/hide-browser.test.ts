// Hiding a library in headless Chrome, against a scratch server holding made-up 3D models only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { asciiStl } from './model-fixtures.ts';

const HELPERS = `${PRELUDE}
  const rail = () => [...document.querySelectorAll('.rail-library a')].map((a) => a.childNodes[1].textContent);
  const shelves = () => [...document.querySelectorAll('.shelf h2')].map((x) => x.textContent);
  const press = async (selector, text) => (await wait(() => [...document.querySelectorAll(selector)].find((b) => (b.getAttribute('aria-label') ?? b.textContent).includes(text) && b.isConnected), text)).click();
  const undo = async () => (await wait(() => [...document.querySelectorAll('.toast-action')].at(-1), 'Undo')).click();
`;

test('a library hides from the side bar, its page and Settings, with Undo', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-hide-browser-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const ids: number[] = [];
  for (const name of ['Boats', 'Lamps']) {
    fs.mkdirSync(path.join(root, name, 'Parts'), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'Parts', 'part.stl'), asciiStl());
    const res = await fetch(base + '/api/libraries', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
      body: JSON.stringify({ name, type: 'models', paths: [path.join(root, name)] }),
    });
    ids.push((await res.json()).id);
  }
  await app.scanner.idle();

  const desktop = await openChrome(`${base}/#/`, '1280,800', path.join(root, 'desktop'), SOFTWARE_WEBGL);
  t.after(() => desktop.close());
  const shot = (page: typeof desktop, name: string) => (process.env.HIDE_SHOTS ? page.screenshot(path.join(process.env.HIDE_SHOTS, name)) : undefined);
  const out = await desktop.run(`${HELPERS}
    await wait(() => shelves().length === 2 && rail().length === 2, 'both libraries');
    await press('.rail-hide', 'Hide Boats');
    await wait(() => shelves().length === 1 && rail().length === 1, 'Boats hidden');
    const hidden = [rail(), shelves()];
    await undo();
    await wait(() => shelves().length === 2 && rail().length === 2, 'Boats back');

    location.hash = '#/library/${ids[1]}';
    await press('.page-head button', 'Hide library');
    await wait(() => location.hash === '#/' && rail().length === 1, 'Home');
    await undo();
    await wait(() => location.hash === '#/library/${ids[1]}' && rail().length === 2, 'the page again');

    location.hash = '#/settings/libraries';
    await press('.s-item-actions button', 'Hide Boats');
    await wait(() => document.querySelector('.is-hidden-library .s-pill')?.textContent === 'Hidden', 'the Hidden label');
    await wait(() => document.activeElement?.getAttribute('aria-label') === 'Show Boats', 'focus kept');
    return { hidden, listed: document.querySelectorAll('.s-group .list-item').length, rail: rail() };
  `);
  assert.deepEqual(out, { hidden: [['Lamps'], ['Recently added to Lamps']], listed: 2, rail: ['Lamps'] });
  await shot(desktop, 'settings.png');

  // It's hidden for the phone too, and its address still opens.
  const phone = await openChrome(`${base}/#/library/${ids[0]}`, '500,800', path.join(root, 'phone'), SOFTWARE_WEBGL);
  t.after(() => phone.close());
  assert.equal(await phone.run(`${HELPERS}
    await wait(() => document.querySelector('.hidden-note'), 'the hidden note');
    await wait(() => rail().length === 1, 'the library list');
    [...document.querySelectorAll('.rail summary')].find((s) => s.textContent.includes('Libraries')).click();
    await settle();
    return document.documentElement.scrollWidth <= innerWidth && inView(document.querySelector('.rail-hide'));
  `), true);
  await shot(phone, 'phone.png');
  await phone.run(`${HELPERS}
    await press('.hidden-note button', 'Show library');
    await wait(() => !document.querySelector('.hidden-note') && rail().length === 2, 'shown again');
  `);
  await shot(phone, 'phone-shown.png');

  const empty = await desktop.run(`${HELPERS}
    location.hash = '#/';
    await wait(() => shelves().length === 2, 'Home');
    await press('.rail-hide', 'Hide Boats');
    await wait(() => rail().length === 1, 'one left');
    await press('.rail-hide', 'Hide Lamps');
    return (await wait(() => document.querySelector('.empty h2'), 'the empty Home')).textContent;
  `);
  assert.equal(empty, 'Every library is hidden');
  await shot(desktop, 'empty.png');
});
