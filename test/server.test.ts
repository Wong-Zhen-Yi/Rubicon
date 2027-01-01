import assert from 'node:assert/strict';
import { readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { ffmpegAvailable } from '../scripts/synthetic-media.ts';
import { api } from '../src/contracts/index.ts';
import { createServer } from '../src/server.ts';
import { fixture, selectedPair, send } from './fixture.ts';

test('fresh catalog, direct ranges, transcode, subtitle selection, and persisted progress', { skip: !await ffmpegAvailable() }, async (t) => {
  const { url, server, post, dataDir, folders, movies } = await fixture(t);
  const browse = await (await send(url, '/api/browse')).json();
  api['GET /api/browse'].response.validate(browse, '');
  const movie = browse.items.find((row: { title: string }) => row.title === 'The Long Orbit');
  const series = browse.items.find((row: { show: string }) => row.show === 'Signal Station');
  assert.equal(movie.year, 2001);
  assert.equal('file' in movie, false);
  assert.equal('root' in movie, false);
  assert.equal((await (await send(url, '/api/browse?q=contact')).json()).items[0].show, 'Signal Station');
  assert.equal((await (await send(url, '/api/browse?kind=movie')).json()).items.length, 2);
  const episodes = await (await send(url, '/api/series/' + series.series)).json();
  assert.deepEqual(episodes.episodes.map((episode: { episode: number }) => episode.episode), [1, 2]);

  const art = await send(url, '/api/items/' + movie.id + '/art');
  assert.equal(art.headers.get('content-type'), 'image/jpeg');
  assert.ok((await art.arrayBuffer()).byteLength > 1000);

  const direct = await post('/api/items/' + movie.id + '/play', {});
  assert.equal(direct.mode, 'direct');
  const range = await send(url, '/api/play/' + direct.id + '/direct', 'GET', undefined, { Range: 'bytes=0-63' });
  assert.equal(range.status, 206);
  assert.equal((await range.arrayBuffer()).byteLength, 64);
  await post('/api/items/' + movie.id + '/progress', { position: 3, duration: direct.duration, finished: false });

  const episode = episodes.episodes[0];
  const hls = await post('/api/items/' + episode.id + '/play', { start: 2 });
  assert.equal(hls.mode, 'transcode');
  assert.equal(hls.audio.length, 2);
  assert.equal(hls.offset, 2);
  const captions = await send(url, '/api/play/' + hls.id + '/subtitles/' + hls.subtitles[0].key);
  assert.equal(captions.status, 200);
  assert.match(await captions.text(), /00:00:00\.000 --> 00:00:03\.500/);
  const playlist = await send(url, '/api/play/' + hls.id + '/index.m3u8');
  assert.equal(playlist.status, 200, 'produces a playable HLS playlist');
  const manifest = await playlist.text();
  assert.match(manifest, /#EXT-X-MAP:URI="init.mp4"/);
  const segment = manifest.match(/^seg\d+\.m4s$/m)?.[0];
  assert.ok(segment);
  assert.ok((await (await send(url, '/api/play/' + hls.id + '/' + segment)).arrayBuffer()).byteLength > 1000);
  const alternate = await post('/api/items/' + episode.id + '/play', { audio: hls.audio[1].id });
  assert.equal(alternate.selected, hls.audio[1].id);
  const remux = await post('/api/items/' + episodes.episodes[1].id + '/play', {});
  assert.equal(remux.mode, 'remux');
  assert.match(await (await send(url, '/api/play/' + remux.id + '/index.m3u8')).text(), /#EXTINF:/);

  const moved = path.join(folders.movieDir, 'Removed temporarily.mkv.disabled');
  await rename(path.join(folders.movieDir, 'The Long Orbit.mp4'), moved);
  await rename(folders.privateDir, path.join(folders.movies, '.hidden-test-move'));
  const emptyScan = await send(url, '/api/libraries/' + movies.id + '/scan', 'POST', {});
  assert.equal(emptyScan.status, 409);
  assert.equal((await emptyScan.json()).code, 'SCAN_EMPTY');
  assert.equal((await (await send(url, '/api/items/' + movie.id)).json()).position, 3);
  await rename(moved, path.join(folders.movieDir, 'The Long Orbit.mp4'));

  await server.close();
  const reopened = await createServer({ dataDir, port: 0, host: '127.0.0.1' });
  try {
    const result = await (await send('http://127.0.0.1:' + reopened.port, '/api/browse')).json();
    assert.equal(result.resume[0].id, movie.id);
    assert.equal(result.resume[0].position, 3);
    assert.ok(!(await readdir(dataDir)).includes('library.db'));
  } finally {
    await reopened.close();
  }
});

test('single-use phone links, paired access, folder locks, and revocation', { skip: !await ffmpegAvailable() }, async (t) => {
  let now = Date.now();
  const { url, post } = await fixture(t, () => now);
  const invite = selectedPair(await post('/api/pair'));
  if (!invite) {
    t.skip('The host has no private network address for a phone link.');
    return;
  }
  const phone = invite.origin;
  const code = invite.hash.slice(1);
  assert.equal((await send(phone, '/api/browse')).status, 401);
  assert.equal((await send(phone, '/api/pair', 'POST')).status, 403);
  assert.equal((await send(url, '/api/pair', 'POST', undefined, { Origin: 'https://other.example' })).status, 403);
  now += 601_000;
  assert.equal((await send(phone, '/api/pair/redeem', 'POST', { code, name: 'Expired' })).status, 403);

  const fresh = selectedPair(await post('/api/pair'))!;
  const redeemed = await send(fresh.origin, '/api/pair/redeem', 'POST', { code: fresh.hash.slice(1), name: 'Test iPhone' });
  assert.equal(redeemed.status, 200);
  const cookie = redeemed.headers.get('set-cookie')!.split(';')[0];
  const paired = { Cookie: cookie };
  assert.equal((await send(fresh.origin, '/api/pair/redeem', 'POST', { code: fresh.hash.slice(1), name: 'One more' })).status, 403);
  assert.equal((await send(phone, '/api/libraries', 'GET', undefined, paired)).status, 403);
  const catalog = await (await send(phone, '/api/browse', 'GET', undefined, paired)).json();
  const locked = catalog.items.find((row: { title: string }) => row.title === 'Hidden Sample');
  const play = await send(phone, '/api/items/' + locked.id + '/play', 'POST', {}, paired);
  assert.equal(play.status, 200);
  const sid = (await play.json()).id;
  assert.equal((await send(phone, '/api/play/' + sid + '/direct')).status, 200, 'native player can omit a cookie');
  await post('/api/lock/folders', { item: locked.id, pin: '245678' });
  const hidden = await (await send(phone, '/api/browse?q=Hidden', 'GET', undefined, paired)).json();
  assert.equal(hidden.items.length, 0);
  assert.equal((await send(phone, '/api/play/' + sid + '/direct')).status, 404);
  assert.equal((await send(phone, '/api/items/' + locked.id + '/art', 'GET', undefined, paired)).status, 404);

  const agent = { ...paired, 'X-Rubicon-Agent': 'synthetic-test' };
  assert.equal((await send(phone, '/api/lock/unlock', 'POST', { pin: '245678' }, agent)).status, 403);
  assert.equal((await send(url, '/api/lock/reset', 'POST', { path: 'irrelevant' }, agent)).status, 403);
  const unlock = await send(phone, '/api/lock/unlock', 'POST', { pin: '245678' }, paired);
  assert.equal(unlock.status, 200);
  const unlocked = { Cookie: cookie + '; ' + unlock.headers.get('set-cookie')!.split(';')[0] };
  assert.equal((await send(phone, '/api/items/' + locked.id, 'GET', undefined, unlocked)).status, 200);
  assert.equal((await send(phone, '/api/items/' + locked.id, 'GET', undefined, { ...agent, ...unlocked })).status, 404);
  const { devices } = await (await send(url, '/api/devices')).json();
  assert.equal(devices[0].name, 'Test iPhone');
  assert.equal((await send(url, '/api/devices/' + devices[0].id, 'DELETE')).status, 200);
  assert.equal((await send(phone, '/api/browse', 'GET', undefined, unlocked)).status, 401);
});
