import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { displaySize, exifDate, readPhotoMeta } from '../src/photo-meta.ts';
import { fakeCr3, fakeHeic, fakeRaf, fakeRaw, hasFfmpeg, jpegBytes, makeImage, withExif } from './photo-fixtures.ts';

function scratch(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-photo-meta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const local = (y: number, mo: number, d: number, h: number, mi: number, s: number) => Math.floor(new Date(y, mo - 1, d, h, mi, s).getTime() / 1000);

test('EXIF dates are read as the camera clock and nonsense is refused', () => {
  assert.equal(exifDate('2021:06:05 14:03:09'), local(2021, 6, 5, 14, 3, 9));
  assert.equal(exifDate('0000:00:00 00:00:00'), null);
  assert.equal(exifDate('    :  :     :  :  '), null);
  assert.equal(exifDate(null), null);
});

test('sizes of common formats come from their headers', { skip: !hasFfmpeg }, async (t) => {
  const dir = scratch(t);
  for (const [name, extra] of [['a.png', []], ['a.gif', []], ['a.bmp', []], ['a.webp', []], ['a.tiff', []], ['a.jpg', []],
    ['lossless.webp', ['-lossless', '1']], ['a.jxl', []]] as [string, string[]][]) {
    const file = makeImage(path.join(dir, name), 123, 45, 'blue', extra);
    const meta = await readPhotoMeta(file);
    assert.deepEqual([meta.width, meta.height], [123, 45], name);
    assert.equal(meta.orientation, 1, name);
  }
});

test('AVIF sizes come from the ispe property', { skip: !hasFfmpeg }, async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'a.avif');
  try {
    makeImage(file, 64, 48, 'green', ['-c:v', 'libaom-av1', '-still-picture', '1']);
  } catch {
    return t.skip('this ffmpeg cannot encode AVIF');
  }
  const meta = await readPhotoMeta(file);
  assert.deepEqual([meta.width, meta.height], [64, 48]);
});

test('JPEG EXIF in either byte order gives date, orientation and camera', { skip: !hasFfmpeg }, async (t) => {
  const dir = scratch(t);
  for (const le of [true, false]) {
    const file = path.join(dir, `exif-${le}.jpg`);
    fs.writeFileSync(file, withExif(jpegBytes(dir, 80, 60), { orientation: 6, date: '2020:01:02 03:04:05', make: 'TestCam', model: 'TestCam Z1' }, le));
    const meta = await readPhotoMeta(file);
    assert.deepEqual([meta.width, meta.height, meta.orientation], [80, 60, 6]);
    assert.equal(meta.takenAt, local(2020, 1, 2, 3, 4, 5));
    assert.equal(meta.camera, 'TestCam Z1');
    assert.deepEqual(displaySize(meta), { width: 60, height: 80 });
  }
});

test('damaged and unknown files give empty fields instead of failing', async (t) => {
  const dir = scratch(t);
  const cases: [string, Buffer][] = [
    ['short.jpg', Buffer.from([0xff, 0xd8, 0xff])],
    ['truncated.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x40, 0x00, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 42, 0, 0xff, 0xff, 0xff, 0x7f])],
    ['loop.tif', Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0])],
    ['text.png', Buffer.from('not a picture at all, just words')],
    ['empty.heic', Buffer.alloc(0)],
  ];
  for (const [name, bytes] of cases) {
    fs.writeFileSync(path.join(dir, name), bytes);
    const meta = await readPhotoMeta(path.join(dir, name));
    assert.equal(meta.orientation, 1, name);
    assert.equal(meta.takenAt, null, name);
  }
  assert.equal((await readPhotoMeta(path.join(dir, 'missing.jpg'))).width, null);
});

test('RAW files point at their largest decodable preview', { skip: !hasFfmpeg }, async (t) => {
  const dir = scratch(t);
  const preview = jpegBytes(dir, 320, 240, 'yellow');
  const thumb = jpegBytes(dir, 160, 120, 'white');
  const file = path.join(dir, 'IMG_0001.dng');
  fs.writeFileSync(file, fakeRaw(preview, thumb, { orientation: 8, date: '2019:12:31 23:59:58', make: 'Fake', model: 'R1' }));
  const meta = await readPhotoMeta(file);
  assert.deepEqual([meta.width, meta.height, meta.orientation], [320, 240, 8]);
  assert.equal(meta.camera, 'Fake R1');
  assert.equal(meta.takenAt, local(2019, 12, 31, 23, 59, 58));
  assert.equal(meta.preview?.length, preview.length);
  assert.ok(fs.readFileSync(file).subarray(meta.preview!.offset, meta.preview!.offset + meta.preview!.length).equals(preview));
});

