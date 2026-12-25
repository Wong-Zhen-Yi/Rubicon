import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { rigGlb } from '../src/glb-rig.ts';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp.ts';
import { ModelRenderSession } from '../src/model-render.ts';
import { cleanupStack } from './cleanup.ts';
import { boxesObj, FIGURE, sheet, type Box, type Rgba } from './drawing-fixtures.ts';
import { glb } from './model-fixtures.ts';
import { hasFfmpeg } from './photo-fixtures.ts';

const WHITE: Rgba = [255, 255, 255];
const INK: Rgba = [70, 60, 50];

function start(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-drawing-'));
  const session = new ModelRenderSession({ idleMs: 0 });
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanup.defer(() => session.close());
  const handle = createMcpHandler(session);
  const raw = async (name: string, args: object) => (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))?.result as { isError?: boolean; content: { type: string; text?: string }[] };
  const call = async (name: string, args: object) => {
    const result = await raw(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text!);
  };
  const fails = async (name: string, args: object) => {
    const result = await raw(name, args);
    assert.equal(result.isError, true, 'the call should fail');
    return result.content[0].text!;
  };
  const write = (name: string, data: string | Buffer) => {
    fs.writeFileSync(path.join(dir, name), data);
    return path.join(dir, name);
  };
  return { dir, raw, call, fails, write };
}

const near = (value: number, wanted: number, within: number, what: string) => assert.ok(Math.abs(value - wanted) <= within, `${what}: ${value}, expected ${wanted}`);

/** The figure with its left shoulder 6 cm wider (1.4 to 1.6 m up) and its right side 4 cm narrower up to 0.5 m. */
const CHANGED: Box[] = [[-0.2, 0, 0.16, 0.5], [-0.2, 0.5, 0.2, 1], FIGURE.Torso, FIGURE.Head, [-0.36, 1.4, -0.3, 1.6]];

test('compare_3d_to_drawing finds known differences in a drawing: side, height, size, overlap and shift', async (t) => {
  const { dir, raw, call, write } = start(t);
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'compare_3d_to_drawing'));
  const model = write('figure.obj', boxesObj(FIGURE));
  const pic = sheet(700, 1100, WHITE);
  pic.boxes(CHANGED, { cx: 300, ground: 1000, scale: 450, color: INK });
  const drawing = write('figure.png', pic.png());
  const args = { path: model, drawing, output_path: path.join(dir, 'out', 'sheet.png') };

  const answer = await raw('compare_3d_to_drawing', { ...args, profile: 10 });
  assert.ok(!answer.isError, answer.content[0].text);
  assert.equal(answer.content[1].type, 'image');
  const out = JSON.parse(answer.content[0].text!);
  assert.ok(fs.statSync(out.image.path).size > 1000);
  assert.deepEqual([out.view, out.height, out.drawing.foundBy, out.drawing.reliable, out.warnings], ['front', { model: 2, pixels: 1000 }, 'color', true, undefined]);
  assert.deepEqual(out.drawing.figure, { left: 138, top: 100, width: 297, height: 900 });
  // Shared 0.82 of 0.852 square metres.
  near(out.overlap, 0.82 / 0.852, 0.002, 'overlap');
  near(out.areas.modelToDrawing, 0.84 / 0.832, 0.002, 'area ratio');
  // Moved until the bodies match, not until the boxes' middles do: those lie 3 cm apart.
  near(out.shift.metres, -0.03, 0.002, 'shift');
  near(out.shift.percent, -1.5, 0.1, 'shift');

  assert.equal(out.differences.length, 2);
  const [shoulder, hip] = out.differences;
  assert.deepEqual([shoulder.side, shoulder.wider, hip.side, hip.wider], ['left', 'drawing', 'right', 'model']);
  near(shoulder.percent, -3, 0.15, 'shoulder');
  near(shoulder.metres, -0.06, 0.003, 'shoulder');
  near(shoulder.from.metres, 1.4, 0.005, 'shoulder from');
  near(shoulder.to.metres, 1.6, 0.005, 'shoulder to');
  near(shoulder.at.fraction, 0.75, 0.01, 'shoulder at');
  near(shoulder.edges.model, -0.3, 0.003, 'model edge');
  near(shoulder.edges.drawing, -0.36, 0.003, 'drawing edge');
  near(hip.percent, 2, 0.15, 'hip');
  near(hip.from.metres, 0, 0.005, 'hip from');
  near(hip.to.fraction, 0.25, 0.003, 'hip to');
  assert.equal(out.profile.length, 10);
  near(out.profile[0].modelWidthMetres, 0.2, 0.003, 'head width');
  near(out.profile[9].drawingWidthMetres, 0.36, 0.003, 'width at the feet');

  // Placed by the middles instead, the same drawing shows its 3 cm as a difference on every row.
  const centred = await call('compare_3d_to_drawing', { ...args, align: 'center' });
  assert.ok(centred.overlap < out.overlap - 0.02);
  near(centred.shift.percent, 0, 0.1, 'centred shift');

  // From behind the wide shoulder is on the other side, and mirroring the drawing puts it back.
  const flipped = await call('compare_3d_to_drawing', { ...args, mirror: true, differences: 1 });
  assert.deepEqual([flipped.differences[0].side, flipped.moreDifferences], ['right', 1]);
  near(flipped.shift.metres, 0.03, 0.002, 'mirrored shift');
});

