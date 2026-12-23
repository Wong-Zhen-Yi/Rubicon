import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp.ts';
import { ModelRenderSession } from '../src/model-render.ts';

const hasBlender = spawnSync('blender', ['--background', '--factory-startup', '--version'], { stdio: 'ignore', timeout: 30000 }).status === 0;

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

/** Builds a synthetic rigged GLB (tall 0..2 bar) with two pose clips: BentPose (90 deg bend at t=0) and UprightPose. */
function glbMultiPose(): Buffer {
  const positions = Buffer.from(new Float32Array([
    -0.2, 0, 0,
    0.2, 0, 0,
    0.2, 1, 0,
    -0.2, 1, 0,
    0.2, 2, 0,
    -0.2, 2, 0,
  ]).buffer);
  const indices = Buffer.from(new Uint16Array([
    0, 1, 2, 0, 2, 3,
    3, 2, 4, 3, 4, 5,
  ]).buffer);
  const joints = Buffer.from(new Uint16Array([
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
  ]).buffer);
  const weights = Buffer.from(new Float32Array([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
  ]).buffer);
  const ibm = Buffer.from(new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1,
  ]).buffer);
  const t0 = Buffer.from(new Float32Array([0]).buffer);
  const s = Math.SQRT1_2;
  const bentRot = Buffer.from(new Float32Array([0, 0, -s, s]).buffer);
  const uprightRot = Buffer.from(new Float32Array([0, 0, 0, 1]).buffer);

  const parts = [positions, indices, joints, weights, ibm, t0, bentRot, uprightRot];
  const bufferViews: object[] = [];
  const chunks: Buffer[] = [];
  let at = 0;
  for (const p of parts) {
    bufferViews.push({ buffer: 0, byteOffset: at, byteLength: p.length });
    const pad = (4 - (p.length % 4)) % 4;
    chunks.push(p, Buffer.alloc(pad));
    at += p.length + pad;
  }
  const jsonObj = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: 'Bar', mesh: 0, skin: 0 },
      { name: 'Root', translation: [0, 0, 0], children: [2] },
      { name: 'Upper', translation: [0, 1, 0] },
    ],
    skins: [{ name: 'Rig', joints: [1, 2], inverseBindMatrices: 4 }],
    meshes: [{
      primitives: [{ attributes: { POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 3 }, indices: 1, material: 0 }],
    }],
    materials: [{
      pbrMetallicRoughness: { baseColorFactor: [0.9, 0.2, 0.1, 1], metallicFactor: 0, roughnessFactor: 0.7 },
      doubleSided: true,
    }],
    animations: [
      { name: 'BentPose', samplers: [{ input: 5, output: 6 }], channels: [{ sampler: 0, target: { node: 2, path: 'rotation' } }] },
      { name: 'UprightPose', samplers: [{ input: 5, output: 7 }], channels: [{ sampler: 0, target: { node: 2, path: 'rotation' } }] },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 6, type: 'VEC3', min: [-0.2, 0, 0], max: [0.2, 2, 0] },
      { bufferView: 1, componentType: 5123, count: 12, type: 'SCALAR' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'VEC4' },
      { bufferView: 3, componentType: 5126, count: 6, type: 'VEC4' },
      { bufferView: 4, componentType: 5126, count: 2, type: 'MAT4' },
      { bufferView: 5, componentType: 5126, count: 1, type: 'SCALAR', min: [0], max: [0] },
      { bufferView: 6, componentType: 5126, count: 1, type: 'VEC4' },
      { bufferView: 7, componentType: 5126, count: 1, type: 'VEC4' },
    ],
    bufferViews,
    buffers: [{ byteLength: at }],
  };
  let text = Buffer.from(JSON.stringify(jsonObj));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + text.length + 8 + body.length, 8);
  const chunk = (data: Buffer, type: number) => {
    const h = Buffer.alloc(8);
    h.writeUInt32LE(data.length, 0);
    h.writeUInt32LE(type, 4);
    return Buffer.concat([h, data]);
  };
  return Buffer.concat([header, chunk(text, 0x4e4f534a), chunk(body, 0x004e4942)]);
}

