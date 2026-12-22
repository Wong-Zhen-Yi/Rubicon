import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { openDb } from '../src/db.ts';
import { computerFolderFilter } from '../src/photo-roots.ts';
import { Scanner, type PhotoScanOptions } from '../src/scanner.ts';
import { asciiStl, blendFile, coffObject, glbTriangle, gltfWithSidecars, objWithMaterial, threeMf } from './model-fixtures.ts';

function setup(t: { after: (fn: () => void) => void }, options: PhotoScanOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-models-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(':memory:');
  t.after(() => db.close());
  const catalog = new Catalog(db);
  const probes: string[] = [];
  const ff = { probe: async (file: string) => { probes.push(file); throw new Error('a model scan never runs ffprobe'); } };
  const scanner = new Scanner(catalog, ff, () => false, { pace: { workMs: 1, restMs: 1 }, ...options });
  const scan = async (id: number) => {
    scanner.enqueue([id]);
    await scanner.idle();
  };
  return { dir, db, catalog, scanner, scan, probes };
}

function write(file: string, data: Buffer | string, mtimeSeconds?: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  if (mtimeSeconds) fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
}

test('a 3D models library turns folders into albums and leaves out textures and object files', async (t) => {
  const { dir, catalog, scan, scanner, probes } = setup(t);
  const root = path.join(dir, 'Models');
  const { gltf, bin } = gltfWithSidecars();
  write(path.join(root, 'Ships', 'Boat.glb'), glbTriangle(), 1_600_000_000);
  write(path.join(root, 'Ships', 'raft.gltf'), gltf, 1_700_000_000);
  write(path.join(root, 'Ships', 'scene.bin'), bin);
  write(path.join(root, 'Ships', 'textures', 'wood.png'), 'png');
  write(path.join(root, 'Prints', 'bracket.stl'), asciiStl(), 1_650_000_000);
  write(path.join(root, 'Prints', 'clip.3mf'), threeMf(null));
  write(path.join(root, 'Prints', 'square.obj'), objWithMaterial().obj);
  write(path.join(root, 'Prints', 'square.mtl'), objWithMaterial().mtl);
  write(path.join(root, 'Code', 'build', 'main.obj'), coffObject());
  write(path.join(root, 'scene.blend'), blendFile({ header: 'v5' }));
  write(path.join(root, 'scene.blend1'), blendFile({ header: 'v5' }));
  write(path.join(root, '.hidden', 'secret.glb'), glbTriangle());

  const lib = catalog.createLibrary('Models', 'models', [root]);
  await scan(lib.id);
  assert.deepEqual(scanner.status.errors, []);
  assert.deepEqual(probes, []);

  const browse = catalog.browseLibrary(1, lib.id)! as any;
  assert.equal(browse.allModels.count, 6);
  assert.deepEqual(browse.albums.map((a: any) => [a.name, a.count]), [['Models', 1], ['Prints', 3], ['Ships', 2]]);
  assert.match(browse.allModels.cover, /^\/api\/models\/\d+\/thumb\?v=\d+$/);

  const ships = browse.albums.find((a: any) => a.name === 'Ships');
  assert.match(ships.cover, /^\/api\/models\//);
  const page = catalog.modelPage({ albumId: ships.id }, 0, 50);
  assert.deepEqual(page.models.map((m) => [m.name, m.format]), [['Boat.glb', 'glb'], ['raft.gltf', 'gltf']], 'by name');
  assert.match(page.models[0].view, /^\/api\/models\/\d+\/files\/Boat\.glb\?v=\d+$/);

  const all = catalog.modelPage({ libraryId: lib.id }, 0, 3);
  assert.equal(all.total, 6);
  assert.equal(all.models.length, 3);
  const blend = catalog.modelPage({ libraryId: lib.id }, 0, 50).models.find((m) => m.format === 'blend')!;
  assert.match(blend.view, /^\/api\/models\/\d+\/view\.glb\?v=\d+$/, 'Blender files are viewed as converted glTF');

  // Stepping: albums by name, All Models newest change first.
  const detail = catalog.modelDetail(page.models[0].id, 'album')!;
  assert.deepEqual([detail.previous, detail.next, detail.index, detail.total, detail.albumName], [null, page.models[1].id, 0, 2, 'Ships']);
  const everything = catalog.modelPage({ libraryId: lib.id }, 0, 50).models;
  const raft = catalog.modelDetail(everything.find((m) => m.name === 'raft.gltf')!.id, 'all')!;
  const bracket = catalog.modelDetail(everything.find((m) => m.name === 'bracket.stl')!.id, 'all')!;
  const boat = catalog.modelDetail(everything.find((m) => m.name === 'Boat.glb')!.id, 'all')!;
  assert.equal(raft.next, bracket.id);
  assert.equal(bracket.next, boat.id);
  assert.equal(boat.previous, bracket.id);
  assert.equal(boat.index, 5, 'the oldest comes last');
  assert.equal(boat.next, null);

  // Home shows the newest models.
  const home = catalog.getHome(1) as any;
  assert.equal(home.recent.find((r: any) => r.library.id === lib.id).models.length, 6);
  assert.equal(catalog.listLibraries().find((l) => l.id === lib.id)!.count, 6);
});

test('models sort by name, date or size, both ways, and stepping follows the same order', async (t) => {
  const { dir, catalog, scan } = setup(t);
  const root = path.join(dir, 'Models');
  // Padded to made-up sizes. Two are the same size, so neighbours must not skip or repeat either.
  const stl = (pad: number) => asciiStl() + ' '.repeat(pad);
  write(path.join(root, 'Big', 'b-mid.stl'), stl(500), 1_600_000_000);
  write(path.join(root, 'Big', 'a-large.stl'), stl(9000), 1_500_000_000);
  write(path.join(root, 'Big', 'c-mid.stl'), stl(500), 1_700_000_000);
  write(path.join(root, 'Small', 'd-small.stl'), stl(0), 1_650_000_000);
  const lib = catalog.createLibrary('Models', 'models', [root]);
  await scan(lib.id);

  const browse = catalog.browseLibrary(1, lib.id)! as any;
  const base = asciiStl().length;
  assert.deepEqual(browse.albums.map((a: any) => [a.name, a.size]), [['Big', base * 3 + 10000], ['Small', base]]);
  assert.equal(browse.allModels.size, base * 4 + 10000);
  const big = browse.albums[0].id;
  assert.equal(catalog.album(big)!.size, base * 3 + 10000);

  const names = (scope: any, by?: any) => catalog.modelPage(scope, 0, 50, by).models.map((m) => m.name[0]).join('');
  const all = { libraryId: lib.id };
  assert.equal(names(all), 'cdba', 'newest change first unless asked');
  assert.equal(names(all, { sort: 'size' }), 'acbd', 'largest first');
  assert.equal(names(all, { sort: 'size', order: 'asc' }), 'dbca');
  assert.equal(names(all, { sort: 'name' }), 'abcd');
  assert.equal(names(all, { sort: 'changed', order: 'asc' }), 'abdc');
  assert.equal(names({ albumId: big }), 'abc');
  assert.equal(names({ albumId: big }, { sort: 'size', order: 'asc' }), 'bca');
  assert.equal(names(all, { sort: 'constructor', order: 'sideways' }), 'cdba', 'anything else is the usual order');
  assert.equal(catalog.modelPage(all, 2, 1, { sort: 'size' }).models[0].name, 'b-mid.stl', 'pages follow the order');

  for (const [scope, kind] of [[all, 'all'], [{ albumId: big }, 'album']] as const) {
    for (const sort of ['name', 'changed', 'size']) {
      for (const order of ['asc', 'desc']) {
        const ids = catalog.modelPage(scope, 0, 50, { sort, order }).models.map((m) => m.id);
        for (const [i, id] of ids.entries()) {
          const d = catalog.modelDetail(id, kind, { sort, order })!;
          assert.deepEqual([d.previous, d.next, d.index, d.total], [ids[i - 1] ?? null, ids[i + 1] ?? null, i, ids.length], `${kind} ${sort} ${order}`);
        }
      }
    }
  }
});

test('rescans keep unchanged models, update changed ones and remove deleted ones and empty albums', async (t) => {
  const { dir, catalog, scan } = setup(t);
  const root = path.join(dir, 'Models');
  write(path.join(root, 'A', 'one.glb'), glbTriangle(), 1_600_000_000);
  write(path.join(root, 'B', 'two.stl'), asciiStl(), 1_600_000_000);
  const lib = catalog.createLibrary('Models', 'models', [root]);
  await scan(lib.id);
  const before = catalog.listModelFiles(lib.id);
  assert.equal(before.size, 2);

  write(path.join(root, 'A', 'one.glb'), glbTriangle([0, 1, 0]), 1_700_000_000);
  fs.rmSync(path.join(root, 'B'), { recursive: true });
  await scan(lib.id);
  const after = catalog.listModelFiles(lib.id);
  assert.deepEqual([...after.keys()], [path.join(root, 'A', 'one.glb')]);
  assert.equal(after.get(path.join(root, 'A', 'one.glb'))!.id, before.get(path.join(root, 'A', 'one.glb'))!.id, 'the same row, updated');
  assert.equal(after.get(path.join(root, 'A', 'one.glb'))!.mtime, 1_700_000_000_000);
  assert.deepEqual((catalog.browseLibrary(1, lib.id) as any).albums.map((a: any) => a.name), ['A']);
  assert.deepEqual([...catalog.modelVersions().values()], [1_700_000_000_000]);
});

test('a whole-computer search for models skips system, program and avoided folders and compiler output', async (t) => {
  let roots: string[] = [];
  const avoid: string[] = [];
  const { dir, catalog, scan, scanner } = setup(t, {
    computerRoots: async () => roots,
    computerFolders: () => computerFolderFilter(avoid),
  });
  const disk = path.join(dir, 'disk');
  const usb = path.join(dir, 'usb');
  roots = [disk, usb];
  write(path.join(disk, 'home', 'me', '3D', 'robot.glb'), glbTriangle());
  write(path.join(disk, 'home', 'me', '3D', 'robot.blend'), blendFile({ header: 'v5' }));
  write(path.join(disk, 'home', 'me', 'code', 'node_modules', 'pkg', 'demo.glb'), glbTriangle());
  write(path.join(disk, 'home', 'me', 'code', 'out', 'main.obj'), coffObject());
  write(path.join(disk, 'rubicon-data', 'cache', 'models', '1-1.glb'), glbTriangle());
  write(path.join(usb, 'prints', 'vase.stl'), asciiStl());
  avoid.push(path.join(disk, 'rubicon-data'));

  const lib = catalog.createLibrary('Everything', 'models', [], true);
  assert.equal(lib.wholeComputer, true);
  await scan(lib.id);
  assert.deepEqual(scanner.status.errors, []);
  const names = () => catalog.modelPage({ libraryId: lib.id }, 0, 50).models.map((m) => m.name).sort();
  assert.deepEqual(names(), ['robot.blend', 'robot.glb', 'vase.stl']);

  // The USB drive is unplugged: its models stay until it comes back.
  roots = [disk];
  await scan(lib.id);
  assert.deepEqual(names(), ['robot.blend', 'robot.glb', 'vase.stl']);
});