test('a posed model with an attachment, a busy picture, a JPEG and a WebP, and the command line', async (t) => {
  const { dir, call, fails, write } = start(t);
  const model = write('figure.obj', boxesObj({ ...FIGURE, Rifle: [0.3, 1.1, 0.9, 1.2] }));
  const pack = write('pack.obj', boxesObj({ Pack: [-0.06, 0, 0, 0.2] }));
  // The changed figure in the right half; a second figure, a caption and a rifle around it.
  const pic = sheet(1200, 1000, (x, y) => [225 - y * 0.02, 228 - y * 0.02, 235 - x * 0.02]);
  const at = { cx: 800, ground: 900, scale: 400, color: INK };
  pic.boxes(CHANGED, at);
  pic.boxes(Object.values(FIGURE), { ...at, cx: 250 });
  pic.boxes([[0.3, 1.25, 0.85, 1.3]], at);
  const drawing = write('busy.png', pic.png());
  const base = { path: model, drawing, hide: 'rifle', attachments: [{ path: pack, name: 'Pack', position: [-0.3, 1.4, 0] }], return_images: false, output_path: path.join(dir, 'busy-out.png') };

  const loose = await call('compare_3d_to_drawing', base);
  assert.equal(loose.drawing.reliable, false);
  assert.match(loose.warnings.join('\n'), /1 other big shape was left out/);
  // The pack on the model matches the wide shoulder; the hip is what is left.
  const settled = { ...base, crop: { left: 500, top: 50, width: 700, height: 900 }, erase: [[[921, 370], [1200, 370], [1200, 410], [921, 410]]] };
  const out = await call('compare_3d_to_drawing', { ...settled, show_picture: true });
  assert.deepEqual([out.drawing.reliable, out.drawing.crop, out.drawing.background.even], [true, settled.crop, true]);
  assert.deepEqual(out.differences.map((d: any) => [d.side, d.wider]), [['right', 'model']]);
  near(out.differences[0].percent, 2, 0.15, 'hip');
  near(out.shift.percent, 0, 0.1, 'shift');
  const parts = { crop: { left: 500 / 1200, top: 0.05, width: 700 / 1200, height: 0.9 }, erase: settled.erase[0].map(([x, y]) => [x / 1200, y / 1000]), normalized: true };
  assert.equal((await call('compare_3d_to_drawing', { ...base, ...parts })).overlap, out.overlap);

  assert.match(await fails('compare_3d_to_drawing', { ...base, drawing: model }), /Not a PNG, JPEG or WebP picture/);
  assert.match(await fails('compare_3d_to_drawing', { ...base, drawing: path.join(dir, 'none.png') }), /Picture not found/);
  assert.match(await fails('compare_3d_to_drawing', { ...base, crop: { left: 5000, top: 0, width: 10, height: 10 } }), /1200 x 1000 pixels/);
  assert.match(await fails('compare_3d_to_drawing', { ...base, erase: [[1, 2]] }), /at least three \[x, y\] points/);
  assert.match(await fails('compare_3d_to_drawing', { ...base, hide: undefined, only: 'Torsoo' }), /Available: Torso, /);

  if (hasFfmpeg) {
    for (const kind of ['jpg', 'webp']) {
      const file = path.join(dir, `busy.${kind}`);
      const made = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', drawing, file]);
      if (made.status !== 0) continue; // an ffmpeg built without that encoder
      const same = await call('compare_3d_to_drawing', { ...settled, drawing: file });
      near(same.overlap, out.overlap, 0.004, `${kind} overlap`);
    }
  }

  const printed = execFileSync(process.execPath, ['src/model-render.ts', model, '--drawing', drawing, '--hide', 'Rifle', '--options', JSON.stringify({ crop: settled.crop, erase: settled.erase }), '-o', path.join(dir, 'cli.png')], { encoding: 'utf8' });
  assert.match(printed, /Overlap: 9\d\.\d%/);
  assert.match(printed, /1\. left, 75% up \(1\.\d+ m\): the drawing is wider by 3/);
  assert.ok(fs.existsSync(path.join(dir, 'cli.png')));
  const misspelt = spawnSync(process.execPath, ['src/model-render.ts', model, '--drawing', drawing, '--options', '{"tolerence":3}'], { encoding: 'utf8' });
  assert.match(misspelt.stderr, /Unknown setting "tolerence".*tolerance/);
});

