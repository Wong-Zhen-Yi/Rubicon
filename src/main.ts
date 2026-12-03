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
    const { updateCheckout } = await import('./update.ts');
    const result = await updateCheckout(fileURLToPath(new URL('..', import.meta.url)));
    if (result === 'updated') console.log('Rubicon updated to the latest commit.');
    if (result === 'unavailable') console.warn('Rubicon could not update. Starting with the installed files.');
  }

  // Load server code only after the checkout is up to date.
  const app = await startServer().catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      console.error(`Port is already in use. Set a different "port" in the config file or RUBICON_PORT.`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Shutting down…');
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The Windows tray app runs the server without a console, so it can't send Ctrl+C. It closes stdin instead.
  if (process.env.RUBICON_SHUTDOWN_ON_STDIN_CLOSE === '1') {
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.resume();
  }
}
