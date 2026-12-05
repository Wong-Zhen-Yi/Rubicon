import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StartOptions } from './server.ts';

export type { StartOptions } from './server.ts';

export async function startServer(opts: StartOptions = {}) {
  const server = await import('./server.ts');
  return server.startServer(opts);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.RUBICON_AUTO_UPDATE !== '0' && !process.argv.includes('--no-update')) {
    const { updateOnStartup } = await import('./update.ts');
    await updateOnStartup();
  }

  const send = process.send?.bind(process);
  const logs: string[] = [];
  const reportStartup = async (error?: string, desktopUrl?: string) => {
    if (!send || !process.connected) return;
    await new Promise<void>((resolve) => send({ logs, error, desktopUrl }, () => resolve()));
    if (process.connected) process.disconnect?.();
  };

  // Load server code only after the checkout is up to date.
  const options: StartOptions = { liveWeb: process.argv.includes('--live-web') };
  if (send) options.log = (line) => logs.push(line);
  const app = await startServer(options).catch(async (err) => {
    const portInUse = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
    const portError = 'Port is already in use. Set a different "port" in the config file or RUBICON_PORT.';
    if (send) {
      await reportStartup(portInUse ? portError : 'Rubicon could not start. Run ./start.sh to see the error.');
    } else {
      console.error(portInUse ? portError : err);
    }
    process.exit(1);
  });
  let stopping = false;
  let closeRestart: (() => Promise<void>) | undefined;
  const close = async () => {
    console.log('Shutting down…');
    await closeRestart?.();
    await app.close();
  };
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The Windows tray app runs the server without a console, so it can't send Ctrl+C. It closes stdin instead.
  if (!send && process.env.RUBICON_SHUTDOWN_ON_STDIN_CLOSE === '1') {
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.resume();
  }
  let desktopUrl: string | undefined;
  if (send && process.platform !== 'win32') {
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
      }, desktopUrl);
    } catch {
      await close();
      await reportStartup('Rubicon could not set up the local restart socket.');
      process.exit(1);
    }
  }
  await reportStartup(undefined, desktopUrl);
}
