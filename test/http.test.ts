import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import zlib from 'node:zlib';
import { sendJson } from '../src/http.ts';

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
