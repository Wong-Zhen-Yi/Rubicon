import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const socketRecord = (dataDir: string) => path.join(dataDir, 'restart-socket');

/** A private local socket lets the launcher stop the owning server without trusting a saved PID. */
export async function listenForRestart(dataDir: string, shutdown: () => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'rubicon-'));
  const socketPath = path.join(dir, 'restart.sock');
  const record = socketRecord(dataDir);
  const pendingRecord = `${record}.${process.pid}.tmp`;
  const server = createServer((socket) => {
    socket.on('error', () => {});
    if (!server.listening) return socket.end();
    server.close();
    void shutdown().then(
      () => socket.end('stopped', () => process.exit(0)),
      () => process.exit(1),
    );
  });
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await writeFile(pendingRecord, socketPath, { mode: 0o600 });
    await rename(pendingRecord, record);
  } catch (err) {
    server.close();
    await Promise.all([cleanup(), rm(pendingRecord, { force: true })]);
    throw err;
  }
  return async () => {
    server.close();
    await cleanup();
  };
}

export async function stopDetachedServer(dataDir: string) {
  const ignoreMissing = (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED') throw err;
  };
  const socketPath = await readFile(socketRecord(dataDir), 'utf8').catch(ignoreMissing);
  if (!socketPath) return;

  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let reply = '';
    socket.setEncoding('utf8');
    socket.setTimeout(30_000, () => socket.destroy(new Error('Timed out waiting for Rubicon to stop.')));
    socket.on('data', (chunk) => { reply += chunk; });
    socket.once('end', () => {
      if (reply === 'stopped') resolve();
      else reject(new Error('Rubicon did not confirm shutdown.'));
    });
    socket.once('error', reject);
  }).catch(ignoreMissing);
}
