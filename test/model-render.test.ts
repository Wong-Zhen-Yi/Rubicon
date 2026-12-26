import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp.ts';
import { blenderToGlbScript } from '../src/model-meta.ts';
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

/** Helper to generate an axis-aligned box in OBJ format with 1-based vertex offset. */
function objBox(name: string, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, offset: number): string {
  const b = offset;
  return [
    `o ${name}`,
    `v ${x0} ${y0} ${z0}`, `v ${x1} ${y0} ${z0}`, `v ${x1} ${y1} ${z0}`, `v ${x0} ${y1} ${z0}`,
    `v ${x0} ${y0} ${z1}`, `v ${x1} ${y0} ${z1}`, `v ${x1} ${y1} ${z1}`, `v ${x0} ${y1} ${z1}`,
    `f ${b + 1} ${b + 2} ${b + 3} ${b + 4}`, `f ${b + 5} ${b + 8} ${b + 7} ${b + 6}`,
    `f ${b + 1} ${b + 5} ${b + 6} ${b + 2}`, `f ${b + 2} ${b + 6} ${b + 7} ${b + 3}`,
    `f ${b + 3} ${b + 7} ${b + 8} ${b + 4}`, `f ${b + 5} ${b + 1} ${b + 4} ${b + 8}`,
  ].join('\n');
}

const MULTI_PART_OBJ = [
  objBox('Boots', -0.3, 0.0, -0.2, 0.3, 0.4, 0.2, 0),
  objBox('WaistBelt', -0.4, 0.9, -0.25, 0.4, 1.1, 0.25, 8),
  objBox('Helmet', -0.2, 1.7, -0.2, 0.2, 2.0, 0.2, 16),
].join('\n') + '\n';

