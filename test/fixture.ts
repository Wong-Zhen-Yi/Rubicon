import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { seedFolders } from '../scripts/synthetic-media.ts';
import { createServer } from '../src/server.ts';

export async function fixture(t: TestContext, now?: () => number) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-test-'));
  const dataDir = path.join(root, 'data');
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await server?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });
  const folders = await seedFolders(path.join(root, 'media'));
  server = await createServer({ dataDir, port: 0, now });
  const url = 'http://127.0.0.1:' + server.port;

  async function post(route: string, body?: object) {
    const response = await send(url, route, 'POST', body);
    assert.equal(response.status, 200, route);
    return response.json();
  }

  const movies = await post('/api/libraries', { name: 'Movies', kind: 'movie', root: folders.movies });
  const tv = await post('/api/libraries', { name: 'Television', kind: 'tv', root: folders.shows });
  await post('/api/libraries/' + movies.id + '/scan', {});
  await post('/api/libraries/' + tv.id + '/scan', {});
  return { url, root, folders, server, movies, tv, dataDir, post };
}

export function send(url: string, route: string, method = 'GET', body?: object, headers?: Record<string, string>) {
  return fetch(url + route, {
    method, headers: {
      ...(method === 'GET' ? {} : { Origin: url }),
      ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

export function selectedPair(invite: { links: { url: string }[] }) {
  if (!invite.links.length) return null;
  return new URL(invite.links[0].url);
}
