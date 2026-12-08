import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { listenForRestart, stopDetachedServer } from '../src/restart.ts';
import { startServer } from '../src/main.ts';

const exec = promisify(execFile);

test('a second server refuses the same data folder while the first is live', { skip: process.platform === 'win32' }, async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'rubicon-single-'));
  const dataDir = path.join(scratch, 'data');
  try {
    const first = await startServer({ dataDir, host: '127.0.0.1', port: 0, quiet: true });
    const stop = await listenForRestart(dataDir, async () => { await first.close(); }, `http://127.0.0.1:${first.port}`);
    await assert.rejects(
      () => startServer({ dataDir, host: '127.0.0.1', port: 0, quiet: true }),
      /already running for this data folder/,
    );
    await stop();
    await first.close();
    const second = await startServer({ dataDir, host: '127.0.0.1', port: 0, quiet: true });
    await second.close();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('rubicon restart replaces the detached server and waits for it to listen', { skip: process.platform === 'win32' }, async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'rubicon-restart-test-'));
  const command = path.join(scratch, 'rubicon');
  const env = {
    ...process.env,
    RUBICON_AUTO_UPDATE: '0',
    RUBICON_DATA_DIR: path.join(scratch, 'data'),
    RUBICON_HOST: '127.0.0.1',
    RUBICON_PORT: '0',
  };
  const run = async (...args: string[]) => {
    const { stdout } = await exec(command, args, { env, timeout: 30_000 });
    const pid = Number(/\(PID (\d+)\)/.exec(stdout)?.[1]);
    assert.ok(pid > 0);
    const port = Number(/Open http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1]);
    assert.ok(port > 0 && port !== 8420);
    return { pid, port };
  };
  const address = (port: number) => `http://127.0.0.1:${port}/api/me`;
  try {
    await symlink(fileURLToPath(new URL('../start.sh', import.meta.url)), command);
    const first = await run('serve');
    const second = await run('restart', '--no-update');
    assert.notEqual(second.pid, first.pid);
    await assert.rejects(fetch(address(first.port)), TypeError);
    assert.equal((await fetch(address(second.port))).status, 200);

    await stopDetachedServer(env.RUBICON_DATA_DIR);
    const third = await run('restart');
    assert.equal((await fetch(address(third.port))).status, 200);
  } finally {
    try {
      await stopDetachedServer(env.RUBICON_DATA_DIR);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
});
