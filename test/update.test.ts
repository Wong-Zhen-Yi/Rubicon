import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Catalog } from '../src/catalog.ts';
import { openDb } from '../src/db.ts';
import type { ProbeResult } from '../src/ffmpeg.ts';
import { Scanner } from '../src/scanner.ts';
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
  git(upstream, 'init', '-q', '--initial-branch=Main');
  fs.writeFileSync(path.join(upstream, '.gitignore'), 'local.txt\n');
  git(upstream, 'add', '-f', '.gitignore');
  const original = commitFile(upstream, 'app.txt', 'original');
  git(tmp, 'clone', '-q', upstream, local);
  git(local, 'remote', 'set-url', 'origin', origin);
  git(local, 'config', `url.${pathToFileURL(upstream).href}.insteadOf`, origin);
  const latest = commitFile(upstream, 'app.txt', 'latest');
  return { upstream, local, original, latest };
}

test('a running server fetches a published commit and waits for playback before restarting', async (t) => {
  let stopServer: (() => Promise<void>) | undefined;
  t.after(() => stopServer?.());
  const { upstream, local } = checkout(t);
  for (const directory of ['src', 'web']) {
    fs.cpSync(new URL(`../${directory}`, import.meta.url), path.join(upstream, directory), { recursive: true });
  }
  fs.copyFileSync(new URL('../package.json', import.meta.url), path.join(upstream, 'package.json'));
  git(upstream, 'add', 'src', 'web', 'package.json');
  const installed = commitFile(upstream, 'web/update-test.txt', 'installed');
  git(local, 'pull', '-q', '--ff-only');
  const data = path.join(path.dirname(local), 'data');
  const media = path.join(path.dirname(local), 'media');
  fs.mkdirSync(data);
  fs.mkdirSync(media);
  fs.writeFileSync(path.join(media, 'Test Movie (2001).mp4'), 'synthetic media');
  const db = openDb(path.join(data, 'library.db'));
  const catalog = new Catalog(db);
  const library = catalog.createLibrary('Test Movies', 'movies', [media]);
  const probe: ProbeResult = {
    format: { duration: '100', format_name: 'mp4' },
    streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 320, height: 240 }],
  };
  const scanner = new Scanner(catalog, { probe: async () => probe });
  scanner.enqueue([library.id]);
  await scanner.idle();
  const item = [...catalog.listLibraryFiles(library.id).values()][0];
  db.close();

  const server = spawn(process.execPath, [path.join(local, 'src/main.ts')], {
    env: {
      ...process.env,
      RUBICON_AUTO_UPDATE: '1',
      RUBICON_UPDATE_INTERVAL_SECONDS: '1',
      RUBICON_DATA_DIR: data,
      RUBICON_HOST: '127.0.0.1',
      RUBICON_PORT: '0',
      RUBICON_FFMPEG: path.join(data, 'missing-ffmpeg'),
      RUBICON_FFPROBE: path.join(data, 'missing-ffprobe'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(server, 'exit');
  stopServer = async () => {
    server.kill('SIGTERM');
    await exited;
  };
  let output = '';
  server.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  server.stderr.resume();

  let address: string | undefined;
  for (let attempt = 0; attempt < 100 && !address; attempt++) {
    address = /Open (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
    if (!address) await delay(50);
  }
  assert.ok(address, 'the server did not report its address');
  const staticUrl = `${address}/update-test.txt`;
  const updatesUrl = `${address}/api/updates`;
  assert.equal(await (await fetch(staticUrl)).text(), 'installed');
  const headers = { 'X-Requested-With': 'test', 'Content-Type': 'application/json' };
  const status = () => fetch(updatesUrl).then((res) => res.json());
  // A manual update includes a fetch, the idle window, a fast-forward and a worker restart.
  // During the restart the port briefly refuses connections. Keep the last observed phase for diagnostics.
  async function waitForCommit(expected: string) {
    const deadline = Date.now() + 30_000;
    let phase = 'starting';
    while (Date.now() < deadline) {
      assert.equal(server.exitCode, null, `Server exited during ${phase}`);
      const current = await status().catch((err) => {
        if (err instanceof TypeError) return null;
        throw err;
      });
      if (current?.commit === expected) return current;
      if (current) phase = current.phase;
      await delay(100);
    }
    assert.fail(`Server did not switch to ${expected} (last phase: ${phase})`);
  }
  for (let attempt = 0; attempt < 100 && (await status()).phase !== 'current'; attempt++) await delay(50);
  assert.equal((await status()).commit, installed);
  assert.equal((await status()).phase, 'current');
  const play = await fetch(`${address}/api/items/${item.id}/play`, {
    method: 'POST', headers, body: JSON.stringify({ containers: ['mp4'] }),
  });
  assert.equal(play.status, 200);
  const session = await play.json();
  assert.equal(session.mode, 'direct');
  const latest = commitFile(upstream, 'web/update-test.txt', 'updated');

  let fetched = false;
  for (let attempt = 0; attempt < 150 && !fetched; attempt++) {
    fetched = git(local, 'rev-parse', 'origin/Main') === latest;
    if (!fetched) await delay(100);
  }
  assert.ok(fetched, 'the running server did not check for a published commit');
  for (let attempt = 0; attempt < 100 && (await status()).phase !== 'waiting'; attempt++) await delay(50);
  assert.equal((await status()).target, latest);
  await delay(3_250); // Give the updater time to restart if it misses the open playback session.
  assert.equal(git(local, 'rev-parse', 'HEAD'), installed);
  assert.equal(await (await fetch(`${address}${session.url}`)).text(), 'synthetic media');
  const stopped = await fetch(`${address}${session.stopUrl}`, { method: 'DELETE', headers });
  assert.equal(stopped.status, 200);
  await stopped.arrayBuffer();

  let updated = false;
  for (let attempt = 0; attempt < 150 && !updated; attempt++) {
    // Check the checkout without keeping the HTTP server busy during its idle window.
    updated = git(local, 'rev-parse', 'HEAD') === latest;
    if (!updated) await delay(100);
  }
  assert.ok(updated, 'the running server did not fast-forward');
  // HEAD can change before the final idle check. Static requests would reset the idle timer.
  await waitForCommit(latest);
  assert.equal(await (await fetch(staticUrl)).text(), 'updated');
  assert.equal(server.exitCode, null);

  const changed = await fetch(updatesUrl, { method: 'PUT', headers, body: JSON.stringify({ automatic: false }) });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).automatic, false);
  // Disabling future checks doesn't cancel a fetch already started by the new worker.
  for (let attempt = 0; attempt < 100 && (await status()).phase === 'checking'; attempt++) await delay(50);
  assert.notEqual((await status()).phase, 'checking');
  const manual = commitFile(upstream, 'web/update-test.txt', 'manual update');
  await delay(2_250); // More than two background check intervals.
  assert.equal(git(local, 'rev-parse', 'origin/Main'), latest);
  const requested = await fetch(`${updatesUrl}/check`, { method: 'POST', headers });
  assert.equal(requested.status, 200);
  assert.equal((await requested.json()).phase, 'checking');
  const afterManual = await waitForCommit(manual);
  assert.equal(afterManual.automatic, false);
  assert.equal(await (await fetch(staticUrl)).text(), 'manual update');
});

test('a running server checks for updates every 10 minutes unless told otherwise', async (t) => {
  const { upstream, local, latest } = checkout(t);
  // The updater works on the checkout it is loaded from, so load a copy from the synthetic one.
  fs.mkdirSync(path.join(local, 'src'));
  const copy = path.join(local, 'src/update.ts');
  fs.copyFileSync(new URL('../src/update.ts', import.meta.url), copy);
  git(local, 'pull', '-q', '--ff-only');
  const { watchForUpdates } = await import(pathToFileURL(copy).href) as typeof import('../src/update.ts');

  const previous = process.env.RUBICON_UPDATE_INTERVAL_SECONDS;
  delete process.env.RUBICON_UPDATE_INTERVAL_SECONDS;
  t.after(() => { if (previous !== undefined) process.env.RUBICON_UPDATE_INTERVAL_SECONDS = previous; });
  // Only the clock is fake. Git really runs, so wait for it with the real timer from `delay`.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const updater = watchForUpdates(latest, () => true, () => false, () => assert.fail('restarted while busy'));
  t.after(() => updater.stop());
  const phaseAfterCheck = async () => {
    for (let attempt = 0; attempt < 500 && updater.status().phase === 'checking'; attempt++) await delay(20);
    await delay(0); // Let the updater set its next timer.
    return updater.status().phase;
  };
  // The updater wakes every 5 seconds and fetches only when the interval has passed.
  const pass = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += 5_000) {
      t.mock.timers.tick(5_000);
      await phaseAfterCheck();
    }
  };

  t.mock.timers.tick(0);
  assert.equal(await phaseAfterCheck(), 'current', 'the first check runs at startup');
  const published = commitFile(upstream, 'app.txt', 'published');
  await pass(595_000);
  assert.deepEqual(updater.status(), { phase: 'current', checkedAt: 1_000_000, target: null });
  await pass(5_000);
  assert.deepEqual(updater.status(), { phase: 'waiting', checkedAt: 1_600_000, target: published });

  const next = commitFile(upstream, 'app.txt', 'next');
  updater.checkNow();
  t.mock.timers.tick(0);
  await phaseAfterCheck();
  assert.deepEqual(updater.status(), { phase: 'waiting', checkedAt: 1_600_000, target: next }, 'a manual check does not wait');
});

