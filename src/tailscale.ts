// Tailscale integration & multi-system drive sync for Rubicon.
// Discovers systems on the user's Tailscale network (`tailscale status --json`),
// syncs mounted/system drives across all connected Rubicon instances, and lets
// users browse remote system drives while strictly honoring PIN-locked folders.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isCgnat, isTailnetPeer, tailscaleAddresses } from './network.ts';

export interface SyncedDrive {
  peerId: string;
  peerName: string;
  peerIp: string;
  peerPort: number;
  peerOs: string;
  name: string;
  path: string;
  kind: 'root' | 'mount';
  online: boolean;
  lastSyncedAt: string;
}

export interface TailscalePeerInfo {
  id: string;
  name: string;
  dnsName: string;
  ip: string;
  os: string;
  online: boolean;
  self: boolean;
  manual?: boolean;
  rubiconReachable: boolean;
  rubiconPort: number;
  drives: SyncedDrive[];
  lastSyncedAt: string | null;
  error?: string;
}

export interface ManualTailscalePeer {
  id: string;
  name: string;
  address: string;
  port: number;
  addedAt: string;
}

export interface TailscaleConfigFile {
  version: 1;
  trustTailnet: boolean;
  syncDrives: boolean;
  peerPort: number;
  manualPeers: ManualTailscalePeer[];
  cachedPeers: TailscalePeerInfo[];
  lastSyncedAt: string | null;
}

export interface TailscaleStatusSnapshot {
  installed: boolean;
  running: boolean;
  enabled: boolean;
  localOnly: boolean;
  tailnetName: string | null;
  selfName: string;
  selfDnsName: string | null;
  selfIps: string[];
  trustTailnet: boolean;
  trustTailnetSaved: boolean;
  trustTailnetEnv: boolean;
  syncDrives: boolean;
  peerPort: number;
  lastSyncedAt: string | null;
  peers: TailscalePeerInfo[];
  syncedDrives: SyncedDrive[];
}

export interface SharedSystemPayload {
  systemName: string;
  platform: string;
  port: number;
  drives: { name: string; path: string; kind: 'root' | 'mount' }[];
}

const DEFAULT_PEER_PORT = 8420;

function findOnPath(name: string): string | null {
  const pathEnv = process.env.PATH ?? '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

export function findTailscaleBinary(): string | null {
  if (process.env.RUBICON_TAILSCALE_PATH) {
    try {
      if (fs.statSync(process.env.RUBICON_TAILSCALE_PATH).isFile()) return process.env.RUBICON_TAILSCALE_PATH;
    } catch {}
  }
  const onPath = findOnPath('tailscale');
  if (onPath) return onPath;
  const fallbacks = process.platform === 'win32'
    ? ['C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe']
    : process.platform === 'darwin'
      ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
      : ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
  for (const p of fallbacks) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

function runTailscaleStatus(bin: string, timeoutMs = 4000): Promise<any | null> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (val: any | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const child = spawn(bin, ['status', '--json'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(null);
    }, timeoutMs);
    timer.unref();
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0 || !stdout.trim()) return finish(null);
      try {
        finish(JSON.parse(stdout));
      } catch {
        finish(null);
      }
    });
  });
}

function httpGetJson<T>(url: string, timeoutMs = 2500): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: T | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    try {
      const req = http.get(url, {
        timeout: timeoutMs,
        headers: {
          'X-Requested-With': 'rubicon-tailscale-sync',
          Accept: 'application/json',
        },
      }, (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          res.resume();
          return finish(null);
        }
        let body = '';
        res.setEncoding('utf8').on('data', (d) => {
          if (body.length < 2 * 1024 * 1024) body += d;
        });
        res.on('end', () => {
          try {
            finish(JSON.parse(body) as T);
          } catch {
            finish(null);
          }
        });
      });
      req.on('error', () => finish(null));
      req.on('timeout', () => {
        req.destroy();
        finish(null);
      });
    } catch {
      finish(null);
    }
  });
}

function defaultConfig(): TailscaleConfigFile {
  return {
    version: 1,
    trustTailnet: false,
    syncDrives: true,
    peerPort: DEFAULT_PEER_PORT,
    manualPeers: [],
    cachedPeers: [],
    lastSyncedAt: null,
  };
}

export function isTailnetTrustSaved(dataDir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'tailscale.json'), 'utf8');
    return (JSON.parse(raw) as { trustTailnet?: unknown }).trustTailnet === true;
  } catch {
    return false;
  }
}

