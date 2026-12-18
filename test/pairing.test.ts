import { cleanupStack } from './cleanup.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { Auth } from '../src/auth.ts';
import { openDb } from '../src/db.ts';
import { deviceName, formatCode, normalize, Pairing } from '../src/pairing.ts';
import { qrEncode, qrRows } from '../src/qr.ts';

test('QR codes pick the smallest version that fits', () => {
  assert.equal(qrEncode('hi').length, 21); // Version 1
  assert.equal(qrEncode('http://192.168.1.6:8420/#/pair/ABCDEFGH').length, 29); // 39 bytes: version 3
  assert.equal(qrEncode('x'.repeat(2331)).length, 177); // Version 40, the largest
  assert.throws(() => qrEncode('x'.repeat(2332)), /too long/);
});

test('QR codes have finder patterns, timing lines and the dark module', () => {
  const rows = qrRows('http://example.test/');
  const n = rows.length;
  for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    assert.equal(rows[y].slice(x, x + 7), '1111111');
    assert.equal(rows[y + 1].slice(x, x + 7), '1000001');
    assert.equal(rows[y + 2].slice(x, x + 7), '1011101');
  }
  for (let i = 8; i < n - 8; i++) {
    assert.equal(rows[6][i], i % 2 === 0 ? '1' : '0');
    assert.equal(rows[i][6], i % 2 === 0 ? '1' : '0');
  }
  assert.equal(rows[n - 8][8], '1');
});

test('pairing codes are permanent, persist across restarts, and can be replaced', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rubicon-pairing-db-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });

  const dbFile = path.join(dir, 'library.db');
  const db1 = openDb(dbFile);
  const p1 = new Pairing(db1);
  const a = p1.current();
  assert.match(a.code, /^[2-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(p1.current().code, a.code, 'calling current() reuses the permanent code');
  assert.equal(p1.redeem(formatCode(a.code).toLowerCase(), undefined), 'A device');
  assert.ok(p1.find(a.code)!.pairedAt);

  // Even a year later and after a server restart, the same permanent link still works.
  t.mock.timers.tick(365 * 24 * 60 * 60_000);
  db1.close();

  const db2 = openDb(dbFile);
  const p2 = new Pairing(db2);
  assert.equal(p2.current().code, a.code);
  assert.equal(p2.redeem(a.code, 'Firefox on Linux'), 'Firefox on Linux');

  // Rotating replaces the permanent code and stops the old one from working.
  const b = p2.rotate();
  assert.notEqual(b.code, a.code);
  assert.equal(p2.find(a.code), null);
  assert.throws(() => p2.redeem(a.code, undefined), /invalid/);
  assert.equal(p2.redeem(b.code, undefined), 'A device');
  db2.close();
});

test('wrong codes are rate limited', () => {
  const p = new Pairing();
  for (let i = 0; i < 30; i++) assert.throws(() => p.redeem('WRONGCODE', undefined), /invalid/);
  const good = p.create();
  assert.throws(() => p.redeem(good.code, undefined), /Too many/);
});

test('codes are normalised and devices named', () => {
  assert.equal(normalize(' abcd-efgh '), 'ABCDEFGH');
  assert.equal(deviceName('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'), 'Chrome on Android');
  assert.equal(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge on Windows');
  assert.equal(deviceName(undefined), 'A device');
});

test('the web and tray pairing codes default to Tailscale when available', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rubicon-pairing-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const address = (address: string): os.NetworkInterfaceInfoIPv4 => ({
    address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null,
  });
  const lan = '192.168.1.5';
  const tailscale = '100.64.0.10';
  const vpn = '100.80.0.10';
  const interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
    Ethernet: [address(lan)],
    VPN: [address(vpn)],
    tailscale0: [address(tailscale)],
  };
  t.mock.method(os, 'networkInterfaces', () => interfaces);
  const controlToken = 'pairing-test-control';
  const app = await startServer({ dataDir, port: 0, host: '0.0.0.0', quiet: true, controlToken });

  async function pairingHosts(route: string, host: string) {
    const req = http.request({
      hostname: '127.0.0.1', port: app.port, path: route, method: 'POST',
      headers: { Host: `${host}:${app.port}`, 'X-Requested-With': 'rubicon', Authorization: `Bearer ${controlToken}` },
    });
    const started = once(req, 'response');
    req.end();
    const [res] = await started;
    assert.equal(res.statusCode, 200);
    let body = '';
    for await (const chunk of res.setEncoding('utf8')) body += chunk;
    const { links } = JSON.parse(body) as { links: { url: string }[] };
    return links.map(({ url }) => new URL(url).hostname);
  }

  try {
    assert.deepEqual(await pairingHosts('/api/pair', lan), [tailscale, lan, vpn]);
    assert.deepEqual(await pairingHosts('/api/control/pair', '127.0.0.1'), [tailscale, lan, vpn]);

    delete interfaces.tailscale0;
    assert.deepEqual(await pairingHosts('/api/pair', lan), [lan, vpn]);
    assert.deepEqual(await pairingHosts('/api/control/pair', '127.0.0.1'), [lan, vpn]);
  } finally {
    await app.close();
  }
});

test('paired devices stay paired however long they go unused', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rubicon-device-ttl-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });

  const db = openDb(path.join(dir, 'library.db'));
  cleanup.defer(() => db.close());
  const auth = new Auth(db);
  const { token } = auth.pairDevice('Safari on iPhone');
  assert.equal(auth.deviceForToken(token)?.name, 'Safari on iPhone');
  assert.equal(auth.devices().length, 1);

  // A phone left alone for months must not fall back to the pairing code screen.
  t.mock.timers.tick(180 * 24 * 60 * 60_000);
  assert.equal(auth.devices().length, 1);
  assert.equal(auth.deviceForToken(token)?.name, 'Safari on iPhone');

  // Only removing it in Settings unpairs it.
  auth.removeDevice(auth.devices()[0].id);
  assert.equal(auth.deviceForToken(token), null);
});

test('pairing explains why no QR address is available', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rubicon-pairing-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  t.mock.method(os, 'networkInterfaces', () => ({}));

  for (const [host, message] of [
    ['127.0.0.1', /RUBICON_HOST=0\.0\.0\.0/],
    ['0.0.0.0', /Connect this computer to a network/],
  ] as const) {
    const app = await startServer({ dataDir: path.join(tmp, host), port: 0, host, quiet: true });
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/api/pair`, {
        method: 'POST', headers: { 'X-Requested-With': 'rubicon' },
      });
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, message);
    } finally {
      await app.close();
    }
  }
});