test('the server honors the update opt-outs', (t) => {
  const { upstream, local } = checkout(t);
  fs.mkdirSync(path.join(upstream, 'src'));
  for (const file of ['package.json', 'src/main.ts', 'src/update.ts']) {
    fs.copyFileSync(new URL(`../${file}`, import.meta.url), path.join(upstream, file));
    git(upstream, 'add', '--', file);
  }
  const installed = commitFile(upstream, 'src/server.ts', 'export function startServer() { console.log("installed server"); return { port: 0 }; }');
  git(local, 'pull', '-q', '--ff-only');
  commitFile(upstream, 'src/server.ts', 'export function startServer() { throw new Error("Unexpected update"); }');

  const launch = (autoUpdate: string, ...args: string[]) => execFileSync(
    process.execPath, [path.join(local, 'src/main.ts'), ...args], {
      cwd: path.dirname(local), encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, RUBICON_AUTO_UPDATE: autoUpdate, RUBICON_SHUTDOWN_ON_STDIN_CLOSE: '0' },
    },
  );

  assert.match(launch('0'), /installed server/);
  assert.match(launch('1', '--no-update'), /installed server/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), installed);
});

test('terminal launcher forwards the update opt-out through a PATH symlink', { skip: process.platform === 'win32' }, (t) => {
  const { upstream, local } = checkout(t);
  fs.mkdirSync(path.join(upstream, 'src'));
  for (const file of ['package.json', 'start.sh', 'src/update.ts', 'src/detach.ts']) {
    fs.copyFileSync(new URL(`../${file}`, import.meta.url), path.join(upstream, file));
    git(upstream, 'add', '--', file);
  }
  fs.chmodSync(path.join(upstream, 'start.sh'), 0o755);
  git(upstream, 'add', '--', 'start.sh');
  const installed = commitFile(upstream, 'src/main.ts', 'process.send?.({ logs: [process.argv.slice(2).join(" ")] }); process.disconnect?.();');
  git(local, 'pull', '-q', '--ff-only');

  const cwd = path.dirname(local);
  const launcher = path.join(cwd, 'rubicon');
  fs.symlinkSync(path.join(path.basename(local), 'start.sh'), launcher);
  const launch = (...args: string[]) => execFileSync('rubicon', ['serve', ...args], {
    cwd, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, PATH: [cwd, path.dirname(process.execPath), process.env.PATH].join(path.delimiter), RUBICON_AUTO_UPDATE: '1' },
  });

  assert.match(launch('--no-update'), /^--no-update\n/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), installed);
});

