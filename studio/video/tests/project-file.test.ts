import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { emptyProject, applyOperation, type EditorState } from '../shared/model.js';

test('selected project file opens its exact cuts with sibling media, preserves autosave, and rejects missing media without changing work', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-project-file-'));
  process.env.VIDEO_EDITOR_DATA_DIR = path.join(root, 'active');
  process.env.VIDEO_EDITOR_NO_DEMO = '1';
  const workspace = path.join(root, 'Saved project');
  await fs.mkdir(path.join(workspace, 'media'), { recursive: true });
  let original = emptyProject();
  original.name = 'Original footage';
  original.media.push({
    id: 'recording',
    name: 'Recording.mp4',
    kind: 'video',
    file: 'recording.mp4',
    duration: 100,
    width: 1920,
    height: 1080,
    size: 5,
    hasAudio: true,
    waveformDetail: {
      file: 'recording-waveform.bin',
      version: 1,
      samples: 10000,
      samplesPerSecond: 100,
    },
  });
  original = applyOperation(original, {
    type: 'addClip',
    mediaId: 'recording',
    trackId: original.tracks.find((t) => t.kind === 'video')!.id,
    start: 0,
  });
  let edited = applyOperation(original, {
    type: 'splitClip',
    clipId: original.clips[0].id,
    time: 20,
  });
  edited = applyOperation(edited, {
    type: 'updateClip',
    clipId: edited.clips[0].id,
    patch: { in: 5, duration: 10, transition: 'fade' },
  });
  edited = applyOperation(edited, {
    type: 'updateClip',
    clipId: edited.clips[1].id,
    patch: { start: 10, in: 50, duration: 30 },
  });
  edited.name = 'Saved cuts';
  const autosave = JSON.stringify({ project: original, undo: [], redo: [], cleanExit: true });
  const file = path.join(workspace, 'Saved cuts.ocut');
  const fileContents = JSON.stringify(edited);
  await fs.writeFile(file, fileContents);
  await fs.writeFile(path.join(workspace, 'autosave.json'), autosave);
  await fs.writeFile(path.join(workspace, 'catalog.json'), JSON.stringify(original.media));
  await fs.writeFile(path.join(workspace, 'media', 'recording.mp4'), 'video');
  await fs.writeFile(path.join(workspace, 'media', 'recording-waveform.bin'), Buffer.alloc(10000));
  let selection: string | undefined = file;
  const { startEditorServer } = await import('../server/app.js');
  const backend = await startEditorServer({ port: 0, chooseProjectFile: async () => selection });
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
    const outgoing: EditorState = await api('/api/state');
    const opened = await api('/api/projects/open-file', {});
    assert.equal(opened.openedFile, 'Saved cuts.ocut');
    assert.equal(opened.cancelled, false);
    assert.equal(opened.projectDirectory, await fs.realpath(workspace));
    assert.deepEqual(opened.project.clips, edited.clips);
    assert.deepEqual(opened.project.settings, edited.settings);
    assert.equal(opened.project.name, edited.name);
    assert.equal(await fs.readFile(file, 'utf8'), fileContents);
    const backup = (await fs.readdir(workspace)).find((name) =>
      name.startsWith('recovery-before-open-')
    )!;
    assert.equal(await fs.readFile(path.join(workspace, backup), 'utf8'), autosave);
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(root, 'active', 'autosave.json'), 'utf8')).project,
      outgoing.project
    );
    assert.deepEqual((await api('/api/undo', {})).project.clips, original.clips);
    // The same-directory path must load the file, not return the active original timeline.
    assert.deepEqual((await api('/api/projects/open-file', {})).project.clips, edited.clips);
    const before = await api('/api/state');
    selection = undefined;
    assert.equal((await api('/api/projects/open-file', {})).cancelled, true);
    assert.deepEqual((await api('/api/state')).project, before.project);
    selection = path.join(root, 'Downloaded.ocut');
    await fs.writeFile(selection, fileContents);
    assert.deepEqual((await api('/api/projects/open-file', {})).project.clips, edited.clips);
    await fs.unlink(path.join(workspace, 'media', 'recording.mp4'));
    const beforeFailure = await api('/api/state');
    const savedBeforeFailure = await fs.readFile(path.join(workspace, 'autosave.json'), 'utf8');
    selection = file;
    await assert.rejects(api('/api/projects/open-file', {}), /Missing local media/);
    assert.deepEqual((await api('/api/state')).project, beforeFailure.project);
    assert.equal(
      await fs.readFile(path.join(workspace, 'autosave.json'), 'utf8'),
      savedBeforeFailure
    );
    assert.equal(await fs.readFile(file, 'utf8'), fileContents);
    await backend.close();
    const { EditorStore } = await import('../server/store.js');
    assert.deepEqual(new EditorStore().project.clips, edited.clips);
  } finally {
    await backend.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
