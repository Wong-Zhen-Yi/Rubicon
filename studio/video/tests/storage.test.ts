import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EditorState } from '../shared/model.js';

test('folder selection preserves media and history, redirects writes, and rejects occupied folders', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-storage-'));
  process.env.VIDEO_EDITOR_DATA_DIR = path.join(root, 'original');
  process.env.VIDEO_EDITOR_NO_DEMO = '1';
  const { startEditorServer } = await import('../server/app.js');
  const target = path.join(root, 'chosen');
  await fs.mkdir(target);
  let selection: string | undefined = target;
  let remembered = '';
  let rejectPreference = false;
  const backend = await startEditorServer({
    port: 0,
    chooseProjectDirectory: async () => selection,
    rememberProjectDirectory: async (directory) => {
      if (rejectPreference) throw Error('Preference failed');
      remembered = directory;
    },
  });
  const api = async (route: string, body?: unknown) => {
    const response = await fetch(
      backend.url + route,
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
    );
    const data = await response.json();
    if (!response.ok) throw Error(data.error);
    return data;
  };
  try {
    await fs.writeFile(path.join(root, 'original', 'media', 'sample.txt'), 'original media');
    await api('/api/operation', { type: 'rename', name: 'On another drive' });
    const before: EditorState = await api('/api/state');
    assert.equal((await api('/api/storage/choose', {})).directory, await fs.realpath(target));
    assert.equal(remembered, await fs.realpath(target));
    assert.deepEqual((await api('/api/state')).project, before.project);
    assert.equal(await (await fetch(backend.url + '/media/sample.txt')).text(), 'original media');
    assert.equal(
      await fs.readFile(path.join(root, 'original', 'media', 'sample.txt'), 'utf8'),
      'original media'
    );
    await fs.writeFile(path.join(target, 'media', 'sample.txt'), 'new location');
    assert.equal(await (await fetch(backend.url + '/media/sample.txt')).text(), 'new location');
    await api('/api/operation', { type: 'rename', name: 'New autosave' });
    assert.equal(
      JSON.parse(await fs.readFile(path.join(target, 'autosave.json'), 'utf8')).project.name,
      'New autosave'
    );
    assert.equal(
      JSON.parse(await fs.readFile(path.join(root, 'original', 'autosave.json'), 'utf8')).project
        .name,
      'On another drive'
    );
    await api('/api/undo', {});
    assert.equal((await api('/api/state')).project.name, 'On another drive');
    selection = path.join(root, 'original');
    await assert.rejects(api('/api/storage/choose', {}), /empty folder/);
    selection = path.join(target, 'nested');
    await fs.mkdir(selection);
    await assert.rejects(api('/api/storage/choose', {}), /outside/);
    selection = undefined;
    assert.equal((await api('/api/storage/choose', {})).directory, await fs.realpath(target));
    selection = path.join(root, 'failed');
    await fs.mkdir(selection);
    rejectPreference = true;
    await assert.rejects(api('/api/storage/choose', {}), /Preference failed/);
    assert.equal((await api('/api/storage')).directory, await fs.realpath(target));
  } finally {
    await backend.close();
    assert.equal(
      JSON.parse(await fs.readFile(path.join(target, 'autosave.json'), 'utf8')).cleanExit,
      true
    );
    await fs.rm(root, { recursive: true, force: true });
  }
});
