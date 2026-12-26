// What a paired device may do, and what the server keeps of its sign-in.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Auth, tokenKey } from '../src/auth.ts';
import { openDb } from '../src/db.ts';
import { startServer } from '../src/main.ts';
import { cleanupStack } from './cleanup.ts';

const posix = process.platform !== 'win32';

test('a paired device watches, and manages the server only where it was allowed to', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-access-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const type of ['Movies', 'Photos', 'Models']) fs.mkdirSync(path.join(tmp, 'media', type), { recursive: true });
  const movie = path.join(tmp, 'media', 'Movies', 'Test Movie (2001)', 'Test Movie (2001).mp4');
  fs.mkdirSync(path.dirname(movie));
  fs.writeFileSync(movie, '');
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true, controlToken: 'tray' });
  cleanup.defer(() => app.close());

  /** From this computer without a cookie; from the paired device it belongs to with one. */
  async function call(route: string, cookie?: string, body?: unknown) {
    const [method, url] = route.split(' ');
    app.store.update({ trustLocal: !cookie });
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}${url}`, {
        method,
        headers: { 'X-Requested-With': 'test', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text), cookie: res.headers.get('set-cookie')?.split(';')[0] };
    } finally {
      app.store.update({ trustLocal: true });
    }
  }
  async function pair() {
    const { code } = await (await fetch(`http://127.0.0.1:${app.port}/api/control/pair`, {
      method: 'POST', headers: { Authorization: 'Bearer tray', 'Content-Type': 'application/json' }, body: '{}',
    })).json();
    const { json, cookie } = await call('POST /api/pair/redeem', undefined, { code });
    return { id: json.device.id as number, cookie: cookie! };
  }

  const libs: number[] = [];
  for (const [name, type] of [['Movies', 'movies'], ['Photos', 'photos'], ['Models', 'models']]) {
    libs.push((await call('POST /api/libraries', undefined, { name, type, paths: [path.join(tmp, 'media', name)] })).json.id);
  }
  await app.scanner.idle();
  const mount = (await call('POST /api/fs/mounts', undefined, { path: tmp })).json.id;
  const [phone, tablet] = [await pair(), await pair()];
  const at = encodeURIComponent(tmp);

  // Requests that manage the server. A new one belongs here.
  const managing: [string, unknown?][] = [
    [`GET /api/fs?path=${at}`], [`GET /api/fs/search?path=${at}&q=test`], ['GET /api/fs/locations'], ['GET /api/fs/mounts'],
    ['POST /api/fs/mounts', { path: tmp }], [`DELETE /api/fs/mounts/${mount}`],
    ['POST /api/libraries', { name: 'More', type: 'movies', paths: [tmp] }],
    [`PUT /api/libraries/${libs[0]}`, { name: 'Renamed', paths: [path.join(tmp, 'media', 'Movies')] }],
    [`POST /api/libraries/${libs[0]}/scan`, { confirmEmpty: true }],
    [`DELETE /api/libraries/${libs[0]}`], [`DELETE /api/devices/${tablet.id}`],
    ['GET /api/settings'], ['PUT /api/settings', { maxTranscodes: 1 }],
    ['POST /api/lock/folders', { path: path.dirname(movie), pin: '480719' }],
    ['PUT /api/updates', { automatic: false }], ['POST /api/updates/check'], ['POST /api/translate'],
  ];
  const own = [`PUT /api/devices/${phone.id}`, { canManage: true }] as const;

  for (const [route, body] of managing) {
    const res = await call(route, phone.cookie, body);
    assert.equal(res.status, 403, `${route}: ${res.text}`);
    assert.equal(res.json.code, 'NOT_MANAGER', route);
    assert.ok(!res.text.includes(tmp), route);
  }
  assert.equal((await call(own[0], phone.cookie, own[1])).status, 403, 'a device cannot allow itself');
  assert.equal((await call('GET /api/libraries')).json.length, 3);
  assert.equal((await call('GET /api/devices')).json.length, 2);

  // Watching works, and says nothing about where the files are.
  const watching = [
    'GET /api/me', 'GET /api/libraries', 'GET /api/home', 'GET /api/search?q=test', 'GET /api/scan', 'GET /api/devices', 'GET /api/updates',
    ...libs.map((id) => `GET /api/libraries/${id}`), `GET /api/libraries/${libs[1]}/photos`, `GET /api/libraries/${libs[2]}/models`,
    `POST /api/libraries/${libs[0]}/scan`,
  ];
  for (const route of watching) {
    const res = await call(route, phone.cookie);
    assert.equal(res.status, 200, `${route}: ${res.text}`);
    assert.ok(!res.text.includes(JSON.stringify(tmp).slice(1, -1)), `${route} shows a folder of the server`);
  }
  await app.scanner.idle();
  assert.equal((await call('GET /api/me', phone.cookie)).json.canManage, false);
  assert.deepEqual((await call('GET /api/libraries')).json[1].paths, [path.join(tmp, 'media', 'Movies')], 'this computer still sees folders');

  // Allowed on the server's computer, it can; and can no longer once that is taken back.
  assert.equal((await call(own[0], undefined, own[1])).status, 200);
  assert.equal((await call('GET /api/me', phone.cookie)).json.canManage, true);
  assert.equal((await call('GET /api/fs/locations', phone.cookie)).status, 200);
  assert.equal((await call('PUT /api/settings', phone.cookie, { maxTranscodes: 2 })).status, 200);
  assert.equal((await call(`PUT /api/devices/${tablet.id}`, phone.cookie, { canManage: true })).status, 403, 'nor can it allow others');
  assert.equal((await call(own[0], undefined, { canManage: false })).status, 200);
  assert.equal((await call('PUT /api/settings', phone.cookie, { maxTranscodes: 3 })).status, 403);
  assert.equal(app.store.config.maxTranscodes, 2);

  // Any device can unpair itself.
  assert.equal((await call(`DELETE /api/devices/${tablet.id}`, tablet.cookie)).status, 200);
  assert.equal((await call('GET /api/me', tablet.cookie)).status, 401);

  // The cookie works; what the server keeps of it doesn't.
  const token = decodeURIComponent(phone.cookie.split('=')[1]);
  const kept = (app.db.prepare('SELECT token FROM sessions').all() as { token: string }[]).map((r) => r.token);
  assert.deepEqual(kept, [tokenKey(token)]);
  assert.equal((await call('GET /api/me', `rubicon_session=${kept[0]}`)).status, 401);
  if (posix) {
    for (const f of ['library.db', 'library.db-wal']) assert.equal(fs.statSync(path.join(tmp, 'data', f)).mode & 0o077, 0, f);
  }
});