test('gaps between arm and body are filled or kept in both shapes, and views use their own side', async (t) => {
  const { call, write, dir } = start(t);
  // A frame: two legs joined at top and bottom, so there is a closed gap of 0.2 x 1.
  const frame: Record<string, Box> = { A: [-0.3, 0, -0.1, 1.4], B: [0.1, 0, 0.3, 1.4], Top: [-0.3, 1.2, 0.3, 1.4], Foot: [-0.3, 0, 0.3, 0.2] };
  const model = write('frame.obj', boxesObj(frame));
  const solid = sheet(500, 800, [0, 0, 0, 0]);
  solid.boxes([[-0.3, 0, 0.3, 1.4]], { cx: 250, ground: 750, scale: 500, color: INK });
  const drawing = write('solid.png', solid.png());
  const filled = await call('compare_3d_to_drawing', { path: model, drawing, return_images: false, output_path: path.join(dir, 'a.png') });
  assert.equal(filled.drawing.foundBy, 'alpha');
  near(filled.overlap, 1, 0.004, 'overlap with the gap filled');
  const kept = await call('compare_3d_to_drawing', { path: model, drawing, holes: 'keep', return_images: false, output_path: path.join(dir, 'a.png') });
  near(kept.overlap, (0.84 - 0.2) / 0.84, 0.003, 'overlap with the gap open');
  // From the side the frame is 0.3 deep: half as wide as the drawing.
  const side = await call('compare_3d_to_drawing', { path: model, drawing, view: 'right', return_images: false, output_path: path.join(dir, 'a.png') });
  near(side.overlap, 0.5, 0.004, 'side overlap');
  near(side.widest.model.metres, 0.3, 0.003, 'side width');
});

