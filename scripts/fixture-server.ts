import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.ts';
import { seedFolders } from './synthetic-media.ts';

const scratch = await mkdtemp(path.join(os.tmpdir(), 'rubicon-fixture-'));
const dataDir = path.join(scratch, 'data');
const mediaDir = path.join(scratch, 'media');
const share = process.argv.includes('--lan');
const server = await createServer({ dataDir, port: 0, host: share ? '0.0.0.0' : '127.0.0.1' });
const url = 'http://127.0.0.1:' + server.port;

async function close() {
  await server.close();
  await rm(scratch, { recursive: true, force: true });
}

try {
  if (process.argv.includes('--seed')) {
    const folders = await seedFolders(mediaDir);
    for (const [name, kind, root] of [['Movies', 'movie', folders.movies], ['TV shows', 'tv', folders.shows]]) {
      const result = await post('/api/libraries', { name, kind, root });
      await post('/api/libraries/' + result.id + '/scan', {});
    }
  }
  console.log(JSON.stringify({ url, port: server.port, dataDir, mediaDir }));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void close(); });
} catch {
  await close();
  console.error('The synthetic Rubicon fixture could not start.');
  process.exitCode = 1;
}

async function post(route: string, body: object) {
  const result = await fetch(url + route, {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!result.ok) throw new Error('Fixture setup returned ' + result.status);
  return result.json();
}
