import { fork, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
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
    const { detachedServerAddress } = await import('./restart.ts');
    const url = await detachedServerAddress(defaultDataDir());
    if (url) {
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
  } catch {
    console.error('Rubicon could not stop the background server.');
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
      window.once('exit', (code, signal) => reject(new Error(`Electron exited before opening a window (${signal ?? code}).`)));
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
