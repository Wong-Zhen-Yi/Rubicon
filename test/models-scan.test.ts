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
  const ids = [...before.values()].map((m) => m.id);
  assert.deepEqual([...catalog.modelVersions(new Set(ids)).values()], [1_700_000_000_000]);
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

test('3D model folder and library covers pick the largest drawable model over newer helpers and oversized files', (t) => {
  const { dir, catalog } = setup(t);
  const root = path.join(dir, 'Models');
  const lib = catalog.createLibrary('Models', 'models', [root]);
  const MB = 1024 * 1024;
  const add = (folder: string, name: string, format: string, size: number, mtime: number) => {
    const albumId = catalog.ensureAlbum(lib.id, root, path.join(root, folder));
    catalog.upsertModel({ libraryId: lib.id, albumId, path: path.join(root, folder, name), size, mtime, format });
    return catalog.listModelFiles(lib.id).get(path.join(root, folder, name))!.id;
  };

  // Folder A: older main GLB beats a newer tiny helper mesh, AND beats an oversized .blend and oversized .obj.
  const mainGlb = add('Alpha', 'hero.glb', 'glb', 120 * MB, 1_500_000_000_000);
  add('Alpha', 'plane.glb', 'glb', 2048, 1_900_000_000_000);
  add('Alpha', 'scene.blend', 'blend', 250 * MB, 1_800_000_000_000);
  add('Alpha', 'raw.obj', 'obj', 180 * MB, 1_700_000_000_000);

  // Folder B: a drawable .blend (<= 50 MB) still beats a tiny helper GLB.
  const mainBlend = add('Beta', 'character.blend', 'blend', 35 * MB, 1_500_000_000_000);
  add('Beta', 'box.glb', 'glb', 4096, 1_950_000_000_000);

  // Folder C: when every file is oversized, fall back to the largest file overall.
  const hugeBlend = add('Gamma', 'world.blend', 'blend', 450 * MB, 1_500_000_000_000);
  add('Gamma', 'world.glb', 'glb', 350 * MB, 1_900_000_000_000);

  const browse = catalog.browseLibrary(1, lib.id)! as any;
  const coverId = (url: string | null) => Number(/^\/api\/models\/(\d+)\/thumb\b/.exec(url ?? '')?.[1]);
  const byName = Object.fromEntries(browse.albums.map((a: any) => [a.name, coverId(a.cover)]));
  assert.equal(byName.Alpha, mainGlb, 'largest drawable GLB wins over newer tiny plane and oversized files');
  assert.equal(byName.Beta, mainBlend, 'drawable .blend beats tiny helper GLB');
  assert.equal(byName.Gamma, hugeBlend, 'oversized-only folder falls back to largest file');
  assert.equal(coverId(browse.allModels.cover), mainGlb, 'All Models picks the largest drawable model in the library');

  // Recording a permanent render failure moves that model behind working candidates until its mtime changes or failures clear.
  const planeGlb = catalog.listModelFiles(lib.id).get(path.join(root, 'Alpha', 'plane.glb'))!.id;
  catalog.recordModelThumbFailure(mainGlb, 1_500_000_000_000);
  const afterFail = catalog.browseLibrary(1, lib.id)! as any;
  const byNameAfterFail = Object.fromEntries(afterFail.albums.map((a: any) => [a.name, coverId(a.cover)]));
  assert.equal(byNameAfterFail.Alpha, planeGlb, 'failed main model yields to next drawable candidate');
  assert.equal(coverId(afterFail.allModels.cover), mainBlend, 'All Models skips failed model');

  // modelCoverCandidates orders largest albums first and omits failed models.
  const candidates = catalog.modelCoverCandidates(4);
  assert.deepEqual(candidates.map((list) => list[0].id), [hugeBlend, planeGlb, mainBlend]);
  assert.ok(!candidates.flat().some((m) => m.id === mainGlb), 'failed model is excluded from pre-warm candidates');

  // Updating the file's mtime makes it eligible again automatically.
  const alphaAlbum = afterFail.albums.find((a: any) => a.name === 'Alpha').id;
  catalog.upsertModel({ libraryId: lib.id, albumId: alphaAlbum, path: path.join(root, 'Alpha', 'hero.glb'), size: 120 * MB, mtime: 1_999_000_000_000, format: 'glb' }, mainGlb);
  assert.equal(coverId((catalog.browseLibrary(1, lib.id)! as any).allModels.cover), mainGlb, 'newer mtime retries previously failed model');

  // clearBlendThumbFailures clears only .blend failures; clearAllModelThumbFailures clears all.
  catalog.recordModelThumbFailure(mainBlend, 1_500_000_000_000);
  catalog.recordModelThumbFailure(mainGlb, 1_999_000_000_000);
  catalog.clearBlendThumbFailures();
  const afterBlendClear = Object.fromEntries((catalog.browseLibrary(1, lib.id)! as any).albums.map((a: any) => [a.name, coverId(a.cover)]));
  assert.equal(afterBlendClear.Beta, mainBlend, '.blend failure cleared');
  assert.equal(afterBlendClear.Alpha, planeGlb, 'non-blend failure kept');
  catalog.clearAllModelThumbFailures();
  assert.equal(coverId((catalog.browseLibrary(1, lib.id)! as any).allModels.cover), mainGlb, 'all failures cleared');

  // Manual cover overrides, pins, tags and muted albums persist and affect covers/pre-warming cleanly.
  assert.equal(catalog.setAlbumCover(alphaAlbum, mainBlend), false, 'cannot set cover from another album');
  assert.equal(catalog.setAlbumCover(alphaAlbum, planeGlb), true);
  catalog.setAlbumPinned(alphaAlbum, true);
  assert.deepEqual(catalog.setAlbumTags(alphaAlbum, ['  Game  Ready ', 'hero', 'HERO', '']), ['game ready', 'hero']);
  catalog.setAlbumHidden(alphaAlbum, true);
  const org = catalog.browseLibrary(1, lib.id)! as any;
  const alphaOut = org.albums.find((a: any) => a.name === 'Alpha');
  assert.deepEqual([alphaOut.coverModelId, alphaOut.coverOverride, alphaOut.pinned, alphaOut.hidden], [planeGlb, true, true, true]);
  assert.deepEqual(alphaOut.tags, ['game ready', 'hero']);
  assert.deepEqual(alphaOut.formats, ['blend', 'glb', 'obj']);
  assert.equal(alphaOut.helperCount, 1);
  assert.equal(coverId(org.allModels.cover), mainBlend, 'All Models cover skips muted albums');
  assert.ok(!catalog.modelCoverCandidates(4).flat().some((m) => m.album_id === alphaAlbum), 'pre-warm skips muted albums');
  catalog.setAlbumCover(alphaAlbum, null);
  catalog.setAlbumHidden(alphaAlbum, false);
  assert.equal((catalog.album(alphaAlbum)!).coverModelId, mainGlb, 'resetting override restores automatic main model');
});
