import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { updateCheckout } from '../src/update.ts';

const origin = 'https://github.com/Wong-Zhen-Yi/Rubicon.git';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commitFile(dir: string, file: string, content: string) {
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, 'add', '-f', '--', file);
  git(dir, '-c', 'user.name=Rubicon Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', content);
  return git(dir, 'rev-parse', 'HEAD');
}

function checkout(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-update-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const upstream = path.join(tmp, 'upstream');
  const local = path.join(tmp, 'local');
  fs.mkdirSync(upstream);
  git(upstream, 'init', '-q', '--initial-branch=master');
  fs.writeFileSync(path.join(upstream, '.gitignore'), 'local.txt\n');
  git(upstream, 'add', '-f', '.gitignore');
  const original = commitFile(upstream, 'app.txt', 'original');
  git(tmp, 'clone', '-q', upstream, local);
  git(local, 'remote', 'set-url', 'origin', origin);
  git(local, 'config', `url.${pathToFileURL(upstream).href}.insteadOf`, origin);
  const latest = commitFile(upstream, 'app.txt', 'latest');
  return { upstream, local, original, latest };
}

test('loads updated server code on the same launch and honors the opt-out', (t) => {
  const { upstream, local } = checkout(t);
  fs.mkdirSync(path.join(upstream, 'src'));
  for (const file of ['package.json', 'src/main.ts', 'src/update.ts']) {
    fs.copyFileSync(new URL(`../${file}`, import.meta.url), path.join(upstream, file));
    git(upstream, 'add', '--', file);
  }
  const installed = commitFile(upstream, 'src/server.ts', 'export function startServer() { console.log("installed server"); }');
  git(local, 'pull', '-q', '--ff-only');
  const latest = commitFile(upstream, 'src/server.ts', 'export function startServer() { console.log("updated server"); }');

  const launch = (autoUpdate: string, ...args: string[]) => execFileSync(
    process.execPath, [path.join(local, 'src/main.ts'), ...args], {
      cwd: path.dirname(local), encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, RUBICON_AUTO_UPDATE: autoUpdate, RUBICON_SHUTDOWN_ON_STDIN_CLOSE: '0' },
    },
  );

  assert.match(launch('0'), /installed server/);
  assert.match(launch('1', '--no-update'), /installed server/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), installed);
  assert.match(launch('1'), /updated server/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), latest);
});

test('terminal launcher runs the updated entry point through a PATH symlink', { skip: process.platform === 'win32' }, (t) => {
  const { upstream, local } = checkout(t);
  fs.mkdirSync(path.join(upstream, 'src'));
  for (const file of ['package.json', 'start.sh', 'src/update.ts']) {
    fs.copyFileSync(new URL(`../${file}`, import.meta.url), path.join(upstream, file));
    git(upstream, 'add', '--', file);
  }
  fs.chmodSync(path.join(upstream, 'start.sh'), 0o755);
  git(upstream, 'add', '--', 'start.sh');
  const installed = commitFile(upstream, 'src/main.ts', 'console.log("installed main");');
  git(local, 'pull', '-q', '--ff-only');
  const latest = commitFile(upstream, 'src/main.ts', 'console.log("updated main");');

  const cwd = path.dirname(local);
  const launcher = path.join(cwd, 'rubicon');
  fs.symlinkSync(path.join(path.basename(local), 'start.sh'), launcher);
  const launch = (...args: string[]) => execFileSync('rubicon', args, {
    cwd, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, PATH: [cwd, path.dirname(process.execPath), process.env.PATH].join(path.delimiter), RUBICON_AUTO_UPDATE: '1' },
  });

  assert.match(launch('--no-update'), /installed main/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), installed);
  assert.match(launch(), /Rubicon updated[^\n]*\nupdated main/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), latest);
  assert.equal(launch().trim(), 'updated main');
});

test('updates a clean checkout to the latest official commit only once', async (t) => {
  const { local, latest } = checkout(t);
  assert.equal(await updateCheckout(local), 'updated');
  assert.equal(git(local, 'rev-parse', 'HEAD'), latest);
  assert.equal(fs.readFileSync(path.join(local, 'app.txt'), 'utf8'), 'latest');
  assert.equal(await updateCheckout(local), 'skipped');
});

test('preserves local edits', async (t) => {
  const { local, original } = checkout(t);
  const file = path.join(local, 'app.txt');
  fs.writeFileSync(file, 'unsaved');
  assert.equal(await updateCheckout(local), 'skipped');
  assert.equal(git(local, 'rev-parse', 'HEAD'), original);
  assert.equal(fs.readFileSync(file, 'utf8'), 'unsaved');
});

test('preserves commits on a diverged checkout', async (t) => {
  const { local } = checkout(t);
  const head = commitFile(local, 'app.txt', 'local commit');
  assert.equal(await updateCheckout(local), 'skipped');
  assert.equal(git(local, 'rev-parse', 'HEAD'), head);
});

test('preserves ignored local files that would be overwritten', async (t) => {
  const { upstream, local, original } = checkout(t);
  commitFile(upstream, 'local.txt', 'incoming file');
  const file = path.join(local, 'local.txt');
  fs.writeFileSync(file, 'local file');
  assert.equal(await updateCheckout(local), 'unavailable');
  assert.equal(git(local, 'rev-parse', 'HEAD'), original);
  assert.equal(fs.readFileSync(file, 'utf8'), 'local file');
});

test('skips other branches and remotes', async (t) => {
  const { upstream, local, original } = checkout(t);
  git(local, 'switch', '-qc', 'work');
  assert.equal(await updateCheckout(local), 'skipped');
  git(local, 'switch', '-q', 'master');
  git(local, 'remote', 'set-url', 'origin', upstream);
  assert.equal(await updateCheckout(local), 'skipped');
  assert.equal(git(local, 'rev-parse', 'HEAD'), original);
});

test('keeps the installed commit when the remote is unavailable', async (t) => {
  const { upstream, local, original } = checkout(t);
  fs.renameSync(upstream, upstream + '-offline');
  assert.equal(await updateCheckout(local), 'unavailable');
  assert.equal(git(local, 'rev-parse', 'HEAD'), original);
});
