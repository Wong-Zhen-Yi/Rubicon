import { fork, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const open = args[0] === 'open';
const target = open ? URL.parse(args[1] ?? '') : null;
if (open && (args.length !== 2 || !target || !['http:', 'https:'].includes(target.protocol))) {
  console.error('Usage: rubicon open <http://… or https://…>');
  process.exit(2);
}
const restart = args[0] === 'restart';
const desktop = !restart && args[0] !== 'serve';
if (!desktop) args.shift();

const desktopDir = fileURLToPath(new URL('../desktop', import.meta.url));
const electron = path.join(desktopDir, 'node_modules', 'electron', 'dist',
  process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');
if (desktop) {
  try {
    await access(electron, constants.X_OK);
  } catch {
    console.error('Rubicon could not open Electron. Install it with npm ci --prefix desktop and npm run --prefix desktop install-runtime.');
    process.exit(1);
  }
  try {
    const { defaultDataDir } = await import('./config.ts');
    const dataDir = defaultDataDir();
    process.env.RUBICON_DATA_DIR = dataDir;
    if (target) {
      await openDesktop(target.href);
      process.exit(0);
    }
    const { detachedServerAddress, stopUnmanagedServer } = await import('./restart.ts');
    if (process.platform === 'linux' || process.platform === 'darwin') await waitForDesktopLauncher(dataDir);
    // Each launch replaces the server already running, so the window always gets the installed version.
    // A service manager owns its server and restarts it itself, so open that one.
    if (!(await stopUnmanagedServer(dataDir))) {
      const url = await detachedServerAddress(dataDir);
      if (!url) throw new Error('The service did not report its address.');
      await openDesktop(url);
      process.exit(0);
    }
  } catch (err) {
    console.error(`Rubicon could not open Electron. ${(err as Error).message}`);
    process.exit(1);
  }
}

if (restart) {
  try {
    const { defaultDataDir } = await import('./config.ts');
    const { stopDetachedServer } = await import('./restart.ts');
    await stopDetachedServer(defaultDataDir());
  } catch (err) {
    const reason = (err as Error).message.startsWith('A service manager') ? ` ${(err as Error).message}` : '';
    console.error(`Rubicon could not stop the background server.${reason}`);
    process.exit(1);
  }
}

const child = fork(fileURLToPath(new URL('./main.ts', import.meta.url)), args, {
  detached: true,
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
});

let reported = false;
child.once('message', async ({ logs, error, desktopUrl }: { logs: string[]; error?: string; desktopUrl?: string }) => {
  reported = true;
  for (const line of logs) console.log(line);
  if (error) {
    console.error(error);
    process.exitCode = 1;
  } else {
    if (desktop) {
      try {
        if (!desktopUrl) throw new Error('The server did not report its address.');
        await openDesktop(desktopUrl);
      } catch (err) {
        console.error(`Rubicon could not open Electron. ${(err as Error).message}`);
        process.exitCode = 1;
        child.ref();
        child.kill('SIGTERM');
        return;
      }
    }
    console.log(`Rubicon is running in the background (PID ${child.pid}).`);
  }
});

const reportFailure = () => {
  if (reported) return;
  reported = true;
  console.error('Rubicon exited before startup completed. Run ./start.sh to see the error.');
  process.exitCode = 1;
};
child.once('error', reportFailure);
child.once('disconnect', reportFailure);
child.unref(); // The IPC channel keeps this launcher alive until startup finishes.

async function waitForDesktopLauncher(dataDir: string) {
  // Linux: abstract socket vanishes if the launcher crashes. macOS: filesystem socket in tmp.
  const { unlink } = await import('node:fs/promises');
  const key = createHash('sha256').update(dataDir).digest('hex').slice(0, 24);
  const address = process.platform === 'linux'
    ? `\0rubicon-launch-${process.getuid?.()}-${key}`
    : path.join(tmpdir(), `rubicon-launch-${process.getuid?.() ?? 0}-${key}.sock`);
  const deadline = Date.now() + 20_000;
  while (true) {
    const lock = createServer((socket) => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        lock.once('error', reject);
        lock.listen(address, resolve);
      });
      lock.unref();
      return;
    } catch (err) {
      lock.close();
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      if (!address.startsWith('\0')) {
        const stale = await new Promise<boolean>((resolve) => {
          const probe = createConnection(address);
          probe.once('connect', () => { probe.destroy(); resolve(false); });
          probe.once('error', () => resolve(true));
        });
        if (stale) await unlink(address).catch(() => {});
      }
      if (Date.now() >= deadline) throw new Error('Another Rubicon launch is still in progress.');
      await delay(100);
    }
  }
}

async function openDesktop(url: string) {
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
  const window = spawn(electron, [desktopDir, url, '--notify-launcher'], {
    cwd: desktopDir, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('The window did not open in time.')), 15_000);
      window.once('error', reject);
      window.once('close', (code, signal) => reject(new Error(`Electron exited before opening a window (${signal ?? code}).`)));
      window.stdout.setEncoding('utf8');
      let output = '';
      window.stdout.on('data', (chunk: string) => {
        output += chunk;
        if (output.includes('Rubicon desktop ready\n')) resolve();
      });
    });
  } catch (err) {
    window.kill();
    throw err;
  } finally {
    clearTimeout(timer);
    window.stdout.destroy();
    window.unref();
  }
}