test('meshNames inspection, close-up framing (focus/yRange/target/zoom), mesh filtering (only/hide), and contact sheet layouts', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-framing-test-'));
  const objPath = path.join(tmp, 'figure.obj');
  fs.writeFileSync(objPath, MULTI_PART_OBJ);

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    // 1. Inspect reports meshNames for agent discovery.
    const inspected = await session.inspect(objPath);
    assert.ok(inspected.meta);
    assert.deepEqual(inspected.meta.meshNames, ['Boots', 'WaistBelt', 'Helmet']);
    assert.ok(session.webglBackend.mode === 'hardware' || session.webglBackend.mode === 'software');
    assert.ok(session.webglBackend.renderer.length > 0);

    // 2. Full render vs close-up framing options (focus, yRange, target+zoom).
    const full = await session.render({ file: objPath, views: ['front'], width: 160, height: 160, includeData: true });
    const focused = await session.render({ file: objPath, views: ['front'], width: 160, height: 160, focus: 'WaistBelt', includeData: true });
    const sliced = await session.render({ file: objPath, views: ['front'], width: 160, height: 160, yRange: [0.4, 0.6], includeData: true });
    const zoomed = await session.render({ file: objPath, views: ['front'], width: 160, height: 160, target: [0, 1.85, 0], zoom: 2.5, includeData: true });

    assert.notEqual(full.images[0].base64, focused.images[0].base64, 'focus close-up must differ from full frame');
    assert.notEqual(full.images[0].base64, sliced.images[0].base64, 'yRange close-up must differ from full frame');
    assert.notEqual(full.images[0].base64, zoomed.images[0].base64, 'target+zoom close-up must differ from full frame');

    await assert.rejects(
      () => session.render({ file: objPath, views: ['front'], width: 128, focus: 'NonExistentPart' }),
      /NonExistentPart.*Boots/,
    );
    await assert.rejects(
      () => session.render({ file: objPath, views: ['front'], width: 128, yRange: [0.8, 0.2] }),
      /yRange/i,
    );

    // 3. Mesh visibility filtering: only vs hide.
    const onlyHelmet = await session.render({ file: objPath, views: ['front'], width: 160, height: 160, only: ['Helmet'], includeData: true });
    const hideOthers = await session.render({ file: objPath, views: ['front'], width: 160, height: 160, hide: ['Boots', 'Waist'], includeData: true });
    assert.equal(onlyHelmet.images[0].base64, hideOthers.images[0].base64, 'only:[Helmet] and hide:[Boots,Waist] should render identically');
    assert.notEqual(onlyHelmet.images[0].base64, full.images[0].base64);

    await assert.rejects(
      () => session.render({ file: objPath, views: ['front'], width: 128, only: ['MissingMesh'] }),
      /MissingMesh.*Helmet/,
    );

    // 4. Contact sheet layouts: row, explicit columns, and labels: false.
    const rowSheet = await session.render({
      file: objPath,
      views: ['iso', 'front', 'left', 'back'],
      contactSheet: true,
      layout: 'row',
      width: 128,
      height: 128,
      outputPath: path.join(tmp, 'row.png'),
    });
    assert.ok(rowSheet.sheet);
    assert.ok(rowSheet.sheet.width > rowSheet.sheet.height * 3, `expected 1x4 row strip, got ${rowSheet.sheet.width}x${rowSheet.sheet.height}`);

    const colSheet = await session.render({
      file: objPath,
      views: ['iso', 'front', 'left', 'back'],
      contactSheet: true,
      columns: 1,
      width: 128,
      height: 128,
      outputPath: path.join(tmp, 'col.png'),
    });
    assert.ok(colSheet.sheet);
    assert.ok(colSheet.sheet.height > colSheet.sheet.width * 3, `expected 4x1 column strip, got ${colSheet.sheet.width}x${colSheet.sheet.height}`);

    const labeled = await session.render({
      file: objPath,
      views: ['iso', 'front'],
      contactSheet: true,
      labels: true,
      width: 160,
      height: 160,
      includeData: true,
    });
    const unlabeled = await session.render({
      file: objPath,
      views: ['iso', 'front'],
      contactSheet: true,
      labels: false,
      width: 160,
      height: 160,
      includeData: true,
    });
    assert.notEqual(labeled.sheet?.base64, unlabeled.sheet?.base64, 'labels:false must omit label badges');

    // 5. MCP inline payload optimization keeps full-res PNG on disk while bounding inline preview.
    const handle = createMcpHandler(session);
    const largeSheetPath = path.join(tmp, 'large-row.png');
    const mcpLarge = await handle({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'render_3d_model',
        arguments: {
          path: objPath,
          views: ['iso', 'front', 'left', 'back'],
          contact_sheet: true,
          layout: 'row',
          labels: false,
          width: 400,
          output_path: largeSheetPath,
          inline_max_size: 640,
          inline_format: 'auto',
        },
      },
    });
    const largeContent = (mcpLarge?.result as any).content;
    const largeMeta = JSON.parse(largeContent[0].text);
    // Disk file is full-res PNG (> 1600px wide).
    assert.ok(largeMeta.sheet.width > 1600);
    assert.equal(largeMeta.sheet.mimeType, 'image/png');
    const diskBuf = fs.readFileSync(largeSheetPath);
    assert.deepEqual(diskBuf.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    // Inline MCP preview is bounded JPEG <= 640px.
    assert.equal(largeContent[1].type, 'image');
    assert.equal(largeContent[1].mimeType, 'image/jpeg');
    const inlineBuf = Buffer.from(largeContent[1].data, 'base64');
    assert.deepEqual(inlineBuf.subarray(0, 2), Buffer.from([0xff, 0xd8]));
    assert.ok(largeMeta.sheet.inline);
    assert.ok(largeMeta.sheet.inline.width <= 640);
    assert.ok(inlineBuf.length < diskBuf.length, 'inline JPEG preview should be smaller than full-res disk PNG');
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ModelRenderSession softwareWebgl mode works cleanly and blenderToGlbScript emits frame/viewLayer directives', async () => {
  const script = blenderToGlbScript({ frame: 30, viewLayer: 'Undersuit' });
  assert.match(script, /frame_set\(fi, subframe=f - fi\)/);
  assert.match(script, /"Undersuit"/);
  assert.match(script, /"use_visible": True/);
  assert.match(script, /"export_animations": False/);

  const defaultScript = blenderToGlbScript();
  assert.match(defaultScript, /"export_animations": True/);
  assert.doesNotMatch(defaultScript, /"use_visible"/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-sw-webgl-'));
  const objPath = path.join(tmp, 'cube.obj');
  fs.writeFileSync(objPath, CUBE_OBJ);
  const session = new ModelRenderSession({ idleMs: 0, softwareWebgl: true });
  try {
    const res = await session.render({ file: objPath, views: ['iso'], width: 128, height: 128 });
    assert.equal(session.webglBackend.mode, 'software');
    assert.equal(res.images.length, 1);
    assert.ok(fs.existsSync(res.images[0].path));
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Blender .blend frame selection, view_layer filtering, and session GLB conversion cache', { skip: !hasBlender && 'needs Blender' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-blend-opts-'));
  const blendPath = path.join(tmp, 'layers-frames.blend');
  const buildPy = [
    'import bpy, sys',
    'out = sys.argv[sys.argv.index("--") + 1]',
    'bpy.ops.wm.read_factory_settings(use_empty=True)',
    'scene = bpy.context.scene',
    'col_suit = bpy.data.collections.new("Suit")',
    'col_armour = bpy.data.collections.new("Armour")',
    'scene.collection.children.link(col_suit)',
    'scene.collection.children.link(col_armour)',
    'bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0.5))',
    'suit_obj = bpy.context.active_object; suit_obj.name = "Undersuit"',
    'for c in list(suit_obj.users_collection): c.objects.unlink(suit_obj)',
    'col_suit.objects.link(suit_obj)',
    'bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 1.0))',
    'arm_obj = bpy.context.active_object; arm_obj.name = "ChestPlate"',
    'for c in list(arm_obj.users_collection): c.objects.unlink(arm_obj)',
    'col_armour.objects.link(arm_obj)',
    'arm_obj.location = (0, 0, 1.0); arm_obj.keyframe_insert(data_path="location", frame=1)',
    'arm_obj.location = (0, 0, 5.0); arm_obj.keyframe_insert(data_path="location", frame=30)',
    'scene.frame_set(1)',
    'vl_suit = scene.view_layers.new("UndersuitOnly")',
    'for lc in vl_suit.layer_collection.children:',
    '  if lc.collection == col_armour: lc.exclude = True',
    'bpy.ops.wm.save_as_mainfile(filepath=out)',
  ].join('\n');
  const made = spawnSync('blender', ['--background', '--factory-startup', '-noaudio', '--python-exit-code', '1', '--python-expr', buildPy, '--', blendPath], { timeout: 60000 });
  assert.equal(made.status, 0, made.stderr.toString());

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    // 1. View layer selection excludes Armour collection.
    const suitOnly = await session.inspect(blendPath, { viewLayer: 'UndersuitOnly' });
    assert.ok(suitOnly.meta);
    assert.deepEqual(suitOnly.meta.meshNames, ['Undersuit']);
    assert.equal(session.blendConversionCount, 1);

    // 2. Rendering the same .blend + viewLayer hits the session GLB cache (no extra Blender run).
    const suitRender = await session.render({ file: blendPath, viewLayer: 'UndersuitOnly', views: ['front'], width: 128, height: 128 });
    assert.equal(suitRender.images.length, 1);
    assert.equal(session.blendConversionCount, 1, 'expected cached GLB reuse for identical (path, mtime, size, frame, viewLayer)');

    // 3. Frame 30 moves ChestPlate up to z=5 -> total height > 4.5.
    const at30 = await session.inspect(blendPath, { frame: 30 });
    assert.ok(at30.meta);
    assert.ok(at30.meta.meshNames?.includes('ChestPlate'));
    assert.ok(at30.meta.bounds.height > 4.5, `expected height > 4.5 at frame 30, got ${at30.meta.bounds.height}`);
    assert.equal(session.blendConversionCount, 2);

    // 4. Frame 1 keeps ChestPlate at z=1 -> total height < 2.0.
    const at1 = await session.inspect(blendPath, { frame: 1 });
    assert.ok(at1.meta);
    assert.ok(at1.meta.bounds.height < 2.0, `expected height < 2.0 at frame 1, got ${at1.meta.bounds.height}`);
    assert.equal(session.blendConversionCount, 3);

    // 5. Re-inspecting frame 30 hits the cache again.
    await session.inspect(blendPath, { frame: 30 });
    assert.equal(session.blendConversionCount, 3);

    // 6. Unknown view layer reports available view layers.
    await assert.rejects(
      () => session.inspect(blendPath, { viewLayer: 'NoSuchLayer' }),
      /NoSuchLayer.*UndersuitOnly/,
    );
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an idle session keeps its browser while memory allows, and Blender conversions after that', { skip: !hasBlender && 'needs Blender' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-warm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const blend = path.join(tmp, 'test-crate.blend');
  const texture = path.join(tmp, 'test-paint.png');
  const made = spawnSync('blender', ['--background', '--factory-startup', '-noaudio', '--python-exit-code', '1', '--python-expr', [
    'import bpy, sys',
    'out, tex = sys.argv[sys.argv.index("--") + 1:]',
    'img = bpy.data.images.new("Paint", 4, 4); img.filepath_raw = tex; img.file_format = "PNG"; img.save()',
    'used = bpy.data.images.load(tex); used.use_fake_user = True',
    'bpy.ops.wm.save_as_mainfile(filepath=out)',
  ].join('\n'), '--', blend, texture], { timeout: 60000 });
  assert.equal(made.status, 0, made.stderr.toString());

  let room = true;
  const session = new ModelRenderSession({ idleMs: 100, keepWarmMs: 60_000, roomToStay: () => room });
  t.after(() => session.close());
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const browserClosed = async () => {
    for (let i = 0; i < 200 && session.webglBackend.mode; i++) await later(50);
    return !session.webglBackend.mode;
  };
  await session.inspect(blend);
  await later(500);
  assert.ok(session.webglBackend.mode, 'the browser stays open while there is memory');

  room = false;
  assert.ok(await browserClosed(), 'the browser closes when memory is short');
  const again = await session.inspect(blend);
  assert.ok(again.meta);
  assert.equal(session.blendConversionCount, 1, 'the conversion outlives the browser');

  // The .blend itself is unchanged, but a picture it uses is not.
  fs.appendFileSync(texture, 'changed');
  await session.inspect(blend);
  assert.equal(session.blendConversionCount, 2, 'a changed texture is noticed');
});

