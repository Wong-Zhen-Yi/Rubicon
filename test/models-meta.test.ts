import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { blendThumbnail, findModelResource, looksLikeModel, read3mfThumbnail, readBlendThumbnail } from '../src/model-meta.ts';
import { asciiStl, blendFile, coffObject, glbTriangle, objWithMaterial, png, threeMf, zip } from './model-fixtures.ts';

function scratch(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-model-meta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('model files are told from other files that share their extension', async (t) => {
  const dir = scratch(t);
  const write = (name: string, data: Buffer | string) => {
    fs.writeFileSync(path.join(dir, name), data);
    return path.join(dir, name);
  };
  assert.equal(await looksLikeModel(write('a.glb', glbTriangle())), true);
  assert.equal(await looksLikeModel(write('a.stl', asciiStl())), true);
  assert.equal(await looksLikeModel(write('a.obj', objWithMaterial().obj)), true);
  assert.equal(await looksLikeModel(write('compiled.obj', coffObject())), false, 'a compiler object file');
  assert.equal(await looksLikeModel(write('a.3mf', threeMf(null))), true);
  assert.equal(await looksLikeModel(write('fake.3mf', 'not a zip')), false);
  assert.equal(await looksLikeModel(write('a.blend', blendFile({ header: 'v5' }))), true);
  assert.equal(await looksLikeModel(write('z.blend', zlib.zstdCompressSync(blendFile({ header: 'v5' })))), true);
  assert.equal(await looksLikeModel(write('a.ply', 'ply\nformat ascii 1.0\n')), true);
  assert.equal(await looksLikeModel(write('b.ply', 'nope')), false);
  assert.equal(await looksLikeModel(write('a.gltf', '  {"asset":{"version":"2.0"}}')), true);
  assert.equal(await looksLikeModel(write('tiny.glb', 'gl')), false);
  assert.equal(await looksLikeModel(path.join(dir, 'missing.glb')), null, 'could not be read');
});

test('the preview inside a Blender file is read with every file header, the right way up', async (t) => {
  const dir = scratch(t);
  const thumb = { width: 4, height: 6, top: [255, 0, 0, 255] as [number, number, number, number], bottom: [0, 0, 255, 128] as [number, number, number, number] };
  for (const header of ['v5', 'legacy64', 'legacy32'] as const) {
    const image = blendThumbnail(blendFile({ header, thumb }));
    assert.ok(image, header);
    assert.equal(image.width, 4);
    assert.equal(image.height, 6);
    assert.deepEqual([...image.pixels.subarray(0, 4)], thumb.top, `${header}: the top row comes first`);
    assert.deepEqual([...image.pixels.subarray(image.pixels.length - 4)], thumb.bottom);
  }
  assert.equal(blendThumbnail(blendFile({ header: 'v5' })), null, 'no preview saved');
  assert.equal(blendThumbnail(Buffer.from('BLENDER17-01v0500')), null);
  assert.equal(blendThumbnail(Buffer.from('not a blend file at all')), null);

  // Blender saves compressed files with zstd, and used gzip before 3.0.
  const zstd = path.join(dir, 'z.blend');
  fs.writeFileSync(zstd, zlib.zstdCompressSync(blendFile({ header: 'v5', thumb })));
  assert.equal((await readBlendThumbnail(zstd))?.width, 4);
  const gzip = path.join(dir, 'g.blend');
  fs.writeFileSync(gzip, zlib.gzipSync(blendFile({ header: 'legacy64', thumb })));
  assert.equal((await readBlendThumbnail(gzip))?.height, 6);
  // A broken file gives no preview rather than an error.
  const broken = path.join(dir, 'broken.blend');
  fs.writeFileSync(broken, zlib.zstdCompressSync(blendFile({ header: 'v5', thumb })).subarray(0, 40));
  assert.equal(await readBlendThumbnail(broken), null);
});

test('a 3MF thumbnail is found through its relationships or at the usual place', async (t) => {
  const dir = scratch(t);
  const picture = png(8, 8, [10, 200, 10, 255]);
  const named = path.join(dir, 'named.3mf');
  fs.writeFileSync(named, threeMf(picture, 'Metadata/Preview Image.png'));
  assert.deepEqual(await read3mfThumbnail(named), picture);
  const usual = path.join(dir, 'usual.3mf');
  fs.writeFileSync(usual, zip({ '3D/3dmodel.model': '<model/>', 'Metadata/thumbnail.png': picture }, true));
  assert.deepEqual(await read3mfThumbnail(usual), picture);
  const none = path.join(dir, 'none.3mf');
  fs.writeFileSync(none, threeMf(null));
  assert.equal(await read3mfThumbnail(none), null);
  const notPicture = path.join(dir, 'odd.3mf');
  fs.writeFileSync(notPicture, zip({ 'Metadata/thumbnail.png': 'text' }));
  assert.equal(await read3mfThumbnail(notPicture), null);
});

test('a model reads only textures and buffers from its own folder', async (t) => {
  const dir = scratch(t);
  const folder = path.join(dir, 'Ship');
  fs.mkdirSync(path.join(folder, 'textures'), { recursive: true });
  const model = path.join(folder, 'ship.gltf');
  fs.writeFileSync(model, '{}');
  fs.writeFileSync(path.join(folder, 'ship.bin'), 'bin');
  fs.writeFileSync(path.join(folder, 'textures', 'Wood.PNG'), 'png');
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'private');
  fs.writeFileSync(path.join(dir, 'secret.png'), 'outside');
  const resolve = (rel: string) => findModelResource(model, rel);

  assert.equal(await resolve('ship.gltf'), model);
  assert.equal(await resolve('ship.bin'), fs.realpathSync(path.join(folder, 'ship.bin')));
  assert.equal(await resolve('textures/Wood.PNG'), fs.realpathSync(path.join(folder, 'textures', 'Wood.PNG')));
  assert.equal(await resolve('textures\\wood.png'), fs.realpathSync(path.join(folder, 'textures', 'Wood.PNG')), 'Windows slashes, other case');
  assert.equal(await resolve('notes.txt'), null, 'only files a model uses');
  assert.equal(await resolve('../secret.png'), null, 'nothing above the folder');
  assert.equal(await resolve(path.join(dir, 'secret.png')), null, 'no absolute paths outside');
  assert.equal(await resolve('C:\\Users\\someone\\Textures\\Wood.png'), null, 'a path from another computer finds only a file of that name here');
  assert.equal(await resolve('textures/../../secret.png'), null);
  assert.equal(await resolve(''), null);
  assert.equal(await resolve('a\0b.png'), null);

  // A link inside the folder to a file outside it is refused too.
  fs.symlinkSync(path.join(dir, 'secret.png'), path.join(folder, 'linked.png'));
  assert.equal(await resolve('linked.png'), null);
  // A model a texture names by its full path elsewhere is found by its name, inside the folder only.
  fs.writeFileSync(path.join(folder, 'paint.jpg'), 'jpg');
  assert.equal(await resolve('/home/artist/project/paint.jpg'), fs.realpathSync(path.join(folder, 'paint.jpg')));
});
