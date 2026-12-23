import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const socketRecord = (dataDir: string) => path.join(dataDir, 'restart-socket');
const launcherSocket = 'launcher.sock';

/** Refuse a second live server for the same data folder (two processes would share library.db). */
export async function assertNoLiveServer(dataDir: string) {
  if (process.platform === 'win32') return;
  const address = await detachedServerAddress(dataDir);
  if (address !== undefined) {
    throw new Error('Rubicon is already running for this data folder. Use rubicon restart, or stop the other server first.');
  }
}

/** The private socket gives the launcher the live server address and can shut the server down. */
export async function listenForRestart(
  dataDir: string, shutdown: () => Promise<void>, desktopUrl: string | undefined, { managed = false } = {},
) {
  await assertNoLiveServer(dataDir);
  const dir = await mkdtemp(path.join(tmpdir(), 'rubicon-'));
  const socketPath = path.join(dir, launcherSocket);
  const record = socketRecord(dataDir);
  const pendingRecord = `${record}.${process.pid}.tmp`;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    socket.setTimeout(1_000, () => socket.destroy());
    let request = '';
    socket.on('data', (chunk: string) => {
      request += chunk;
      if (request.length > 'address'.length) socket.destroy();
    });
    socket.once('end', () => {
      if (!server.listening) return socket.end();
      if (request === 'address') return socket.end(desktopUrl ?? '');
      if (request !== 'stop') return socket.end();
      // systemd started this server (it sets INVOCATION_ID) and would not start it again after a clean exit.
      if (managed) return socket.end('managed');
      socket.setTimeout(0);
      server.close();
      void shutdown().then(
        () => socket.end('stopped', () => process.exit(0)),
        () => process.exit(1),
      );
    });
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
  if (!(await stopUnmanagedServer(dataDir))) {
    const hint = process.platform === 'darwin'
      ? 'launchctl kickstart -k gui/$(id -u)/com.rubicon.server'
      : 'systemctl --user restart rubicon';
    throw new Error(`A service manager runs the Rubicon server. Restart it there, for example with ${hint}.`);
  }
}

/** Stops the server this data folder runs, unless a service manager runs it. Returns false in that case. */
export async function stopUnmanagedServer(dataDir: string) {
  const reply = await requestDetachedServer(dataDir, 'stop');
  if (reply === 'managed') return false;
  if (reply !== undefined && reply !== 'stopped') throw new Error('Rubicon did not confirm shutdown.');
  return true;
}

export async function detachedServerAddress(dataDir: string) {
  return requestDetachedServer(dataDir, 'address');
}

async function requestDetachedServer(dataDir: string, request: 'stop' | 'address') {
  const ignoreMissing = (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED') throw err;
  };
  const socketPath = await readFile(socketRecord(dataDir), 'utf8').catch(ignoreMissing);
  if (!socketPath) return;
  // Older servers shut down on any connection, so only ask a new socket for its address.
  const supportsRequests = path.basename(socketPath) === launcherSocket;
  if (request === 'address' && !supportsRequests) return;

  return new Promise<string>((resolve, reject) => {
    const socket = createConnection(socketPath);
    if (supportsRequests) socket.end(request);
    let reply = '';
    socket.setEncoding('utf8');
    socket.setTimeout(request === 'stop' ? 30_000 : 2_000,
      () => socket.destroy(new Error('Timed out waiting for the background server.')));
    socket.on('data', (chunk) => { reply += chunk; });
    socket.once('end', () => resolve(reply));
    socket.once('error', reject);
  }).catch(ignoreMissing);
}
