import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const remote = 'https://github.com/Wong-Zhen-Yi/Rubicon.git';
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function commit(cwd: string, message: string) {
  git(cwd, 'add', '.');
  git(cwd, '-c', 'user.name=Rubicon Fixture', '-c', 'user.email=rubicon@example.test', 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

test('official release checkout installs an update and keeps its address', { timeout: 32_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-update-'));
  const upstream = path.join(root, 'upstream');
  const installed = path.join(root, 'installed');
  await mkdir(upstream);
  let child: ReturnType<typeof fork> | undefined;
  let exited: Promise<unknown> | undefined;
  try {
    await cp(new URL('../src/', import.meta.url), path.join(upstream, 'src'), { recursive: true });
    await cp(new URL('../web/', import.meta.url), path.join(upstream, 'web'), { recursive: true });
    await cp(new URL('../package.json', import.meta.url), path.join(upstream, 'package.json'));
    git(upstream, 'init', '-b', 'Main');
    commit(upstream, 'Install fixture release');
    git(root, 'clone', upstream, installed);
    git(installed, 'remote', 'set-url', 'origin', remote);
    git(installed, 'config', 'url.' + upstream.replaceAll('\\', '/') + '.insteadOf', remote);

    child = fork(path.join(installed, 'src', 'main.ts'), [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        ...process.env,
        RUBICON_AUTO_UPDATE: '1', RUBICON_UPDATE_INTERVAL_SECONDS: '1', RUBICON_VIDEO_PARENT: 'electron',
        RUBICON_VIDEO_DATA_DIR: path.join(root, 'fresh'), RUBICON_VIDEO_PORT: '0', RUBICON_VIDEO_HOST: '127.0.0.1',
      },
    });
    exited = once(child, 'exit');
    const [first] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    assert.ok(first.port && first.desktopUrl && first.port !== 8420);
    assert.doesNotMatch(await (await fetch(first.desktopUrl)).text(), /fixture release updated/);
    const restarted = once(child, 'message', { signal: AbortSignal.timeout(14_000) });
    await appendFile(path.join(upstream, 'web', 'index.html'), '\n<!-- fixture release updated -->\n');
    const updated = commit(upstream, 'Publish fixture update');
    const [second] = await restarted;
    assert.equal(second.desktopUrl, first.desktopUrl);
    assert.equal(git(installed, 'rev-parse', 'HEAD'), updated);
    assert.match(await (await fetch(second.desktopUrl)).text(), /fixture release updated/);
  } finally {
    if (child?.connected) child.disconnect();
    if (child && exited) {
      const kill = setTimeout(() => child?.kill(), 4000);
      await exited;
      clearTimeout(kill);
    }
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

test('legacy launch uses a fresh database and speaks the existing startup protocol', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-legacy-launch-'));
  const legacy = path.join(root, 'legacy');
  const fresh = path.join(root, 'fresh');
  await mkdir(legacy);
  await writeFile(path.join(legacy, 'library.db'), 'Synthetic legacy database. Never open or migrate it.');
  const child = fork(new URL('../src/main.ts', import.meta.url), ['--headless', '--no-update'], {
    execArgv: [], stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    env: {
      ...process.env,
      RUBICON_VIDEO_PARENT: '', RUBICON_SHUTDOWN_ON_STDIN_CLOSE: '1',
      RUBICON_DATA_DIR: legacy, RUBICON_VIDEO_DATA_DIR: fresh, RUBICON_VIDEO_PORT: '0', RUBICON_VIDEO_HOST: '127.0.0.1',
    },
  });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout?.on('data', (data: Buffer) => { output += data.toString(); });
  try {
    const [report] = await once(child, 'message', { signal: AbortSignal.timeout(8000) });
    assert.ok(report.port && report.port !== 8420);
    const response = await fetch(report.desktopUrl + '/api/browse');
    assert.deepEqual(await response.json(), { items: [], resume: [], more: false });
    assert.match(output, /Open http:\/\/127\.0\.0\.1:/);
  } finally {
    child.stdin?.end();
    const kill = setTimeout(() => child.kill(), 3000);
    await exited;
    clearTimeout(kill);
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});
