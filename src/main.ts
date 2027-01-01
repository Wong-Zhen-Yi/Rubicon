import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from './server.ts';

function defaultDataDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming'), 'Rubicon Video');
  }
  if (process.platform === 'darwin') return path.join(homedir(), 'Library', 'Application Support', 'Rubicon Video');
  return path.join(process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'), 'rubicon-video');
}

async function main() {
  const { values } = parseArgs({ options: {
    port: { type: 'string' }, host: { type: 'string' }, 'data-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: npm start -- [--port 8421] [--host 0.0.0.0] [--data-dir <folder>]');
    return;
  }
  const suppliedPort = values.port ?? process.env.RUBICON_VIDEO_PORT ?? '8421';
  const port = Number(suppliedPort);
  if (!/^\d+$/.test(suppliedPort) || port > 65535) throw new Error('Invalid port.');
  const dataDir = values['data-dir'] ?? process.env.RUBICON_VIDEO_DATA_DIR ?? defaultDataDir();
  const host = values.host ?? process.env.RUBICON_VIDEO_HOST ?? '0.0.0.0';
  if (!dataDir.trim()) throw new Error('Invalid data folder.');
  const app = await createServer({ dataDir, port, host });
  const loopback = host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? '[' + (host === '::' ? '::1' : host) + ']' : host;
  console.log('Rubicon is listening at http://' + loopback + ':' + app.port);
  process.send?.({ port: app.port });
  const close = () => {
    void app.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  if (process.send) process.once('disconnect', close);
}

main().catch((err: NodeJS.ErrnoException) => {
  console.error(err.code === 'EADDRINUSE'
    ? 'The Rubicon port is already in use. Stop the other server or choose a different port.'
    : 'Rubicon could not start. Check the port, host address, and data folder.');
  process.exitCode = 1;
});
