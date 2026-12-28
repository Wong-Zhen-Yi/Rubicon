// The photo pages and viewer in headless Chrome, against a scratch server holding made-up pictures only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { chrome, inChrome, PRELUDE } from './chrome.ts';
import { hasFfmpeg, jpegBytes, withExif } from './photo-fixtures.ts';

test('photo pages and the viewer work on a desktop and a phone', { skip: (!chrome || !hasFfmpeg) && 'needs Chrome and ffmpeg' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-photos-browser-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pictures = path.join(root, 'Pictures');
  const wide = jpegBytes(root, 480, 320, 'teal');
  const tall = withExif(jpegBytes(root, 480, 320, 'purple'), { orientation: 6 });
  // 230 photos over several months, so All Photos needs a second page and has month headings.
  for (let i = 0; i < 230; i++) {
    const album = path.join(pictures, i < 200 ? 'Holiday' : 'Garden');
    fs.mkdirSync(album, { recursive: true });
    const month = String(1 + (i % 4)).padStart(2, '0');
    fs.writeFileSync(path.join(album, `IMG_${String(i).padStart(4, '0')}.jpg`),
      withExif(i % 7 === 0 ? tall : wide, { date: `2022:${month}:${String(1 + (i % 27)).padStart(2, '0')} 10:00:00` }));
  }
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const add = await fetch(base + '/api/libraries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'test' },
    body: JSON.stringify({ name: 'Pictures', type: 'photos', paths: [pictures] }),
  });
  assert.equal(add.status, 200);
  const lib = await add.json();
  await app.scanner.idle();

  for (const [size, phone] of [['1280,800', false], ['390,844', true]] as const) {
    const result = await inChrome(`${base}/#/library/${lib.id}`, size, path.join(root, `profile-${phone}`), `${PRELUDE}
      // Home has a shelf for the photos library and nothing breaks.
      location.hash = '#/';
      await wait(() => [...document.querySelectorAll('.shelf h2')].some((x) => x.textContent.includes('Pictures')), 'the Home photo shelf');

      // The library page: All Photos first, then the albums.
      location.hash = '#/library/${lib.id}';
      await wait(() => document.querySelectorAll('.album-card').length === 3, 'album cards');
      const albums = [...document.querySelectorAll('.album-card .card-title')].map((x) => x.textContent);

      // An album: square tiles that fit the screen.
      document.querySelectorAll('.album-card')[2].click();
      await wait(() => location.hash.startsWith('#/album/') && document.querySelectorAll('.photo-tile').length === 200, 'album tiles');
      await wait(() => document.querySelectorAll('.photo-tile img.loaded').length >= 4, 'thumbnails');
      const tile = document.querySelector('.photo-tile');
      if (!${phone}) {
        const size = document.querySelector('.photo-page .tile-size');
        const width = tile.offsetWidth;
        size.value = 'large';
        size.dispatchEvent(new Event('change'));
        if (!size.offsetWidth || tile.offsetWidth <= width) throw new Error('Thumbnail size did not change');
        size.value = 'medium';
        size.dispatchEvent(new Event('change'));
      }
      const square = Math.abs(tile.offsetWidth - tile.offsetHeight) <= 1;
      const noSideScroll = document.documentElement.scrollWidth <= innerWidth;
      document.querySelector('.photo-grid').dataset.keep = 'yes';
      window.scrollTo(0, 600);
      await settle();
      const scrolledTo = Math.round(scrollY);

      // The viewer: over the page, picture contained, stepping with keys, closing back to the same place.
      const tiles = [...document.querySelectorAll('.photo-tile')];
      const opened = tiles.find((x) => x.getBoundingClientRect().top > 0);
      const openedId = opened.dataset.photo;
      opened.click();
      await wait(() => document.querySelector('.photo-viewer .pv-img')?.complete && document.querySelector('.pv-img').naturalWidth > 0, 'the viewer picture');
      const viewer = document.querySelector('.photo-viewer');
      const img = document.querySelector('.pv-img');
      const fills = Math.abs(viewer.offsetWidth - innerWidth) <= 1 && Math.abs(viewer.offsetHeight - innerHeight) <= 1;
      const contained = inView(img);
      if (!${phone}) {
        const zoom = viewer.querySelector('.pv-zoom');
        zoom.querySelector('[aria-label="Zoom in"]').click();
        if (!zoom.offsetWidth || !zoom.textContent.includes('150%')) throw new Error('Zoom controls did not update');
        zoom.querySelector('button:nth-child(2)').click();
        if (viewer.classList.contains('pv-zoomed') || img.style.transform) throw new Error('Fit did not restore the photo');
      }
      const firstPosition = document.querySelector('.pv-position').textContent;
      document.querySelector('.pv-actions button').click();
      const info = document.querySelector('.pv-info');
      const infoShown = inView(info) && info.offsetWidth > 200 && info.textContent.includes('Taken');
      document.querySelector('.pv-actions button').click();
      const title = document.title;
      viewer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await wait(() => location.hash !== '#/photo/' + openedId + '?in=album' && document.querySelector('.pv-position').textContent !== firstPosition, 'the next photo');
      const secondPosition = document.querySelector('.pv-position').textContent;
      let swiped = null;
      if (${phone}) {
        // A swipe to the left shows the next photo.
        const stage = document.querySelector('.pv-stage');
        const at = (type, x) => stage.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', clientX: x, clientY: 400, bubbles: true, isPrimary: true }));
        at('pointerdown', 300); at('pointermove', 200); at('pointerup', 120);
        await wait(() => document.querySelector('.pv-position').textContent !== secondPosition, 'a swipe');
        swiped = document.querySelector('.pv-position').textContent;
      }
      document.querySelector('.photo-viewer').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(() => !document.querySelector('.photo-viewer') && location.hash.startsWith('#/album/'), 'the viewer to close');
      await settle();
      const kept = document.querySelector('.photo-grid')?.dataset.keep === 'yes';
      const backAt = Math.round(scrollY);
      const focused = document.activeElement?.classList.contains('photo-tile');

      // All Photos: newest first under month headings, with the second page loaded on scrolling.
      location.hash = '#/photos/${lib.id}';
      await wait(() => document.querySelector('.photo-month'), 'month headings');
      const months = [...document.querySelectorAll('.photo-month')].map((x) => x.textContent);
      for (let i = 0; i < 40 && document.querySelectorAll('.photo-tile').length < 230; i++) {
        window.scrollTo(0, document.documentElement.scrollHeight);
        await settle();
      }
      return {
        albums, square, noSideScroll, fills, contained, infoShown, firstPosition, secondPosition, swiped, title, kept, scrolledTo, backAt, focused,
        months, allTiles: document.querySelectorAll('.photo-tile').length,
      };
    `);
    const label = phone ? 'phone' : 'desktop';
    assert.deepEqual(result.albums, ['All Photos', 'Garden', 'Holiday'], label);
    assert.ok(result.square, `${label}: tiles are square`);
    assert.ok(result.noSideScroll, `${label}: the grid fits the screen`);
    assert.ok(result.fills, `${label}: the viewer covers the screen`);
    assert.ok(result.contained, `${label}: the picture fits inside the screen`);
    assert.ok(result.infoShown, `${label}: the details panel is on screen`);
    assert.match(result.firstPosition, / of 200$/, label);
    assert.notEqual(result.secondPosition, result.firstPosition, label);
    if (phone) assert.ok(result.swiped && result.swiped !== result.secondPosition, 'a swipe moves on');
    assert.equal(result.title, 'Rubicon', `${label}: no photo names in the tab title`);
    assert.ok(result.kept, `${label}: Back reuses the album page`);
    assert.ok(Math.abs(result.backAt - result.scrolledTo) <= 2, `${label}: Back keeps the scroll position (${result.scrolledTo} → ${result.backAt})`);
    assert.ok(result.focused, `${label}: focus returns to a photo tile`);
    assert.deepEqual(result.months.slice(0, 1), [new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(new Date(2022, 3, 1))], label);
    assert.equal(result.months.length, 4, label);
    assert.equal(result.allTiles, 230, `${label}: scrolling loads every page`);
  }
});
