// Photo thumbnails and full-size pictures from a real server on a random port, with made-up pictures only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { orientationFilter } from '../src/media/photos.ts';
import { readPhotoMeta } from '../src/photo-meta.ts';
import { cleanupStack } from './cleanup.ts';
import { fakeHeic, fakeRaw, hasFfmpeg, jpegBytes, makeImage, withExif } from './photo-fixtures.ts';

function request(base: string, url: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request(base + url, {
      method: opts.method ?? 'GET',
      headers: { 'X-Requested-With': 'test', 'Content-Type': 'application/json', ...opts.headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(opts.body === undefined ? undefined : JSON.stringify(opts.body));
  });
}

async function sizeOf(dir: string, bytes: Buffer) {
  const file = path.join(dir, `probe-${Math.random().toString(36).slice(2)}.jpg`);
  fs.writeFileSync(file, bytes);
  const meta = await readPhotoMeta(file);
  fs.rmSync(file);
  return [meta.width, meta.height];
}

test('each EXIF orientation has the ffmpeg filter that undoes it', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map(orientationFilter), [
    [], ['hflip'], ['hflip', 'vflip'], ['vflip'], ['transpose=0'], ['transpose=1'], ['transpose=3'], ['transpose=2'], [],
  ]);
});

test('photos are served as thumbnails, originals and conversions', { skip: !hasFfmpeg }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-photos-api-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pictures = path.join(tmp, 'Pictures');
  fs.mkdirSync(pictures, { recursive: true });
  fs.writeFileSync(path.join(pictures, 'rotated.jpg'), withExif(jpegBytes(tmp, 400, 300), { orientation: 6, date: '2020:01:01 00:00:01' }));
  makeImage(path.join(pictures, 'wide.png'), 1000, 500);
  makeImage(path.join(pictures, 'scan.tiff'), 300, 200);
  fs.writeFileSync(path.join(pictures, 'camera.dng'), fakeRaw(jpegBytes(tmp, 320, 240, 'yellow'), jpegBytes(tmp, 160, 120), { orientation: 6 }));
  fs.writeFileSync(path.join(pictures, 'phone.heic'), fakeHeic(4032, 3024, 0, {}));

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const json = async (url: string, opts = {}) => JSON.parse((await request(base, url, opts)).body.toString());

  const lib = await json('/api/libraries', { method: 'POST', body: { name: 'Pictures', type: 'photos', paths: [pictures] } });
  await app.scanner.idle();
  const { photos } = await json(`/api/libraries/${lib.id}/photos`);
  const byName = Object.fromEntries(photos.map((p: any) => [p.name, p]));
  assert.deepEqual(Object.keys(byName).sort(), ['camera.dng', 'phone.heic', 'rotated.jpg', 'scan.tiff', 'wide.png']);

  // Thumbnails: turned upright, short side at most 360, never enlarged, then served from the cache.
  const thumb = await request(base, byName['rotated.jpg'].thumb);
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers['content-type'], 'image/jpeg');
  assert.deepEqual(await sizeOf(tmp, thumb.body), [300, 400]);
  assert.deepEqual(await sizeOf(tmp, (await request(base, byName['wide.png'].thumb)).body), [720, 360]);
  assert.deepEqual(await sizeOf(tmp, (await request(base, `/api/photos/${byName['wide.png'].id}/thumb?size=m`)).body), [1000, 500]);
  const cache = path.join(tmp, 'data', 'cache', 'photos');
  const cachedBefore = fs.readdirSync(cache).sort();
  assert.equal((await request(base, byName['rotated.jpg'].thumb)).status, 200);
  assert.deepEqual(fs.readdirSync(cache).sort(), cachedBefore, 'a second look makes nothing new');
  assert.equal((await request(base, `/api/photos/${byName['wide.png'].id}/thumb?size=xl`)).status, 400);

  // Originals a browser can show are sent as they are, with byte ranges.
  const png = await request(base, byName['wide.png'].full);
  assert.equal(png.headers['content-type'], 'image/png');
  assert.ok(png.body.equals(fs.readFileSync(path.join(pictures, 'wide.png'))));
  const part = await request(base, byName['wide.png'].full, { headers: { Range: 'bytes=0-7' } });
  assert.equal(part.status, 206);
  assert.equal(part.body.length, 8);
  const download = await request(base, `/api/photos/${byName['rotated.jpg'].id}/full?download=1`);
  assert.match(String(download.headers['content-disposition']), /^attachment; filename\*=UTF-8''rotated\.jpg$/);

  // TIFF is converted; a RAW file shows its own preview, turned upright.
  const tiff = await request(base, byName['scan.tiff'].full);
  assert.equal(tiff.headers['content-type'], 'image/jpeg');
  assert.deepEqual(await sizeOf(tmp, tiff.body), [300, 200]);
  const raw = await request(base, byName['camera.dng'].full);
  assert.equal(raw.status, 200);
  assert.deepEqual(await sizeOf(tmp, raw.body), [240, 320]);
  assert.deepEqual([byName['camera.dng'].width, byName['camera.dng'].height], [240, 320]);

  // A picture nothing can decode is refused plainly, and the log doesn't name the file.
  const logged: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.join(' ')); };
  try {
    const heic = await request(base, byName['phone.heic'].thumb);
    assert.equal(heic.status, 415);
    assert.match(JSON.parse(heic.body.toString()).error, /format/);
  } finally {
    console.error = error;
  }
  assert.ok(logged.length > 0);
  assert.ok(logged.every((line) => !line.includes('phone') && !line.includes(tmp)), logged.join('\n'));
  assert.equal(fs.readdirSync(cache).filter((f) => f.includes('.tmp.') || f.includes('.raw.')).length, 0, 'no leftovers');

  // A removed photo's cached pictures are deleted after the next scan.
  const goneId = byName['rotated.jpg'].id;
  fs.rmSync(path.join(pictures, 'rotated.jpg'));
  await json(`/api/libraries/${lib.id}/scan`, { method: 'POST', body: {} });
  await app.scanner.idle();
  for (let i = 0; i < 50 && fs.readdirSync(cache).some((f) => f.startsWith(`${goneId}-`)); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readdirSync(cache).filter((f) => f.startsWith(`${goneId}-`)).length, 0);
  assert.equal((await request(base, `/api/photos/${goneId}/thumb`)).status, 404);

  // Deleting the library deletes its photos and albums.
  const deleted = await request(base, `/api/libraries/${lib.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200, deleted.body.toString());
  assert.equal((await request(base, `/api/photos/${byName['wide.png'].id}`)).status, 404);
});

test('a whole-computer photos library needs no folders', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-photos-whole-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  // Pause scanning first: this test must never walk the real disk.
  app.scanner.setPaused(true);
  cleanup.defer(() => app.scanner.stop());
  const made = await request(base, '/api/libraries', { method: 'POST', body: { name: 'Everything', type: 'photos', wholeComputer: true } });
  assert.equal(made.status, 200, made.body.toString());
  const lib = JSON.parse(made.body.toString());
  assert.deepEqual([lib.type, lib.wholeComputer, lib.paths], ['photos', true, []]);
  const movies = await request(base, '/api/libraries', { method: 'POST', body: { name: 'Films', type: 'movies', wholeComputer: true } });
  assert.equal(movies.status, 400, 'only photos libraries can search the whole computer');
});
