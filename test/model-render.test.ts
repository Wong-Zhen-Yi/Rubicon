import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp.ts';
import { ModelRenderSession } from '../src/model-render.ts';

const CUBE_OBJ = [
  'o UnitCube',
  'v -1 -1 -1', 'v 1 -1 -1', 'v 1 1 -1', 'v -1 1 -1',
  'v -1 -1 1', 'v 1 -1 1', 'v 1 1 1', 'v -1 1 1',
  'f 1 2 3 4', 'f 5 8 7 6', 'f 1 5 6 2', 'f 2 6 7 3', 'f 3 7 8 4', 'f 5 1 4 8',
].join('\n') + '\n';

test('ModelRenderSession renders single/multi-angle PNGs, contact sheet, metadata, and MCP tools', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-model-render-test-'));
  const objPath = path.join(tmp, 'cube.obj');
  fs.writeFileSync(objPath, CUBE_OBJ);

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    // 1. Geometry inspection
    const inspected = await session.inspect(objPath);
    assert.equal(inspected.format, 'obj');
    assert.ok(inspected.meta);
    assert.equal(inspected.meta.meshes, 1);
    assert.equal(inspected.meta.triangles, 12);
    assert.equal(inspected.meta.bounds.width, 2);
    assert.equal(inspected.meta.bounds.height, 2);
    assert.equal(inspected.meta.bounds.depth, 2);

    // 2. Multi-angle + labeled contact sheet render
    const sheetOut = path.join(tmp, 'cube-sheet.png');
    const rendered = await session.render({
      file: objPath,
      views: ['iso', 'front', 'right', 'top'],
      contactSheet: true,
      width: 256,
      height: 256,
      outputPath: sheetOut,
      wireframe: true,
      grid: true,
    });
    assert.equal(rendered.images.length, 4);
    for (const img of rendered.images) {
      assert.equal(img.width, 256);
      assert.equal(img.height, 256);
      assert.equal(img.mimeType, 'image/png');
      const buf = fs.readFileSync(img.path);
      assert.deepEqual(buf.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    assert.ok(rendered.sheet);
    assert.equal(rendered.sheet.path, sheetOut);
    assert.ok(fs.existsSync(sheetOut));
    assert.ok(rendered.sheet.width > 512);
    assert.ok(rendered.sheet.height > 512);

    // 3. MCP JSON-RPC handler (initialize, tools/list, inspect_3d_model, render_3d_model)
    const handle = createMcpHandler(session);
    const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    assert.equal((init?.result as any)?.serverInfo?.name, 'rubicon');

    const listed = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal((listed?.result as any)?.tools?.length, MCP_TOOLS.length);

    const mcpInspect = await handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'inspect_3d_model', arguments: { path: objPath } },
    });
    const inspectPayload = JSON.parse((mcpInspect?.result as any).content[0].text);
    assert.equal(inspectPayload.meta.triangles, 12);

    const mcpRender = await handle({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'render_3d_model',
        arguments: {
          path: objPath,
          views: ['iso', 'front'],
          contact_sheet: true,
          width: 256,
          output_path: path.join(tmp, 'mcp-sheet.png'),
        },
      },
    });
    const content = (mcpRender?.result as any).content;
    assert.equal(content.length, 2);
    assert.equal(content[0].type, 'text');
    assert.equal(content[1].type, 'image');
    assert.equal(content[1].mimeType, 'image/png');
    assert.ok(Buffer.from(content[1].data, 'base64').subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
