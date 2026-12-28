import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkFolder, folderOpenError, listFolder, searchFolder } from '../src/storage.ts';

test('folder validation reports access denials without including the path', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-folder-validation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'Test Folder');
  await assert.rejects(checkFolder(folder), { status: 400, message: folderOpenError().message });
  fs.mkdirSync(folder);
  await checkFolder(folder);
  for (const code of ['EACCES', 'EPERM']) {
    const error = Object.assign(new Error(`Cannot open ${folder}`), { code });
    const result = folderOpenError(error);
    assert.match(result.message, /does not have permission to list that folder/);
    assert.ok(!result.message.includes(folder));
  }
  assert.match(folderOpenError({ code: 'ENOTDIR' }).message, /Choose a folder/);
});

test('validation and search can use the same directory listing as the scanner', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-folder-listing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'Test File.txt'), '');
  const open = fs.promises.opendir;
  const openCalls = t.mock.method(fs.promises, 'opendir', (folder: fs.PathLike) => {
    if (folder === root) return Promise.reject(Object.assign(new Error('Open failed'), { code: 'EPERM' }));
    return open(folder);
  });

  await checkFolder(root);
  const results = await searchFolder(root, 'Test', 'all', new AbortController().signal);
  assert.deepEqual(results.matches.map((entry) => entry.name), ['Test File.txt']);
  assert.equal(openCalls.mock.callCount(), 2);
});

test('browse can use the streaming directory API if the bulk listing fails', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-folder-streaming-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Test Folder'));
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', (folder: fs.PathLike, options?: { withFileTypes: true }) =>
    folder === root ? Promise.reject(Object.assign(new Error('List failed'), { code: 'EPERM', syscall: 'scandir' }))
      : options ? readdir(folder, options) : readdir(folder));

  assert.deepEqual((await listFolder(root, false)).dirs.map((entry) => entry.name), ['Test Folder']);
});

test('browse and search keep readable entries when one entry cannot be classified', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-folder-partial-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const blocked = path.join(root, 'Test Unavailable');
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(root, 'Test Available.txt'), '');
  const error = Object.assign(new Error('Entry metadata is unavailable'), { code: 'EACCES', syscall: 'lstat' });
  const { opendir, readdir, lstat } = fs.promises;
  t.mock.method(fs.promises, 'opendir', (folder: fs.PathLike) => folder === root ? Promise.reject(error) : opendir(folder));
  t.mock.method(fs.promises, 'readdir', (folder: fs.PathLike, options?: { withFileTypes: true }) =>
    folder === root && options?.withFileTypes ? Promise.reject(error) : options ? readdir(folder, options) : readdir(folder));
  t.mock.method(fs.promises, 'lstat', (entry: fs.PathLike) => entry === blocked ? Promise.reject(error) : lstat(entry));

  await checkFolder(root);
  const listing = await listFolder(root, true);
  assert.deepEqual(listing.files?.map((entry) => entry.name), ['Test Available.txt']);
  assert.equal(listing.skipped, true);
  const found = await searchFolder(root, 'Test', 'all', new AbortController().signal);
  assert.deepEqual(found.matches.map((entry) => entry.name), ['Test Available.txt']);
  assert.equal(found.skipped, true);
});

test('browse and search include ordinary names starting with a dollar sign', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-storage-names-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '$Test Folder'));
  fs.writeFileSync(path.join(root, '$Test Folder', '$Test Note.txt'), '');
  fs.writeFileSync(path.join(root, '$Test File.txt'), '');
  fs.mkdirSync(path.join(root, '$RECYCLE.BIN'));
  fs.writeFileSync(path.join(root, '$RECYCLE.BIN', 'Test Recycled.txt'), '');
  fs.writeFileSync(path.join(root, '.Test Hidden.txt'), '');

  const listing = await listFolder(root, true);
  assert.deepEqual(listing.dirs.map((entry) => entry.name), ['$Test Folder']);
  assert.deepEqual(listing.files?.map((entry) => entry.name), ['$Test File.txt']);
  const results = await searchFolder(root, 'test', 'all', new AbortController().signal);
  assert.deepEqual(results.matches.map((entry) => entry.name).sort(), ['$Test File.txt', '$Test Folder', '$Test Note.txt']);
});

test('browse and search distinguish linked files from linked folders', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-storage-links-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'Browse');
  const target = path.join(root, 'Target');
  fs.mkdirSync(folder);
  fs.mkdirSync(target);
  const file = path.join(target, 'Inside.txt');
  fs.writeFileSync(file, '');
  fs.symlinkSync(target, path.join(folder, 'Folder Link'), 'junction');
  let hasFileLink = true;
  try {
    fs.symlinkSync(file, path.join(folder, 'File Link.txt'), 'file');
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    hasFileLink = false;
  }

  const listing = await listFolder(folder, true);
  assert.deepEqual(listing.dirs.map((entry) => entry.name), ['Folder Link']);
  assert.deepEqual(listing.files?.map((entry) => entry.name), hasFileLink ? ['File Link.txt'] : []);
  assert.deepEqual((await listFolder(folder, false)).dirs, listing.dirs);

  const allow = (entry: string) => entry !== target && entry !== file;
  const excluded = await listFolder(folder, true, allow);
  assert.deepEqual([excluded.dirs, excluded.files], [[], []]);

  const search = (query: string, kind = 'all', enter?: (entry: string) => boolean) =>
    searchFolder(folder, query, kind, new AbortController().signal, enter);
  assert.deepEqual((await search('link', 'folder')).matches.map((entry) => entry.name), ['Folder Link']);
  assert.deepEqual((await search('link', 'file')).matches.map((entry) => entry.name), hasFileLink ? ['File Link.txt'] : []);
  assert.deepEqual((await search('Inside')).matches, [], 'search stays within the selected folder');
  assert.deepEqual((await search('link', 'all', allow)).matches, [], 'excluded targets stay out of results');
  const direct = await searchFolder(path.join(folder, 'Folder Link'), 'Inside', 'file', new AbortController().signal);
  assert.deepEqual(direct.matches.map((entry) => entry.name), ['Inside.txt']);
});
