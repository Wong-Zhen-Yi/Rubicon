import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import zlib from 'node:zlib';
import { createStaticHandler, HttpError, mimeFor, Router, sendFile, sendJson } from '../src/http.ts';
import { array, body, boolean, ContractError, nullable, number, numeric, object, oneOf, optional, string, union } from '../src/contracts/schema.ts';

let server: http.Server;
let base = '';
const big = { items: Array.from({ length: 200 }, (_, i) => ({ id: i, title: `Test Movie ${i}` })) };

before(async () => {
  server = http.createServer((req, res) => sendJson(res, 200, req.url === '/small' ? { ok: true } : big));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** Raw response bytes; fetch() would decompress them. */
function raw(p: string, acceptEncoding: string): Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    http.get(base + p, { headers: { 'Accept-Encoding': acceptEncoding } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('large JSON responses are compressed with the best encoding the client accepts', async () => {
  const br = await raw('/big', 'gzip, deflate, br');
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(Number(br.headers['content-length']), br.body.length);
  assert.deepEqual(JSON.parse(zlib.brotliDecompressSync(br.body).toString()), big);
  assert.ok(br.body.length < JSON.stringify(big).length / 3);

  const gz = await raw('/big', 'gzip');
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.deepEqual(JSON.parse(zlib.gunzipSync(gz.body).toString()), big);
  assert.equal(gz.headers.vary, 'Accept-Encoding');
});

test('small responses, and clients that refuse compression, get plain JSON', async () => {
  const small = await raw('/small', 'br');
  assert.equal(small.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(small.body.toString()), { ok: true });

  const refused = await raw('/big', 'br;q=0, identity');
  assert.equal(refused.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(refused.body.toString()), big);
});

test('wasm MIME type, static compression, deduplication, and /vendor/ cache policy', async (t) => {
  assert.equal(mimeFor('draco_decoder.wasm'), 'application/wasm');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-static-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'vendor'), { recursive: true });
  const wasmBytes = Buffer.from('\0asm\x01\0\0\0' + 'A'.repeat(4096));
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><html></html>');
  fs.writeFileSync(path.join(root, 'app.js'), 'console.log("app");\n'.repeat(200));
  fs.writeFileSync(path.join(root, 'vendor', 'draco.wasm'), wasmBytes);
  fs.writeFileSync(path.join(root, 'vendor', 'three.js'), 'export const x = 1;\n'.repeat(200));

  for (const live of [false, true]) {
    const serve = createStaticHandler(root, live);
    const s = http.createServer((req, res) => {
      try {
        serve(req, res, new URL(req.url!, 'http://localhost').pathname);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        sendJson(res, status, { error: (err as Error).message });
      }
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    t.after(() => new Promise<void>((r) => s.close(() => r())));
    const port = (s.address() as { port: number }).port;
    const reqRaw = (p: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}${p}`, { headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
      });

    // Fire concurrent requests for the same uncached wasm asset to exercise in-flight deduplication.
    const [r1, r2, r3] = await Promise.all([
      reqRaw('/vendor/draco.wasm', { 'Accept-Encoding': 'br' }),
      reqRaw('/vendor/draco.wasm', { 'Accept-Encoding': 'br' }),
      reqRaw('/vendor/draco.wasm', { 'Accept-Encoding': 'gzip' }),
    ]);
    for (const r of [r1, r2]) {
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-type'], 'application/wasm');
      assert.equal(r.headers['content-encoding'], 'br');
      assert.equal(r.headers['cache-control'], live ? 'no-cache' : 'public, max-age=604800');
      assert.ok(zlib.brotliDecompressSync(r.body).equals(wasmBytes));
    }
    assert.equal(r3.headers['content-encoding'], 'gzip');
    assert.ok(zlib.gunzipSync(r3.body).equals(wasmBytes));

    // Conditional request with matching ETag returns 304.
    const notMod = await reqRaw('/vendor/draco.wasm', { 'Accept-Encoding': 'br', 'If-None-Match': String(r1.headers.etag) });
    assert.equal(notMod.status, 304);

    // Non-vendor files always stay no-cache; SPA fallback for missing vendor route stays no-cache too.
    const appRes = await reqRaw('/app.js', { 'Accept-Encoding': 'br' });
    assert.equal(appRes.headers['cache-control'], 'no-cache');
    const fallbackRes = await reqRaw('/vendor/missing-spa-route');
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers['cache-control'], 'no-cache');
  }
});

test('sendFile serves files asynchronously with range support and 404s missing paths without unhandled rejections', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-sendfile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.txt');
  fs.writeFileSync(file, '0123456789abcdef');

  const s = http.createServer((req, res) => {
    const target = req.url === '/ok' ? file : path.join(dir, 'missing.txt');
    sendFile(req, res, target);
    // Mimic server.ts fallback after a handler that didn't await sendFile: must be a no-op.
    if (!res.headersSent && !res.writableEnded) sendJson(res, 200, { ok: true });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  t.after(() => new Promise<void>((r) => s.close(() => r())));
  const port = (s.address() as { port: number }).port;

  const full = await fetch(`http://127.0.0.1:${port}/ok`);
  assert.equal(full.status, 200);
  assert.equal(await full.text(), '0123456789abcdef');

  const ranged = await fetch(`http://127.0.0.1:${port}/ok`, { headers: { Range: 'bytes=4-7' } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), '4567');

  const missing = await fetch(`http://127.0.0.1:${port}/missing`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'File not found on disk.' });
});

test('Router indexes static routes, buckets dynamic routes by method, and lists routes', () => {
  const router = new Router();
  const h1 = () => 'home';
  const h2 = () => 'item';
  const h3 = () => 'create';
  const h4 = () => 'files';
  router.get('/api/home', h1);
  router.get('/api/items/:id', h2);
  router.post('/api/items/:id', h3);
  router.get('/api/models/:id/files/*', h4);

  assert.deepEqual(router.list(), [
    { method: 'GET', pattern: '/api/home' },
    { method: 'GET', pattern: '/api/items/:id' },
    { method: 'POST', pattern: '/api/items/:id' },
    { method: 'GET', pattern: '/api/models/:id/files/*' },
  ]);

  assert.deepEqual(router.match('GET', '/api/home'), { handler: h1, params: {} });
  assert.deepEqual(router.match('HEAD', '/api/home'), { handler: h1, params: {} });
  assert.equal(router.match('POST', '/api/home'), 'method');
  assert.equal(router.match('GET', '/api/nope'), null);

  assert.deepEqual(router.match('GET', '/api/items/42'), { handler: h2, params: { id: '42' } });
  assert.deepEqual(router.match('HEAD', '/api/items/42'), { handler: h2, params: { id: '42' } });
  assert.deepEqual(router.match('POST', '/api/items/42'), { handler: h3, params: { id: '42' } });
  assert.equal(router.match('DELETE', '/api/items/42'), 'method');

  assert.deepEqual(router.match('GET', '/api/models/7/files/tex/wood%201.png'), {
    handler: h4,
    params: { id: '7', '*': 'tex/wood 1.png' },
  });
  assert.throws(() => router.match('GET', '/api/items/%ZZ'), (err: unknown) => err instanceof HttpError && err.status === 400);
});

test('Schema validate() checks strictly without cloning and exposes desc metadata', () => {
  const item = object({
    id: number,
    title: string,
    hdr: boolean,
    kind: oneOf('movie', 'episode'),
    year: nullable(number),
    tag: optional(string),
    langs: array(string),
  });
  const payload = { id: 1, title: 'Film', hdr: true, kind: 'movie' as const, year: null, langs: ['eng'] };
  item.validate(payload, '');
  assert.equal(item.check(payload, ''), payload, 'pure response schemas return original reference without cloning');

  assert.throws(() => item.validate({ ...payload, extra: 1 }, ''), (e: unknown) => e instanceof ContractError && e.message === 'extra should be left out.');
  assert.throws(() => array(item).validate([{ ...payload, langs: ['eng', 42] }], ''), (e: unknown) => e instanceof ContractError && e.message === '[0].langs[1] should be text.');

  const reqSchema = body({ n: numeric });
  assert.deepEqual(reqSchema.check({ n: '7', ignored: true }, ''), { n: 7 });

  const u = union(object({ a: number }), object({ b: string }));
  u.validate({ b: 'ok' }, '');
  assert.equal(item.desc?.kind, 'object');
  assert.equal(u.desc?.kind, 'union');
  assert.equal(reqSchema.desc?.kind, 'object');
  assert.equal(reqSchema.desc?.kind === 'object' && reqSchema.desc.strict, false);
});
