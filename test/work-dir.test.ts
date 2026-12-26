// Working files stay out of a /tmp that is held in memory, and what a killed process leaves behind is removed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chooseWorkRoot, makeWorkDir, sweepWorkRoot } from '../src/work-dir.ts';

function scratch(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-work-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const temp = path.join(dir, 'tmp');
  const disk = path.join(dir, 'disk');
  fs.mkdirSync(temp);
  fs.mkdirSync(disk);
  return { dir, temp, disk };
}

test('files go on the disk only when the temporary folder is held in memory', (t) => {
  const { temp, disk } = scratch(t);
  assert.equal(path.dirname(chooseWorkRoot(temp, disk, (d) => d === temp)), disk);
  assert.equal(path.dirname(chooseWorkRoot(temp, disk, () => false)), temp);
  assert.equal(path.dirname(chooseWorkRoot(temp, disk, () => true)), temp, 'both in memory: nothing is gained');
  assert.equal(path.dirname(chooseWorkRoot(temp, path.join(disk, 'missing', '\0'), (d) => d === temp)), temp);
});

test('a folder open to other users is not used', { skip: process.platform === 'win32' && 'no Unix permissions' }, (t) => {
  const { temp, disk } = scratch(t);
  const root = chooseWorkRoot(temp, disk, (d) => d === temp);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  fs.chmodSync(root, 0o777);
  assert.equal(path.dirname(chooseWorkRoot(temp, disk, (d) => d === temp)), temp);
  fs.rmdirSync(root);
  fs.symlinkSync(temp, root);
  assert.equal(path.dirname(chooseWorkRoot(temp, disk, (d) => d === temp)), temp, 'nor a link');
});

test('only finished work and old results are removed', async (t) => {
  const { temp } = scratch(t);
  const now = Date.now();
  const put = (name: string, hoursOld: number) => {
    const dir = path.join(temp, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'f'), 'x');
    fs.utimesSync(dir, new Date(now - hoursOld * 3_600_000), new Date(now - hoursOld * 3_600_000));
  };
  put('work-11-chrome-aaaaaa', 5); // its process has ended
  put('work-22-chrome-bbbbbb', 5); // still running
  put('work-11-models-cccccc', 0.1); // only just made
  put('result-11-shots-dddddd', 24);
  put('result-11-shots-eeeeee', 100);
  put('somebody-elses-folder', 1000);
  assert.equal(await sweepWorkRoot(temp, now, (pid) => pid === 22), 2);
  assert.deepEqual(fs.readdirSync(temp).sort(), [
    'result-11-shots-dddddd', 'somebody-elses-folder', 'work-11-models-cccccc', 'work-22-chrome-bbbbbb',
  ]);
});

test('makeWorkDir makes a new folder each time', async (t) => {
  const a = await makeWorkDir('work', 'test');
  const b = await makeWorkDir('work', 'test');
  t.after(() => { for (const d of [a, b]) fs.rmSync(d, { recursive: true, force: true }); });
  assert.notEqual(a, b);
  assert.match(path.basename(a), new RegExp(`^work-${process.pid}-test-`));
  if (process.platform === 'linux' && spawnSync('stat', ['-f', '-c', '%T', os.tmpdir()], { encoding: 'utf8' }).stdout.trim() === 'tmpfs') {
    assert.notEqual(spawnSync('stat', ['-f', '-c', '%T', a], { encoding: 'utf8' }).stdout.trim(), 'tmpfs');
  }
});