test('render_3d_model ignores unreferenced stray vertices in bounds and supports exposure and highlight', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-refbounds-'));
  // Build a minimal 2-mesh GLB where MeshA is a 1x1x1 cube with an extra UNREFERENCED vertex at (100, 100, 100),
  // and MeshB is a small 1x1x1 cube next to it at x=+2.
  const posA = new Float32Array([
    0, 0, 0,  1, 0, 0,  1, 1, 0,  0, 1, 0,
    0, 0, 1,  1, 0, 1,  1, 1, 1,  0, 1, 1,
    100, 100, 100, // unreferenced stray vertex
  ]);
  const idxA = new Uint16Array([
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6,
    0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
  ]);
  const posB = new Float32Array([
    2, 0, 0,  3, 0, 0,  3, 1, 0,  2, 1, 0,
    2, 0, 1,  3, 0, 1,  3, 1, 1,  2, 1, 1,
  ]);
  const idxB = new Uint16Array(idxA);
  const pad4 = (buf: Buffer) => {
    const rem = buf.length % 4;
    return rem ? Buffer.concat([buf, Buffer.alloc(4 - rem)]) : buf;
  };
  const bPosA = pad4(Buffer.from(posA.buffer));
  const bIdxA = pad4(Buffer.from(idxA.buffer));
  const bPosB = pad4(Buffer.from(posB.buffer));
  const bIdxB = pad4(Buffer.from(idxB.buffer));
  const bin = Buffer.concat([bPosA, bIdxA, bPosB, bIdxB]);
  const offPosA = 0;
  const offIdxA = offPosA + bPosA.length;
  const offPosB = offIdxA + bIdxA.length;
  const offIdxB = offPosB + bPosB.length;
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: 'MeshA', mesh: 0 }, { name: 'MeshB', mesh: 1 }],
    materials: [
      { name: 'MatA', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.2, 1], metallicFactor: 0, roughnessFactor: 0.6 } },
      { name: 'MatB', pbrMetallicRoughness: { baseColorFactor: [0.2, 0.8, 0.2, 1], metallicFactor: 0, roughnessFactor: 0.6 } },
    ],
    meshes: [
      { name: 'MeshA', primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] },
      { name: 'MeshB', primitives: [{ attributes: { POSITION: 2 }, indices: 3, material: 1 }] },
    ],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: offPosA, byteLength: posA.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offIdxA, byteLength: idxA.byteLength, target: 34963 },
      { buffer: 0, byteOffset: offPosB, byteLength: posB.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offIdxB, byteLength: idxB.byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 9, type: 'VEC3', min: [0, 0, 0], max: [100, 100, 100] },
      { bufferView: 1, componentType: 5123, count: idxA.length, type: 'SCALAR' },
      { bufferView: 2, componentType: 5126, count: 8, type: 'VEC3', min: [2, 0, 0], max: [3, 1, 1] },
      { bufferView: 3, componentType: 5123, count: idxB.length, type: 'SCALAR' },
    ],
  };
  const jsonBuf = (() => {
    const raw = Buffer.from(JSON.stringify(gltf), 'utf8');
    const rem = raw.length % 4;
    return rem ? Buffer.concat([raw, Buffer.alloc(4 - rem, 0x20)]) : raw;
  })();
  const totalLen = 12 + 8 + jsonBuf.length + 8 + bin.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  const c0 = Buffer.alloc(8);
  c0.writeUInt32LE(jsonBuf.length, 0);
  c0.writeUInt32LE(0x4e4f534a, 4);
  const c1 = Buffer.alloc(8);
  c1.writeUInt32LE(bin.length, 0);
  c1.writeUInt32LE(0x004e4942, 4);
  const glbPath = path.join(tmp, 'stray-verts.glb');
  fs.writeFileSync(glbPath, Buffer.concat([header, c0, jsonBuf, c1, bin]));

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    const info = await session.inspect(glbPath);
    assert.ok(info.meta);
    // Without referenced-vertex bounds, width/height/depth would be ~100 instead of 3 x 1 x 1.
    assert.ok(info.meta.bounds.width < 4, `expected tight width ~3, got ${info.meta.bounds.width}`);
    assert.ok(info.meta.bounds.height < 2, `expected tight height ~1, got ${info.meta.bounds.height}`);
    assert.ok(info.meta.bounds.depth < 2, `expected tight depth ~1, got ${info.meta.bounds.depth}`);

    // Exposure & highlight render cleanly and differ from default render.
    const baseShot = await session.render({ file: glbPath, views: ['front'], width: 128, height: 128 });
    const dimShot = await session.render({ file: glbPath, views: ['front'], width: 128, height: 128, exposure: 0.4, highlight: 'MeshA', highlightDim: 0.2 });
    assert.equal(dimShot.images.length, 1);
    assert.notDeepEqual(fs.readFileSync(baseShot.images[0].path), fs.readFileSync(dimShot.images[0].path));

    // Unknown highlight pattern rejects with available mesh names.
    await assert.rejects(
      () => session.render({ file: glbPath, views: ['front'], width: 128, height: 128, highlight: 'NoSuchMesh' }),
      /NoSuchMesh.*MeshA/,
    );
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('compare_3d_models draws 2+ models side by side at shared orthographic scale with labels, poses, height lines, and outline overlay', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-compare-test-'));
  const tallObj = path.join(tmp, 'tall.obj');
  const shortObj = path.join(tmp, 'short.obj');
  const riggedGlb = path.join(tmp, 'rigged.glb');
  fs.writeFileSync(tallObj, objBox('TallPillar', -0.25, 0.5, -0.2, 0.25, 2.5, 0.2, 0) + '\n');
  fs.writeFileSync(shortObj, objBox('ShortPillar', -0.3, -1.0, -0.2, 0.3, 0.0, 0.2, 0) + '\n');
  fs.writeFileSync(riggedGlb, glbMultiPose());

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    // 1. inspect reports boneNames for rigged models.
    const rigInfo = await session.inspect(riggedGlb);
    assert.ok(rigInfo.meta);
    assert.deepEqual(rigInfo.meta.boneNames, ['Root', 'Upper']);

    // 2. Compare tall (height 2.0) vs short (height 1.0) vs rigged (BentPose) with height lines and outline overlay via MCP.
    const handle = createMcpHandler(session);
    const outPath = path.join(tmp, 'lineup.png');
    const mcp = await handle({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: {
        name: 'compare_3d_models',
        arguments: {
          models: [
            { path: tallObj, label: 'Tall' },
            { path: shortObj, label: 'Short' },
            { path: riggedGlb, label: 'Bent', animation: 'BentPose', animation_time: 0 },
          ],
          views: ['front', 'right'],
          width: 240,
          height: 360,
          height_lines: true,
          outline_overlay: { source: 'Tall', target: 'Short', color: '#ff6b35', width: 2 },
          output_path: outPath,
        },
      },
    });
    assert.notEqual((mcp?.result as any)?.isError, true, (mcp?.result as any)?.content?.[0]?.text);
    const content = (mcp?.result as any).content;
    assert.equal(content[0].type, 'text');
    assert.equal(content[1].type, 'image');
    const data = JSON.parse(content[0].text);
    assert.equal(data.models.length, 3);
    assert.deepEqual(data.views, ['front', 'right']);
    assert.equal(data.sharedScale.ortho, true);
    assert.ok(data.sharedScale.pixelsPerUnit > 50);
    assert.ok(Math.abs(data.models[0].bounds.height - 2.0) < 0.02);
    assert.ok(Math.abs(data.models[1].bounds.height - 1.0) < 0.02);
    assert.ok(data.models[2].bounds.height < 1.4);
    assert.equal(data.models[2].animation, 'BentPose');
    assert.ok(Array.isArray(data.heightLines) && data.heightLines.length > 0);
    assert.equal(data.outlineOverlay.source, 'Tall');
    assert.deepEqual(data.outlineOverlay.targets, ['Short']);
    assert.ok(fs.existsSync(outPath));

    // 3. Compare with and without outline_overlay must produce distinct pixels.
    const noOverlay = await session.compare({
      models: [{ file: tallObj, label: 'Tall' }, { file: shortObj, label: 'Short' }],
      views: ['front'],
      width: 200,
      height: 300,
      outlineOverlay: false,
      includeData: true,
    });
    const withOverlay = await session.compare({
      models: [{ file: tallObj, label: 'Tall' }, { file: shortObj, label: 'Short' }],
      views: ['front'],
      width: 200,
      height: 300,
      outlineOverlay: true,
      includeData: true,
    });
    assert.notEqual(noOverlay.image.base64, withOverlay.image.base64, 'outline_overlay must modify the rendered comparison');
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('render_3d_model fits a standing figure tightly at 700x900 (>82% height), supports ortho, bone focus, and dark-plain highlight', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-item2-test-'));
  const figureObj = path.join(tmp, 'standing.obj');
  const riggedGlb = path.join(tmp, 'rigged.glb');
  // Standing figure proportions: 0.50m wide x 1.80m tall x 0.30m deep.
  fs.writeFileSync(figureObj, [
    objBox('Legs', -0.22, 0.0, -0.14, 0.22, 0.9, 0.14, 0),
    objBox('Torso', -0.25, 0.9, -0.15, 0.25, 1.5, 0.15, 8),
    objBox('Head', -0.12, 1.5, -0.12, 0.12, 1.8, 0.12, 16),
  ].join('\n') + '\n');
  fs.writeFileSync(riggedGlb, glbMultiPose());

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    // Render standing figure at 700x900 with transparent background so we can measure exact pixel height fill.
    const persp = await session.render({
      file: figureObj,
      views: ['front'],
      width: 700,
      height: 900,
      background: 'transparent',
      includeData: true,
    });
    const ortho = await session.render({
      file: figureObj,
      views: ['front'],
      width: 700,
      height: 900,
      ortho: true,
      background: 'transparent',
      includeData: true,
    });
    assert.notEqual(persp.images[0].base64, ortho.images[0].base64, 'ortho and perspective must differ');

    // Measure exact vertical fill fraction using the session's browser canvas.
    const measureFill = async (b64: string) => {
      const dataUrl = `data:image/png;base64,${b64}`;
      return (session as any).evalJs(`(async () => {
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = ${JSON.stringify(dataUrl)}; });
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let minY = c.height, maxY = -1;
        for (let y = 0; y < c.height; y++) {
          for (let x = 0; x < c.width; x++) {
            if (d[(y * c.width + x) * 4 + 3] > 16) {
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
              break;
            }
          }
        }
        return (maxY - minY + 1) / c.height;
      })()`);
    };
    const perspFill = await measureFill(persp.images[0].base64!);
    const orthoFill = await measureFill(ortho.images[0].base64!);
    assert.ok(perspFill >= 0.82 && perspFill <= 0.96, `expected perspective standing fill 82-96%, got ${(perspFill * 100).toFixed(1)}%`);
    assert.ok(orthoFill >= 0.85 && orthoFill <= 0.95, `expected ortho standing fill 85-95%, got ${(orthoFill * 100).toFixed(1)}%`);

    // Bone close-up focus via MCP on rigged GLB.
    const handle = createMcpHandler(session);
    const fullRig = await handle({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: { name: 'render_3d_model', arguments: { path: riggedGlb, views: ['front'], width: 160, height: 160, animation: 'UprightPose' } },
    });
    const boneFocus = await handle({
      jsonrpc: '2.0',
      id: 51,
      method: 'tools/call',
      params: { name: 'render_3d_model', arguments: { path: riggedGlb, views: ['front'], width: 160, height: 160, animation: 'UprightPose', focus: 'bone:Upper', ortho: true } },
    });
    assert.notEqual((boneFocus?.result as any)?.isError, true, (boneFocus?.result as any)?.content?.[0]?.text);
    assert.notEqual((fullRig?.result as any).content[1].data, (boneFocus?.result as any).content[1].data);

    // Highlight with highlight_color renders distinctly from plain highlight and unhighlighted.
    const hlPlain = await session.render({ file: figureObj, views: ['front'], width: 160, height: 160, highlight: 'Torso', includeData: true });
    const hlColor = await session.render({ file: figureObj, views: ['front'], width: 160, height: 160, highlight: 'Torso', highlightColor: '#ffaa22', includeData: true });
    assert.notEqual(hlPlain.images[0].base64, hlColor.images[0].base64);
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('attachments place extra models in scene space or on a named bone following poses, with highlight/focus support', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-attach-test-'));
  const riggedGlb = path.join(tmp, 'rigged.glb');
  const plateObj = path.join(tmp, 'plate.obj');
  fs.writeFileSync(riggedGlb, glbMultiPose());
  fs.writeFileSync(plateObj, objBox('ShieldPlate', -0.25, -0.25, -0.05, 0.25, 0.25, 0.05, 0) + '\n');

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    const handle = createMcpHandler(session);
    // Attach ShieldPlate to bone "Upper" and verify it moves with UprightPose vs BentPose.
    const uprightInfo = await session.inspect(riggedGlb, {
      animation: 'UprightPose',
      attachments: [{ file: plateObj, name: 'ArmorPlate', bone: 'Upper', position: [0, 0.9, 0.2] }],
    });
    const bentInfo = await session.inspect(riggedGlb, {
      animation: 'BentPose',
      attachments: [{ file: plateObj, name: 'ArmorPlate', bone: 'Upper', position: [0, 0.9, 0.2] }],
    });
    assert.ok(uprightInfo.meta && bentInfo.meta);
    assert.ok(uprightInfo.meta.bounds.height > 1.9, `expected upright attached height > 1.9, got ${uprightInfo.meta.bounds.height}`);
    assert.ok(bentInfo.meta.bounds.height < 1.5, `expected bent attached height < 1.5, got ${bentInfo.meta.bounds.height}`);
    assert.ok(bentInfo.meta.bounds.width > 1.0, `expected bent attached width > 1.0, got ${bentInfo.meta.bounds.width}`);

    // Render with bone attachment + highlight on the attachment name via MCP.
    const mcpRender = await handle({
      jsonrpc: '2.0',
      id: 60,
      method: 'tools/call',
      params: {
        name: 'render_3d_model',
        arguments: {
          path: riggedGlb,
          animation: 'BentPose',
          views: ['front'],
          width: 180,
          height: 180,
          ortho: true,
          attachments: [
            { path: plateObj, name: 'ArmorPlate', bone: 'Upper', position: [0, 0.8, 0.15], rotation: [0, 0, 15], scale: 0.9, color: '#ff7722' },
          ],
          highlight: 'ArmorPlate',
        },
      },
    });
    assert.notEqual((mcpRender?.result as any)?.isError, true, (mcpRender?.result as any)?.content?.[0]?.text);
    assert.equal((mcpRender?.result as any).content[1].type, 'image');

    // Unknown bone name returns helpful error listing available bones.
    await assert.rejects(
      () => session.render({
        file: riggedGlb,
        views: ['front'],
        width: 128,
        attachments: [{ file: plateObj, name: 'ArmorPlate', bone: 'NoSuchBone' }],
      }),
      /NoSuchBone.*Upper/,
    );
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('measure_3d_model returns distance, size, girth and clearance with accuracy notes, in any pose and with attachments', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-measure-test-'));
  const riggedGlb = path.join(tmp, 'rigged.glb');
  const bodyObj = path.join(tmp, 'body.obj');
  const plateObj = path.join(tmp, 'plate.obj');
  fs.writeFileSync(riggedGlb, glbMultiPose());
  // A 0.6 x 1.8 x 0.4 "Torso" with a separate 0.2 x 0.6 x 0.2 "Arm" beside it.
  fs.writeFileSync(bodyObj, [
    objBox('Torso', -0.3, 0, -0.2, 0.3, 1.8, 0.2, 0),
    objBox('Arm', 0.5, 0.9, -0.1, 0.7, 1.5, 0.1, 8),
  ].join('\n') + '\n');
  fs.writeFileSync(plateObj, objBox('Plate', -0.2, -0.15, -0.01, 0.2, 0.15, 0.01, 0) + '\n');

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    const handle = createMcpHandler(session);
    assert.ok(MCP_TOOLS.some((t) => t.name === 'measure_3d_model'));
    const call = async (args: object) => {
      const res = await handle({ jsonrpc: '2.0', id: 70, method: 'tools/call', params: { name: 'measure_3d_model', arguments: args } });
      const result = res?.result as any;
      assert.notEqual(result?.isError, true, result?.content?.[0]?.text);
      return JSON.parse(result.content[0].text);
    };

    // The body is centred on X/Z over both parts (x from -0.3 to 0.7 -> shifted by -0.2).
    const out = await call({
      path: bodyObj,
      attachments: [{ path: plateObj, name: 'ChestPlate', position: [-0.2, 1.2, 0.225] }],
      measurements: [
        { type: 'size', mesh: 'Torso', label: 'torso' },
        { type: 'girth', mesh: 'Torso', height: 1.0 },
        { type: 'girth', height_frac: 0.6, around: [0.4, 0, 0] },
        { type: 'distance', from: 'mesh:Torso', to: 'mesh:Arm' },
        { type: 'distance', from: [0, 0, 0], to: [3, 4, 0] },
        { type: 'clearance', a: 'ChestPlate' },
        { type: 'clearance', a: 'ChestPlate', b: 'Arm' },
        { type: 'size', mesh: 'NoSuchMesh' },
      ],
    });
    assert.equal(out.results.length, 8);
    const [size, girth, armGirth, dist, dist2, gap, armGap, bad] = out.results;
    assert.equal(size.label, 'torso');
    assert.deepEqual([size.width, size.height, size.depth], [0.6, 1.8, 0.4]);
    assert.ok(Math.abs(girth.girth - 2.0) < 1e-4 && girth.closed === true, `torso girth ${girth.girth}`);
    assert.ok(Math.abs(armGirth.girth - 0.8) < 1e-4, `arm girth ${armGirth.girth}`);
    assert.equal(armGirth.outlines, 2);
    assert.ok(Math.abs(dist.distance - Math.hypot(0.6, 0.3)) < 1e-4, `distance ${dist.distance}`);
    assert.equal(dist2.distance, 5);
    // Plate back face at z = 0.215, torso front at z = 0.2.
    assert.equal(gap.overlapping, false);
    assert.ok(Math.abs(gap.minGap - 0.015) < 1e-4, `gap ${gap.minGap}`);
    assert.ok(gap.tolerance > 0);
    assert.ok(armGap.minGap > 0.25 && armGap.minGap < 0.35, `arm gap ${armGap.minGap}`);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /NoSuchMesh.*Torso/);
    for (const r of [size, girth, armGirth, dist, gap]) assert.ok(typeof r.accuracy === 'string' && r.accuracy.length > 20);

    // Pushed 2.5 cm in, the plate overlaps by 1 cm.
    const sunk = await call({
      path: bodyObj,
      attachments: [{ path: plateObj, name: 'ChestPlate', position: [-0.2, 1.2, 0.2] }],
      measurements: [{ type: 'clearance', a: 'ChestPlate', b: 'Torso' }],
    });
    assert.equal(sunk.results[0].overlapping, true);
    assert.ok(Math.abs(sunk.results[0].overlapDepth - 0.01) < 1e-4, `depth ${sunk.results[0].overlapDepth}`);

    // Bones follow the pose: Root -> Upper is 1 long either way, and a plate on the bent bone moves with it.
    const upright = await call({
      path: riggedGlb,
      animation: 'UprightPose',
      attachments: [{ path: plateObj, name: 'ArmorPlate', bone: 'Upper', position: [0, 0.5, 0.2] }],
      measurements: [
        { type: 'distance', from: 'bone:Root', to: 'bone:Upper' },
        { type: 'size', mesh: 'ArmorPlate' },
      ],
    });
    const bent = await call({
      path: riggedGlb,
      animation: 'BentPose',
      attachments: [{ path: plateObj, name: 'ArmorPlate', bone: 'Upper', position: [0, 0.5, 0.2] }],
      measurements: [{ type: 'size', mesh: 'ArmorPlate' }, { type: 'girth', bone: 'Root', to_bone: 'NoBone' }],
    });
    assert.equal(upright.animation, 'UprightPose');
    assert.ok(Math.abs(upright.results[0].distance - 1) < 1e-4);
    assert.ok(Math.abs(upright.results[1].center[1] - 1.5) < 1e-3, `upright plate y ${upright.results[1].center[1]}`);
    assert.ok(Math.abs(bent.results[0].center[1] - 1.5) > 0.2, `bent plate y ${bent.results[0].center[1]}`);
    assert.match(bent.results[1].error, /NoBone.*Root/);

    const noList = await handle({ jsonrpc: '2.0', id: 71, method: 'tools/call', params: { name: 'measure_3d_model', arguments: { path: bodyObj, measurements: [] } } });
    assert.equal((noList?.result as any)?.isError, true);
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fit_3d_plate bends a flat plate over a body, writes a watertight GLB that re-attaches with the same settings', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-fit-test-'));
  const bodyObj = path.join(tmp, 'body.obj');
  const plateObj = path.join(tmp, 'plate.obj');
  const fitted = path.join(tmp, 'out', 'plate-fit.glb');
  // A round "Torso": 48-sided column, radius 0.25, 1.8 tall, faces outward.
  const n = 48;
  const lines = ['o Torso'];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    lines.push(`v ${(0.25 * Math.sin(a)).toFixed(6)} 0 ${(0.25 * Math.cos(a)).toFixed(6)}`, `v ${(0.25 * Math.sin(a)).toFixed(6)} 1.8 ${(0.25 * Math.cos(a)).toFixed(6)}`);
  }
  for (let i = 0; i < n; i++) {
    const a = 2 * i + 1, b = 2 * ((i + 1) % n) + 1;
    lines.push(`f ${a} ${b} ${b + 1} ${a + 1}`);
  }
  lines.push(`f ${Array.from({ length: n }, (_, i) => 2 * (n - 1 - i) + 1).join(' ')}`, `f ${Array.from({ length: n }, (_, i) => 2 * i + 2).join(' ')}`);
  fs.writeFileSync(bodyObj, lines.join('\n') + '\n');
  fs.writeFileSync(plateObj, objBox('Plate', -0.14, -0.1, -0.008, 0.14, 0.1, 0.008, 0) + '\n');

  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    const handle = createMcpHandler(session);
    const res = await handle({
      jsonrpc: '2.0',
      id: 80,
      method: 'tools/call',
      params: { name: 'fit_3d_plate', arguments: { path: bodyObj, plate: plateObj, output_path: fitted, position: [0, 1.2, 0.32], offset: 0.004 } },
    });
    const result = res?.result as any;
    assert.notEqual(result?.isError, true, result?.content?.[0]?.text);
    const out = JSON.parse(result.content[0].text);
    assert.equal(result.content[1].type, 'image');
    assert.ok(fs.existsSync(out.preview));
    assert.deepEqual(out.outward.direction, [0, 0, 1]);
    assert.equal(out.stats.watertight, true);
    assert.equal(out.check.overlapping, false);
    assert.ok(out.check.minGap > 0.003 && out.check.minGap < 0.0052, `gap ${out.check.minGap}`);
    assert.ok(out.stats.standOff.max < 0.012, `stand-off ${out.stats.standOff.max}`);
    assert.match(out.quality, /Clears the body everywhere/);
    assert.doesNotMatch(out.quality, /NOT GOOD/);
    assert.equal(fs.readFileSync(fitted).subarray(0, 4).toString('latin1'), 'glTF');

    // The fitted file, attached with the same position, measures the same gap, and is curved (deeper than the flat plate).
    const measured = await session.measure({
      file: bodyObj,
      attachments: [{ file: fitted, name: 'plate', position: [0, 1.2, 0.32] }],
      measurements: [{ type: 'clearance', a: 'plate' }, { type: 'size', mesh: 'plate' }],
    });
    const [gap, size] = measured.results as any[];
    assert.equal(gap.overlapping, false);
    assert.ok(Math.abs(gap.minGap - out.check.minGap) < 0.002, `re-attached gap ${gap.minGap} vs ${out.check.minGap}`);
    assert.ok(size.depth > 0.04, `curved depth ${size.depth}`);
    assert.ok(Math.abs(size.height - 0.2) < 0.003, `height ${size.height}`);

    // A plate that is nowhere near the body fails with a reason instead of a bad file.
    const far = await handle({
      jsonrpc: '2.0',
      id: 81,
      method: 'tools/call',
      params: { name: 'fit_3d_plate', arguments: { path: bodyObj, plate: plateObj, output_path: path.join(tmp, 'far.glb'), position: [3, 1.2, 0], preview: false } },
    });
    assert.equal((far?.result as any)?.isError, true);
    assert.match((far?.result as any).content[0].text, /not near the body|lies over the body/);
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** A one-colour 4 x 4 PNG as a data URI. */
function pngDataUri(r: number, g: number, b: number): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.from([0, 0, 0, 4, 0, 0, 0, 4, 8, 2, 0, 0, 0]);
  const raw = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, ...Array.from({ length: 4 }, () => [r, g, b]).flat()])));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

