// Privacy-safe isolated synthetic Rubicon server for agents and tests.
// Creates a fresh mkdtemp data directory and synthetic media directory, binds to a free
// loopback port other than 8420, prints a single JSON line to stdout, and cleans up on exit.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/main.ts';

const HELP_TEXT = `Usage: node scripts/fixture-server.ts [options]

Start an isolated synthetic Rubicon server on 127.0.0.1 for agent testing.
Prints a single JSON line { url, port, dataDir, mediaDir } to stdout when ready,
and deletes all temporary files on SIGINT, SIGTERM, or stdin EOF.

Options:
  -h, --help             Show this help message and exit
      --seed             Populate mediaDir with synthetic sample movie, photo, and 3D model files
      --port <1-65535>   Use a specific loopback port (port 8420 is forbidden; default: OS-assigned)
`;

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de'
  + '0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

const TINY_OBJ = '# Synthetic Rubicon fixture\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';

function parseArgs(argv: string[]): { help: boolean; seed: boolean; port: number } {
  let help = false;
  let seed = false;
  let port = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--seed') {
      seed = true;
      continue;
    }
    if (arg === '--port' || arg.startsWith('--port=')) {
      const raw = arg.startsWith('--port=') ? arg.slice('--port='.length) : argv[++i];
      if (!raw || !/^\d+$/.test(raw)) {
        console.error(`Invalid value for --port: "${raw ?? ''}". Expected an integer between 1 and 65535.`);
        process.exit(2);
      }
      const parsed = Number(raw);
      if (parsed < 1 || parsed > 65535 || parsed === 8420) {
        console.error('Choose a loopback port between 1 and 65535 other than 8420.');
        process.exit(2);
      }
      port = parsed;
      continue;
    }
    console.error(`Unknown argument: ${arg}\nRun with --help for usage.`);
    process.exit(2);
  }
  return { help, seed, port };
}

function seedMedia(mediaDir: string) {
  const movieDir = path.join(mediaDir, 'movies', 'Test Movie (2001)');
  const photoDir = path.join(mediaDir, 'photos', 'Test Album');
  const modelDir = path.join(mediaDir, 'models', 'Test Models');
  fs.mkdirSync(movieDir, { recursive: true });
  fs.mkdirSync(photoDir, { recursive: true });
  fs.mkdirSync(modelDir, { recursive: true });

  const movieFile = path.join(movieDir, 'Test Movie (2001).mp4');
  try {
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=24:d=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', movieFile,
    ], { stdio: 'ignore', timeout: 15_000 });
  } catch {
    fs.writeFileSync(movieFile, 'synthetic placeholder video\n');
  }
  fs.writeFileSync(path.join(photoDir, 'sample.png'), TINY_PNG);
  fs.writeFileSync(path.join(modelDir, 'cube.obj'), TINY_OBJ);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  process.stdout.write(HELP_TEXT);
  process.exit(0);
}

// Guarantee complete isolation from any live environment variables.
delete process.env.RUBICON_DATA_DIR;
delete process.env.RUBICON_HOST;
delete process.env.RUBICON_PORT;
delete process.env.RUBICON_CONTROL_TOKEN;
process.env.RUBICON_AUTO_UPDATE = '0';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-fixture-'));
const dataDir = path.join(root, 'data');
const mediaDir = path.join(root, 'media');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(mediaDir, { recursive: true });
if (opts.seed) seedMedia(mediaDir);

let app: Awaited<ReturnType<typeof startServer>>;
try {
  app = await startServer({
    dataDir,
    host: '127.0.0.1',
    port: opts.port,
    quiet: true,
    controlToken: '',
  });
  if (app.port === 8420) {
    await app.close();
    throw new Error('Refusing to listen on default port 8420.');
  }
} catch (err) {
  fs.rmSync(root, { recursive: true, force: true });
  console.error((err as Error).message);
  process.exit(1);
}

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  try {
    await app.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
  }
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

try {
  const stdinStat = fs.fstatSync(0);
  if (stdinStat.isFIFO() || stdinStat.isSocket()) {
    process.stdin.on('end', () => void shutdown());
    process.stdin.on('close', () => void shutdown());
    process.stdin.resume();
  }
} catch {
  // Ignore when stdin is unavailable.
}

const info = {
  url: `http://127.0.0.1:${app.port}`,
  port: app.port,
  dataDir,
  mediaDir,
};
process.stdout.write(`${JSON.stringify(info)}\n`);