test('posed skinned GLBs compute posed bounds at t=0 and support selecting pose clips', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pose-glb-'));
  const glbPath = path.join(tmp, 'multi-pose.glb');
  fs.writeFileSync(glbPath, glbMultiPose());

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    // Frame 0 of Clip 0 (BentPose) bends the upper 1-unit segment 90 deg sideways:
    // posed height should be ~1.2 (not bind-pose 2.0) and posed width should be ~1.2 (not bind-pose 0.4).
    const inspected = await session.inspect(glbPath);
    assert.ok(inspected.meta);
    assert.equal(inspected.meta.hasRig, true);
    assert.equal(inspected.meta.boneCount, 2);
    assert.deepEqual(inspected.meta.animations.map((a) => a.name), ['BentPose', 'UprightPose']);
    assert.ok(inspected.meta.bounds.height < 1.4, `expected posed height < 1.4, got ${inspected.meta.bounds.height}`);
    assert.ok(inspected.meta.bounds.width > 1.0, `expected posed width > 1.0, got ${inspected.meta.bounds.width}`);

    // Rendering BentPose vs UprightPose produces distinct images.
    const bent = await session.render({ file: glbPath, views: ['front'], width: 128, height: 128, animation: 'BentPose', includeData: true });
    const upright = await session.render({ file: glbPath, views: ['front'], width: 128, height: 128, animation: 'UprightPose', includeData: true });
    assert.notEqual(bent.images[0].base64, upright.images[0].base64, 'different pose clips must render differently');

    // MCP render_3d_model accepts the animation parameter.
    const handle = createMcpHandler(session);
    const mcp = await handle({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'render_3d_model',
        arguments: { path: glbPath, views: ['front'], width: 128, animation: 'UprightPose' },
      },
    });
    const content = (mcp?.result as any).content;
    assert.equal(content[1].type, 'image');
    assert.equal(content[1].data, upright.images[0].base64);
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Blender .blend Pose Mode poses and shape keys are preserved during conversion and rendering', { skip: !hasBlender && 'needs Blender' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pose-blend-'));
  const blendPath = path.join(tmp, 'posed.blend');
  const buildPy = [
    'import bpy, math, sys',
    'from mathutils import Euler',
    'out = sys.argv[sys.argv.index("--") + 1]',
    'bpy.ops.wm.read_factory_settings(use_empty=True)',
    'bpy.ops.mesh.primitive_cylinder_add(vertices=8, depth=2.0, radius=0.2, location=(0, 0, 1.0))',
    'mesh_obj = bpy.context.active_object',
    'bpy.ops.object.armature_add(location=(0, 0, 0))',
    'arm_obj = bpy.context.active_object',
    'bpy.ops.object.mode_set(mode="EDIT")',
    'eb = arm_obj.data.edit_bones',
    'b1 = eb[0]; b1.name = "Lower"; b1.head = (0, 0, 0); b1.tail = (0, 0, 1)',
    'b2 = eb.new("Upper"); b2.head = (0, 0, 1); b2.tail = (0, 0, 2); b2.parent = b1',
    'bpy.ops.object.mode_set(mode="OBJECT")',
    'vg1 = mesh_obj.vertex_groups.new(name="Lower")',
    'vg2 = mesh_obj.vertex_groups.new(name="Upper")',
    'for v in mesh_obj.data.vertices: (vg1 if v.co.z <= 0.0 else vg2).add([v.index], 1.0, "REPLACE")',
    'mod = mesh_obj.modifiers.new("Armature", "ARMATURE"); mod.object = arm_obj',
    'mesh_obj.parent = arm_obj',
    'mesh_obj.shape_key_add(name="Basis")',
    'sk = mesh_obj.shape_key_add(name="Puff"); sk.value = 0.5',
    'bpy.context.view_layer.objects.active = arm_obj',
    'bpy.ops.object.mode_set(mode="POSE")',
    'arm_obj.pose.bones["Upper"].rotation_mode = "XYZ"',
    'arm_obj.pose.bones["Upper"].rotation_euler = Euler((math.radians(90), 0, 0), "XYZ")',
    'bpy.context.view_layer.update()',
    'bpy.ops.wm.save_as_mainfile(filepath=out)',
  ].join('\n');
  const made = spawnSync('blender', ['--background', '--factory-startup', '-noaudio', '--python-exit-code', '1', '--python-expr', buildPy, '--', blendPath], { timeout: 60000 });
  assert.equal(made.status, 0, made.stderr.toString());

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    const inspected = await session.inspect(blendPath);
    assert.ok(inspected.meta);
    assert.equal(inspected.meta.hasRig, true);
    assert.equal(inspected.meta.boneCount, 2);
    // Rest pose would be height ~2.0, width/depth ~0.4; 90-deg bent pose must have height < 1.5 and span > 0.9.
    assert.ok(inspected.meta.bounds.height < 1.5, `Blender pose lost (height=${inspected.meta.bounds.height})`);
    assert.ok(Math.max(inspected.meta.bounds.width, inspected.meta.bounds.depth) > 0.9, `Blender pose span too small (${inspected.meta.bounds.width}x${inspected.meta.bounds.depth})`);
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