export class TailscaleManager {
  readonly file: string;
  private cfg: TailscaleConfigFile;
  private syncing: Promise<TailscaleStatusSnapshot> | null = null;
  private daemonCache: { at: number; data: any | null; installed: boolean } = { at: 0, data: null, installed: false };
  private readonly ownPort: number;
  private readonly localOnly: boolean;

  constructor(dataDir: string, opts: { host?: string; port?: number } = {}) {
    this.file = path.join(dataDir, 'tailscale.json');
    this.ownPort = typeof opts.port === 'number' && opts.port > 0 ? opts.port : DEFAULT_PEER_PORT;
    const host = (opts.host ?? '').trim().toLowerCase();
    this.localOnly = host === '127.0.0.1' || host === '::1' || host === 'localhost';
    this.cfg = this.load();
  }

  private load(): TailscaleConfigFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<TailscaleConfigFile>;
      return {
        version: 1,
        trustTailnet: raw.trustTailnet === true,
        syncDrives: raw.syncDrives !== false,
        peerPort: typeof raw.peerPort === 'number' && raw.peerPort >= 1 && raw.peerPort <= 65535 ? Math.round(raw.peerPort) : DEFAULT_PEER_PORT,
        manualPeers: Array.isArray(raw.manualPeers) ? raw.manualPeers : [],
        cachedPeers: Array.isArray(raw.cachedPeers) ? raw.cachedPeers : [],
        lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : null,
      };
    } catch {
      return defaultConfig();
    }
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.cfg, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }

  private async queryDaemon(force = false): Promise<{ installed: boolean; data: any | null }> {
    const now = Date.now();
    if (!force && now - this.daemonCache.at < 8_000) {
      return { installed: this.daemonCache.installed, data: this.daemonCache.data };
    }
    const bin = findTailscaleBinary();
    if (!bin) {
      this.daemonCache = { at: now, installed: false, data: null };
      return { installed: false, data: null };
    }
    const data = await runTailscaleStatus(bin);
    this.daemonCache = { at: now, installed: true, data };
    return { installed: true, data };
  }

  private collectPeers(daemonData: any | null): {
    running: boolean;
    tailnetName: string | null;
    selfName: string;
    selfDnsName: string | null;
    selfIps: string[];
    peers: TailscalePeerInfo[];
  } {
    const selfIpsSet = new Set<string>([...tailscaleAddresses()]);
    let selfName = os.hostname();
    let selfDnsName: string | null = null;
    let tailnetName: string | null = null;
    let running = selfIpsSet.size > 0;

    const cachedById = new Map(this.cfg.cachedPeers.map((p) => [p.id, p]));
    const peersByIp = new Map<string, TailscalePeerInfo>();

    if (daemonData && typeof daemonData === 'object') {
      const state = String(daemonData.BackendState || '');
      running = state === 'Running' || selfIpsSet.size > 0;
      if (typeof daemonData.CurrentTailnet?.Name === 'string' && daemonData.CurrentTailnet.Name) {
        tailnetName = daemonData.CurrentTailnet.Name;
      }
      if (daemonData.Self) {
        if (typeof daemonData.Self.HostName === 'string' && daemonData.Self.HostName) selfName = daemonData.Self.HostName;
        if (typeof daemonData.Self.DNSName === 'string' && daemonData.Self.DNSName) {
          selfDnsName = daemonData.Self.DNSName.replace(/\.$/, '');
        }
        if (Array.isArray(daemonData.Self.TailscaleIPs)) {
          for (const ip of daemonData.Self.TailscaleIPs) {
            if (typeof ip === 'string' && isCgnat(ip)) selfIpsSet.add(ip);
          }
        }
      }
      if (daemonData.Peer && typeof daemonData.Peer === 'object') {
        for (const [key, raw] of Object.entries<any>(daemonData.Peer)) {
          if (!raw || typeof raw !== 'object') continue;
          const ips: string[] = Array.isArray(raw.TailscaleIPs) ? raw.TailscaleIPs : [];
          const ipv4 = ips.find((ip) => typeof ip === 'string' && isTailnetPeer(ip));
          if (!ipv4) continue;
          const id = `ts_${String(raw.ID || key).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || ipv4.replace(/\./g, '_')}`;
          const prev = cachedById.get(id);
          const dns = typeof raw.DNSName === 'string' ? raw.DNSName.replace(/\.$/, '') : '';
          const name = String(raw.HostName || dns.split('.')[0] || ipv4);
          const online = Boolean(raw.Online);
          peersByIp.set(ipv4, {
            id,
            name,
            dnsName: dns,
            ip: ipv4,
            os: String(raw.OS || 'unknown'),
            online,
            self: false,
            rubiconReachable: prev?.rubiconReachable ?? false,
            rubiconPort: prev?.rubiconPort ?? this.cfg.peerPort,
            drives: (prev?.drives ?? []).map((d) => ({ ...d, online })),
            lastSyncedAt: prev?.lastSyncedAt ?? null,
          });
        }
      }
    }

    for (const m of this.cfg.manualPeers) {
      const existing = peersByIp.get(m.address);
      if (existing) {
        existing.manual = true;
        existing.rubiconPort = m.port;
        if (m.name) existing.name = m.name;
      } else {
        const prev = cachedById.get(m.id);
        peersByIp.set(m.address, {
          id: m.id,
          name: m.name || m.address,
          dnsName: '',
          ip: m.address,
          os: prev?.os ?? 'unknown',
          online: prev?.online ?? true,
          self: false,
          manual: true,
          rubiconReachable: prev?.rubiconReachable ?? false,
          rubiconPort: m.port,
          drives: prev?.drives ?? [],
          lastSyncedAt: prev?.lastSyncedAt ?? null,
        });
      }
    }

    const peers = [...peersByIp.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    return {
      running,
      tailnetName,
      selfName,
      selfDnsName,
      selfIps: [...selfIpsSet],
      peers,
    };
  }

  async status(forceDaemon = false): Promise<TailscaleStatusSnapshot> {
    const { installed, data } = await this.queryDaemon(forceDaemon);
    const info = this.collectPeers(data);
    const trustEnv = process.env.RUBICON_TRUST_TAILNET === '1';
    const trustTailnet = trustEnv || this.cfg.trustTailnet;
    const enabled = trustTailnet && this.cfg.syncDrives;
    const syncedDrives = this.cfg.syncDrives ? info.peers.flatMap((p) => p.drives) : [];
    return {
      installed,
      running: info.running,
      enabled,
      localOnly: this.localOnly,
      tailnetName: info.tailnetName,
      selfName: info.selfName,
      selfDnsName: info.selfDnsName,
      selfIps: info.selfIps,
      trustTailnet,
      trustTailnetSaved: this.cfg.trustTailnet,
      trustTailnetEnv: trustEnv,
      syncDrives: this.cfg.syncDrives,
      peerPort: this.cfg.peerPort,
      lastSyncedAt: this.cfg.lastSyncedAt,
      peers: info.peers,
      syncedDrives,
    };
  }

  /** Automatically refresh synced drives if enabled and the cache is stale (> 60s). */
  async ensureFresh(maxAgeMs = 60_000): Promise<TailscaleStatusSnapshot> {
    if (!this.cfg.syncDrives) return this.status(false);
    const last = this.cfg.lastSyncedAt ? Date.parse(this.cfg.lastSyncedAt) : 0;
    if (!last || Number.isNaN(last) || Date.now() - last > maxAgeMs) {
      return this.syncAllDrives();
    }
    return this.status(false);
  }

  updateSettings(patch: { enabled?: boolean; trustTailnet?: boolean; syncDrives?: boolean; peerPort?: number }): TailscaleConfigFile {
    if (typeof patch.enabled === 'boolean') {
      this.cfg.trustTailnet = patch.enabled;
      this.cfg.syncDrives = patch.enabled;
    }
    if (typeof patch.trustTailnet === 'boolean') this.cfg.trustTailnet = patch.trustTailnet;
    if (typeof patch.syncDrives === 'boolean') this.cfg.syncDrives = patch.syncDrives;
    if (typeof patch.peerPort === 'number' && Number.isFinite(patch.peerPort)) {
      this.cfg.peerPort = Math.max(1, Math.min(65535, Math.round(patch.peerPort)));
    }
    this.save();
    return this.cfg;
  }

  addManualPeer(input: { name?: string; address: string; port?: number }): ManualTailscalePeer {
    const address = input.address.trim();
    if (!address || /\s/.test(address) || !/^[a-zA-Z0-9._-]+$/.test(address)) {
      throw new Error('Enter a valid Tailscale IP (100.x.y.z) or MagicDNS hostname.');
    }
    const port = typeof input.port === 'number' && Number.isFinite(input.port)
      ? Math.max(1, Math.min(65535, Math.round(input.port)))
      : this.cfg.peerPort;
    const name = (input.name || '').trim() || address;
    const existing = this.cfg.manualPeers.find((p) => p.address.toLowerCase() === address.toLowerCase());
    if (existing) {
      existing.name = name;
      existing.port = port;
      this.save();
      return existing;
    }
    const peer: ManualTailscalePeer = {
      id: `peer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      address,
      port,
      addedAt: new Date().toISOString(),
    };
    this.cfg.manualPeers.push(peer);
    this.save();
    return peer;
  }

  removeManualPeer(id: string): boolean {
    const before = this.cfg.manualPeers.length;
    this.cfg.manualPeers = this.cfg.manualPeers.filter((p) => p.id !== id);
    this.cfg.cachedPeers = this.cfg.cachedPeers.filter((p) => p.id !== id);
    if (this.cfg.manualPeers.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  /** Sync drive lists from every online Tailscale peer running Rubicon. */
  async syncAllDrives(): Promise<TailscaleStatusSnapshot> {
    if (this.syncing) return this.syncing;
    this.syncing = this._doSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async _doSync(): Promise<TailscaleStatusSnapshot> {
    const snap = await this.status(true);
    const now = new Date().toISOString();
    const updatedPeers: TailscalePeerInfo[] = await Promise.all(
      snap.peers.map(async (peer) => {
        if (!peer.online && !peer.manual) {
          return {
            ...peer,
            rubiconReachable: false,
            drives: peer.drives.map((d) => ({ ...d, online: false })),
          };
        }
        const candidatePorts = peer.manual
          ? [peer.rubiconPort || this.cfg.peerPort]
          : [...new Set([peer.rubiconPort, this.cfg.peerPort, DEFAULT_PEER_PORT, this.ownPort, 18420].filter((p) => p >= 1 && p <= 65535))];
        let port = candidatePorts[0] ?? DEFAULT_PEER_PORT;
        let payload: SharedSystemPayload | null = null;
        for (const candidate of candidatePorts) {
          const hit = await httpGetJson<SharedSystemPayload>(`http://${peer.ip}:${candidate}/api/tailscale/share`, 1800);
          if (hit && Array.isArray(hit.drives)) {
            payload = hit;
            port = candidate;
            break;
          }
        }
        if (!payload || !Array.isArray(payload.drives)) {
          return {
            ...peer,
            rubiconReachable: false,
            drives: peer.drives.map((d) => ({ ...d, online: false })),
          };
        }
        const peerName = payload.systemName || peer.name;
        const peerOs = payload.platform || peer.os;
        const drives: SyncedDrive[] = payload.drives
          .filter((d) => d && typeof d.path === 'string' && d.path.trim())
          .map((d) => ({
            peerId: peer.id,
            peerName,
            peerIp: peer.ip,
            peerPort: port,
            peerOs,
            name: String(d.name || d.path),
            path: String(d.path),
            kind: d.kind === 'mount' ? 'mount' : 'root',
            online: true,
            lastSyncedAt: now,
          }));
        return {
          ...peer,
          name: peerName,
          os: peerOs,
          online: true,
          rubiconReachable: true,
          rubiconPort: port,
          drives,
          lastSyncedAt: now,
        };
      }),
    );

    this.cfg.cachedPeers = updatedPeers;
    this.cfg.lastSyncedAt = now;
    this.save();

    return {
      ...snap,
      lastSyncedAt: now,
      peers: updatedPeers,
      syncedDrives: updatedPeers.flatMap((p) => p.drives),
    };
  }

  getSyncedDrives(): SyncedDrive[] {
    if (!this.cfg.syncDrives) return [];
    return this.cfg.cachedPeers.flatMap((p) => p.drives);
  }

  findPeer(peerId: string): TailscalePeerInfo | null {
    return this.cfg.cachedPeers.find((p) => p.id === peerId) ?? null;
  }

  async browsePeerFolder(peerId: string, folderPath: string, includeFiles: boolean): Promise<any> {
    const peer = this.findPeer(peerId);
    if (!peer) throw new Error('Connected system not found. Try syncing drives again.');
    const qs = new URLSearchParams({ path: folderPath, files: includeFiles ? '1' : '0' });
    const data = await httpGetJson<any>(`http://${peer.ip}:${peer.rubiconPort || this.cfg.peerPort}/api/tailscale/share/fs?${qs}`, 5000);
    if (!data) throw new Error(`Could not reach ${peer.name} (${peer.ip}) over Tailscale.`);
    return { ...data, peerId: peer.id, peerName: peer.name, peerIp: peer.ip };
  }
}
