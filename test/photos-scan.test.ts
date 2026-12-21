import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Catalog } from '../src/catalog.ts';
import { openDb } from '../src/db.ts';
import { computerFolderFilter, rootsFromMounts } from '../src/photo-roots.ts';
import { Scanner, type PhotoScanOptions } from '../src/scanner.ts';
import { hasFfmpeg, jpegBytes, makeImage, withExif } from './photo-fixtures.ts';

function setup(t: { after: (fn: () => void) => void }, options: PhotoScanOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-photos-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(':memory:');
  t.after(() => db.close());
  const catalog = new Catalog(db);
  const probes: { file: string; lowPriority?: boolean }[] = [];
  const ff = {
    probe: async (file: string, opts: { lowPriority?: boolean } = {}) => {
      probes.push({ file, lowPriority: opts.lowPriority });
      throw new Error('no ffprobe in this test');
    },
  };
  const scanner = new Scanner(catalog, ff, () => false, { pace: { workMs: 1, restMs: 1 }, ...options });
  const scan = async (id: number, confirmEmpty = false) => {
    scanner.enqueue([id], { confirmEmpty });
    await scanner.idle();
  };
  return { dir, db, catalog, scanner, scan, probes };
}

const local = (y: number, mo: number, d: number) => Math.floor(new Date(y, mo - 1, d, 12, 0, 0).getTime() / 1000);

