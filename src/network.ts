import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

export interface NetAddress {
  address: string;
  /** Where the address is reachable from, in words a person would recognise. */
  label: string;
  tailscale: boolean;
}

// Adapters other devices can't reach: WSL, Hyper-V's internal switch, Docker, VirtualBox, VMware host-only
// networks, and macOS peer-to-peer / internal interfaces (AWDL, Low-Latency WLAN, Apple USB/Thunderbolt bridges).
// A Hyper-V *external* switch (also "vEthernet (…)") carries the real network, so it is kept.
const VIRTUAL = /\bWSL\b|Default Switch|docker|vboxnet|VirtualBox|VMware|VMnet|^veth|^br-|^virbr|^awdl|^llw|^anpi|^ap\d|^bridge\d|^gif\d|^stf\d|^XHC/i;

function isTailscaleAdapter(name: string, address: string, platform: NodeJS.Platform = process.platform): boolean {
  if (/tailscale/i.test(name)) return true;
  // On macOS, Tailscale uses a utun* interface with a CGNAT 100.64.0.0/10 address.
  return platform === 'darwin' && /^utun\d+$/i.test(name) && isTailnetPeer(address);
}

/**
 * IPv4 addresses other devices might use to reach this computer, most useful first: the local network,
 * then VPNs such as Tailscale, then anything else. Loopback, link-local (169.254.x.x) and virtual
 * adapters are left out.
 */
export function networkAddresses(): NetAddress[] {
  const metrics = defaultRouteMetrics();
  const out: (NetAddress & { rank: number; metric: number })[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL.test(name)) continue;
    const metric = metrics.get(name) ?? Number.MAX_SAFE_INTEGER;
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const tailscale = isTailscaleAdapter(name, a.address);
      const route = { address: a.address, tailscale, metric };
      if (tailscale || isCgnat(a.address)) {
        out.push({ ...route, label: tailscale ? 'Tailscale' : `VPN (${name})`, rank: 1 });
      } else if (isPrivate(a.address)) {
        out.push({ ...route, label: `Local network (${name})`, rank: 0 });
      } else {
        out.push({ ...route, label: name, rank: 2 });
      }
    }
  }
  return out.sort((a, b) => a.rank - b.rank || a.metric - b.metric).map(({ address, label, tailscale }) => ({ address, label, tailscale }));
}

/** Prefer primary network interfaces: kernel IPv4 route metric on Linux, en0/en1/... order on macOS. */
function defaultRouteMetrics(): Map<string, number> {
  const metrics = new Map<string, number>();
  if (process.platform === 'darwin') {
    for (const name of Object.keys(os.networkInterfaces())) {
      const m = /^en(\d+)$/.exec(name);
      if (m) metrics.set(name, Number(m[1]));
    }
    return metrics;
  }
  if (process.platform !== 'linux') return metrics;
  try {
    const rows = fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1);
    for (const row of rows) {
      const [name, destination, , flags, , , rawMetric, mask] = row.trim().split(/\s+/);
      if (destination !== '00000000' || mask !== '00000000' || !(parseInt(flags, 16) & 1)) continue;
      const metric = Number(rawMetric);
      if (Number.isFinite(metric) && metric < (metrics.get(name) ?? Infinity)) metrics.set(name, metric);
    }
  } catch {
    // Interface enumeration still works when procfs is unavailable.
  }
  return metrics;
}

function octets(ip: string) {
  return ip.split('.').map(Number);
}

export function isPrivate(ip: string) {
  const [a, b] = octets(ip);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** 100.64.0.0/10, used by Tailscale and carrier-grade NAT. */
export function isCgnat(ip: string) {
  const [a, b] = octets(ip);
  return a === 100 && b >= 64 && b <= 127;
}

/** Addresses safe to put on a pairing QR/link: private LAN or Tailscale/CGNAT, never a public IP. */
export function isPairingAddress(ip: string) {
  return isPrivate(ip) || isCgnat(ip);
}

const IFACE_CACHE_TTL_MS = 5_000;
let ifaceCache: { at: number; fn: typeof os.networkInterfaces; own: Set<string>; tailscale: Set<string> } | null = null;

/** Drop cached network interface address sets (for tests or manual refresh). */
export function clearNetworkCache() {
  ifaceCache = null;
}

function cachedInterfaceSets() {
  const nowMs = Date.now();
  const fn = os.networkInterfaces;
  if (ifaceCache && ifaceCache.fn === fn && nowMs >= ifaceCache.at && nowMs - ifaceCache.at < IFACE_CACHE_TTL_MS) {
    return ifaceCache;
  }
  const own = new Set<string>();
  const tailscale = new Set<string>();
  for (const [name, list] of Object.entries(fn())) {
    for (const a of list ?? []) {
      own.add(a.address.toLowerCase());
      if (a.family === 'IPv4' && isCgnat(a.address) && isTailscaleAdapter(name, a.address)) tailscale.add(a.address);
    }
  }
  ifaceCache = { at: nowMs, fn, own, tailscale };
  return ifaceCache;
}

/** Whether an IP address (as a socket reports it) belongs to this computer: loopback or any of its adapters. */
export function isOwnAddress(ip: string): boolean {
  const addr = ip.replace(/^::ffff:/i, '').toLowerCase();
  if (addr === '::1' || addr.startsWith('127.')) return true;
  return cachedInterfaceSets().own.has(addr);
}

/** This computer's own Tailscale IPv4 addresses. */
export function tailscaleAddresses(): Set<string> {
  return cachedInterfaceSets().tailscale;
}

/**
 * Whether an IPv4 address can only be a Tailscale peer. Tailscale's firewall drops 100.64.0.0/10 sources that do
 * not arrive on its interface, except 100.115.92.0/23 (ChromeOS), which is excluded here. IPv6 has no such rule.
 */
export function isTailnetPeer(ip: string): boolean {
  const addr = ip.replace(/^::ffff:/i, '');
  if (!net.isIPv4(addr) || !isCgnat(addr)) return false;
  const [, b, c] = octets(addr);
  return !(b === 115 && (c === 92 || c === 93));
}

export function isLoopbackHost(host: string) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
}
