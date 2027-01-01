import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { autoUpdatesEnabled, installedCommit, watchForUpdates } from './update.ts';

// The previous release's running supervisor also starts this module after a Git update.
const UPDATE_EXIT = 75;
const flags = {
  port: { type: 'string' }, host: { type: 'string' }, 'data-dir': { type: 'string' },
  headless: { type: 'boolean' }, 'live-web': { type: 'boolean' }, 'no-update': { type: 'boolean' },
  version: { type: 'boolean', short: 'V' }, help: { type: 'boolean', short: 'h' },
} as const;
type StartupReport = { logs: string[]; port?: number; desktopUrl?: string; error?: string };
type WorkerSettings = { video?: true; port?: number };
const desktopParent = process.env.RUBICON_VIDEO_PARENT === 'electron';

function defaultDataDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming'), 'Rubicon Video');
  }
  if (process.platform === 'darwin') return path.join(homedir(), 'Library', 'Application Support', 'Rubicon Video');
  return path.join(process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'), 'rubicon-video');
}

function send(report: StartupReport) {
  if (parentPort) parentPort.postMessage(report);
  else if (process.send && process.connected) {
    process.send(report, () => {
      if (!desktopParent && process.connected) process.disconnect?.();
    });
  }
}

function onShutdown(stop: () => void) {
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (desktopParent && process.connected) process.once('disconnect', stop);
  if (process.env.RUBICON_SHUTDOWN_ON_STDIN_CLOSE === '1') {
    process.stdin.once('end', stop);
    process.stdin.once('close', stop);
    process.stdin.resume();
  }
}

async function supervise() {
  let worker: Worker | undefined;
  let stopping = false;
  let port: number | undefined;
  onShutdown(() => {
    stopping = true;
    worker?.postMessage('stop');
  });
  while (!stopping) {
    worker = new Worker(new URL(import.meta.url), {
      argv: process.argv.slice(2), workerData: { video: true, port } satisfies WorkerSettings,
    });
    worker.on('message', (report: StartupReport) => {
      if (report.port !== undefined) port = report.port;
      send(report);
    });
    worker.on('error', () => send({ logs: [], error: 'Rubicon could not run its server.' }));
    const code = await new Promise<number>((resolve) => worker!.once('exit', resolve));
    if (code !== UPDATE_EXIT || stopping) {
      if (process.env.RUBICON_SHUTDOWN_ON_STDIN_CLOSE === '1') process.stdin.pause();
      process.exitCode = stopping && code === UPDATE_EXIT ? 0 : code;
      return;
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: flags });
  if (values.help) {
    console.log('Usage: npm start -- [--port 8421] [--host 0.0.0.0] [--data-dir <folder>] [--no-update]');
    return;
  }
  if (values.version) {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    console.log('Rubicon ' + pkg.version);
    return;
  }
  if (isMainThread && autoUpdatesEnabled() && await installedCommit()) {
    await supervise();
    return;
  }

  const settings: WorkerSettings | undefined = workerData;
  const legacyDir = process.env.RUBICON_DATA_DIR;
  const legacy = (settings && !settings.video) || !!legacyDir || values.headless || !!process.env.RUBICON_CONTROL_TOKEN;
  // Keep the existing launcher's network settings without importing any legacy catalog or devices.
  const oldDir = legacyDir || (legacy && !process.env.RUBICON_VIDEO_DATA_DIR
    ? path.join(path.dirname(defaultDataDir()), process.platform === 'win32' || process.platform === 'darwin' ? 'Rubicon' : 'rubicon')
    : undefined);
  let legacyPort: string | undefined;
  let legacyHost: string | undefined;
  let legacyUpdates = true;
  if (oldDir) {
    try {
      const config = JSON.parse(await readFile(path.join(oldDir, 'config.json'), 'utf8')) as {
        port?: unknown; host?: unknown; autoUpdate?: unknown;
      };
      if (typeof config.port === 'number' && Number.isInteger(config.port) && config.port > 0 && config.port <= 65535) {
        legacyPort = String(config.port);
      }
      if (typeof config.host === 'string' && config.host.trim()) legacyHost = config.host;
      legacyUpdates = config.autoUpdate !== false;
    } catch {
      // Fresh installations can have no readable old configuration.
    }
  }
  const configuredPort = values.port ?? process.env.RUBICON_VIDEO_PORT ?? process.env.RUBICON_PORT ?? legacyPort;
  const suppliedPort = (configuredPort === '0' && settings?.port ? String(settings.port) : configuredPort)
    ?? String(settings?.port ?? (legacy ? 8420 : 8421));
  const port = Number(suppliedPort);
  if (!/^\d+$/.test(suppliedPort) || port > 65535) throw new Error('Invalid port.');
  const serviceData = legacyDir === '/var/lib/rubicon' || legacyDir === '/var/lib/open-video-stream'
    ? path.join(legacyDir, 'video') : undefined;
  const dataDir = values['data-dir'] ?? process.env.RUBICON_VIDEO_DATA_DIR ?? serviceData ?? defaultDataDir();
  const host = values.host ?? process.env.RUBICON_VIDEO_HOST ?? process.env.RUBICON_HOST ?? legacyHost ?? '0.0.0.0';
  if (!dataDir.trim()) throw new Error('Invalid data folder.');
  const { createServer } = await import('./server.ts');
  const app = await createServer({ dataDir, port, host });
  const loopback = host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? '[' + (host === '::' ? '::1' : host) + ']' : host;
  const desktopUrl = 'http://' + loopback + ':' + app.port;
  const commit = !isMainThread && autoUpdatesEnabled() ? await installedCommit() : undefined;
  const updater = commit && watchForUpdates(commit, () => legacyUpdates, app.isIdle, () => close(UPDATE_EXIT));
  let stopping = false;
  function close(code: number) {
    if (stopping) return;
    stopping = true;
    if (updater) updater.stop();
    void app.close().then(() => process.exit(code), () => process.exit(1));
  }
  if (parentPort) parentPort.once('message', () => close(0));
  else onShutdown(() => close(0));
  console.log('Rubicon Video');
  console.log('  Open ' + desktopUrl);
  send({ logs: [], port: app.port, desktopUrl });
}

main().catch((err: NodeJS.ErrnoException) => {
  const error = err.code === 'EADDRINUSE'
    ? 'The Rubicon port is already in use. Stop the other server or choose a different port.'
    : 'Rubicon could not start. Check the port, host address, and data folder.';
  console.error(error);
  send({ logs: [], error });
  process.exitCode = 1;
});
