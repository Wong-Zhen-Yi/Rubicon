// Sorting 3D models by size in headless Chrome, against a scratch server holding made-up models only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { asciiStl } from './model-fixtures.ts';

test('3D models and their folders sort by size, and the viewer steps in that order', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-sort-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'Models');
  const write = (rel: string, pad: number) => {
    fs.mkdirSync(path.dirname(path.join(models, rel)), { recursive: true });
    fs.writeFileSync(path.join(models, rel), asciiStl() + ' '.repeat(pad));
  };
  write('Apples/apple.stl', 10);
  write('Boats/barge.stl', 3000);
  write('Boats/canoe.stl', 90000);
  write('Boats/dinghy.stl', 20000);
  // More than one page of 200, so later pages must follow the order too.
  for (let i = 0; i < 230; i++) write(`Many/part-${String(i).padStart(3, '0')}.stl`, 100 + i);

  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const add = await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Models', type: 'models', paths: [models] }),
  });
  const lib = await add.json() as any;
  await app.scanner.idle();
  const folders = (await (await fetch(`${base}/api/libraries/${lib.id}`)).json() as any).albums;
  const album = (name: string) => folders.find((a: any) => a.name === name).id;

  await Promise.all(([['1280,800', false], ['390,844', true]] as const).map(async ([size, phone]) => {
    const page = await openChrome(`${base}/#/library/${lib.id}`, size, path.join(root, `profile-${phone}`), SOFTWARE_WEBGL);
    const HELP = `${PRELUDE}
      const names = () => [...document.querySelectorAll('.model-name')].map((x) => x.textContent.replace('.stl', ''));
      const pick = (label, value) => {
        const el = document.querySelector('.page-head select[aria-label="' + label + '"]');
        el.value = value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
    `;
    const shoot = async (name: string) => {
      if (process.env.SORT_SHOTS) await page.screenshot(path.join(process.env.SORT_SHOTS, `${name}-${phone ? 'phone' : 'desktop'}.png`));
    };
    try {
      const listed = await page.run(`${HELP}
        await wait(() => document.querySelectorAll('.album-card').length === 4, 'folder cards');
        pick('Sort folders', 'size');
        return [...document.querySelectorAll('.album-card')].map((x) => x.querySelector('.card-title').textContent + ': ' + [...x.querySelectorAll('.card-meta')].at(-1).textContent);
      `);
      assert.deepEqual(listed.map((x: string) => x.split(':')[0]), ['All Models', 'Boats', 'Many', 'Apples']);
      assert.match(listed[1], /^Boats: 3 models · 1\d\d KB$/i);
      await shoot('folders');

      const boats = await page.run(`${HELP}
        location.hash = '#/album/${album('Boats')}';
        await wait(() => names().length === 3, 'the folder');
        const usual = names().join();
        pick('Sort by', 'size');
        await wait(() => names().join() !== usual, 'the new order');
        const largest = names().join();
        pick('Order', 'asc');
        await wait(() => names().join() !== largest, 'the other way round');
        const smallest = names().join();
        pick('Order', 'desc');
        await wait(() => names().join() === largest, 'largest first again');
        return { usual, largest, smallest, noSideScroll: document.documentElement.scrollWidth <= innerWidth };
      `);
      assert.deepEqual(boats, { usual: 'barge,canoe,dinghy', largest: 'canoe,dinghy,barge', smallest: 'barge,dinghy,canoe', noSideScroll: true });
      await shoot('folder');

      const viewer = await page.run(`${HELP}
        document.querySelector('.model-tile').click();
        const title = () => document.querySelector('.pv-name')?.textContent;
        const seen = [];
        for (const want of ['canoe.stl', 'dinghy.stl', 'barge.stl']) {
          await wait(() => title() === want, want);
          seen.push(document.querySelector('.pv-position').textContent);
          document.querySelector('.model-viewer').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        }
        document.querySelector('.model-viewer').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(() => !document.querySelector('.model-viewer'), 'the viewer to close');
        return { seen, after: names().join() };
      `);
      assert.deepEqual(viewer, { seen: ['1 of 3', '2 of 3', '3 of 3'], after: 'canoe,dinghy,barge' });

      // Another folder opens in the same order. All Models keeps its own, and later pages follow it.
      const rest = await page.run(`${HELP}
        location.hash = '#/album/${album('Many')}';
        await wait(() => names()[0] === 'part-229', 'the next folder, largest first');
        const kept = document.querySelector('.page-head select[aria-label="Sort by"]').value;
        location.hash = '#/models/${lib.id}';
        await wait(() => document.querySelector('h1')?.textContent === 'All Models' && names().length, 'All Models');
        const own = document.querySelector('.page-head select[aria-label="Sort by"]').value;
        pick('Sort by', 'size');
        await wait(() => names()[0] === 'canoe', 'All Models, largest first');
        for (let i = 0; i < 100 && names().length < 234; i++) {
          scrollTo(0, document.documentElement.scrollHeight);
          await new Promise((r) => setTimeout(r, 100));
        }
        return { kept, own, names: names() };
      `);
      assert.equal(rest.kept, 'size');
      assert.equal(rest.own, 'changed');
      const parts = Array.from({ length: 230 }, (_, i) => `part-${String(229 - i).padStart(3, '0')}`);
      assert.deepEqual(rest.names, ['canoe', 'dinghy', 'barge', ...parts, 'apple']);
    } finally {
      await page.close();
    }
  }));
});