test('a drawing is compared with one moment of a clip, and a turntable can hold that moment', async (t) => {
  const { call, fails, write, dir } = start(t);
  // A thin post, and a wide ring that a clip lifts from 0.2 to 1.6 m in one second.
  const box = (x: number, y0: number, y1: number) => {
    const c = (k: number, y: number) => [[-x, y, -x], [x, y, -x], [x, y, x], [-x, y, x]][k % 4];
    return [0, 1, 2, 3].flatMap((k) => [c(k, y0), c(k, y1), c(k + 1, y1), c(k, y0), c(k + 1, y1), c(k + 1, y0)]).flat();
  };
  const pieces = [['Post', box(0.05, 0, 2)], ['Ring', box(0.3, 0.2, 0.4)]] as [string, number[]][];
  const chunks = pieces.map(([, p]) => Buffer.from(Float32Array.from(p).buffer));
  const plain = glb({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: pieces.map(([name], mesh) => ({ name, mesh })),
    meshes: pieces.map(([name], i) => ({ name, primitives: [{ attributes: { POSITION: i }, material: 0 }] })), materials: [{ doubleSided: true }],
    accessors: pieces.map(([, p], i) => ({ bufferView: i, componentType: 5126, count: p.length / 3, type: 'VEC3', min: [0, 1, 2].map((k) => Math.min(...p.filter((_, j) => j % 3 === k))), max: [0, 1, 2].map((k) => Math.max(...p.filter((_, j) => j % 3 === k))) })),
    bufferViews: chunks.map((c, i) => ({ buffer: 0, byteOffset: i ? chunks[0].length : 0, byteLength: c.length })),
    buffers: [{ byteLength: chunks[0].length + chunks[1].length }],
  }, Buffer.concat(chunks));
  const file = write('lift.glb', rigGlb(plain, {
    joints: [{ name: 'base', position: [0, 0, 0] }, { name: 'lift', parent: 'base', position: [0, 0.3, 0] }],
    bind: [{ parts: 'Ring', bone: 'lift' }, { parts: '*', bone: 'base' }],
    clips: [{ name: 'up', tracks: { lift: { move: [[0, 0, 0, 0], [1, 0, 1.4, 0]] } } }],
  }).glb);
  const pic = sheet(400, 900, WHITE);
  pic.boxes([[-0.05, 0, 0.05, 2], [-0.3, 0.9, 0.3, 1.1]], { cx: 200, ground: 850, scale: 400, color: INK });
  const drawing = write('half.png', pic.png());
  const half = await call('compare_3d_to_drawing', { path: file, drawing, animation: 'up', animation_time: 0.5, return_images: false, output_path: path.join(dir, 'half-out.png') });
  assert.deepEqual([half.model.animation, half.model.animationTime], ['up', 0.5]);
  near(half.overlap, 1, 0.02, 'overlap at half time');
  const early = await call('compare_3d_to_drawing', { path: file, drawing, animation: 'up', return_images: false, output_path: path.join(dir, 'half-out.png') });
  assert.ok(early.overlap < 0.6, `overlap at the start ${early.overlap}`);

  if (!hasFfmpeg) return;
  /** Middle row of the widest part in each frame of a turntable. */
  const ringRows = async (args: object) => {
    const gif = path.join(dir, 'spin.gif');
    const out = await call('render_3d_turntable', { path: file, frames: 8, size: 128, output_path: gif, ...args });
    assert.equal(out.frames, 8);
    const grey = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', gif, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 26 });
    assert.equal(grey.length, 8 * 128 * 128);
    // A quarter turn shows the same square ring again, so every second frame is compared.
    return [0, 2, 4, 6].map((f) => {
      const widths = Array.from({ length: 128 }, (_, y) => {
        let n = 0;
        for (let x = 0; x < 128; x++) if (Math.abs(grey[f * 16384 + y * 128 + x] - grey[f * 16384]) > 12) n++;
        return n;
      });
      const most = Math.max(...widths);
      const rows = widths.flatMap((v, y) => (v > most * 0.7 ? [y] : []));
      return rows.reduce((a, b) => a + b, 0) / rows.length;
    });
  };
  const spread = (rows: number[]) => Math.max(...rows) - Math.min(...rows);
  const playing = await ringRows({ animation: 'up' });
  assert.ok(spread(playing) > 15, `the ring rises while the clip plays: ${playing}`);
  const low = await ringRows({ animation: 'up', animation_time: 0 });
  const high = await ringRows({ animation: 'up', animation_time: 1 });
  assert.ok(spread(low) <= 2 && spread(high) <= 2, `the ring stays where it is: ${low} / ${high}`);
  assert.ok(low[0] - high[0] > 20, `the last moment shows the ring at the top: ${low[0]} / ${high[0]}`);
  const rest = await ringRows({ animation: 'bind' });
  assert.ok(Math.abs(rest[0] - low[0]) <= 1);
  assert.match(await fails('render_3d_turntable', { path: file, animation: 'down', animation_time: 1 }), /"down" not found. Available: up/);
});

test('measure_3d_model and render_3d_model answer without long name lists unless asked', async (t) => {
  const { call, write } = start(t);
  const parts: Record<string, Box> = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`Panel_${i}`, [i * 0.01, 0, i * 0.01 + 0.009, 1] as Box]));
  const model = write('panels.obj', boxesObj({ ...parts, ShoulderPlateL: [0, 1, 0.1, 1.2] }));
  const args = { path: model, measurements: [{ type: 'size', mesh: 'ShoulderPlateL' }, { type: 'size', mesh: 'ShoulderPlatR' }] };
  const short = await call('measure_3d_model', args);
  assert.deepEqual([short.meshes, short.meshNames, short.results[0].height], [201, undefined, 0.2]);
  assert.match(short.hint, /names: true/);
  assert.match(short.results[1].error, /Available: ShoulderPlateL, .*\(\+189 more/);
  assert.ok(JSON.stringify(short).length < 2500, `${JSON.stringify(short).length} characters`);
  const long = await call('measure_3d_model', { ...args, names: true });
  assert.equal(long.meshNames.length, 201);
  const shot = await call('render_3d_model', { path: model, width: 128, height: 128, return_images: false });
  assert.deepEqual([shot.meta.meshes, shot.meta.meshNames, shot.meta.namesLeftOut], [201, undefined, { meshNames: 201 }]);
  assert.equal((await call('render_3d_model', { path: model, width: 128, height: 128, return_images: false, names: true })).meta.meshNames.length, 201);
  assert.equal((await call('inspect_3d_model', { path: model })).meta.meshNames.length, 201);
});
