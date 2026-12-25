import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bundlePipeFiles, namesPictures, restorePictureNames } from '../src/studio3d/pipe-files.ts';
import { cleanupStack } from './cleanup.ts';

function folders(t: Parameters<typeof cleanupStack>[0]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pipe-files-'));
  cleanupStack(t).defer(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'script');
  const stageDir = path.join(root, 'stage');
  fs.mkdirSync(path.join(cwd, 'maps two'), { recursive: true });
  fs.mkdirSync(stageDir);
  fs.writeFileSync(path.join(cwd, 'oak.hdr'), 'oak');
  fs.writeFileSync(path.join(cwd, 'maps two', 'oak.hdr'), 'other oak');
  fs.writeFileSync(path.join(cwd, 'sky.hdr'), 'sky');
  fs.writeFileSync(path.join(cwd, 'unused.hdr'), 'unused');
  return { cwd, stageDir };
}

test('a script\'s pictures are copied with it, and only those', (t) => {
  const { cwd, stageDir } = folders(t);
  const pipe = [
    '# texture="commented.hdr" is not a picture',
    'grain = "maps two/oak.hdr"',
    'a = box(1,1,1) | mat(texture="oak.hdr", rough_tex = grain)',
    "b = box(1,1,1) | mat(texture='./oak.hdr', bump_tex=\"\")",
    'world(hdri="sky.hdr")',
  ].join('\n');
  const got = bundlePipeFiles(pipe, { cwd, stageDir });
  assert.deepEqual(got.files.map((f) => fs.readFileSync(f, 'utf8')).sort(), ['oak', 'other oak', 'sky']);
  assert.deepEqual(fs.readdirSync(stageDir).sort(), got.files.map((f) => path.basename(f)).sort());
  // Two files called oak.hdr stay apart, and one file named in two ways is sent once.
  const names = [...got.pipe.matchAll(/"(pic[^"]+)"/g)].map((m) => m[1]);
  assert.equal(names.length, 4);
  assert.equal(new Set(names).size, 3);
  assert.match(got.pipe, /# texture="commented\.hdr"/);
  assert.match(got.pipe, /bump_tex=""/);
  assert.equal(got.pipe.split('\n').length, pipe.split('\n').length);
  assert.equal(restorePictureNames(`${names[0]}: bad header`, got.names), 'maps two/oak.hdr: bad header');
});

test('a missing picture is named, with its line and where it was looked for', (t) => {
  const { cwd, stageDir } = folders(t);
  assert.throws(
    () => bundlePipeFiles('a = box(1,1,1)\na = a | mat(texture="gone.hdr", bump_tex="oak.hdr")', { cwd, stageDir }),
    (err: Error) => /Picture file not found: "gone\.hdr" \(line 2\)/.test(err.message) && err.message.includes(cwd),
  );
  assert.deepEqual(fs.readdirSync(stageDir), []);
});

test('a picture name worked out by the script is refused instead of guessed', (t) => {
  const { cwd, stageDir } = folders(t);
  assert.throws(() => bundlePipeFiles('a = box(1,1,1)|mat(texture="oak" + ".hdr")', { cwd, stageDir }), /Line 1: .*in full/);
});

test('scripts without pictures pass through unchanged', (t) => {
  const { cwd, stageDir } = folders(t);
  const pipe = 'a = box(1,1,1) | mat("oak", color="#ff8800")\ntext("hdri")';
  assert.equal(namesPictures(pipe), false);
  assert.deepEqual(bundlePipeFiles(pipe, { cwd, stageDir }), { pipe, files: [], names: {} });
});
