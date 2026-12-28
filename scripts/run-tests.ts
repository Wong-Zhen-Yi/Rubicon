// Runs the test files, a few at a time, within one limit shared by every test run of this user on this computer.
//   npm test                          every test
//   npm run test:changed              only tests that can notice what differs from origin/Main (or --base <ref>)
//   npm test -- test/lock.test.ts     these files; other options go to `node --test`
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleSystemMemory } from '../src/system-memory.ts';
import { isRunning, takeSlot } from '../src/machine-slots.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** What the hungriest test file needs, with Chrome, Blender or ffmpeg. */
const FILE_MB = 600;
/** Kept free for everything else on the computer. */
const RESERVE_MB = 1536;
/** A run that got no place for this long starts one file anyway, so it always gets on. */
const PATIENCE_MS = 2 * 60_000;

const slash = (file: string) => file.split(path.sep).join('/');
const rel = (file: string) => slash(path.relative(ROOT, file));

/** The repository files a file names: imports, `import()`, and paths such as 'src/main.ts' it starts as a program. */
function namedFiles(file: string): string[] {
  const code = fs.readFileSync(file, 'utf8');
  const out = new Set<string>();
  for (const [, spec] of code.matchAll(/['"]((?:\.\.?\/|(?:src|scripts|web|test|desktop)\/)[\w./-]+\.(?:ts|js|mjs|cjs))['"]/g)) {
    const full = path.resolve(spec.startsWith('.') ? path.dirname(file) : ROOT, spec);
    // A test that names another test only talks about it.
    if (full.startsWith(ROOT + path.sep) && !full.endsWith('.test.ts') && fs.existsSync(full)) out.add(full);
  }
  // path.join(…, 'src', 'main.ts')
  for (const [, dir, name] of code.matchAll(/['"](src|scripts|web)['"],\s*['"]([\w.-]+\.(?:ts|js))['"]/g)) {
    const full = path.join(ROOT, dir, name);
    if (fs.existsSync(full)) out.add(full);
  }
  return [...out];
}

const cache = new Map<string, string[]>();
function reaches(start: string): Set<string> {
  const seen = new Set([start]);
  for (const file of seen) {
    if (!cache.has(file)) cache.set(file, namedFiles(file));
    for (const next of cache.get(file)!) seen.add(next);
  }
  return new Set([...seen].map(rel));
}

/**
 * The tests that can notice these changes, or null for all of them. Pages load web/ files by themselves, so a change
 * there runs every test that opens a page. Files that are neither code nor prose may matter anywhere.
 */
export function testsFor(changed: string[], tests: string[]): string[] | null {
  const code = changed.filter((f) => !/\.md$/i.test(f) && !/^(docs|\.scratch|\.claude)\//.test(f));
  if (code.some((f) => !/^(src|web|test|scripts)\/.+\.(ts|js|css|html)$/.test(f))) return null;
  const web = code.some((f) => f.startsWith('web/'));
  return tests.filter((test) => {
    const used = reaches(path.join(ROOT, test));
    if (code.some((f) => used.has(f))) return true;
    // A deleted or renamed file is no longer found by name: anything that starts the server may miss it.
    if (code.some((f) => !fs.existsSync(path.join(ROOT, f))) && used.has('src/server.ts')) return true;
    return web && (used.has('test/chrome.ts') || used.has('src/model-render.ts') || used.has('src/http.ts'));
  });
}

function changedFiles(base: string): string[] {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  const from = execFileSync('git', ['merge-base', base, 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  return [...new Set([
    ...git('diff', '--name-only', '--no-renames', '-z', from),
    ...git('ls-files', '--others', '--exclude-standard', '-z'),
  ])];
}

/** Test files at once for the whole computer: half of the cores, as most of them start programs of their own. */
export const testPlaces = (cores = os.availableParallelism()) => Math.max(2, Math.floor(cores / 2));

async function main() {
  const args = process.argv.slice(2);
  const all = fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`);
  let files = args.filter((a) => a.endsWith('.test.ts'));
  let options = args.filter((a) => !a.endsWith('.test.ts'));
  if (options.includes('--changed')) {
    const at = options.indexOf('--base');
    const base = at >= 0 ? options[at + 1] : 'origin/Main';
    options = options.filter((a, i) => a !== '--changed' && (at < 0 || (i !== at && i !== at + 1)));
    const changed = changedFiles(base);
    files = testsFor(changed, all) ?? all;
    console.log(`${changed.length} files differ from ${base}: running ${files.length} of ${all.length} test files.${files.length < all.length ? ' Run `npm test` before merging.' : ''}`);
    if (!files.length) return 0;
  } else if (!files.length) files = all;

  // Long files first, so that none is left running alone at the end. Size is a fair guess.
  const size = (f: string) => fs.statSync(path.resolve(ROOT, f)).size;
  const queue = [...files].sort((a, b) => size(b) - size(a));

  // A folder of its own for this run, so nothing the tests leave behind stays. Where /tmp is held in memory, on the disk.
  const env: NodeJS.ProcessEnv = { ...process.env };
  let temp: string | null = null;
  if (process.platform === 'linux') {
    const inMemory = fs.statfsSync(os.tmpdir()).type === 0x01021994;
    const base = inMemory ? '/var/tmp' : os.tmpdir();
    try {
      // A run that was killed couldn't remove its folder.
      for (const name of fs.readdirSync(base)) {
        const pid = /^rbt-(\d+)-\w{6}$/.exec(name)?.[1];
        if (pid && !isRunning(Number(pid))) fs.rmSync(path.join(base, name), { recursive: true, force: true });
      }
      temp = fs.mkdtempSync(path.join(base, `rbt-${process.pid}-`));
      env.TMPDIR = temp;
    } catch {
      // The usual folder then.
    }
  }
  const children = new Set<ChildProcess>();
  const tidy = () => {
    for (const child of children) child.kill();
    if (temp) fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  };
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) process.on(signal, () => { tidy(); process.exit(code); });

  const t0 = Date.now();
  const totals = { tests: 0, pass: 0, fail: 0, skipped: 0 };
  const failed: string[] = [];
  let lastStart = Date.now();
  const runFile = (file: string, release: () => void) => new Promise<void>((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-reporter=spec', ...options, file], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    const started = Date.now();
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (d) => (out += d));
    child.once('close', (code) => {
      children.delete(child);
      release();
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += Number(new RegExp(`^ℹ ${key} (\\d+)`, 'm').exec(out)?.[1] ?? 0);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (code === 0) console.log(`✔ ${file} (${seconds} s)`);
      else {
        failed.push(file);
        console.log(`✖ ${file} (${seconds} s)\n${out}`);
      }
      resolve();
    });
  });

  const running = new Set<Promise<void>>();
  let told = false;
  while (queue.length || running.size) {
    // Without anything of its own running, a run that waited long enough goes on whatever the others do.
    const patient = !running.size && Date.now() - lastStart > PATIENCE_MS;
    const room = !running.size || process.platform === 'darwin' || sampleSystemMemory().availableMb > RESERVE_MB + FILE_MB;
    const release = queue.length ? (room ? takeSlot('test', testPlaces()) : null) ?? (patient ? () => {} : null) : null;
    if (release) {
      lastStart = Date.now();
      const job = runFile(queue.shift()!, release).finally(() => running.delete(job));
      running.add(job);
      continue;
    }
    if (queue.length && !running.size && !told) {
      told = true;
      console.log('Waiting: other test runs on this computer are using all the places.');
    }
    await Promise.race([...running, new Promise((r) => setTimeout(r, 250))]);
  }
  tidy();
  console.log(`\nℹ tests ${totals.tests}\nℹ pass ${totals.pass}\nℹ fail ${totals.fail}\nℹ skipped ${totals.skipped}\nℹ duration_ms ${Date.now() - t0}`);
  if (failed.length) console.log(`\n✖ failing files:\n${failed.map((f) => `  ${f}`).join('\n')}`);
  return failed.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
