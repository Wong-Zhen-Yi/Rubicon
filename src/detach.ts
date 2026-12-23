import { fork, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HELP_TEXT = `Usage:
  rubicon [options]                Start the background server and open the desktop window
  rubicon serve [options]          Start the background server without opening a window
  rubicon restart [options]        Restart the unmanaged background server
  rubicon status [--json]          Check whether Rubicon is running for the current data folder
  rubicon open <url>               Open the desktop window at an existing http(s) server URL
  rubicon render <file> [options]  Render PNG/JPEG snapshots or turntable GIFs of a local 3D model
  rubicon mcp                      Start the Rubicon stdio MCP server for AI agents

Server options (forwarded to rubicon / serve / restart):
  --port <1-65535>                 Override listen port (overrides RUBICON_PORT)
  --host <addr>                    Override bind address (overrides RUBICON_HOST)
  --data-dir <path>                Override data directory (overrides RUBICON_DATA_DIR)
  --headless                       Start with only pairing ready until a trusted client connects
  --live-web                       Serve web/ files directly from disk without caching
  --no-update                      Disable automatic GitHub updates for this launch

General options:
  -h, --help                       Show this help message and exit
  -V, --version                    Print Rubicon version and exit
`;

const KNOWN_VALUE_FLAGS = new Set(['--port', '--host', '--data-dir']);
const KNOWN_BOOL_FLAGS = new Set(['--headless', '--live-web', '--no-update']);

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function validateServerFlags(flags: string[]): { dataDir?: string } {
  let dataDir: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    const arg = flags[i];
    if (KNOWN_BOOL_FLAGS.has(arg)) continue;
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    if (KNOWN_VALUE_FLAGS.has(name)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : flags[i + 1];
      if (value === undefined || value === '' || (eq < 0 && value.startsWith('-'))) {
        console.error(`Option ${name} requires a value.\nRun "rubicon --help" for usage.`);
        process.exit(2);
      }
      if (name === '--port') {
        const port = Number(value);
        if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
          console.error(`Invalid value for --port: "${value}". Expected an integer between 1 and 65535.`);
          process.exit(2);
        }
      }
      if (name === '--data-dir') dataDir = path.resolve(value);
      if (eq < 0) i++;
      continue;
    }
    console.error(`${arg.startsWith('-') ? `Unknown option: ${arg}` : `Unexpected argument: ${arg}`}\nRun "rubicon --help" for usage.`);
    process.exit(2);
  }
  return { dataDir };
}

const args = process.argv.slice(2);
const first = args[0];

if (first === '-h' || first === '--help' || first === 'help') {
  process.stdout.write(HELP_TEXT);
  process.exit(0);
}

if (first === '-V' || first === '--version') {
  let commit: string | undefined;
  try {
    const { installedCommit } = await import('./update.ts');
    commit = await installedCommit();
  } catch {
    // update.ts is optional in minimal installs
  }
  const version = readPackageVersion();
  console.log(commit ? `Rubicon ${version} (${commit.slice(0, 7)})` : `Rubicon ${version}`);
  process.exit(0);
}

if (first === 'status') {
  const rest = args.slice(1);
  let jsonOutput = false;
  let dataDirArg: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '-h' || arg === '--help') {
      console.log('Usage: rubicon status [--json] [--data-dir <path>]\nCheck whether a Rubicon server is running for the data folder.');
      process.exit(0);
    }
    if (arg === '--json') {
      jsonOutput = true;
      continue;
    }
    if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const value = arg.startsWith('--data-dir=') ? arg.slice('--data-dir='.length) : rest[i + 1];
      if (!value || (!arg.startsWith('--data-dir=') && value.startsWith('-'))) {
        console.error('Option --data-dir requires a value.\nRun "rubicon status --help" for usage.');
        process.exit(2);
      }
      dataDirArg = path.resolve(value);
      if (!arg.startsWith('--data-dir=')) i++;
      continue;
    }
    console.error(`Unknown argument for status: ${arg}\nRun "rubicon status --help" for usage.`);
    process.exit(2);
  }
  const { defaultDataDir } = await import('./config.ts');
  const { detachedServerAddress } = await import('./restart.ts');
  const dataDir = dataDirArg ?? defaultDataDir();
  const address = await detachedServerAddress(dataDir).catch(() => undefined);
  const running = address !== undefined;
  const url = address || null;
  if (jsonOutput) {
    console.log(JSON.stringify({ running, url, dataDir }));
  } else if (running) {
    console.log(url ? `Rubicon is running at ${url}.` : 'Rubicon is running.');
    console.log(`  Data folder: ${dataDir}`);
  } else {
    console.log('Rubicon is not running.');
    console.log(`  Data folder: ${dataDir}`);
  }
  process.exit(0);
}

if (first === 'render' || first === 'mcp') {
  const script = fileURLToPath(new URL(first === 'render' ? './model-render.ts' : './mcp.ts', import.meta.url));
  const sub = spawn(process.execPath, [script, ...args.slice(1)], { stdio: 'inherit' });
  sub.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
  sub.on('error', (err) => {
    console.error(err.message);
    process.exit(1);
  });
  await new Promise(() => {});
}

const open = first === 'open';
const restart = first === 'restart';
const serve = first === 'serve';

if (first !== undefined && !first.startsWith('-') && !open && !restart && !serve) {
  console.error(`Unknown command: ${first}\nRun "rubicon --help" for usage.`);
  process.exit(2);
}

const target = open ? URL.parse(args[1] ?? '') : null;
if (open && (args.length !== 2 || !target || !['http:', 'https:'].includes(target.protocol))) {
  console.error('Usage: rubicon open <http://… or https://…>');
  process.exit(2);
}

const desktop = !restart && !serve;
if (!desktop) args.shift();

let explicitDataDir: string | undefined;
if (!open) {
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  explicitDataDir = validateServerFlags(args).dataDir;
  if (explicitDataDir) process.env.RUBICON_DATA_DIR = explicitDataDir;
}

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
    const dataDir = explicitDataDir ?? defaultDataDir();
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
    await stopDetachedServer(explicitDataDir ?? defaultDataDir());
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
