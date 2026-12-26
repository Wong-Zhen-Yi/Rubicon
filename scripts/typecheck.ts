// Type-checks src/, test/ and scripts/ in about a second.
//   - The compiler is installed once per computer (locked versions, in the user's cache folder), so a new worktree
//     needs no `npm install` and the repository keeps no node_modules.
//   - What was checked is remembered per worktree, so only changed files and what depends on them are checked again.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const LOCKED = path.join(ROOT, 'scripts', 'typecheck');

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log('Usage: node scripts/typecheck.ts [--full] [tsc options]\nType-check the TypeScript sources. --full forgets earlier results first.');
  process.exit(0);
}

const cacheHome = process.env.XDG_CACHE_HOME
  || (process.platform === 'win32' && process.env.LOCALAPPDATA)
  || path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache');
const cache = path.join(cacheHome, 'rubicon-dev');
const hash = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);

/** The folder with the compiler this checkout asks for, installed first if this computer doesn't have it yet. */
function compiler(): string {
  const lock = fs.readFileSync(path.join(LOCKED, 'package-lock.json'));
  const dir = path.join(cache, `typescript-${hash(lock)}`);
  if (fs.existsSync(dir)) return dir;
  console.error('Installing the TypeScript compiler (once per computer)...');
  fs.mkdirSync(cache, { recursive: true });
  // Installed beside its final place and then renamed, so other agents never see half of it.
  const tmp = fs.mkdtempSync(path.join(cache, 'installing-'));
  try {
    for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(LOCKED, f), path.join(tmp, f));
    const npm = spawnSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--silent'], {
      cwd: tmp, stdio: ['ignore', 'inherit', 'inherit'], shell: process.platform === 'win32',
    });
    if (npm.status !== 0) throw new Error('Could not install the TypeScript compiler. Is this computer online?');
    try {
      fs.renameSync(tmp, dir);
    } catch (err) {
      if (!fs.existsSync(dir)) throw err; // Otherwise another agent installed it meanwhile.
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return dir;
}

const modules = path.join(compiler(), 'node_modules');
const seen = path.join(cache, 'typecheck', `${hash(ROOT)}.tsbuildinfo`);
if (args.includes('--full')) fs.rmSync(seen, { force: true });
const res = spawnSync(process.execPath, [
  path.join(modules, 'typescript', 'bin', 'tsc'), '-p', ROOT, '--typeRoots', path.join(modules, '@types'),
  '--incremental', '--tsBuildInfoFile', seen, ...args.filter((a) => a !== '--full'),
], { stdio: 'inherit' });
if (res.error) throw res.error;
if (res.status === 0) console.log('OK   types');
process.exitCode = res.status ?? 1;