test('Fujifilm RAF and Canon CR3 previews are found', { skip: !hasFfmpeg }, async (t) => {
  const dir = scratch(t);
  const jpeg = withExif(jpegBytes(dir, 200, 100), { orientation: 3, date: '2018:05:06 07:08:09', make: 'FUJIFILM', model: 'X-T0' });
  fs.writeFileSync(path.join(dir, 'a.raf'), fakeRaf(jpeg));
  const raf = await readPhotoMeta(path.join(dir, 'a.raf'));
  assert.deepEqual([raf.width, raf.height, raf.orientation, raf.camera], [200, 100, 3, 'FUJIFILM X-T0']);
  assert.equal(raf.preview?.length, jpeg.length);

  const plain = jpegBytes(dir, 180, 120);
  fs.writeFileSync(path.join(dir, 'a.cr3'), fakeCr3(plain, { orientation: 6, date: '2022:02:03 04:05:06', make: 'Canon', model: 'Canon EOS T' }));
  const cr3 = await readPhotoMeta(path.join(dir, 'a.cr3'));
  assert.deepEqual([cr3.width, cr3.height, cr3.orientation, cr3.camera], [180, 120, 6, 'Canon EOS T']);
  assert.equal(cr3.takenAt, local(2022, 2, 3, 4, 5, 6));
  const bytes = fs.readFileSync(path.join(dir, 'a.cr3'));
  assert.ok(bytes.subarray(cr3.preview!.offset, cr3.preview!.offset + cr3.preview!.length).equals(plain));
});

test('HEIC size and rotation come from item properties, the date from its Exif item', async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'IMG_0002.heic');
  fs.writeFileSync(file, fakeHeic(4032, 3024, 3, { orientation: 6, date: '2023:07:14 18:22:05', make: 'Apple', model: 'iPhone Test' }));
  const meta = await readPhotoMeta(file);
  assert.deepEqual([meta.width, meta.height], [4032, 3024]);
  assert.equal(meta.orientation, 6, 'three quarter turns anticlockwise is EXIF 6');
  assert.equal(meta.takenAt, local(2023, 7, 14, 18, 22, 5));
  assert.equal(meta.camera, 'Apple iPhone Test');
});

test('readPhotoMeta buffers the first 64 KB and skips stat when knownSize is passed', async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'IMG_0003.heic');
  const bytes = fakeHeic(4032, 3024, 3, { orientation: 6, date: '2023:07:14 18:22:05', make: 'Apple', model: 'iPhone Test' });
  fs.writeFileSync(file, bytes);

  // Verify knownSize skips handle.stat() and serves all small-file reads from the single initial 64 KB read.
  const openOrig = fs.promises.open;
  let statCalls = 0;
  let readCalls = 0;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof openOrig>) => {
    const h = await openOrig(...args);
    const statOrig = h.stat.bind(h);
    const readOrig = h.read.bind(h);
    h.stat = (async (...a: any[]) => { statCalls++; return statOrig(...a); }) as typeof h.stat;
    h.read = (async (...a: any[]) => { readCalls++; return readOrig(...a); }) as typeof h.read;
    return h;
  });

  const withSize = await readPhotoMeta(file, bytes.length);
  assert.equal(statCalls, 0, 'skips stat when knownSize is supplied');
  assert.equal(readCalls, 1, 'reads the entire header in a single syscall');
  assert.deepEqual([withSize.width, withSize.height, withSize.orientation, withSize.camera], [4032, 3024, 6, 'Apple iPhone Test']);

  statCalls = 0;
  readCalls = 0;
  const withoutSize = await readPhotoMeta(file);
  assert.equal(statCalls, 1, 'stats file when knownSize is omitted');
  assert.equal(readCalls, 1, 'still only performs one read syscall for headers within 64 KB');
  assert.deepEqual(withoutSize, withSize);

  // Verify reads beyond the 64 KB head buffer still work cleanly (e.g. JPEG with a >64 KB APP2 padding segment before SOF0).
  const bigJpeg = path.join(dir, 'big-header.jpg');
  const pad = Buffer.alloc(65000, 0x00); // APP2 segment > 64 KB
  const app2 = Buffer.concat([Buffer.from([0xff, 0xe2]), Buffer.from([(pad.length + 2) >> 8, (pad.length + 2) & 0xff]), pad]);
  const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x20, 0x01, 0x80, 0x01, 0x01, 0x11, 0x00]); // 384 x 288
  const fullJpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app2, sof0, Buffer.from([0xff, 0xd9])]);
  fs.writeFileSync(bigJpeg, fullJpeg);

  const bigMeta = await readPhotoMeta(bigJpeg, fullJpeg.length);
  assert.deepEqual([bigMeta.width, bigMeta.height], [384, 288]);
});
