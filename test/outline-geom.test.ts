import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nearestNames } from '../web/nearest-names.js';
import { bestShift, compareShapes, countMask, extractFigure, fillPolygon, maskBox, scaleToHeight } from '../web/outline-geom.js';
import { sheet, type Rgba } from './drawing-fixtures.ts';

const WHITE: Rgba = [255, 255, 255];
const INK: Rgba = [60, 40, 30];

const shape = (rows: string[]) => ({ width: rows[0].length, height: rows.length, mask: Uint8Array.from(rows.join(''), (c) => (c === '#' ? 1 : 0)) });

test('a figure is taken out by the border colour, also on an uneven background, and by transparency', () => {
  for (const background of [WHITE, (x: number, y: number): Rgba => [230 - y * 0.5, 235 - y * 0.4, 200 + x * 0.3]]) {
    const pic = sheet(120, 200, background);
    pic.rect(40, 30, 80, 180, INK);
    const out = extractFigure(pic.data, 120, 200);
    assert.deepEqual([out.method, out.box, countMask(out.mask), out.warnings], ['color', { x0: 40, y0: 30, x1: 80, y1: 180 }, 40 * 150, []]);
    assert.equal(out.background!.even, background === WHITE);
  }
  const clear = sheet(120, 200, [255, 255, 255, 0]);
  // White on transparent white: only the transparency tells them apart.
  clear.rect(40, 30, 80, 180, WHITE);
  const out = extractFigure(clear.data, 120, 200);
  assert.deepEqual([out.method, countMask(out.mask)], ['alpha', 40 * 150]);
  assert.throws(() => extractFigure(clear.data, 120, 200, { method: 'color' }), /No figure found/);
  assert.throws(() => extractFigure(sheet(50, 50, WHITE).data, 50, 50, { method: 'alpha' }), /no transparent background/);
});

