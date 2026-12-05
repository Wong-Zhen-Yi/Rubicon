import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

async function makeInstall(t: TestContext) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'rubicon-web-version-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  for (const folder of ['src', 'web']) {
    await cp(new URL(`../${folder}`, import.meta.url), path.join(scratch, folder), { recursive: true });
  }
  const player = path.join(scratch, 'web', 'player.js');
  const { startServer } = await import(pathToFileURL(path.join(scratch, 'src', 'main.ts')).href) as typeof import('../src/main.ts');
  const start = (liveWeb = false) => startServer({ dataDir: path.join(scratch, 'data'), port: 0, host: '127.0.0.1', quiet: true, liveWeb });
  return { player, start };
}

test('a running server keeps serving the player it started with after an update', async (t) => {
  const { player, start } = await makeInstall(t);
  const installed = await readFile(player, 'utf8');
  const updated = "fetch('/api/items/1/future-play', { method: 'POST' });\n";
  const client = (port: number, encoding: string) => fetch(`http://127.0.0.1:${port}/player.js`, {
    headers: { 'Accept-Encoding': encoding },
  });

  const running = await start();
  try {
    await writeFile(player, updated);
    for (const encoding of ['identity', 'br', 'gzip']) {
      const response = await client(running.port, encoding);
      assert.equal(response.status, 200);
      assert.ok((await response.text()) === installed, `the running server served a different player with ${encoding} encoding`);
    }
  } finally {
    await running.close();
  }

  const restarted = await start();
  try {
    assert.equal(await (await client(restarted.port, 'identity')).text(), updated);
  } finally {
    await restarted.close();
  }
});

test('development serves edits to the web files without restarting the server', async (t) => {
  const { player, start } = await makeInstall(t);
  const app = await start(true);
  const url = `http://127.0.0.1:${app.port}/player.js`;
  try {
    const first = await fetch(url);
    const originalTag = first.headers.get('etag')!;
    await first.text();
    await writeFile(player, '// live edit\n');
    const edited = await fetch(url, { headers: { 'If-None-Match': originalTag } });
    assert.equal(edited.status, 200);
    assert.equal(await edited.text(), '// live edit\n');
  } finally {
    await app.close();
  }
});
