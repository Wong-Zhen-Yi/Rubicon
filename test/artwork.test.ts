import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ffmpegAvailable, seedFolders } from '../scripts/synthetic-media.ts';
import { createServer } from '../src/server.ts';
import { send } from './fixture.ts';

function fakeImage(label: string) {
  // Distinct non-empty payload so tests can verify exactly which artwork file was served.
  return Buffer.from('IMG:' + label);
}

test('artwork resolution handles casing, sidecar names, shared movie folders, and TV series vs episode scope', { skip: !await ffmpegAvailable() }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rubicon-art-'));
  const dataDir = path.join(root, 'data');
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await server?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });

  const seed = await seedFolders(path.join(root, 'seed'));
  const sampleVideo = path.join(seed.movieDir, 'The Long Orbit.mp4');

  const moviesRoot = path.join(root, 'movies');
  const tvRoot = path.join(root, 'tv');
  await mkdir(moviesRoot, { recursive: true });
  await mkdir(tvRoot, { recursive: true });

  // 1. Flat movie library root with a root-level folder.jpg that must NOT apply to movies in root.
  await copyFile(sampleVideo, path.join(moviesRoot, 'Root Alpha (2020).mp4'));
  await copyFile(sampleVideo, path.join(moviesRoot, 'Root Beta (2021).mp4'));
  await writeFile(path.join(moviesRoot, 'folder.jpg'), fakeImage('wrong-root-folder'));
  await writeFile(path.join(moviesRoot, 'Root Alpha (2020)-Thumb.JPG'), fakeImage('root-alpha-thumb'));

  // 2. Dedicated movie subfolder with mixed-case Poster.JPG.
  const dedicated = path.join(moviesRoot, 'Dedicated Film (2022)');
  await mkdir(dedicated, { recursive: true });
  await copyFile(sampleVideo, path.join(dedicated, 'film.mp4'));
  await writeFile(path.join(dedicated, 'Poster.JPG'), fakeImage('dedicated-poster'));

  // 3. Dedicated movie subfolder with folder-name-matching image.
  const namedFolder = path.join(moviesRoot, 'Folder Named (2023)');
  await mkdir(namedFolder, { recursive: true });
  await copyFile(sampleVideo, path.join(namedFolder, 'video.mp4'));
  await writeFile(path.join(namedFolder, 'Folder Named (2023).PNG'), fakeImage('folder-named-png'));

  // 4. Shared multi-movie subfolder with generic folder.jpg that must NOT override individual movies.
  const shared = path.join(moviesRoot, 'Sci-Fi');
  await mkdir(shared, { recursive: true });
  await copyFile(sampleVideo, path.join(shared, 'Shared One (2024).mp4'));
  await copyFile(sampleVideo, path.join(shared, 'Shared Two (2024).mp4'));
  await writeFile(path.join(shared, 'folder.jpg'), fakeImage('wrong-shared-folder'));
  await writeFile(path.join(shared, 'Shared One (2024)-poster.png'), fakeImage('shared-one-poster'));

  // 5. TV show with Show/Poster.JPG, Show/season01-poster.png, and Episode 1 -thumb.webp.
  const showDir = path.join(tvRoot, 'Starlight');
  const seasonDir = path.join(showDir, 'Season 01');
  await mkdir(seasonDir, { recursive: true });
  await copyFile(sampleVideo, path.join(seasonDir, 'Starlight S01E01 Pilot.mp4'));
  await copyFile(sampleVideo, path.join(seasonDir, 'Starlight S01E02 Signal.mp4'));
  await writeFile(path.join(showDir, 'Poster.JPG'), fakeImage('show-poster'));
  await writeFile(path.join(showDir, 'season01-poster.png'), fakeImage('season-01-poster'));
  await writeFile(path.join(seasonDir, 'Starlight S01E01 Pilot-thumb.webp'), fakeImage('ep1-thumb'));

  server = await createServer({ dataDir, port: 0, host: '127.0.0.1' });
  const url = 'http://127.0.0.1:' + server.port;
  const post = async (route: string, body: object) => {
    const res = await send(url, route, 'POST', body);
    assert.equal(res.status, 200, route);
    return res.json();
  };

  const movieLib = await post('/api/libraries', { name: 'Movies', kind: 'movie', root: moviesRoot });
  const tvLib = await post('/api/libraries', { name: 'TV', kind: 'tv', root: tvRoot });
  await post('/api/libraries/' + movieLib.id + '/scan', {});
  await post('/api/libraries/' + tvLib.id + '/scan', {});

  const browse = await (await send(url, '/api/browse')).json();
  const byTitle = (title: string) => {
    const found = browse.items.find((row: { title: string; show: string | null }) => (row.show ?? row.title) === title);
    assert.ok(found, 'expected ' + title);
    return found as { id: number; series: string | null };
  };

  const getArt = async (id: number, query = '') => {
    const res = await send(url, '/api/items/' + id + '/art' + query);
    assert.equal(res.status, 200, '/api/items/' + id + '/art' + query);
    return { type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
  };

  // Root Alpha picks its case-insensitive -Thumb.JPG sidecar.
  const rootAlpha = await getArt(byTitle('Root Alpha').id);
  assert.equal(rootAlpha.type, 'image/jpeg');
  assert.equal(rootAlpha.body.toString(), 'IMG:root-alpha-thumb');

  // Root Beta ignores root folder.jpg and falls back to FFmpeg frame extraction (valid JPEG).
  const rootBeta = await getArt(byTitle('Root Beta').id);
  assert.equal(rootBeta.type, 'image/jpeg');
  assert.notEqual(rootBeta.body.toString(), 'IMG:wrong-root-folder');
  assert.equal(rootBeta.body[0], 0xff);
  assert.equal(rootBeta.body[1], 0xd8);

  // Dedicated movie folder picks mixed-case Poster.JPG.
  const dedicatedArt = await getArt(byTitle('Dedicated Film').id);
  assert.equal(dedicatedArt.body.toString(), 'IMG:dedicated-poster');

  // Folder-named PNG is matched case-insensitively.
  const folderNamedArt = await getArt(byTitle('Folder Named').id);
  assert.equal(folderNamedArt.type, 'image/png');
  assert.equal(folderNamedArt.body.toString(), 'IMG:folder-named-png');

  // Shared multi-movie folder: Shared One picks its sidecar, Shared Two ignores folder.jpg and uses FFmpeg.
  const sharedOne = await getArt(byTitle('Shared One').id);
  assert.equal(sharedOne.type, 'image/png');
  assert.equal(sharedOne.body.toString(), 'IMG:shared-one-poster');
  const sharedTwo = await getArt(byTitle('Shared Two').id);
  assert.equal(sharedTwo.type, 'image/jpeg');
  assert.notEqual(sharedTwo.body.toString(), 'IMG:wrong-shared-folder');
  assert.equal(sharedTwo.body[0], 0xff);
  assert.equal(sharedTwo.body[1], 0xd8);

  // TV show: series scope prefers Show/Poster.JPG; episode 1 item scope prefers ep1-thumb.webp;
  // episode 2 item scope falls back to Show/season01-poster.png.
  const starlight = byTitle('Starlight');
  const series = await (await send(url, '/api/series/' + starlight.series)).json();
  const [ep1, ep2] = series.episodes as Array<{ id: number }>;

  const showArt = await getArt(ep1.id, '?scope=series');
  assert.equal(showArt.type, 'image/jpeg');
  assert.equal(showArt.body.toString(), 'IMG:show-poster');

  const ep1Art = await getArt(ep1.id);
  assert.equal(ep1Art.type, 'image/webp');
  assert.equal(ep1Art.body.toString(), 'IMG:ep1-thumb');

  const ep2Art = await getArt(ep2.id);
  assert.equal(ep2Art.type, 'image/png');
  assert.equal(ep2Art.body.toString(), 'IMG:season-01-poster');
});