test('upgrading keeps devices paired and leaves no usable sign-in in the data folder', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-access-db-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'library.db');
  const tokens = Array.from({ length: 40 }, (_, i) => `made-up-token-${i}-${'x'.repeat(24)}`);

  // As version 5 left it, beside a snapshot from an earlier upgrade.
  openDb(file).close();
  const old = new DatabaseSync(file);
  old.exec('ALTER TABLE sessions DROP COLUMN can_manage; PRAGMA user_version = 5');
  old.exec("INSERT INTO users (id, username, password_hash, is_admin, created_at) VALUES (1, 'household', '!', 1, 1)");
  old.exec("INSERT INTO libraries (id, name, type, paths, created_at) VALUES (7, 'Movies', 'movies', '[]', 1)");
  const add = old.prepare('INSERT INTO sessions (token, user_id, created_at, last_seen, device) VALUES (?, 1, 5, 6, ?)');
  tokens.forEach((token, i) => add.run(token, `Phone ${i}`));
  old.close();
  const earlier = path.join(tmp, 'library.db.bak-v3-1700000000000');
  fs.copyFileSync(file, earlier);
  if (posix) for (const f of [file, earlier]) fs.chmodSync(f, 0o644);
  fs.writeFileSync(path.join(tmp, 'library.db.bak-mine'), 'a copy someone made by hand');

  const db = openDb(file);
  cleanup.defer(() => db.close());
  const auth = new Auth(db);
  tokens.forEach((token, i) => {
    const device = auth.deviceForToken(token)!;
    assert.deepEqual([device.name, device.pairedAt, device.canManage], [`Phone ${i}`, 5, false]);
  });
  assert.equal(tokenKey(tokens[0]), createHash('sha256').update(tokens[0]).digest('hex'));

  const names = fs.readdirSync(tmp);
  const backups = names.filter((f) => /\.bak-v\d+-\d+$/.test(f));
  assert.equal(backups.length, 2);
  for (const name of names) {
    assert.ok(!fs.readFileSync(path.join(tmp, name)).includes('made-up-token'), `${name} still holds a token`);
    if (posix && name !== 'library.db.bak-mine') assert.equal(fs.statSync(path.join(tmp, name)).mode & 0o077, 0, name);
  }
  assert.equal(fs.readFileSync(path.join(tmp, 'library.db.bak-mine'), 'utf8'), 'a copy someone made by hand');
  for (const name of backups) {
    const backup = new DatabaseSync(path.join(tmp, name));
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM libraries').get()!.n, 1, 'the rest of a backup is kept');
    backup.close();
  }
});
