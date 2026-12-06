import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { detachedServerAddress, listenForRestart, stopDetachedServer } from '../src/restart.ts';

const exec = promisify(execFile);
const answers = (url: string) => fetch(new URL('/api/me', url)).then(({ status }) => status === 200, () => false);
const startedAt = (stdout: string) => /Open (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)?.[1];

async function desktopInstall(t: TestContext) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'rubicon-launch-test-'));
  const data = path.join(scratch, 'data');
  t.after(async () => {
    try {
      await stopDetachedServer(data);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
  const desktop = path.join(scratch, 'desktop');
  const dist = path.join(desktop, 'node_modules', 'electron', 'dist');
  const browser = path.join(scratch, 'xdg-open');
  const startScript = path.join(scratch, 'start.sh');
  await mkdir(dist, { recursive: true });
  await cp(new URL('../src', import.meta.url), path.join(scratch, 'src'), { recursive: true });
  await cp(new URL('../web', import.meta.url), path.join(scratch, 'web'), { recursive: true });
  await cp(new URL('../start.sh', import.meta.url), startScript);
  const launcher = path.join(scratch, 'rubicon');
  await symlink('start.sh', launcher);
  await writeFile(browser, '#!/bin/sh\ntouch "$RUBICON_LAUNCH_TEST_DIR/browser-opened"\n', { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: [scratch, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    BROWSER: browser,
    RUBICON_LAUNCH_TEST_DIR: scratch,
    RUBICON_AUTO_UPDATE: '0',
    RUBICON_DATA_DIR: path.basename(data),
    RUBICON_HOST: '127.0.0.1',
    RUBICON_PORT: '0',
    RUBICON_FFMPEG: path.join(scratch, 'missing-ffmpeg'),
    RUBICON_FFPROBE: path.join(scratch, 'missing-ffprobe'),
  };
  return {
    scratch,
    data,
    env,
    desktop,
    serverConfig: path.join(data, 'config.json'),
    browserOpened: path.join(scratch, 'browser-opened'),
    electronArgs: path.join(scratch, 'electron-args.json'),
    profile: path.join(data, 'desktop-profile-created'),
    setElectron: (source: string) => writeFile(path.join(dist, 'electron'), `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 }),
    launch: () => exec(launcher, ['--no-update'], { env, timeout: 10_000 }),
    open: (url: string) => exec(startScript, ['open', url], { env, timeout: 10_000 }),
  };
}

test('rubicon opens Electron at its running server address without opening a browser', { skip: process.platform !== 'linux' }, async (t) => {
  const app = await desktopInstall(t);
  await app.setElectron(`
    const fs = require('node:fs');
    const path = require('node:path');
    fs.writeFileSync(path.join(process.env.RUBICON_LAUNCH_TEST_DIR, 'electron-args.json'), JSON.stringify(process.argv.slice(2)));
    fs.writeFileSync(path.join(process.env.RUBICON_DATA_DIR, 'desktop-profile-created'), 'profile');
    console.log('Rubicon desktop ready');
  `);

  await app.launch();

  const args: string[] = JSON.parse(await readFile(app.electronArgs, 'utf8'));
  assert.ok(args.includes(app.desktop));
  const url = args.find((arg) => arg.startsWith('http://127.0.0.1:'));
  assert.ok(url);
  assert.notEqual(new URL(url).port, '8420');
  assert.equal((await fetch(new URL('/api/me', url))).status, 200);
  assert.equal(await readFile(app.profile, 'utf8'), 'profile');
  await assert.rejects(readFile(app.browserOpened), { code: 'ENOENT' });

  await rm(app.electronArgs);
  await app.launch();
  const secondLaunch: string[] = JSON.parse(await readFile(app.electronArgs, 'utf8'));
  const replacement = secondLaunch.find((arg) => arg.startsWith('http://127.0.0.1:'));
  assert.ok(replacement);
  assert.notEqual(replacement, url, 'reopening Rubicon starts a new server');
  assert.equal(await answers(url), false, 'the old server is stopped');
  assert.equal(await answers(replacement), true);
});

test('start.sh open launches Electron at the given address without starting a second server', { skip: process.platform !== 'linux' }, async (t) => {
  const app = await desktopInstall(t);
  await app.setElectron(`
    const fs = require('node:fs');
    const path = require('node:path');
    fs.writeFileSync(path.join(process.env.RUBICON_LAUNCH_TEST_DIR, 'electron-args.json'), JSON.stringify(process.argv.slice(2)));
    console.log('Rubicon desktop ready');
  `);
  const url = 'http://127.0.0.1:19421/';

  await app.open(url);

  const args: string[] = JSON.parse(await readFile(app.electronArgs, 'utf8'));
  assert.ok(args.includes(url));
  await assert.rejects(readFile(app.serverConfig), { code: 'ENOENT' });
  await assert.rejects(readFile(app.browserOpened), { code: 'ENOENT' });
});

test('rubicon reports a missing Electron installation without opening a browser', { skip: process.platform !== 'linux' }, async (t) => {
  const app = await desktopInstall(t);
  await assert.rejects(app.launch(), { code: 1, stderr: /could not open Electron.*install-runtime/i });
  await assert.rejects(readFile(app.browserOpened), { code: 'ENOENT' });
});

test('simultaneous desktop launches leave one background server running', { skip: process.platform !== 'linux' }, async (t) => {
  const app = await desktopInstall(t);
  await app.setElectron("console.log('Rubicon desktop ready');");

  const results = await Promise.all([app.launch(), app.launch()]);
  const urls = results.map(({ stdout }) => startedAt(stdout));
  assert.ok(urls.every(Boolean), 'each launch replaces the server before it');
  const running = await Promise.all(urls.map((url) => answers(url!)));
  assert.equal(running.filter(Boolean).length, 1);
});

test('rubicon reports an Electron startup failure without opening a browser', { skip: process.platform !== 'linux' }, async (t) => {
  const app = await desktopInstall(t);
  await app.setElectron('process.exit(42);');
  await assert.rejects(app.launch(), { code: 1, stderr: /Electron exited before opening a window \(42\)/ });
  await assert.rejects(readFile(app.browserOpened), { code: 'ENOENT' });
});

test('rubicon replaces a running headless server with a new one', { skip: process.platform !== 'linux' }, async (t) => {
  const app = await desktopInstall(t);
  await app.setElectron(`
    const fs = require('node:fs');
    const path = require('node:path');
    fs.writeFileSync(path.join(process.env.RUBICON_LAUNCH_TEST_DIR, 'electron-args.json'), JSON.stringify(process.argv.slice(2)));
    console.log('Rubicon desktop ready');
  `);
  // The sign-in server, started outside a service manager.
  const { INVOCATION_ID: _inherited, ...env }: NodeJS.ProcessEnv = app.env;
  const headless = spawn(process.execPath, ['src/main.ts', '--headless', '--no-update'], { cwd: app.scratch, env, stdio: 'ignore' });
  t.after(() => { headless.kill(); });
  let url: string | undefined;
  for (const deadline = Date.now() + 10_000; !url && Date.now() < deadline;) {
    url = await detachedServerAddress(app.data).catch(() => undefined) || undefined;
    if (!url) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(url);
  const exited = new Promise((resolve) => headless.once('exit', resolve));

  const { stdout } = await app.launch();

  await exited;
  assert.match(stdout, /running in the background/);
  const args: string[] = JSON.parse(await readFile(app.electronArgs, 'utf8'));
  const replacement = args.find((arg) => arg.startsWith('http://127.0.0.1:'));
  assert.ok(replacement && !replacement.startsWith(url));
  assert.equal(await answers(replacement), true);
});

test('rubicon opens a server run by a service manager instead of starting another', { skip: process.platform !== 'linux' }, async (t) => {
  const app = await desktopInstall(t);
  await app.setElectron(`
    const fs = require('node:fs');
    const path = require('node:path');
    fs.writeFileSync(path.join(process.env.RUBICON_LAUNCH_TEST_DIR, 'electron-args.json'), JSON.stringify(process.argv.slice(2)));
    console.log('Rubicon desktop ready');
  `);
  await mkdir(app.data, { recursive: true });
  let stopped = false;
  const close = await listenForRestart(app.data, async () => { stopped = true; }, 'http://127.0.0.1:19422', { managed: true });
  const { stdout } = await app.launch().finally(close);

  assert.doesNotMatch(stdout, /running in the background/, 'no second server starts');
  const args: string[] = JSON.parse(await readFile(app.electronArgs, 'utf8'));
  assert.ok(args.includes('http://127.0.0.1:19422'));
  assert.equal(stopped, false);
});