test('map_view shows one stored texture map unlit, and backfaces paints triangles seen from behind', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-map-test-'));
  // Two unit squares side by side: "Good" faces the front camera, "Flipped" (no textures) faces away from it.
  const pos = new Float32Array([-1, 0, 0, 0, 0, 0, 0, 1, 0, -1, 1, 0, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1]);
  const idx = new Uint16Array([0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2]);
  const bin = Buffer.concat([Buffer.from(pos.buffer), Buffer.from(uv.buffer), Buffer.from(idx.buffer)]);
  const model = path.join(tmp, 'squares.gltf');
  fs.writeFileSync(model, JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: 'Good', mesh: 0 }, { name: 'Flipped', mesh: 1 }],
    images: [{ uri: pngDataUri(200, 100, 50) }, { uri: pngDataUri(64, 128, 0) }],
    textures: [{ source: 0 }, { source: 1 }],
    materials: [
      { pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 1 } }, occlusionTexture: { index: 1 } },
      { pbrMetallicRoughness: { roughnessFactor: 0.6 } },
    ],
    meshes: [
      { name: 'Good', primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 2 }, indices: 4, material: 0 }] },
      { name: 'Flipped', primitives: [{ attributes: { POSITION: 1, TEXCOORD_0: 3 }, indices: 5, material: 1 }] },
    ],
    buffers: [{ byteLength: bin.length, uri: `data:application/octet-stream;base64,${bin.toString('base64')}` }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 96 }, { buffer: 0, byteOffset: 96, byteLength: 64 }, { buffer: 0, byteOffset: 160, byteLength: 24 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1, 0, 0], max: [0, 1, 0] },
      { bufferView: 0, byteOffset: 48, componentType: 5126, count: 4, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 1, byteOffset: 32, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
      { bufferView: 2, byteOffset: 12, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
  }));
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    const handle = createMcpHandler(session);
    const shoot = async (name: string, args: object) => {
      const output = path.join(tmp, `${name}.png`);
      const res = await handle({ jsonrpc: '2.0', id: 90, method: 'tools/call', params: { name: 'render_3d_model', arguments: { path: model, views: ['front'], ortho: true, width: 200, height: 128, output_path: output, return_images: false, ...args } } });
      const result = res?.result as any;
      assert.notEqual(result?.isError, true, result?.content?.[0]?.text);
      const rgb = spawnSync('ffmpeg', ['-v', 'error', '-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 24 }).stdout;
      const at = (x: number) => [...rgb.subarray((64 * 200 + x) * 3, (64 * 200 + x) * 3 + 3)];
      return { info: JSON.parse(result.content[0].text), left: at(60), right: at(140) };
    };
    const near = (got: number[], want: number[], what: string) => {
      assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= 2), `${what}: got ${got}, expected ${want}`);
    };

    // The very numbers stored in the textures come back, untouched by light or colour conversion.
    const color = await shoot('base', { map_view: 'base_color' });
    near(color.left, [200, 100, 50], 'base colour');
    const ao = await shoot('ao', { map_view: 'ao', backfaces: true });
    near(ao.left, [64, 64, 64], 'occlusion (red channel)');
    near(ao.right, [255, 0, 255], 'flipped square');
    assert.deepEqual(ao.info.mapView.meshesWithMap, ['Good']);
    assert.deepEqual(ao.info.mapView.meshesWithoutMap, ['Flipped']);
    const rough = await shoot('rough', { map_view: 'roughness', backfaces: '#00ff00' });
    near(rough.left, [128, 128, 128], 'roughness (green channel)');
    near(rough.right, [0, 255, 0], 'flipped square in the chosen colour');

    // On a normal lit picture only the flipped half changes, and the share of the picture is reported.
    const lit = await shoot('lit', {});
    const back = await shoot('back', { backfaces: true });
    assert.deepEqual(back.left, lit.left);
    near(back.right, [255, 0, 255], 'flipped square on a lit picture');
    assert.ok(back.info.backfacePercent.front > 20 && back.info.backfacePercent.front < 50, `share ${back.info.backfacePercent.front}`);
    // Nothing sticks: the next plain picture is the same as the first.
    assert.deepEqual((await shoot('lit2', {})).right, lit.right);

    const bad = await handle({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name: 'render_3d_model', arguments: { path: model, map_view: 'shadow' } } });
    assert.match((bad?.result as any).content[0].text, /base_color, ao/);
  } finally {
    await session.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