test('tolerance, erase, add, pieces and holes do what they say', () => {
  const pic = sheet(200, 200, WHITE);
  pic.rect(50, 20, 110, 180, INK);
  pic.rect(65, 60, 95, 120, WHITE); // a gap of 30 x 60 inside
  pic.rect(110, 90, 190, 100, INK); // a pole held out to the right
  pic.rect(150, 150, 180, 190, [235, 235, 235]); // a pale mark
  const whole = extractFigure(pic.data, 200, 200);
  assert.deepEqual([whole.box.x1, whole.holes, countMask(whole.mask)], [190, 1, 60 * 160 + 80 * 10]);
  const erase = [[[110, 80], [200, 80], [200, 110], [110, 110]]] as [number, number][][];
  assert.equal(countMask(extractFigure(pic.data, 200, 200, { erase }).mask), 60 * 160);
  assert.equal(countMask(extractFigure(pic.data, 200, 200, { erase, holes: 'keep' }).mask), 60 * 160 - 30 * 60);
  // The pale mark is background at the usual tolerance, and a second shape at a low one.
  const fine = extractFigure(pic.data, 200, 200, { erase, tolerance: 10 });
  assert.equal(countMask(fine.mask), 60 * 160);
  assert.match(fine.warnings.join(), /1 other big shape was left out \(the next is 12.5%/);
  assert.equal(countMask(extractFigure(pic.data, 200, 200, { erase, tolerance: 10, pieces: 'all' }).mask), 60 * 160 + 30 * 40);
  const add = [[[50, 0], [110, 0], [110, 20], [50, 20]]] as [number, number][][];
  assert.equal(extractFigure(pic.data, 200, 200, { erase, add }).box.y0, 0);
});

test('doubtful extractions are reported', () => {
  const said = (draw: (p: ReturnType<typeof sheet>) => void) => {
    const pic = sheet(200, 200, WHITE);
    draw(pic);
    return extractFigure(pic.data, 200, 200).warnings.join('\n');
  };
  assert.match(said((p) => p.rect(60, 100, 100, 200, INK)), /touches the bottom edge/);
  assert.match(said((p) => p.rect(60, 100, 66, 106, INK)), /covers only 0\.1%/);
  assert.match(said((p) => p.rect(5, 5, 195, 195, INK)), /covers 90\.3%/);
  assert.match(said((p) => { p.rect(0, 0, 200, 60, [20, 90, 200]); p.rect(80, 80, 120, 190, INK); }), /Only 60\.1% of the picture's border/);
  assert.match(said((p) => p.rect(80, 80, 120, 190, INK)), /only 110 pixels tall/);
  assert.equal(said((p) => p.rect(80, 20, 120, 190, INK)), '');
  // A transparent picture trimmed to its figure touches every edge and is fine.
  const trimmed = sheet(100, 200, [0, 0, 0, 0]);
  trimmed.rect(30, 0, 70, 200, INK);
  trimmed.rect(0, 50, 100, 90, INK);
  assert.deepEqual(extractFigure(trimmed.data, 100, 200).warnings, []);
});

test('polygons, scaling and mirroring keep exact areas', () => {
  const mask = new Uint8Array(100);
  fillPolygon(mask, 10, 10, [[2, 2], [8, 2], [8, 5], [2, 5]], 1);
  assert.deepEqual([countMask(mask), maskBox(mask, 10, 10)], [18, { x0: 2, y0: 2, x1: 8, y1: 5 }]);
  const ell = shape(['#...', '#...', '####', '####']);
  const big = scaleToHeight(ell.mask, 4, 4, { x0: 0, y0: 0, x1: 4, y1: 4 }, 10);
  assert.deepEqual([big.width, big.height], [10, 10]);
  assert.equal(countMask(big.mask), 50 + 5 * 3); // 2.5 columns round up to 3
  const back = scaleToHeight(big.mask, 10, 10, { x0: 0, y0: 0, x1: 10, y1: 10 }, 4, true);
  assert.deepEqual(back.mask, shape(['...#', '...#', '####', '####']).mask);
});

test('the best sideways move is the one that shares the most, checked against trying them all', () => {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let round = 0; round < 30; round++) {
    const make = (width: number) => ({ width, height: 9, mask: Uint8Array.from({ length: width * 9 }, () => (random() < 0.6 ? 1 : 0)) });
    const a = make(5 + Math.floor(random() * 12));
    const b = make(5 + Math.floor(random() * 12));
    let best = 0;
    const shared = (s: number) => {
      let n = 0;
      for (let y = 0; y < 9; y++) for (let x = 0; x < a.width; x++) if (a.mask[y * a.width + x] && x - s >= 0 && x - s < b.width) n += b.mask[y * b.width + x - s];
      return n;
    };
    for (let s = -20; s <= 20; s++) best = Math.max(best, shared(s));
    const found = bestShift(a, b);
    assert.deepEqual([found.shared, shared(found.shift)], [best, best]);
  }
  // A narrow bar fits anywhere on a wide one: the middle is taken.
  assert.equal(bestShift(shape(['#########']), shape(['###'])).shift, 3);
});

test('differences are told apart by side and height, and thin ledges are left out', () => {
  const rows = (f: (y: number) => [number, number]) => {
    const mask = new Uint8Array(100 * 200);
    for (let y = 0; y < 200; y++) mask.fill(1, y * 100 + f(y)[0], y * 100 + f(y)[1]);
    return { width: 100, height: 200, mask };
  };
  const a = rows((y) => (y < 60 ? [20, 80] : [30, 70]));
  // Left: 10 wider in rows 20-39. Right: 6 narrower in rows 100-159. The ledge at row 60 sits one row lower.
  const b = rows((y) => [y >= 20 && y < 40 ? 10 : y < 61 ? 20 : 30, y >= 100 && y < 160 ? 64 : y < 61 ? 80 : 70]);
  const out = compareShapes(a, b, { profile: 4 });
  assert.equal(out.shift, 0);
  assert.deepEqual(out.differences.map((d) => [d.side, d.peak, d.from, d.to]), [['left', -10, 20, 40], ['right', 6, 100, 160]]);
  const shared = 200 * 40 + 60 * 20 - 60 * 6;
  assert.equal(out.shared, shared);
  assert.ok(Math.abs(out.overlap - shared / (200 * 40 + 60 * 20 + 20 * 10 + 20)) < 1e-12);
  assert.deepEqual(out.profile.map((r) => [r.model, r.drawing]), [[60, 70], [40, 40], [40, 34], [40, 40]]);
});

test('a wide stretch next to a sharper one is reported too, and the slope of a bump is not', () => {
  const bar = (reach: (y: number) => number) => {
    const mask = new Uint8Array(200 * 200);
    for (let y = 0; y < 200; y++) mask.fill(1, y * 200 + 100, y * 200 + 140 + reach(y));
    return { width: 200, height: 200, mask };
  };
  const against = (reach: (y: number) => number) => compareShapes(bar(reach), bar(() => 0)).differences.map((d) => [d.side, d.peak, d.from, d.to]);
  // 40 for 10 rows, then 12 for 30 rows.
  assert.deepEqual(against((y) => (y >= 50 && y < 60 ? 40 : y >= 60 && y < 90 ? 12 : 0)), [['right', 40, 50, 60], ['right', 12, 60, 90]]);
  // One steep bump: 30 at the peak, 5 less with every row.
  assert.equal(against((y) => Math.max(0, 30 - 5 * Math.abs(y - 100))).length, 1);
});

test('name lists in errors are short, nearest first', () => {
  const names = Array.from({ length: 300 }, (_, i) => `Part_${i}`).concat(['LeftShoulderPlate', 'shoulder_strap', 'Boot.L']);
  const out = nearestNames(names, 'ShoulderPlat');
  assert.match(out, /^LeftShoulderPlate, shoulder_strap, /);
  assert.match(out, /\(\+291 more; inspect_3d_model lists all\)$/);
  assert.match(nearestNames(names, ['mesh:Boots']), /^Boot\.L, /);
  assert.equal(nearestNames(['a', 'b', 'a'], 'x'), 'a, b');
  assert.equal(nearestNames([]), '');
});
