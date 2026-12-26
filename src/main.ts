import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { StartOptions } from './server.ts';
import { autoUpdatesEnabled, installedCommit } from './update.ts';

export type { StartOptions } from './server.ts';

export async function startServer(opts: StartOptions = {}) {
  const server = await import('./server.ts');
  return server.startServer(opts);
}

interface CliFlags {
  help: boolean;
  version: boolean;
  headless: boolean;
  liveWeb: boolean;
  noUpdate: boolean;
  port?: number;
  host?: string;
  dataDir?: string;
}

const HELP_TEXT = `Usage: node src/main.ts [options]

Start the Rubicon media server.

Options:
  -h, --help             Show this help message and exit
  -V, --version          Print Rubicon version (and git commit) and exit
      --port <1-65535>   Override listen port (overrides RUBICON_PORT)
      --host <addr>      Override bind address (overrides RUBICON_HOST)
      --data-dir <path>  Override data directory (overrides RUBICON_DATA_DIR)
      --headless         Start with only pairing ready until a trusted client connects
      --live-web         Serve web/ files directly from disk without caching
      --no-update        Disable automatic GitHub updates for this launch

Environment variables:
  RUBICON_DATA_DIR                 Data directory (config.json, library.db, cache/)
  RUBICON_HOST                     Bind address (default: 0.0.0.0)
  RUBICON_PORT                     Listen port (default: 8420)
  RUBICON_FFMPEG / RUBICON_FFPROBE Explicit ffmpeg/ffprobe binary paths
  RUBICON_BLENDER                  Explicit Blender binary path
  RUBICON_AUTO_UPDATE              Set to 0 to disable automatic updates
  RUBICON_UPDATE_INTERVAL_SECONDS  Update check interval in seconds (1-86400, default: 600)
  RUBICON_TRUST_TAILNET            Set to 1 to trust Tailscale peers without pairing
`;

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid value for --port: "${raw}". Expected an integer between 1 and 65535.`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid value for --port: "${raw}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

function takeValue(argv: string[], index: number, flag: string, inline?: string): { value: string; nextIndex: number } {
  const value = inline !== undefined ? inline : argv[index + 1];
  if (value === undefined || value === '' || (inline === undefined && value.startsWith('-'))) {
    throw new Error(`Option ${flag} requires a value.`);
  }
  return { value, nextIndex: inline !== undefined ? index : index + 1 };
}

function parseCliArgs(argv: string[]): CliFlags {
  const flags: CliFlags = {
    help: false,
    version: false,
    headless: false,
    liveWeb: false,
    noUpdate: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg === '-V' || arg === '--version') {
      flags.version = true;
      continue;
    }
    if (arg === '--headless') {
      flags.headless = true;
      continue;
    }
    if (arg === '--live-web') {
      flags.liveWeb = true;
      continue;
    }
    if (arg === '--no-update') {
      flags.noUpdate = true;
      continue;
    }
    if (arg === '--port' || arg.startsWith('--port=')) {
      const inline = arg.startsWith('--port=') ? arg.slice('--port='.length) : undefined;
      const { value, nextIndex } = takeValue(argv, i, '--port', inline);
      flags.port = parsePort(value);
      i = nextIndex;
      continue;
    }
    if (arg === '--host' || arg.startsWith('--host=')) {
      const inline = arg.startsWith('--host=') ? arg.slice('--host='.length) : undefined;
      const { value, nextIndex } = takeValue(argv, i, '--host', inline);
      flags.host = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const inline = arg.startsWith('--data-dir=') ? arg.slice('--data-dir='.length) : undefined;
      const { value, nextIndex } = takeValue(argv, i, '--data-dir', inline);
      flags.dataDir = path.resolve(value);
      i = nextIndex;
      continue;
    }
    throw new Error(arg.startsWith('-') ? `Unknown option: ${arg}` : `Unexpected argument: ${arg}`);
  }
  return flags;
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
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
 * Whether systemd (Linux) or launchd (macOS) runs this process as a managed service.
 * On Linux, INVOCATION_ID alone isn't enough because terminal/desktop sessions inherit it.
 * On macOS, launchd jobs have ppid 1 and a non-'0' XPC_SERVICE_NAME (e.g. com.rubicon.server).
 */
async function startedByServiceManager() {
  if (process.platform === 'darwin') {
    const label = process.env.XPC_SERVICE_NAME;
    return process.ppid === 1 && Boolean(label && label !== '0');
  }
  if (process.platform !== 'linux' || !process.env.INVOCATION_ID) return false;
  const { readFile } = await import('node:fs/promises');
  const parent = await readFile(`/proc/${process.ppid}/comm`, 'utf8').catch(() => '');
  return process.ppid === 1 || parent.trim() === 'systemd';
}

async function serve({ background, port }: WorkerSettings, flags: CliFlags) {
  const commit = isMainThread ? undefined : await installedCommit();
  const logs: string[] = [];
  const reportStartup = async (report: Omit<StartupReport, 'logs'>) => {
    if (parentPort) parentPort.postMessage({ logs, ...report });
    else await reportToLauncher({ logs, ...report });
  };

  // --headless: start at sign-in with only pairing ready; the library loads when a trusted client connects.
  const options: StartOptions = {
    port: flags.port ?? port,
    host: flags.host,
    dataDir: flags.dataDir,
    liveWeb: flags.liveWeb,
    lazy: flags.headless,
    prewarmModels: true,
  };
  if (commit) options.updates = { commit, restart: () => void shutdown(UPDATE_EXIT) };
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
  const close = async () => {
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
      }, desktopUrl, { managed: !background && await startedByServiceManager() });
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
  }
  await reportStartup({ desktopUrl, port: app.port });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let flags: CliFlags;
  try {
    flags = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    const message = `${(err as Error).message}\nRun with --help for usage.`;
    if (process.send && process.connected) {
      await reportToLauncher({ logs: [], error: message });
    } else {
      console.error(message);
    }
    process.exit(2);
  }
  if (isMainThread) {
    if (flags.help) {
      process.stdout.write(HELP_TEXT);
      process.exit(0);
    }
    if (flags.version) {
      const version = readPackageVersion();
      const commit = await installedCommit();
      console.log(commit ? `Rubicon ${version} (${commit.slice(0, 7)})` : `Rubicon ${version}`);
      process.exit(0);
    }
    if (flags.port !== undefined) process.env.RUBICON_PORT = String(flags.port);
    if (flags.host !== undefined) process.env.RUBICON_HOST = flags.host;
    if (flags.dataDir !== undefined) process.env.RUBICON_DATA_DIR = flags.dataDir;
  }
  if (!isMainThread) await serve(workerData as WorkerSettings, flags);
  else if (autoUpdatesEnabled()) await supervise(Boolean(process.send));
  else await serve({ background: Boolean(process.send) }, flags);
}
