// Lists of hundreds of folders in headless Chrome: built as they are scrolled, and otherwise like a list that is all
// there. The scratch server knows made-up folders only, whose files don't exist.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { openDb } from '../src/db.ts';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE } from './chrome.ts';
import { cleanupStack } from './cleanup.ts';

const PROJECTS: [string, number][] = [['Project 1', 40], ['Project 2', 260], ['Project 10', 60]];
const FOLDERS = 360;

/** Library 1: 3D models, 360 folders in three projects. Library 2: photos, 360 albums. */
function seed(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ autoUpdate: false, scanIntervalMinutes: 0, hwAccel: 'none' }));
  const db = openDb(path.join(dataDir, 'library.db'));
  new Catalog(db); // Makes its tables.
  const T = 1700000000;
  db.exec('BEGIN');
  const library = db.prepare('INSERT INTO libraries (id, name, type, paths, created_at, last_scan_at) VALUES (?, ?, ?, ?, ?, ?)');
  const album = db.prepare('INSERT INTO albums (library_id, root, path, name, sort_name, added_at) VALUES (?, ?, ?, ?, ?, ?)');
  const model = db.prepare('INSERT INTO models (library_id, album_id, path, size, mtime, name, sort_name, format, changed_at, added_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const photo = db.prepare("INSERT INTO photos (library_id, album_id, path, size, mtime, name, sort_name, format, taken_at, shot_at, added_at) VALUES (2, ?, ?, 1000, ?, ?, ?, 'jpg', ?, ?, ?)");
  library.run(1, 'Test models', 'models', JSON.stringify(['/test/models']), T, T);
  library.run(2, 'Test photos', 'photos', JSON.stringify(['/test/photos']), T, T);
  let i = 0;
  for (const [project, count] of PROJECTS) {
    for (let k = 0; k < count; k++) {
      const name = `Folder ${++i}`;
      const folder = `/test/models/${project}/${name}`;
      const { lastInsertRowid: id } = album.run(1, '/test/models', folder, name, name.toLowerCase(), T);
      const format = ['glb', 'stl', 'blend'][i % 3];
      // Sizes in another order than the names, and all different.
      model.run(id, `${folder}/part.${format}`, 1_000_000 + ((i * 7919) % 100_003), T * 1000, `part ${i}`, `part ${i}`, format, T + i, T);
      const pictures = `/test/photos/Album ${i}`;
      const { lastInsertRowid: photos } = album.run(2, '/test/photos', pictures, `Album ${i}`, `album ${i}`, T);
      photo.run(photos, `${pictures}/a.jpg`, T * 1000, 'a.jpg', 'a.jpg', T + i, T + i, T);
    }
  }
  db.exec('COMMIT');
  db.close();
}

const HELP = `${PRELUDE}
  const frames = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r)); };
  const cards = () => [...document.querySelectorAll('.main .album-card:not(:has(.all-photos))')];
  const titles = () => cards().map((x) => x.querySelector('.card-title').textContent);
  const open = async (hash) => {
    location.hash = hash;
    await wait(() => location.hash === hash && cards().length && !document.querySelector('.main[aria-busy]'), hash);
    await settle();
  };
  const away = async () => {
    location.hash = '#/watchlist';
    await wait(() => /Watchlist/i.test(document.querySelector('.main h1')?.textContent ?? ''), 'the watchlist');
  };
  const pick = async (label, value) => {
    const el = document.querySelector('.main select[aria-label="' + label + '"]');
    el.value = value;
    el.dispatchEvent(new Event('change'));
    await frames();
  };
  const view = async (name) => { [...document.querySelectorAll('.model-view-switch button')].find((b) => b.textContent === name).click(); await frames(); };
  const search = async (text) => {
    const el = document.querySelector('.main input[type=search]');
    el.value = text;
    el.dispatchEvent(new Event('input'));
    await settle();
  };
  /** Down the page a screen at a time, as a person would, until nothing more comes. */
  const toEnd = async () => {
    for (let last = -1; last !== document.documentElement.scrollHeight;) {
      last = document.documentElement.scrollHeight;
      while (scrollY + innerHeight < document.documentElement.scrollHeight - 2) { scrollBy(0, innerHeight); await frames(2); }
      await frames(4);
    }
  };
`;

