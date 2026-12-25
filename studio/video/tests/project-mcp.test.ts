import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ProjectLibrary } from '../server/projects.js';

test('MCP targets separate registered projects and rejects conflicting edits without switching the visible editor', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-project-mcp-'));
  process.env.VIDEO_EDITOR_DATA_DIR = path.join(root, 'active');
  process.env.VIDEO_EDITOR_NO_DEMO = '1';
  const projectsFile = path.join(root, 'projects.json');
  const library = new ProjectLibrary(projectsFile);
  const first = await library.create(root, 'First video');
  const second = await library.create(root, 'Second video');
  const firstId = library.remember(first).id;
  const secondId = library.remember(second).id;
  const { startEditorServer } = await import('../server/app.js');
  const backend = await startEditorServer({ port: 0, projectsFile });
  const connection = await (await fetch(backend.url + '/api/connection')).json();
  const client = new Client({ name: 'project-isolation-test', version: '1' });
  const decode = (result: any) => JSON.parse(result.content[0].text);
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(backend.url + '/mcp'), {
        requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
      })
    );
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });
    const before = await (await fetch(backend.url + '/api/state')).json();
    const listing = decode(await call('list_projects', {}));
    assert.equal(listing.projects.length, 3);
    assert(listing.projects.some((p: any) => p.id === firstId));
    const firstContext = decode(await call('get_project_context', { projectId: firstId }));
    const secondContext = decode(await call('get_project_context', { projectId: secondId }));
    const edits = await Promise.all([
      call('edit_saved_project', {
        projectId: firstId,
        expectedRevision: firstContext.project.revision,
        operation: { type: 'addText', text: 'First video only', start: 0 },
      }),
      call('edit_saved_project', {
        projectId: secondId,
        expectedRevision: secondContext.project.revision,
        operation: { type: 'addText', text: 'Second video only', start: 2 },
      }),
    ]);
    assert(edits.every((r) => !r.isError));
    assert.equal(library.read(firstId).project.clips[0].text, 'First video only');
    assert.equal(library.read(secondId).project.clips[0].text, 'Second video only');
    const after = await (await fetch(backend.url + '/api/state')).json();
    assert.deepEqual(after.project, before.project);
    assert.equal(after.projectDirectory, before.projectDirectory);
    const stale = await call('edit_saved_project', {
      projectId: firstId,
      expectedRevision: firstContext.project.revision,
      operation: { type: 'rename', name: 'Wrong stale edit' },
    });
    assert.equal(stale.isError, true);
    assert.match(decode(stale).error, /project changed/);
    assert.equal(library.read(firstId).project.name, 'First video');
    const revision = library.read(firstId).project.revision;
    const competing = await Promise.all(
      ['One', 'Two'].map((name) =>
        call('edit_saved_project', {
          projectId: firstId,
          expectedRevision: revision,
          operation: { type: 'rename', name },
        })
      )
    );
    assert.equal(competing.filter((r) => r.isError).length, 1);
    const activeId = listing.projects.find((p: any) => p.directory === before.projectDirectory).id;
    const activeEdit = await call('edit_saved_project', {
      projectId: activeId,
      expectedRevision: before.project.revision,
      operation: { type: 'addText', text: 'Active video', start: 0 },
    });
    assert(!activeEdit.isError);
    assert.equal(decode(activeEdit).canUndo, true);
    assert.equal(library.read(firstId).project.clips.length, 1);
    const unknown = await call('edit_saved_project', {
      projectId: 'unregistered',
      expectedRevision: 0,
      operation: { type: 'rename', name: 'No' },
    });
    assert.equal(unknown.isError, true);
    const saved = library.read(secondId);
    assert.equal(saved.undo.length, 1);
    assert.equal(saved.undo[0].clips.length, 0);
    assert.equal(library.list().find((p) => p.id === secondId)?.clipCount, 1);
  } finally {
    await client.close();
    await backend.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