test('a photos library turns folders into albums with sizes, dates and rotation', { skip: !hasFfmpeg }, async (t) => {
  const { dir, catalog, scan, scanner, probes } = setup(t);
  const root = path.join(dir, 'Pictures');
  makeImage(path.join(root, 'Loose.png'), 300, 200);
  fs.mkdirSync(path.join(root, 'Trips', '2020 Coast'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Trips', '2020 Coast', 'b.jpg'), withExif(jpegBytes(dir, 400, 300), { orientation: 6, date: '2020:06:01 12:00:00' }));
  fs.writeFileSync(path.join(root, 'Trips', '2020 Coast', 'a.jpg'), withExif(jpegBytes(dir, 400, 300), { date: '2020:05:01 12:00:00', make: 'Fake', model: 'Cam' }));
  makeImage(path.join(root, '.hidden', 'secret.jpg'), 50, 50);
  makeImage(path.join(root, '@eaDir', 'thumb.jpg'), 50, 50);
  fs.writeFileSync(path.join(root, 'Trips', 'notes.txt'), 'not a picture');
  fs.writeFileSync(path.join(root, 'Trips', 'broken.jpg'), 'not really a jpeg');

  const lib = catalog.createLibrary('Pictures', 'photos', [root]);
  await scan(lib.id);
  assert.deepEqual(scanner.status.errors, []);

  const browse = catalog.browseLibrary(1, lib.id)! as any;
  assert.equal(browse.allPhotos.count, 4);
  assert.deepEqual(browse.albums.map((a: any) => [a.name, a.crumbs, a.count]), [
    ['2020 Coast', ['Trips'], 2],
    ['Pictures', [], 1],
    ['Trips', [], 1],
  ]);

  const coast = browse.albums[0];
  const page = catalog.photoPage({ albumId: coast.id }, 0, 50);
  assert.deepEqual(page.photos.map((p) => [p.name, p.width, p.height, p.takenAt]), [
    ['a.jpg', 400, 300, local(2020, 5, 1)],
    ['b.jpg', 300, 400, local(2020, 6, 1)],
  ], 'oldest first, with rotated photos stored at their shown size');

  const broken = catalog.photoPage({ libraryId: lib.id }, 0, 50).photos.find((p) => p.name === 'broken.jpg')!;
  assert.equal(broken.width, null, 'a picture nothing can read is kept, with no size');
  assert.deepEqual(probes.map((p) => [path.basename(p.file), p.lowPriority]), [['broken.jpg', true]], 'ffprobe only when headers fail, at low priority');

  const detail = catalog.photoDetail(page.photos[0].id, 'album')!;
  assert.equal(detail.camera, 'Fake Cam');
  assert.deepEqual([detail.previous, detail.next, detail.index, detail.total], [null, page.photos[1].id, 0, 2]);
});

test('All Photos is newest first, paged, and steps through the whole library', { skip: !hasFfmpeg }, async (t) => {
  const { dir, catalog, scan } = setup(t);
  const root = path.join(dir, 'Pictures');
  const jpeg = jpegBytes(dir, 64, 64);
  for (let i = 1; i <= 5; i++) {
    fs.mkdirSync(path.join(root, `Album ${i % 2}`), { recursive: true });
    fs.writeFileSync(path.join(root, `Album ${i % 2}`, `p${i}.jpg`), withExif(jpeg, { date: `2021:0${i}:01 12:00:00` }));
  }
  const lib = catalog.createLibrary('Pictures', 'photos', [root]);
  await scan(lib.id);

  const first = catalog.photoPage({ libraryId: lib.id }, 0, 2);
  const second = catalog.photoPage({ libraryId: lib.id }, 2, 2);
  assert.equal(first.total, 5);
  assert.deepEqual([...first.photos, ...second.photos].map((p) => p.name), ['p5.jpg', 'p4.jpg', 'p3.jpg', 'p2.jpg']);

  const middle = catalog.photoDetail(first.photos[1].id, 'all')!;
  assert.equal(middle.index, 1);
  assert.equal(catalog.findPhoto(middle.previous!)!.name, 'p5.jpg');
  assert.equal(catalog.findPhoto(middle.next!)!.name, 'p3.jpg');
  const inAlbum = catalog.photoDetail(first.photos[1].id, 'album')!;
  assert.equal(inAlbum.total, 2, 'Album 0 holds p2 and p4');
  assert.equal(catalog.findPhoto(inAlbum.previous!)!.name, 'p2.jpg');
  assert.equal(inAlbum.next, null);

  const home = catalog.getHome(1).recent.find((r: any) => r.library.id === lib.id) as any;
  assert.equal(home.photos.length, 5);
  assert.equal(catalog.listLibraries().find((l) => l.id === lib.id)!.count, 5);
});

test('rescans skip unchanged pictures, reread changed ones, and prune deleted ones and their albums', { skip: !hasFfmpeg }, async (t) => {
  const { dir, db, catalog, scan } = setup(t);
  const root = path.join(dir, 'Pictures');
  const keep = makeImage(path.join(root, 'Keep', 'a.jpg'), 320, 240);
  const change = makeImage(path.join(root, 'Keep', 'b.jpg'), 320, 240);
  const gone = makeImage(path.join(root, 'Gone', 'c.jpg'), 320, 240);
  const lib = catalog.createLibrary('Pictures', 'photos', [root]);
  await scan(lib.id);
  assert.equal(catalog.photoPage({ libraryId: lib.id }, 0, 50).total, 3);

  db.prepare("UPDATE photos SET camera = 'marker'").run();
  makeImage(change, 640, 480, 'green');
  fs.utimesSync(change, new Date(), new Date(Date.now() + 5000));
  fs.rmSync(path.dirname(gone), { recursive: true });
  await scan(lib.id);

  const rows = db.prepare('SELECT path, width, camera FROM photos ORDER BY path').all() as any[];
  assert.deepEqual(rows.map((r) => [path.basename(r.path), r.width, r.camera]), [['a.jpg', 320, 'marker'], ['b.jpg', 640, null]]);
  assert.ok(fs.existsSync(keep));
  const albums = (catalog.browseLibrary(1, lib.id) as any).albums.map((a: any) => a.name);
  assert.deepEqual(albums, ['Keep']);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM albums').get() as any).n, 1, 'the empty album is gone');
});

test('an emptied photos folder keeps its pictures until confirmed, like video libraries', { skip: !hasFfmpeg }, async (t) => {
  const { dir, catalog, scan } = setup(t);
  const root = path.join(dir, 'Drive');
  makeImage(path.join(root, 'a.jpg'), 300, 300);
  makeImage(path.join(root, 'b.jpg'), 300, 300);
  const lib = catalog.createLibrary('Drive', 'photos', [root]);
  await scan(lib.id);
  for (const f of fs.readdirSync(root)) fs.rmSync(path.join(root, f));
  await scan(lib.id);
  assert.equal(catalog.photoPage({ libraryId: lib.id }, 0, 50).total, 2);
  assert.equal(catalog.listRootScans(lib.id)[0].state, 'confirmationRequired');
  await scan(lib.id, true);
  assert.equal(catalog.photoPage({ libraryId: lib.id }, 0, 50).total, 0);
});

test('a whole-computer search skips small pictures, system folders and avoided folders, and keeps unplugged drives', { skip: !hasFfmpeg }, async (t) => {
  let roots: string[] = [];
  const avoid: string[] = [];
  const { dir, catalog, scan, scanner } = setup(t, {
    computerRoots: async () => roots,
    computerFolders: () => computerFolderFilter(avoid),
  });
  const disk = path.join(dir, 'disk');
  const usb = path.join(dir, 'usb');
  roots = [disk, usb];
  makeImage(path.join(disk, 'home', 'me', 'Photos', 'big.jpg'), 800, 600);
  makeImage(path.join(disk, 'home', 'me', 'Photos', 'icon.png'), 64, 64);
  makeImage(path.join(disk, 'home', 'me', 'Photos', 'strip.png'), 1000, 200);
  makeImage(path.join(disk, 'home', 'me', 'code', 'node_modules', 'pkg', 'logo.png'), 600, 600);
  makeImage(path.join(disk, 'rubicon-data', 'cache', 'photos', 'thumb.jpg'), 600, 600);
  makeImage(path.join(disk, 'Films', 'Test Movie (2001)', 'poster.jpg'), 600, 900);
  makeImage(path.join(usb, 'DCIM', 'IMG_0001.jpg'), 640, 480);
  avoid.push(path.join(disk, 'rubicon-data'), path.join(disk, 'Films'));

  const lib = catalog.createLibrary('Everything', 'photos', [], true);
  assert.equal(lib.wholeComputer, true);
  await scan(lib.id);
  assert.deepEqual(scanner.status.errors, []);
  const names = () => catalog.photoPage({ libraryId: lib.id }, 0, 50).photos.map((p) => p.name).sort();
  assert.deepEqual(names(), ['IMG_0001.jpg', 'big.jpg']);

  // The USB drive is unplugged: it drops out of the roots, and its pictures stay.
  roots = [disk];
  await scan(lib.id);
  assert.deepEqual(names(), ['IMG_0001.jpg', 'big.jpg']);
});

test('automatic scans skip a whole-computer library scanned in the last day', async (t) => {
  const { dir, db, catalog, scanner } = setup(t, { computerRoots: async () => [] });
  const folders = catalog.createLibrary('Folder', 'photos', [dir]);
  const whole = catalog.createLibrary('Everything', 'photos', [], true);
  const queued: number[][] = [];
  scanner.enqueue = (ids: number[]) => { queued.push(ids); };
  scanner.enqueueAll({ automatic: true });
  db.prepare('UPDATE libraries SET last_scan_at = ?').run(Math.floor(Date.now() / 1000) - 3600);
  scanner.enqueueAll({ automatic: true });
  scanner.enqueueAll();
  db.prepare('UPDATE libraries SET last_scan_at = ?').run(Math.floor(Date.now() / 1000) - 25 * 3600);
  scanner.enqueueAll({ automatic: true });
  assert.deepEqual(queued, [[folders.id, whole.id], [folders.id], [folders.id, whole.id], [folders.id, whole.id]]);
});

test('the whole-computer filter knows each system', () => {
  const linux = computerFolderFilter(['/home/me/.local/share/rubicon', '/srv/films'], 'linux');
  assert.equal(linux('/', 'proc'), false);
  assert.equal(linux('/', 'usr'), false);
  assert.equal(linux('/', 'home'), true);
  assert.equal(linux('/home/me', 'usr'), true, 'only at the top of the disk');
  assert.equal(linux('/home/me/code', 'node_modules'), false);
  assert.equal(linux('/srv', 'films'), false);
  assert.equal(linux('/srv', 'films2'), true);

  const windows = computerFolderFilter(['C:\\Users\\me\\AppData\\Roaming\\Rubicon', 'D:\\Films'], 'win32');
  assert.equal(windows('C:\\', 'Windows'), false);
  assert.equal(windows('C:\\', 'Program Files (x86)'), false);
  assert.equal(windows('C:\\', 'Users'), true);
  assert.equal(windows('C:\\Users\\me', 'AppData'), false);
  assert.equal(windows('d:\\', 'films'), false, 'avoided folders match without regard to case');
  assert.equal(windows('C:\\Users\\me', 'Pictures'), true);

  const mac = computerFolderFilter([], 'darwin');
  assert.equal(mac('/Users/me', 'Library'), false);
  assert.equal(mac('/Users/me/Pictures', 'Photos Library.photoslibrary'), false);
  assert.equal(mac('/Users/me', 'Pictures'), true);
});

test('Linux roots are / plus disks mounted outside the system folders', () => {
  const mounts = [
    '/dev/nvme0n1p2 / ext4 rw 0 0',
    'proc /proc proc rw 0 0',
    '/dev/nvme0n1p1 /boot/efi vfat rw 0 0',
    '/dev/nvme0n1p3 /home btrfs rw 0 0',
    'tmpfs /run/user/1000 tmpfs rw 0 0',
    '/dev/sdb1 /run/media/me/USB\\040Stick exfat rw 0 0',
    '/dev/sdc1 /mnt/archive ntfs3 rw 0 0',
    '/dev/loop3 /snap/core/1 squashfs ro 0 0',
    'server:/share /mnt/nas nfs4 rw 0 0',
  ].join('\n');
  assert.deepEqual(rootsFromMounts(mounts), ['/', '/home', '/run/media/me/USB Stick', '/mnt/archive', '/mnt/nas']);
});
