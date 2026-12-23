import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { test } from 'node:test';
import { clearNetworkCache, isPairingAddress, isTailnetPeer, networkAddresses, tailscaleAddresses } from '../src/network.ts';

test('Linux network addresses prefer local adapters in route metric order', { skip: process.platform !== 'linux' }, (t) => {
  const address = (address: string): os.NetworkInterfaceInfoIPv4 => ({
    address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null,
  });
  t.mock.method(os, 'networkInterfaces', () => ({
    eth0: [address('10.77.0.1')],
    wlan0: [address('192.168.1.5')],
    tailscale0: [address('100.64.0.10')],
    eth1: [address('203.0.113.9')],
  }));
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...[file, options]: Parameters<typeof read>) => file === '/proc/net/route'
    ? 'Iface Destination Gateway Flags RefCnt Use Metric Mask\n'
      + 'eth0 00000000 02004D0A 0003 0 0 25000 00000000\n'
      + 'wlan0 00000000 FE01A8C0 0003 0 0 100 00000000\n'
    : read(file, options));

  assert.deepEqual(networkAddresses().map(({ address }) => address), ['192.168.1.5', '10.77.0.1', '100.64.0.10', '203.0.113.9']);
  assert.deepEqual(
    networkAddresses().filter((a) => isPairingAddress(a.address)).map(({ address }) => address),
    ['192.168.1.5', '10.77.0.1', '100.64.0.10'],
  );
});

test('pairing addresses reject public IPs', () => {
  assert.equal(isPairingAddress('192.168.1.5'), true);
  assert.equal(isPairingAddress('10.0.0.1'), true);
  assert.equal(isPairingAddress('100.64.0.10'), true);
  assert.equal(isPairingAddress('203.0.113.9'), false);
  assert.equal(isPairingAddress('8.8.8.8'), false);
});

test('tailnet trust only accepts Tailscale IPv4 peers and this computer\'s Tailscale addresses', (t) => {
  for (const ip of ['100.64.0.1', '100.86.1.2', '::ffff:100.127.255.254']) assert.equal(isTailnetPeer(ip), true, ip);
  for (const ip of ['100.115.92.5', '100.115.93.1', '100.63.0.1', '100.128.0.1', '192.168.1.5', '127.0.0.1', 'fd7a:115c:a1e0::1', ''])
    assert.equal(isTailnetPeer(ip), false, ip);
  const v4 = (address: string): os.NetworkInterfaceInfoIPv4 => ({
    address, family: 'IPv4', internal: false, netmask: '255.255.255.255', mac: '', cidr: null,
  });
  t.mock.method(os, 'networkInterfaces', () => ({ tailscale0: [v4('100.64.0.10')], eth0: [v4('100.64.0.11'), v4('10.0.0.2')] }));
  clearNetworkCache();
  assert.deepEqual([...tailscaleAddresses()], ['100.64.0.10']);
});

test('macOS network detection recognizes utun Tailscale, filters Apple virtual adapters, and orders en0 first', { skip: process.platform !== 'darwin' }, (t) => {
  const v4 = (address: string): os.NetworkInterfaceInfoIPv4 => ({
    address, family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null,
  });
  t.mock.method(os, 'networkInterfaces', () => ({
    awdl0: [v4('10.0.0.99')],
    bridge100: [v4('192.168.64.1')],
    en2: [v4('10.0.0.5')],
    en0: [v4('192.168.1.20')],
    utun4: [v4('100.90.12.34')],
  }));
  clearNetworkCache();
  assert.deepEqual([...tailscaleAddresses()], ['100.90.12.34']);
  const addrs = networkAddresses();
  assert.deepEqual(addrs, [
    { address: '192.168.1.20', label: 'Local network (en0)', tailscale: false },
    { address: '10.0.0.5', label: 'Local network (en2)', tailscale: false },
    { address: '100.90.12.34', label: 'Tailscale', tailscale: true },
  ]);
});