test('long lists of folders are built as they are scrolled, whole and in order', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-long-list-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  seed(path.join(tmp, 'data'));
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;

  const albums = (await (await fetch(`${base}/api/libraries/1`)).json() as any).albums;
  assert.equal(albums.length, FOLDERS);
  const number = (a: any) => Number(a.name.split(' ')[1]);
  const byName = [...albums].sort((a, b) => number(a) - number(b));
  const bySize = [...albums].sort((a, b) => b.size - a.size);
  const names = (list: any[]) => list.map((a) => a.name);
  const inProjects = (list: any[], order: string[]) => order.flatMap((p) => names(list.filter((a) => a.crumbs.includes(p))));

  await Promise.all([
    (async () => {
      const page = await openChrome(`${base}/#/watchlist`, '1280,800', path.join(tmp, 'desktop'));
      cleanup.defer(() => page.close());
      const lists = await page.run(`${HELP}
        const out = {};
        const both = async (name) => { const first = cards().length; await toEnd(); out[name] = { first, all: titles() }; scrollTo(0, 0); await frames(); };
        await open('#/library/1');
        await both('projects');
        await pick('Sort folders', 'size');
        await both('projects by size');
        await search('folder');
        await both('filtered');
        await search('');
        await view('Assets');
        await both('assets by size');
        await pick('Sort folders', 'name');
        await both('assets');
        await view('Smart Shelves');
        await toEnd();
        out.shelves = [...document.querySelectorAll('.model-shelf')].map((s) => [s.querySelector('.muted').textContent, s.querySelectorAll('.album-card').length]);
        return out;
      `);
      const order = ['Project 1', 'Project 2', 'Project 10'];
      const expected: Record<string, string[]> = {
        projects: inProjects(byName, order),
        'projects by size': inProjects(bySize, ['Project 2', 'Project 10', 'Project 1']),
        filtered: inProjects(bySize, ['Project 2', 'Project 10', 'Project 1']),
        'assets by size': names(bySize),
        assets: names(byName),
      };
      for (const [name, all] of Object.entries(expected)) {
        assert.ok(lists[name].first < 200, `${name}: starts with part of the list (${lists[name].first})`);
        assert.deepEqual(lists[name].all, all, `${name}: every folder, in order`);
      }
      assert.deepEqual(lists.shelves, [['120 folders', 120], ['120 folders', 120], ['120 folders', 120]]);

      for (const [library, label] of [[1, '3D models'], [2, 'photos']] as const) {
        const deep = await page.run(`${HELP}
          await away();
          await open('#/library/${library}');
          while (scrollY < 10000) { scrollBy(0, innerHeight); await frames(2); }
          await settle();
          const y = scrollY;
          await away();
          const between = cards().length;
          history.back();
          await wait(() => cards().length && !document.querySelector('.main[aria-busy]'), 'the library again');
          await settle();
          return { y, between, back: scrollY };
        `);
        assert.equal(deep.between, 0);
        assert.ok(Math.abs(deep.back - deep.y) <= 2, `${label}: Back returns to the same place (${deep.y} → ${deep.back})`);
      }

      const kept = await page.run(`${HELP}
        await away();
        await open('#/library/1');
        await view('Projects');
        const keys = document.activeElement;
        keys.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        const afterEnd = cards().length;
        scrollTo(0, scrollY + document.documentElement.scrollHeight - 1500);
        await settle();
        const out = { afterEnd, y: scrollY };
        const seen = () => cards().find((c) => { const r = c.getBoundingClientRect(); return r.top >= 0 && r.left >= 0; });
        const card = seen();
        const top = card.getBoundingClientRect().top;
        card.querySelector('.model-card-pin').click();
        await wait(() => card.querySelector('.model-card-pin').getAttribute('aria-pressed') === 'true', 'the pin');
        await settle();
        out.pinnedY = scrollY;
        out.moved = Math.round(card.getBoundingClientRect().top - top);
        // A project closed far down the page: its heading stays under the pointer.
        const toggle = () => document.querySelectorAll('.model-project-toggle')[1];
        for (let i = 0; i < 2; i++) { toggle().scrollIntoView({ block: 'start' }); await settle(); }
        const headTop = toggle().getBoundingClientRect().top;
        toggle().click();
        await settle();
        toggle().click();
        await settle();
        out.closedMoved = Math.round(toggle().getBoundingClientRect().top - headTop);
        return out;
      `);
      assert.equal(kept.afterEnd, FOLDERS, 'End goes to the end of the whole list');
      assert.ok(kept.y > 4000);
      assert.equal(kept.pinnedY, kept.y, 'a pinned folder stays where it is');
      assert.ok(Math.abs(kept.moved) <= 2);
      assert.ok(Math.abs(kept.closedMoved) <= 2, `a project closed and opened again stays where it is (${kept.closedMoved})`);
    })(),
    (async () => {
      // A phone, moved through with the keyboard or a screen reader: focus on the last card brings the next ones.
      const page = await openChrome(`${base}/#/watchlist`, '390,844', path.join(tmp, 'phone'));
      cleanup.defer(() => page.close());
      const focus = await page.run(`${HELP}
        await open('#/library/1');
        const first = cards().length;
        const last = cards().at(-1);
        last.focus();
        await wait(() => cards().length > first, 'more cards');
        return { first, kept: document.activeElement === last, next: cards()[first - 1] === last };
      `);
      assert.ok(focus.first < 200);
      assert.deepEqual([focus.kept, focus.next], [true, true]);
    })(),
    (async () => {
      // A screen taller than the first cards fills up without being scrolled.
      const page = await openChrome(`${base}/#/watchlist`, '1600,5000', path.join(tmp, 'tall'));
      cleanup.defer(() => page.close());
      for (const library of [1, 2]) {
        const tall = await page.run(`${HELP}
          await open('#/library/${library}');
          await wait(() => cards().at(-1).getBoundingClientRect().bottom > innerHeight || cards().length === ${FOLDERS}, 'the screen to fill');
          return { y: scrollY, cards: cards().length };
        `);
        assert.equal(tall.y, 0);
        assert.ok(tall.cards > 80);
      }
    })(),
  ]);
});
