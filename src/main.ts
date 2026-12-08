import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { StartOptions } from './server.ts';
import { autoUpdatesEnabled, installedCommit, watchForUpdates } from './update.ts';

export type { StartOptions } from './server.ts';

export async function startServer(opts: StartOptions = {}) {
  const server = await import('./server.ts');
  return server.startServer(opts);
}

const UPDATE_EXIT = 75;
interface WorkerSettings { background: boolean; port?: number }
interface StartupReport { logs: string[]; error?: string; desktopUrl?: string; port?: number }

async function reportToLauncher(report: StartupReport) {
  if (!process.send || !process.connected) return;
  await new Promise<void>((resolve) => process.send!(report, () => resolve()));
  if (process.connected) process.disconnect?.();
}

function onShutdown(background: boolean, shutdown: () => void) {
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The Windows tray app stops its hidden server by closing stdin.
  if (!background && process.env.RUBICON_SHUTDOWN_ON_STDIN_CLOSE === '1') {
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.resume();
  }
}

async function supervise(background: boolean) {
  let worker: Worker;
  let stopping = false;
  let port: number | undefined;
  onShutdown(background, () => {
    stopping = true;
    worker.postMessage('stop');
  });

  // Keep the launcher PID, signal handlers and tray control token across server restarts.
  for (;;) {
    worker = new Worker(new URL(import.meta.url), {
      argv: process.argv.slice(2),
      workerData: { background, port } satisfies WorkerSettings,
    });
    worker.on('message', (report: StartupReport) => {
      if (process.env.RUBICON_PORT === '0') port = report.port;
      void reportToLauncher(report);
    });
    worker.on('error', () => {
      const error = 'Rubicon could not run the server.';
      console.error(error);
      void reportToLauncher({ logs: [], error });
    });
    const code = await new Promise<number>((resolve) => worker.once('exit', resolve));
    if (code === UPDATE_EXIT && !stopping) continue;
    if (process.env.RUBICON_SHUTDOWN_ON_STDIN_CLOSE === '1') process.stdin.pause();
    process.exitCode = stopping && code === UPDATE_EXIT ? 0 : code;
    return;
  }
}

/**
 * Whether systemd runs this process as a service's main process. INVOCATION_ID alone isn't enough: programs
 * started from a terminal or desktop session inherit it from their own unit.
 */
async function startedBySystemd() {
  if (process.platform !== 'linux' || !process.env.INVOCATION_ID) return false;
  const { readFile } = await import('node:fs/promises');
  const parent = await readFile(`/proc/${process.ppid}/comm`, 'utf8').catch(() => '');
  return process.ppid === 1 || parent.trim() === 'systemd';
}

async function serve({ background, port }: WorkerSettings) {
  const commit = isMainThread ? undefined : await installedCommit();
  const logs: string[] = [];
  const reportStartup = async (report: Omit<StartupReport, 'logs'>) => {
    if (parentPort) parentPort.postMessage({ logs, ...report });
    else await reportToLauncher({ logs, ...report });
  };

  // --headless: start at sign-in with only pairing ready; the library loads when a trusted client connects.
  const headless = process.argv.includes('--headless');
  const options: StartOptions = { port, liveWeb: process.argv.includes('--live-web'), lazy: headless };
  if (background) options.log = (line) => logs.push(line);
  const app = await startServer(options).catch(async (err) => {
    const portInUse = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
    const alreadyRunning = err instanceof Error && err.message.includes('already running');
    const portError = 'Port is already in use. Set a different "port" in the config file or RUBICON_PORT.';
    const message = portInUse ? portError : alreadyRunning ? err.message : 'Rubicon could not start. Run ./start.sh to see the error.';
    if (background) {
      await reportStartup({ error: message });
    } else {
      console.error(portInUse || alreadyRunning ? message : err);
    }
    process.exit(1);
  });
  let stopping = false;
  let closeRestart: (() => Promise<void>) | undefined;
  let stopUpdates: (() => void) | undefined;
  const close = async () => {
    stopUpdates?.();
    console.log('Shutting down…');
    await Promise.all([app.close(), closeRestart?.()]);
  };
  const shutdown = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    await close();
    process.exit(code);
  };
  let desktopUrl: string | undefined;
  // Every Unix server advertises itself on the data-folder socket so a second instance cannot share the DB,
  // and so `rubicon` / `rubicon restart` can replace foreground and background servers alike.
  if (process.platform !== 'win32' && app.server && app.store) {
    const endpoint = app.server.address();
    if (endpoint && typeof endpoint !== 'string') {
      const { address, family, port } = endpoint;
      const host = address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '[::1]' : family === 'IPv6' ? `[${address}]` : address;
      desktopUrl = `http://${host}:${port}`;
    }
    try {
      const { listenForRestart } = await import('./restart.ts');
      closeRestart = await listenForRestart(app.store.dataDir, async () => {
        if (stopping) throw new Error('Rubicon is already shutting down.');
        stopping = true;
        await close();
      }, desktopUrl, { managed: !background && await startedBySystemd() });
    } catch (err) {
      await close();
      const message = err instanceof Error ? err.message : '';
      await reportStartup({
        error: message.includes('already running') ? message : 'Rubicon could not set up the local restart socket.',
      });
      process.exit(1);
    }
  }
  if (parentPort) parentPort.once('message', () => void shutdown());
  else onShutdown(background, () => void shutdown());

  if (commit) {
    (options.log ?? console.log)(`  Commit: ${commit.slice(0, 7)}`);
    stopUpdates = watchForUpdates(commit, app.isIdle, () => void shutdown(UPDATE_EXIT));
  }
  await reportStartup({ desktopUrl, port: app.port });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!isMainThread) await serve(workerData as WorkerSettings);
  else if (autoUpdatesEnabled()) await supervise(Boolean(process.send));
  else await serve({ background: Boolean(process.send) });
}
