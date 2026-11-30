import os from 'node:os';

export interface NetAddress {
  address: string;
  /** Where the address is reachable from, in words a person would recognise. */
  label: string;
}

// Adapters other devices can't reach: WSL, Hyper-V's internal switch, Docker, VirtualBox and VMware host-only
// networks. A Hyper-V *external* switch (also "vEthernet (…)") carries the real network, so it is kept.
const VIRTUAL = /\bWSL\b|Default Switch|docker|vboxnet|VirtualBox|VMware|VMnet|^veth|^br-|^virbr/i;

/**
 * IPv4 addresses other devices might use to reach this computer, most useful first: the local network,
 * then VPNs such as Tailscale, then anything else. Loopback, link-local (169.254.x.x) and virtual
 * adapters are left out.
 */
export function networkAddresses(): NetAddress[] {
  const out: (NetAddress & { rank: number })[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL.test(name)) continue;
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      if (/tailscale/i.test(name) || isCgnat(a.address)) {
        out.push({ address: a.address, label: /tailscale/i.test(name) ? 'Tailscale' : `VPN (${name})`, rank: 1 });
      } else if (isPrivate(a.address)) {
        out.push({ address: a.address, label: `Local network (${name})`, rank: 0 });
      } else {
        out.push({ address: a.address, label: name, rank: 2 });
      }
    }
  }
  return out.sort((a, b) => a.rank - b.rank).map(({ address, label }) => ({ address, label }));
}

function octets(ip: string) {
  return ip.split('.').map(Number);
}

function isPrivate(ip: string) {
  const [a, b] = octets(ip);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** 100.64.0.0/10, used by Tailscale and carrier-grade NAT. */
function isCgnat(ip: string) {
  const [a, b] = octets(ip);
  return a === 100 && b >= 64 && b <= 127;
}

/** Whether an IP address (as a socket reports it) belongs to this computer: loopback or any of its adapters. */
export function isOwnAddress(ip: string): boolean {
  const addr = ip.replace(/^::ffff:/i, '').toLowerCase();
  if (addr === '::1' || addr.startsWith('127.')) return true;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.address.toLowerCase() === addr) return true;
  }
  return false;
}

export function isLoopbackHost(host: string) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
}