test('rubicon serve returns after startup and leaves the server running', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-detach-'));
  const install = path.join(cwd, 'install');
  fs.mkdirSync(install);
  for (const directory of ['src', 'web']) {
    fs.cpSync(new URL(`../${directory}`, import.meta.url), path.join(install, directory), { recursive: true });
  }
  fs.copyFileSync(new URL('../start.sh', import.meta.url), path.join(install, 'start.sh'));
  const launcher = path.join(cwd, 'rubicon');
  fs.symlinkSync(path.join(install, 'start.sh'), launcher);
  let pid: number | undefined;
  t.after(() => {
    if (pid) process.kill(pid, 'SIGTERM');
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const launch = (port: string) => execFileSync(launcher, ['serve'], {
    cwd, encoding: 'utf8', timeout: 5_000,
    env: {
      ...process.env,
      RUBICON_AUTO_UPDATE: '1',
      RUBICON_DATA_DIR: cwd,
      RUBICON_HOST: '127.0.0.1',
      RUBICON_PORT: port,
      RUBICON_FFMPEG: path.join(cwd, 'missing-ffmpeg'),
      RUBICON_FFPROBE: path.join(cwd, 'missing-ffprobe'),
    },
  });

  const output = launch('0');
  pid = Number(output.match(/PID (\d+)/)?.[1]);
  assert.ok(pid);
  assert.match(output, /Could not run ffmpeg, ffprobe/);
  const address = output.match(/Open (http:\/\/127\.0\.0\.1:(\d+))/);
  assert.ok(address);
  assert.notEqual(address[2], '8420');
  const response = await fetch(address[1]);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.throws(() => launch(address[2]), (err: Error & { status?: number; stderr?: string }) => {
    assert.equal(err.status, 1);
    assert.match(err.stderr ?? '', /already running for this data folder|Port is already in use/);
    return true;
  });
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
  git(local, 'switch', '-q', 'Main');
  git(local, 'remote', 'set-url', 'origin', upstream);
  assert.equal(await updateCheckout(local), 'skipped');
  assert.equal(git(local, 'rev-parse', 'HEAD'), original);
});

test('accepts common official origin URL forms', async (t) => {
  for (const url of [
    'https://github.com/Wong-Zhen-Yi/Rubicon.git/',
    'https://www.github.com/Wong-Zhen-Yi/Rubicon',
    'git@github.com:Wong-Zhen-Yi/Rubicon.git',
    'ssh://git@github.com/Wong-Zhen-Yi/Rubicon.git',
  ]) {
    const { upstream, local, latest } = checkout(t);
    git(local, 'remote', 'set-url', 'origin', url);
    git(local, 'config', `url.${pathToFileURL(upstream).href}.insteadOf`, url);
    assert.equal(await updateCheckout(local), 'updated', url);
    assert.equal(git(local, 'rev-parse', 'HEAD'), latest, url);
  }
});

test('fetches the official origin even when another URL comes first', async (t) => {
  const { local, latest, upstream } = checkout(t);
  git(local, 'remote', 'set-url', 'origin', path.join(upstream, 'missing-unofficial-remote'));
  git(local, 'remote', 'set-url', '--add', 'origin', origin);
  assert.equal(await updateCheckout(local), 'updated');
  assert.equal(git(local, 'rev-parse', 'HEAD'), latest);
});

test('does not switch an existing master checkout to Main', async (t) => {
  const { local, original } = checkout(t);
  git(local, 'switch', '-qc', 'master');
  assert.equal(await updateCheckout(local), 'skipped');
  assert.equal(git(local, 'branch', '--show-current'), 'master');
  assert.equal(git(local, 'rev-parse', 'HEAD'), original);
});

test('keeps the installed commit when the remote is unavailable', async (t) => {
  const { upstream, local, original } = checkout(t);
  fs.renameSync(upstream, upstream + '-offline');
  assert.equal(await updateCheckout(local), 'unavailable');
  assert.equal(git(local, 'rev-parse', 'HEAD'), original);
});
