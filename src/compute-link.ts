// Rubicon Compute Link & Tailscale Peer Offloading Engine.
// Discovers peers on the same Tailscale network (`tailscale status --json` + Computer Link `cl devices --json`),
// links remote Rubicon / Computer Link hosts, and offloads 3D (Bob/Blender), Photo (FFmpeg), and custom jobs
// through the Computer Link compute pool (`cl pool submit`/`cl pool wait`) or direct Tailscale Rubicon HTTP.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTailnetPeer, tailscaleAddresses } from './network.ts';
import { editPhotoFile, type PhotoEditRecipe } from './photo-edit.ts';
import { buildStudio3DScene, evalBobPipe, findBlenderBinary, findBobBinary, preprocessBobPipe } from './studio3d/engine.ts';
import { bundlePipeFiles, namesPictures, restorePictureNames } from './studio3d/pipe-files.ts';
import { compileSceneToPipe, type Studio3DScene } from './studio3d/scene.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export type OffloadTransport = 'auto' | 'computer-link' | 'rubicon-http';
export type RouteVia = 'auto' | 'tailscale' | 'lan';
export type ExecutionTarget = 'auto' | 'local' | 'offload';

export interface WorkloadDecision {
  target: 'local' | 'offload';
  tier: 'small' | 'heavy';
  reason: string;
  estimatedLocalMs: number;
}

/**
 * Thresholds separating fast local Rubicon "small jobs" from heavy jobs worth offloading
 * over Computer Link / Tailscale (where transfer + remote startup overhead pays off).
 */
export const SMALL_JOB_THRESHOLDS = {
  maxLocalPixels: 1024 * 768,
  maxLocalSpp: 32,
  maxLocalFrames: 1,
  maxLocalPhotoBatch: 5,
} as const;

/**
 * Decide whether a 3D, Photo, or Compute job should run locally on Rubicon (fast path for small jobs)
 * or offload to a linked Computer Link / Tailscale peer (heavy renders, animations, large batches).
 */
export function classifyWorkload(input: {
  kind: 'studio3d_build' | 'studio3d_render' | 'photo_edit' | 'photo_batch' | 'video_export' | 'command';
  width?: number;
  height?: number;
  spp?: number;
  frames?: number;
  fileCount?: number;
  hasOffloadPeer?: boolean;
  preference?: ExecutionTarget;
}): WorkloadDecision {
  const hasPeer = Boolean(input.hasOffloadPeer);
  if (input.preference === 'local') {
    return { target: 'local', tier: 'small', reason: 'Explicitly requested local Rubicon execution.', estimatedLocalMs: 50 };
  }
  if (input.preference === 'offload') {
    return hasPeer
      ? { target: 'offload', tier: 'heavy', reason: 'Explicitly requested remote offload.', estimatedLocalMs: 0 }
      : { target: 'local', tier: 'heavy', reason: 'Offload requested but no linked peer is configured; falling back to local Rubicon.', estimatedLocalMs: 500 };
  }

  if (input.kind === 'studio3d_build') {
    return {
      target: 'local',
      tier: 'small',
      reason: 'Parametric Bob solid build/check/export completes in ~3-20 ms locally on Rubicon (faster than network transfer).',
      estimatedLocalMs: 15,
    };
  }

  if (input.kind === 'photo_edit') {
    return {
      target: 'local',
      tier: 'small',
      reason: 'Single local photo edit completes in <500 ms locally on Rubicon with zero upload overhead.',
      estimatedLocalMs: 200,
    };
  }

  if (input.kind === 'photo_batch') {
    const count = input.fileCount ?? 1;
    if (count <= SMALL_JOB_THRESHOLDS.maxLocalPhotoBatch) {
      return {
        target: 'local',
        tier: 'small',
        reason: `Small photo batch (${count} <= ${SMALL_JOB_THRESHOLDS.maxLocalPhotoBatch} files) is faster locally on Rubicon.`,
        estimatedLocalMs: count * 200,
      };
    }
    return {
      target: hasPeer ? 'offload' : 'local',
      tier: 'heavy',
      reason: hasPeer
        ? `Large photo batch (${count} files) routed to offload peer.`
        : `Large photo batch (${count} files) running locally (no offload peer linked).`,
      estimatedLocalMs: count * 250,
    };
  }

  if (input.kind === 'studio3d_render') {
    const pixels = (input.width ?? 800) * (input.height ?? 600);
    const spp = input.spp ?? 24;
    const frames = input.frames ?? 1;
    const isHeavy = pixels > SMALL_JOB_THRESHOLDS.maxLocalPixels
      || spp > SMALL_JOB_THRESHOLDS.maxLocalSpp
      || frames > SMALL_JOB_THRESHOLDS.maxLocalFrames;
    const estMs = Math.round((pixels / (640 * 480)) * (spp / 16) * frames * 600);
    if (!isHeavy) {
      return {
        target: 'local',
        tier: 'small',
        reason: `Quick 3D preview (${input.width ?? 800}x${input.height ?? 600}, ${spp} spp, ${frames} frame) runs locally on Rubicon without network transfer.`,
        estimatedLocalMs: estMs,
      };
    }
    return {
      target: hasPeer ? 'offload' : 'local',
      tier: 'heavy',
      reason: hasPeer
        ? `Heavy 3D render (${input.width ?? 800}x${input.height ?? 600}, ${spp} spp, ${frames} frame(s)) offloaded to linked peer.`
        : `Heavy 3D render running locally (no offload peer linked).`,
      estimatedLocalMs: estMs,
    };
  }

  if (input.kind === 'video_export') {
    return {
      target: hasPeer ? 'offload' : 'local',
      tier: 'heavy',
      reason: hasPeer ? 'Video export routed to offload peer.' : 'Video export running locally (no offload peer linked).',
      estimatedLocalMs: 15_000,
    };
  }

  // command
  return {
    target: hasPeer ? 'offload' : 'local',
    tier: 'heavy',
    reason: hasPeer ? 'Remote command routed to Computer Link peer.' : 'No offload peer linked.',
    estimatedLocalMs: 0,
  };
}

export interface DiscoveredPeer {
  id: string;
  name: string;
  dnsName?: string;
  tailscaleIp: string;
  os?: string;
  online: boolean;
  self?: boolean;
  clHosting: boolean;
  rubiconReachable?: boolean;
  rubiconPort?: number;
  source: ('tailscale' | 'computer-link')[];
}

export interface LinkedComputer {
  id: string;
  name: string;
  /** Tailscale IP (100.x.y.z), MagicDNS name, or Computer Link device name. */
  host: string;
  tailscaleIp?: string;
  /** Device name passed to `cl send`/`cl run`/`cl get`. Defaults to host. */
  clDevice: string;
  /** Optional SSH username for `cl run -u`. */
  sshUser?: string;
  /** Optional remote staging directory (default ~/.rubicon-offload). */
  remoteWorkDir?: string;
  /** Port of Rubicon on this peer when linked via Tailscale Rubicon HTTP (default 8420). */
  rubiconPort?: number;
  /** Optional bearer token from Rubicon pairing if peer doesn't have trustTailnet enabled. */
  rubiconToken?: string;
  transport: OffloadTransport;
  via: RouteVia;
  capabilities?: {
    bob?: boolean;
    blender?: boolean;
    ffmpeg?: boolean;
    rubicon?: boolean;
    computerLink?: boolean;
    checkedAt?: string;
  };
  addedAt: string;
}

export interface ComputeLinkConfig {
  version: 1;
  /** Allow devices on the same Tailscale network to link/connect with the household profile without manual pairing codes. */
  trustTailnet: boolean;
  defaultOffloadPeerId: string | null;
  peers: LinkedComputer[];
}

export interface OffloadJob {
  id: string;
  kind: 'studio3d_pipe' | 'studio3d_project' | 'photo_edit' | 'command';
  peerId: string;
  peerName: string;
  transport: 'computer-link' | 'rubicon-http';
  status: 'queued' | 'uploading' | 'running' | 'downloading' | 'done' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt?: string;
  elapsedMs?: number;
  summary?: string;
  outputs: { name: string; path: string; url?: string; bytes: number; mimeType: string }[];
  log: string[];
  error?: string;
}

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

export function findComputerLinkBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.RUBICON_CL_PATH) candidates.push(process.env.RUBICON_CL_PATH);
  const onPath = findOnPath('cl') ?? findOnPath('computer-link');
  if (onPath) candidates.push(onPath);
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'computer-link.exe' : 'cl';
  candidates.push(
    path.join(home, '.local', 'bin', exe),
    path.resolve(APP_ROOT, '..', 'computer-link', 'target', 'release', process.platform === 'win32' ? 'computer-link.exe' : 'computer-link'),
  );
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

export function findTailscaleBinary(): string | null {
  if (process.env.RUBICON_TAILSCALE_PATH) {
    try {
      if (fs.statSync(process.env.RUBICON_TAILSCALE_PATH).isFile()) return process.env.RUBICON_TAILSCALE_PATH;
    } catch {}
  }
  return findOnPath('tailscale');
}

function spawnCapture(
  bin: string,
  args: string[],
  opts: { timeoutMs?: number; onChild?: (c: ChildProcess) => void; signal?: AbortSignal } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      return reject(new Error(`${path.basename(bin)} cancelled.`));
    }
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
    });
    opts.onChild?.(child);
    let stdout = '';
    let stderr = '';
    let killed = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 2000).unref();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          killed = true;
          try { child.kill('SIGKILL'); } catch {}
        }, opts.timeoutMs)
      : null;
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      cleanup();
      if (aborted) return reject(new Error(`${path.basename(bin)} cancelled.`));
      if (killed) return reject(new Error(`${path.basename(bin)} timed out after ${opts.timeoutMs} ms.`));
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function httpJsonRequest(
  url: string,
  opts: { method?: string; body?: unknown; token?: string; timeoutMs?: number } = {},
): Promise<{ status: number; json: any; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method: opts.method ?? 'GET',
      timeout: opts.timeoutMs ?? 60_000,
      headers: {
        'X-Requested-With': 'rubicon-compute',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (c) => (text += c));
      res.on('end', () => {
        let json: any = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode ?? 500, json, text });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`Request to ${u.host} timed out.`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Fast non-throwing check for whether a Tailscale peer is running Rubicon on `port`. */
export async function probeRubiconPeer(host: string, port = 8420, token?: string): Promise<{ reachable: boolean; authorized: boolean; latencyMs?: number }> {
  const t0 = performance.now();
  try {
    const res = await httpJsonRequest(`http://${host}:${port}/api/me`, { token, timeoutMs: 1800 });
    const latencyMs = Number((performance.now() - t0).toFixed(1));
    if (res.status === 200) return { reachable: true, authorized: true, latencyMs };
    if (res.status === 401) return { reachable: true, authorized: false, latencyMs };
    return { reachable: false, authorized: false };
  } catch {
    return { reachable: false, authorized: false };
  }
}

/** Discover devices on the same Tailscale network via `tailscale status --json` and Computer Link `cl devices --json`. */
export async function discoverPeers(opts: { probeRubicon?: boolean; rubiconPort?: number } = {}): Promise<{
  selfTailscaleIps: string[];
  tailscaleAvailable: boolean;
  computerLinkAvailable: boolean;
  peers: DiscoveredPeer[];
}> {
  const tsBin = findTailscaleBinary();
  const clBin = findComputerLinkBinary();
  const selfIps = [...tailscaleAddresses()];
  const map = new Map<string, DiscoveredPeer>();

  if (tsBin) {
    try {
      const res = await spawnCapture(tsBin, ['status', '--json'], { timeoutMs: 5000 });
      if (res.code === 0 && res.stdout.trim()) {
        const st = JSON.parse(res.stdout) as {
          Self?: { HostName?: string; DNSName?: string; TailscaleIPs?: string[]; OS?: string };
          Peer?: Record<string, { HostName?: string; DNSName?: string; TailscaleIPs?: string[]; OS?: string; Online?: boolean }>;
        };
        if (st.Self?.TailscaleIPs) {
          for (const ip of st.Self.TailscaleIPs) {
            if (isTailnetPeer(ip) && !selfIps.includes(ip)) selfIps.push(ip);
          }
        }
        for (const peer of Object.values(st.Peer ?? {})) {
          const ipv4 = (peer.TailscaleIPs ?? []).find((ip) => isTailnetPeer(ip));
          if (!ipv4) continue;
          const name = (peer.HostName || peer.DNSName?.split('.')[0] || ipv4).trim();
          map.set(ipv4, {
            id: ipv4,
            name,
            dnsName: peer.DNSName?.replace(/\.$/, ''),
            tailscaleIp: ipv4,
            os: peer.OS,
            online: Boolean(peer.Online),
            clHosting: false,
            source: ['tailscale'],
          });
        }
      }
    } catch {
      // tailscale may be logged out or daemon stopped
    }
  }

  if (clBin) {
    try {
      const res = await spawnCapture(clBin, ['devices', '--json'], { timeoutMs: 6000 });
      if (res.code === 0 && res.stdout.trim()) {
        const parsed = JSON.parse(res.stdout) as unknown;
        const list = Array.isArray(parsed)
          ? parsed
          : (parsed && typeof parsed === 'object' && Array.isArray((parsed as any).devices))
            ? (parsed as any).devices
            : [];
        for (const d of list) {
          if (!d || typeof d !== 'object') continue;
          const ip = String(d.tailscale_ip ?? d.tailscaleIp ?? d.address ?? d.ip ?? '').trim();
          const name = String(d.name ?? d.hostname ?? ip).trim();
          if (!ip && !name) continue;
          const key = ip || name;
          const existing = map.get(key) ?? [...map.values()].find((p) => p.name.toLowerCase() === name.toLowerCase());
          const clState = typeof d.computer_link === 'string' ? d.computer_link.toLowerCase() : '';
          const hosting = Boolean(
            d.hosting
            ?? d.is_hosting
            ?? d.host_online
            ?? d.reachable
            ?? (clState.includes('hosting') || clState.includes('ready')),
          );
          const online = Boolean(d.online ?? hosting);
          if (existing) {
            existing.clHosting = existing.clHosting || hosting;
            existing.online = existing.online || online;
            if (!existing.source.includes('computer-link')) existing.source.push('computer-link');
          } else {
            map.set(key, {
              id: key,
              name,
              tailscaleIp: ip,
              os: typeof d.os === 'string' ? d.os : undefined,
              online,
              clHosting: hosting,
              source: ['computer-link'],
            });
          }
        }
      }
    } catch {
      // cl may not be configured yet
    }
  }

  const peers = [...map.values()].sort((a, b) => Number(b.online) - Number(a.online) || Number(b.clHosting) - Number(a.clHosting) || a.name.localeCompare(b.name));

  if (opts.probeRubicon) {
    const port = opts.rubiconPort ?? 8420;
    await Promise.all(
      peers.filter((p) => p.online && p.tailscaleIp).slice(0, 12).map(async (p) => {
        const probe = await probeRubiconPeer(p.tailscaleIp, port);
        p.rubiconReachable = probe.reachable;
        if (probe.reachable) p.rubiconPort = port;
      }),
    );
  }

  return {
    selfTailscaleIps: selfIps,
    tailscaleAvailable: Boolean(tsBin),
    computerLinkAvailable: Boolean(clBin),
    peers,
  };
}

/**
 * Lightweight reader used by `src/server.ts` so enabling "Trust same Tailscale network" in the UI
 * takes effect immediately without importing heavy modules in `--headless` mode.
 */
export function isTailnetLinkingEnabled(dataDir: string): boolean {
  if (process.env.RUBICON_TRUST_TAILNET === '1') return true;
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'compute-links.json'), 'utf8');
    const parsed = JSON.parse(raw) as { trustTailnet?: unknown };
    return parsed.trustTailnet === true;
  } catch {
    return false;
  }
}

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function mimeForExt(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.glb') return 'model/gltf-binary';
  if (ext === '.stl') return 'model/stl';
  if (ext === '.mp4') return 'video/mp4';
  return 'application/octet-stream';
}

/** The target computer can't take jobs right now (offline, asleep, or not hosting Computer Link). */
export class OffloadUnavailableError extends Error {
  readonly device: string;
  constructor(device: string, why: string) {
    super(`${device} can't take jobs right now: ${why}`);
    this.name = 'OffloadUnavailableError';
    this.device = device;
  }
}

interface PoolNode {
  name: string;
  device: string;
  os: string;
  online: boolean;
  hosting?: boolean;
  error?: string | null;
}

function parseJsonOutput(text: string): any {
  const start = text.indexOf('{');
  if (start < 0) return null;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return null;
  }
}

/** Ask Computer Link which pool worker `device` is and whether it can take a job. */
async function findPoolNode(cl: string, device: string, signal?: AbortSignal): Promise<PoolNode> {
  const res = await spawnCapture(cl, ['pool', 'status', '--json'], { timeoutMs: 30_000, signal });
  const doc = parseJsonOutput(res.stdout);
  if (res.code !== 0 || !doc) {
    throw new Error(`Could not read the Computer Link pool status: ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
  }
  const want = device.trim().toLowerCase();
  const remotes: PoolNode[] = Array.isArray(doc.remotes) ? doc.remotes : [];
  const local: PoolNode | undefined = doc.local;
  if (local && (want === 'local' || local.device?.toLowerCase() === want)) {
    return { ...local, name: 'local', online: true };
  }
  const node = remotes.find((n) => n.name?.toLowerCase() === want || n.device?.toLowerCase() === want);
  if (!node) {
    const known = remotes.map((n) => n.name).join(', ') || 'none';
    throw new Error(`"${device}" is not a Computer Link pool worker (workers: ${known}). Add it with \`cl pool config\` or pick one of those.`);
  }
  if (!node.online || node.hosting === false || node.error) {
    throw new OffloadUnavailableError(node.name, node.error || (node.online ? 'Computer Link is not hosting there' : 'it is offline'));
  }
  return node;
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

/**
 * The script that runs a shell command on the worker, inside the folder holding the input files,
 * and then copies the named results into the job's output folder. A script file avoids every
 * quoting difference between `sh` and Windows `cmd`.
 */
export function buildOffloadScript(os_: string, command: string, expectedOutputs: string[]): { name: string; text: string; argv: string[] } {
  if (os_.toLowerCase() === 'windows') {
    const lines = ['@echo off', 'cd /d "%RENDER_IN%"', command, 'if errorlevel 1 exit /b %errorlevel%'];
    for (const name of expectedOutputs) {
      lines.push(`copy /y "${name.replace(/\//g, '\\')}" "%RENDER_OUT%\\" >nul`, 'if errorlevel 1 exit /b 3');
    }
    return { name: 'rubicon-job.cmd', text: lines.join('\r\n') + '\r\n', argv: ['cmd', '/d', '/c', '{in}\\rubicon-job.cmd'] };
  }
  const lines = ['cd "$RENDER_IN" || exit 2', command, 'rc=$?', '[ "$rc" -ne 0 ] && exit "$rc"'];
  for (const name of expectedOutputs) {
    lines.push(`cp -f -- ${shellQuote(name)} "$RENDER_OUT/" || exit 3`);
  }
  lines.push('exit 0');
  return { name: 'rubicon-job.sh', text: lines.join('\n') + '\n', argv: ['sh', '{in}/rubicon-job.sh'] };
}

/**
 * Offload a job through the Computer Link compute pool (`cl pool submit` -> `cl pool wait`).
 * The pool gives the job the worker's shared GPU/CPU locks and memory guard, lists it in
 * `cl pool jobs` / `pool_jobs`, and ends its whole process tree at the time limit. Works the same
 * for Windows and Unix workers.
 *
 * Give either `remoteArgv` (no shell; `{in}` is the folder with the input files, `{out}` the folder
 * collected afterwards) or `remoteCommand` (a shell command run inside the input folder; the files in
 * `expectedOutputNames` are collected from there).
 */
export async function offloadViaComputerLink(opts: {
  device: string;
  via?: RouteVia;
  /** No longer used: pool jobs run as the Computer Link user on the worker. */
  sshUser?: string;
  /** No longer used: the pool keeps each run in its own folder. */
  remoteWorkDir?: string;
  localInputFiles?: string[];
  remoteCommand?: string;
  remoteArgv?: string[];
  /** Folder `remoteArgv` runs in on the worker, e.g. `{in}` when a script names files next to it. */
  remoteCwd?: string;
  expectedOutputNames?: string[];
  localOutputDir: string;
  /** Pool workload kind: render, bake, unreal, encode, build, test or compute (default). */
  kind?: string;
  /** Name shown in `pool_jobs`. Letters, digits, `.`, `_` and `-`. */
  jobName?: string;
  /** Time limit for the job itself (default 10 minutes). The worker ends the process tree when it passes. */
  timeoutMs?: number;
  /** How long the job may wait in the worker's queue first (default 1 hour). */
  queueWaitMs?: number;
  /** Run on this computer, through the pool's local memory guard, when the worker can't be reached. */
  localFallback?: boolean;
  onLog?: (line: string) => void;
  onChild?: (c: ChildProcess) => void;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string; outputs: string[]; runId: string; target: string }> {
  const cl = findComputerLinkBinary();
  if (!cl) throw new Error('Computer Link (`cl`) binary not found. Install Computer Link or set RUBICON_CL_PATH.');
  if (!opts.remoteArgv?.length && !opts.remoteCommand?.trim()) throw new Error('Missing remote command for offload.');

  const via = opts.via ?? 'auto';
  let node: PoolNode;
  try {
    node = await findPoolNode(cl, opts.device, opts.signal);
  } catch (err) {
    if (!(err instanceof OffloadUnavailableError) || !opts.localFallback) throw err;
    opts.onLog?.(`${err.message}. Running on this computer instead.`);
    node = { name: 'local', device: 'local', os: process.platform === 'win32' ? 'windows' : process.platform, online: true };
  }

  const timeoutS = Math.max(5, Math.round((opts.timeoutMs ?? 600_000) / 1000));
  const queueS = Math.max(30, Math.round((opts.queueWaitMs ?? 3_600_000) / 1000));
  const expected = opts.expectedOutputNames ?? [];
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pool-'));
  const pulled = path.join(stage, 'out');
  let runId = '';
  try {
    const inputs = (opts.localInputFiles ?? []).map((f) => path.resolve(f));
    let argv = opts.remoteArgv ?? [];
    if (!argv.length) {
      const script = buildOffloadScript(node.os, opts.remoteCommand!, expected);
      const scriptPath = path.join(stage, script.name);
      fs.writeFileSync(scriptPath, script.text, 'utf8');
      inputs.push(scriptPath);
      argv = script.argv;
    }

    const owner = process.env.CL_JOB_OWNER?.trim() || process.env.T3_THREAD_TITLE?.trim() || 'rubicon';
    const submitArgs = [
      'pool', 'submit', '--json',
      '--target', node.name,
      '--via', via,
      '--kind', opts.kind ?? 'compute',
      '--owner', owner,
      '--timeout', String(timeoutS),
      '--wait', String(queueS),
      '--out', pulled,
      ...(opts.jobName ? ['--job', opts.jobName] : []),
      ...(opts.remoteCwd ? ['--cwd', opts.remoteCwd] : []),
      ...inputs.flatMap((f) => ['--file', f]),
      '--', ...argv,
    ];
    opts.onLog?.(`Submitting job to ${node.name} through the Computer Link pool (${via})…`);
    const sub = await spawnCapture(cl, submitArgs, { timeoutMs: 600_000, onChild: opts.onChild, signal: opts.signal });
    const subDoc = parseJsonOutput(sub.stdout);
    if (sub.code !== 0 || !subDoc?.run_id) {
      throw new Error(`cl pool submit failed: ${(sub.stderr || sub.stdout).trim().slice(0, 800)}`);
    }
    runId = String(subDoc.run_id);
    opts.onLog?.(`Queued as ${runId} on ${node.name}; waiting for it to finish…`);

    let wait: { code: number; stdout: string; stderr: string };
    try {
      wait = await spawnCapture(
        cl,
        ['pool', 'wait', runId, '--target', node.name, '--via', via, '--timeout', String(timeoutS + queueS + 60), '--json'],
        // The worker enforces the real limits; this only covers a `cl pool wait` that hangs.
        { timeoutMs: (timeoutS + queueS + 180) * 1000, onChild: opts.onChild, signal: opts.signal },
      );
    } catch (err) {
      // Cancelled or stuck on this side: the job must not keep running on the worker.
      await spawnCapture(cl, ['pool', 'cancel', runId, '--json'], { timeoutMs: 45_000 }).catch(() => {});
      throw err;
    }
    const doc = parseJsonOutput(wait.stdout);
    if (!doc) throw new Error(`cl pool wait failed for ${runId}: ${(wait.stderr || wait.stdout).trim().slice(0, 800)}`);
    if (doc.timed_out) {
      await spawnCapture(cl, ['pool', 'cancel', runId, '--json'], { timeoutMs: 45_000 }).catch(() => {});
      throw new Error(`Job ${runId} on ${node.name} did not finish in time and was cancelled.`);
    }
    const logTail = typeof doc.log_tail === 'string' ? doc.log_tail : '';
    if (logTail.trim()) opts.onLog?.(logTail.trim().slice(-1500));
    if (doc.exit_code !== 0) {
      const why = doc.error || logTail.trim().split('\n').slice(-6).join('\n') || 'no reason given';
      throw new Error(`Job ${runId} on ${node.name} ${doc.status ?? 'failed'} (exit ${doc.exit_code ?? '?'}): ${why}`);
    }

    // Collected into a private folder first, so only this run's files reach the caller's folder.
    const outDir = path.resolve(opts.localOutputDir);
    fs.mkdirSync(outDir, { recursive: true });
    const retrieved: string[] = [];
    const wanted = expected.length ? new Set(expected.map((n) => path.basename(n))) : null;
    for (const file of listFilesRecursive(pulled)) {
      if (wanted && !wanted.has(path.basename(file))) continue;
      const dest = path.join(outDir, wanted ? path.basename(file) : path.relative(pulled, file));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file, dest);
      retrieved.push(dest);
    }
    const missing = expected.filter((n) => !retrieved.some((r) => path.basename(r) === path.basename(n)));
    if (missing.length) {
      throw new Error(`Job ${runId} on ${node.name} finished but did not produce: ${missing.join(', ')}`);
    }
    return { stdout: logTail, stderr: '', outputs: retrieved, runId, target: node.name };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Build or render a Bob-Pipe script on another computer, together with the pictures it names. When that computer can't be reached, a
 * small job (see `SMALL_JOB_THRESHOLDS`) runs on this one; a heavy one fails with a clear message
 * instead of risking this computer's memory.
 */
export async function offloadBobPipe(opts: {
  device: string;
  via?: RouteVia;
  pipe: string;
  /** The script's folder, where its picture and include files are looked up (default: the current folder). */
  cwd?: string;
  outPath: string;
  width: number;
  height: number;
  spp: number;
  solid?: boolean;
  timeoutMs?: number;
  onLog?: (line: string) => void;
  onChild?: (c: ChildProcess) => void;
  signal?: AbortSignal;
}): Promise<{ outputs: string[]; stdout: string; ranOn: string; runId?: string; fallbackReason?: string }> {
  const outPath = path.resolve(opts.outPath);
  const outName = path.basename(outPath);
  const ext = path.extname(outPath).slice(1).toLowerCase() || 'png';
  const isRender = ext === 'png' || ext === 'gif';
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-pipe-'));
  try {
    const bundle = bundlePipeFiles(preprocessBobPipe(opts.pipe, { cwd: opts.cwd }), { cwd: opts.cwd, stageDir: stage });
    const pipeFile = path.join(stage, 'scene.pipe');
    fs.writeFileSync(pipeFile, bundle.pipe, 'utf8');
    const remoteArgv = [
      'bob', 'codex',
      ...(opts.solid ? ['--solid'] : []),
      ...(isRender
        ? ['--render', `{out}/${outName}`, '--size', `${opts.width}x${opts.height}`, '--spp', String(opts.spp)]
        : ['--out', `{out}/${outName}`]),
      '{in}/scene.pipe',
    ];
    try {
      const res = await offloadViaComputerLink({
        device: opts.device,
        via: opts.via,
        localInputFiles: [pipeFile, ...bundle.files],
        remoteArgv,
        // Bob looks pictures up from its working folder.
        remoteCwd: bundle.files.length ? '{in}' : undefined,
        expectedOutputNames: [outName],
        localOutputDir: path.dirname(outPath),
        kind: isRender ? 'render' : 'build',
        timeoutMs: opts.timeoutMs,
        onLog: opts.onLog,
        onChild: opts.onChild,
        signal: opts.signal,
      });
      return { outputs: res.outputs, stdout: res.stdout, ranOn: res.target, runId: res.runId };
    } catch (err) {
      if (!(err instanceof OffloadUnavailableError)) {
        if (err instanceof Error) err.message = restorePictureNames(err.message, bundle.names);
        throw err;
      }
      const decision = classifyWorkload({
        kind: isRender ? 'studio3d_render' : 'studio3d_build',
        width: opts.width,
        height: opts.height,
        spp: opts.spp,
        frames: 1,
        hasOffloadPeer: false,
      });
      if (decision.tier !== 'small') {
        throw new Error(
          `${err.message}. This job (${opts.width}x${opts.height}, ${opts.spp} spp) is too heavy to run on this computer instead. ` +
          'Try again when the worker is online, or lower the size or samples.',
        );
      }
      opts.onLog?.(`${err.message}. The job is small, so it runs on this computer.`);
      const local = await evalBobPipe({
        pipe: opts.pipe,
        cwd: opts.cwd,
        solid: Boolean(opts.solid),
        outGlb: ext === 'glb' ? outPath : undefined,
        outStl: ext === 'stl' ? outPath : undefined,
        outObj: ext === 'obj' ? outPath : undefined,
        renderPath: isRender ? outPath : undefined,
        size: [opts.width, opts.height],
        spp: opts.spp,
        signal: opts.signal,
      });
      if (!local.ok) throw new Error(`${err.message}, and the local fallback failed: ${local.error}`);
      return { outputs: fs.existsSync(outPath) ? [outPath] : [], stdout: local.log.join('\n'), ranOn: 'local', fallbackReason: err.message };
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** Sandboxed local execution handler for `/api/compute/worker/execute` when another Tailscale Rubicon peer sends a job here. */
export async function executeWorkerPayload(payload: {
  kind: 'studio3d_pipe' | 'photo_edit';
  pipe?: string;
  solid?: boolean;
  width?: number;
  height?: number;
  spp?: number;
  frames?: number;
  fps?: number;
  format?: 'png' | 'gif' | 'glb' | 'stl' | 'obj';
  photoBase64?: string;
  photoName?: string;
  photoRecipe?: PhotoEditRecipe;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  elapsedMs: number;
  meta: unknown;
  artifact?: { filename: string; mimeType: string; base64: string; bytes: number };
  error?: string;
}> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-worker-'));
  const t0 = performance.now();
  try {
    if (payload.kind === 'studio3d_pipe') {
      if (!payload.pipe?.trim()) throw new Error('Missing pipe script.');
      const fmt = payload.format ?? 'png';
      const outFile = path.join(tmp, `output.${fmt}`);
      const isRender = fmt === 'png' || fmt === 'gif';
      const res = await evalBobPipe({
        pipe: payload.pipe,
        solid: Boolean(payload.solid),
        outGlb: fmt === 'glb' ? outFile : undefined,
        outStl: fmt === 'stl' ? outFile : undefined,
        outObj: fmt === 'obj' ? outFile : undefined,
        renderPath: isRender ? outFile : undefined,
        size: [payload.width ?? 1024, payload.height ?? 768],
        spp: payload.spp ?? 24,
        frames: payload.frames,
        fps: payload.fps,
        signal: payload.signal,
      });
      if (!res.ok) return { ok: false, elapsedMs: res.elapsedMs, meta: res, error: res.error };
      let artifact: { filename: string; mimeType: string; base64: string; bytes: number } | undefined;
      if (fs.existsSync(outFile)) {
        const buf = fs.readFileSync(outFile);
        artifact = {
          filename: path.basename(outFile),
          mimeType: mimeForExt(outFile),
          base64: buf.toString('base64'),
          bytes: buf.length,
        };
      }
      return { ok: true, elapsedMs: Number((performance.now() - t0).toFixed(2)), meta: res, artifact };
    }

    if (payload.kind === 'photo_edit') {
      if (!payload.photoBase64) throw new Error('Missing photoBase64 payload.');
      const safeIn = (payload.photoName || 'input.png').replace(/[^a-zA-Z0-9._-]+/g, '_');
      const inPath = path.join(tmp, safeIn);
      fs.writeFileSync(inPath, Buffer.from(payload.photoBase64, 'base64'));
      const fmt = payload.photoRecipe?.format ?? 'png';
      const ext = fmt === 'jpeg' ? 'jpg' : fmt;
      const outPath = path.join(tmp, `edited.${ext}`);
      const res = await editPhotoFile({
        ...(payload.photoRecipe ?? {}),
        inputPath: inPath,
        outputPath: outPath,
        overwrite: true,
      });
      const buf = fs.readFileSync(outPath);
      return {
        ok: true,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
        meta: res,
        artifact: {
          filename: path.basename(outPath),
          mimeType: res.mimeType,
          base64: buf.toString('base64'),
          bytes: buf.length,
        },
      };
    }

    throw new Error(`Unsupported worker job kind: ${String((payload as any).kind)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- Persistent Store & Job Orchestrator ----------

export class ComputeLinkManager {
  private file: string;
  private jobsDir: string;
  private config: ComputeLinkConfig;
  private jobs = new Map<string, OffloadJob>();
  private activeChildren = new Map<string, ChildProcess>();
  private readonly onJobChange?: () => void;

  constructor(dataDir: string, opts: { onJobChange?: () => void } = {}) {
    this.file = path.join(dataDir, 'compute-links.json');
    this.jobsDir = path.join(dataDir, 'compute-jobs');
    this.onJobChange = opts.onJobChange;
    fs.mkdirSync(this.jobsDir, { recursive: true });
    this.config = this.load();
  }

  private load(): ComputeLinkConfig {
    try {
      if (fs.existsSync(this.file)) {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ComputeLinkConfig>;
        return {
          version: 1,
          trustTailnet: Boolean(parsed.trustTailnet),
          defaultOffloadPeerId: typeof parsed.defaultOffloadPeerId === 'string' ? parsed.defaultOffloadPeerId : null,
          peers: Array.isArray(parsed.peers) ? parsed.peers : [],
        };
      }
    } catch {}
    return { version: 1, trustTailnet: false, defaultOffloadPeerId: null, peers: [] };
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  getSettings() {
    return {
      trustTailnet: this.config.trustTailnet || process.env.RUBICON_TRUST_TAILNET === '1',
      trustTailnetSaved: this.config.trustTailnet,
      trustTailnetEnv: process.env.RUBICON_TRUST_TAILNET === '1',
      defaultOffloadPeerId: this.config.defaultOffloadPeerId,
      selfTailscaleIps: [...tailscaleAddresses()],
      computerLinkAvailable: Boolean(findComputerLinkBinary()),
      tailscaleAvailable: Boolean(findTailscaleBinary()),
      localEngines: {
        bob: Boolean(findBobBinary()),
        blender: Boolean(findBlenderBinary()),
      },
    };
  }

  updateSettings(patch: { trustTailnet?: boolean; defaultOffloadPeerId?: string | null }) {
    if (patch.trustTailnet !== undefined) this.config.trustTailnet = Boolean(patch.trustTailnet);
    if (patch.defaultOffloadPeerId !== undefined) {
      if (patch.defaultOffloadPeerId && !this.config.peers.some((p) => p.id === patch.defaultOffloadPeerId)) {
        throw new Error('Default offload peer not found.');
      }
      this.config.defaultOffloadPeerId = patch.defaultOffloadPeerId || null;
    }
    this.save();
    return this.getSettings();
  }

  listPeers(includeSecrets = false): LinkedComputer[] {
    return this.config.peers.map((p) => (includeSecrets ? { ...p } : { ...p, rubiconToken: p.rubiconToken ? '•••' : undefined }));
  }

  getPeer(id: string): LinkedComputer | null {
    return this.config.peers.find((p) => p.id === id || p.name.toLowerCase() === id.toLowerCase() || p.host === id) ?? null;
  }

  upsertPeer(input: {
    id?: string;
    name: string;
    host: string;
    tailscaleIp?: string;
    clDevice?: string;
    sshUser?: string;
    remoteWorkDir?: string;
    rubiconPort?: number;
    rubiconToken?: string;
    transport?: OffloadTransport;
    via?: RouteVia;
  }): LinkedComputer {
    const host = input.host.trim();
    const name = input.name.trim() || host;
    if (!host) throw new Error('Peer host or Tailscale IP is required.');
    const existingIdx = input.id
      ? this.config.peers.findIndex((p) => p.id === input.id)
      : this.config.peers.findIndex((p) => p.host.toLowerCase() === host.toLowerCase());
    const id = existingIdx >= 0 ? this.config.peers[existingIdx].id : `peer_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`;
    const prev = existingIdx >= 0 ? this.config.peers[existingIdx] : undefined;
    const peer: LinkedComputer = {
      id,
      name,
      host,
      tailscaleIp: input.tailscaleIp?.trim() || (isTailnetPeer(host) ? host : prev?.tailscaleIp),
      clDevice: input.clDevice?.trim() || prev?.clDevice || name,
      sshUser: input.sshUser?.trim() || prev?.sshUser,
      remoteWorkDir: input.remoteWorkDir?.trim() || prev?.remoteWorkDir,
      rubiconPort: input.rubiconPort ?? prev?.rubiconPort ?? 8420,
      rubiconToken: input.rubiconToken !== undefined ? (input.rubiconToken.trim() || undefined) : prev?.rubiconToken,
      transport: input.transport ?? prev?.transport ?? 'auto',
      via: input.via ?? prev?.via ?? 'auto',
      capabilities: prev?.capabilities,
      addedAt: prev?.addedAt ?? new Date().toISOString(),
    };
    if (existingIdx >= 0) this.config.peers[existingIdx] = peer;
    else this.config.peers.push(peer);
    if (!this.config.defaultOffloadPeerId) this.config.defaultOffloadPeerId = peer.id;
    this.save();
    return peer;
  }

  /** Optionally redeem a pairing code against a peer Rubicon server on the same Tailscale network. */
  async pairWithPeer(host: string, port: number, pairingCode: string): Promise<{ token: string; device: string }> {
    const res = await httpJsonRequest(`http://${host}:${port}/api/pair/redeem`, {
      method: 'POST',
      body: { code: pairingCode },
      timeoutMs: 10_000,
    });
    if (res.status !== 200 || !res.json?.token) {
      throw new Error(res.json?.error || `Pairing with ${host}:${port} failed (${res.status}).`);
    }
    return { token: String(res.json.token), device: String(res.json.device ?? host) };
  }

  removePeer(id: string): boolean {
    const idx = this.config.peers.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    this.config.peers.splice(idx, 1);
    if (this.config.defaultOffloadPeerId === id) {
      this.config.defaultOffloadPeerId = this.config.peers[0]?.id ?? null;
    }
    this.save();
    return true;
  }

  /** Probe a linked peer for Rubicon HTTP reachability + Computer Link (`bob`/`blender`/`ffmpeg`) capabilities. */
  async probePeer(id: string): Promise<LinkedComputer> {
    const peer = this.getPeer(id);
    if (!peer) throw new Error('Linked peer not found.');
    const caps: NonNullable<LinkedComputer['capabilities']> = { checkedAt: new Date().toISOString() };

    const targetHost = peer.tailscaleIp || peer.host;
    const rubiconProbe = await probeRubiconPeer(targetHost, peer.rubiconPort ?? 8420, peer.rubiconToken);
    caps.rubicon = rubiconProbe.reachable && rubiconProbe.authorized;
    if (caps.rubicon) {
      try {
        const st = await httpJsonRequest(`http://${targetHost}:${peer.rubiconPort ?? 8420}/api/studio/3d/status`, {
          token: peer.rubiconToken,
          timeoutMs: 3000,
        });
        if (st.status === 200 && st.json) {
          caps.bob = Boolean(st.json.bobAvailable);
          caps.blender = Boolean(st.json.blenderAvailable);
          caps.ffmpeg = true;
        }
      } catch {}
    }

    const cl = findComputerLinkBinary();
    if (cl) {
      try {
        const runArgs = [
          'run', '--via', peer.via,
          ...(peer.sshUser ? ['-u', peer.sshUser] : []),
          peer.clDevice,
          'echo "bob=$(command -v bob || true);blender=$(command -v blender || true);ffmpeg=$(command -v ffmpeg || true)"',
        ];
        const res = await spawnCapture(cl, runArgs, { timeoutMs: 8000 });
        if (res.code === 0) {
          caps.computerLink = true;
          const out = res.stdout;
          if (/bob=\S+/.test(out)) caps.bob = true;
          if (/blender=\S+/.test(out)) caps.blender = true;
          if (/ffmpeg=\S+/.test(out)) caps.ffmpeg = true;
        }
      } catch {
        caps.computerLink = false;
      }
    }

    peer.capabilities = caps;
    this.save();
    return peer;
  }

  listJobs(): OffloadJob[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 50);
  }

  getJob(id: string): OffloadJob | null {
    return this.jobs.get(id) ?? null;
  }

  jobOutputFile(jobId: string, filename: string): string | null {
    if (!/^[a-zA-Z0-9._-]{1,120}$/.test(filename) || filename === '.' || filename === '..') return null;
    const full = path.join(this.jobsDir, jobId, filename);
    return fs.existsSync(full) ? full : null;
  }

  cancelJob(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    const child = this.activeChildren.get(id);
    if (child && child.exitCode === null) {
      try { child.kill('SIGTERM'); } catch {}
    }
    if (job.status === 'queued' || job.status === 'uploading' || job.status === 'running' || job.status === 'downloading') {
      job.status = 'cancelled';
      job.finishedAt = new Date().toISOString();
      this.onJobChange?.();
      return true;
    }
    return false;
  }

  private pickTransport(peer: LinkedComputer, kind: OffloadJob['kind']): 'computer-link' | 'rubicon-http' {
    if (kind === 'command') return 'computer-link';
    if (peer.transport === 'rubicon-http') return 'rubicon-http';
    if (peer.transport === 'computer-link') return 'computer-link';
    if (peer.capabilities?.rubicon) return 'rubicon-http';
    return findComputerLinkBinary() ? 'computer-link' : 'rubicon-http';
  }

  /** Run an offloaded job on a linked peer (async, returning the completed OffloadJob). */
  async runJob(opts: {
    peerId?: string;
    kind: OffloadJob['kind'];
    pipe?: string;
    scene?: Studio3DScene;
    solid?: boolean;
    width?: number;
    height?: number;
    spp?: number;
    format?: 'png' | 'gif' | 'glb' | 'stl' | 'obj';
    photoPath?: string;
    photoRecipe?: PhotoEditRecipe;
    command?: string;
    inputFiles?: string[];
    expectedOutputs?: string[];
  }): Promise<OffloadJob> {
    const peerId = opts.peerId || this.config.defaultOffloadPeerId;
    if (!peerId) throw new Error('No linked offload computer selected. Link a Tailscale / Computer Link peer first.');
    const peer = this.getPeer(peerId);
    if (!peer) throw new Error(`Linked computer "${peerId}" not found.`);

    const transport = this.pickTransport(peer, opts.kind);
    const id = `job_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const outDir = path.join(this.jobsDir, id);
    fs.mkdirSync(outDir, { recursive: true });
    const t0 = performance.now();

    const job: OffloadJob = {
      id,
      kind: opts.kind,
      peerId: peer.id,
      peerName: peer.name,
      transport,
      status: 'running',
      startedAt: new Date().toISOString(),
      outputs: [],
      log: [],
    };
    this.jobs.set(id, job);
    this.onJobChange?.();

    const log = (line: string) => {
      job.log.push(line);
      if (job.log.length > 80) job.log.shift();
      this.onJobChange?.();
    };

    try {
      const pipe = opts.pipe ?? (opts.scene ? compileSceneToPipe(opts.scene).pipe : undefined);
      const fmt = opts.format ?? 'png';
      if (pipe && namesPictures(pipe)) {
        throw new Error('This script names picture files (texture=, rough_tex=, bump_tex= or hdri=), which this route does not send. Use compute_offload_3d or `npm run compute -- offload-3d`, which send them.');
      }

      if (transport === 'rubicon-http' && (opts.kind === 'studio3d_pipe' || opts.kind === 'studio3d_project' || opts.kind === 'photo_edit')) {
        const targetHost = peer.tailscaleIp || peer.host;
        const port = peer.rubiconPort ?? 8420;
        log(`Sending ${opts.kind} job to Rubicon on ${peer.name} (${targetHost}:${port}) over Tailscale…`);

        let body: Record<string, unknown>;
        if (opts.kind === 'photo_edit') {
          if (!opts.photoPath || !fs.existsSync(opts.photoPath)) throw new Error('Missing local photoPath.');
          body = {
            kind: 'photo_edit',
            photoName: path.basename(opts.photoPath),
            photoBase64: fs.readFileSync(opts.photoPath).toString('base64'),
            photoRecipe: opts.photoRecipe ?? {},
          };
        } else {
          if (!pipe) throw new Error('Missing 3D scene or pipe script.');
          body = {
            kind: 'studio3d_pipe',
            pipe,
            solid: Boolean(opts.solid),
            width: opts.width ?? opts.scene?.render.width ?? 1024,
            height: opts.height ?? opts.scene?.render.height ?? 768,
            spp: opts.spp ?? opts.scene?.render.spp ?? 24,
            format: fmt,
          };
        }

        const resp = await httpJsonRequest(`http://${targetHost}:${port}/api/compute/worker/execute`, {
          method: 'POST',
          body,
          token: peer.rubiconToken,
          timeoutMs: 600_000,
        });
        if (resp.status !== 200 || !resp.json?.ok) {
          throw new Error(resp.json?.error || `Remote Rubicon worker returned ${resp.status}.`);
        }
        if (resp.json.artifact?.base64) {
          const fname = path.basename(String(resp.json.artifact.filename || `output.${fmt}`));
          const dest = path.join(outDir, fname);
          const buf = Buffer.from(resp.json.artifact.base64, 'base64');
          fs.writeFileSync(dest, buf);
          job.outputs.push({
            name: fname,
            path: dest,
            url: `/api/compute/jobs/${encodeURIComponent(id)}/output/${encodeURIComponent(fname)}`,
            bytes: buf.length,
            mimeType: String(resp.json.artifact.mimeType || mimeForExt(fname)),
          });
        }
        job.summary = `Completed on ${peer.name} via Tailscale Rubicon HTTP`;
      } else {
        // Offload through the Computer Link compute pool
        const inputs: string[] = [...(opts.inputFiles ?? [])];
        let remoteCmd = opts.command ?? '';
        let expected: string[] = [...(opts.expectedOutputs ?? [])];
        let remoteArgv: string[] | undefined;
        let poolKind = 'compute';

        if (opts.kind === 'studio3d_pipe' || opts.kind === 'studio3d_project') {
          if (!pipe) throw new Error('Missing 3D scene or pipe script.');
          const scriptPath = path.join(outDir, 'scene.pipe');
          fs.writeFileSync(scriptPath, pipe, 'utf8');
          inputs.push(scriptPath);
          const outName = `output.${fmt}`;
          expected = [outName];
          const w = opts.width ?? opts.scene?.render.width ?? 1024;
          const h = opts.height ?? opts.scene?.render.height ?? 768;
          const spp = opts.spp ?? opts.scene?.render.spp ?? 24;
          const isRender = fmt === 'png' || fmt === 'gif';
          remoteArgv = [
            'bob', 'codex',
            ...(opts.solid ? ['--solid'] : []),
            ...(isRender ? ['--render', `{out}/${outName}`, '--size', `${w}x${h}`, '--spp', String(spp)] : ['--out', `{out}/${outName}`]),
            '{in}/scene.pipe',
          ];
          poolKind = isRender ? 'render' : 'build';
        } else if (opts.kind === 'photo_edit') {
          if (!opts.photoPath || !fs.existsSync(opts.photoPath)) throw new Error('Missing local photoPath.');
          inputs.push(opts.photoPath);
          const inName = path.basename(opts.photoPath);
          const pFmt = opts.photoRecipe?.format ?? 'png';
          const ext = pFmt === 'jpeg' ? 'jpg' : pFmt;
          const outName = `edited.${ext}`;
          expected = [outName];
          const flags: string[] = [];
          const r = opts.photoRecipe ?? {};
          if (r.rotate) flags.push(`--rotate ${r.rotate}`);
          if (r.flipX) flags.push('--flip-x');
          if (r.flipY) flags.push('--flip-y');
          if (r.brightness) flags.push(`--brightness ${r.brightness}`);
          if (r.contrast) flags.push(`--contrast ${r.contrast}`);
          if (r.saturation) flags.push(`--saturation ${r.saturation}`);
          if (r.preset && r.preset !== 'none') flags.push(`--preset ${r.preset}`);
          if (r.sharpen) flags.push(`--sharpen ${r.sharpen}`);
          if (r.resize?.width) flags.push(`--width ${r.resize.width}`);
          remoteCmd = `ffmpeg -hide_banner -loglevel error -y -i ${shellQuote(inName)} -frames:v 1 ${shellQuote(outName)}`;
          if (flags.length) {
            // Prefer Rubicon photo CLI on remote if available, fallback to plain ffmpeg copy/convert
            remoteCmd = `(command -v node >/dev/null && [ -f ~/Documents/GitHub/Rubicon/src/photo-edit-cli.ts ] && node ~/Documents/GitHub/Rubicon/src/photo-edit-cli.ts edit ${shellQuote(inName)} --out ${shellQuote(outName)} ${flags.join(' ')} --overwrite) || ${remoteCmd}`;
          }
        } else if (!remoteCmd.trim()) {
          throw new Error('Missing remote command for offload.');
        }

        const res = await offloadViaComputerLink({
          device: peer.clDevice,
          via: peer.via,
          sshUser: peer.sshUser,
          remoteWorkDir: peer.remoteWorkDir,
          localInputFiles: inputs,
          remoteCommand: remoteCmd,
          remoteArgv,
          kind: poolKind,
          expectedOutputNames: expected,
          localOutputDir: outDir,
          onLog: log,
          onChild: (c) => this.activeChildren.set(id, c),
        });
        for (const outPath of res.outputs) {
          const fname = path.basename(outPath);
          const st = fs.statSync(outPath);
          job.outputs.push({
            name: fname,
            path: outPath,
            url: `/api/compute/jobs/${encodeURIComponent(id)}/output/${encodeURIComponent(fname)}`,
            bytes: st.size,
            mimeType: mimeForExt(fname),
          });
        }
        job.summary = `Completed on ${res.target} via the Computer Link pool (${peer.via}, run ${res.runId})`;
      }

      if (job.status !== 'cancelled') {
        job.status = 'done';
        job.finishedAt = new Date().toISOString();
        job.elapsedMs = Number((performance.now() - t0).toFixed(1));
      }
      return job;
    } catch (err) {
      if (job.status !== 'cancelled') {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.finishedAt = new Date().toISOString();
        job.elapsedMs = Number((performance.now() - t0).toFixed(1));
        log(`Error: ${job.error}`);
      }
      return job;
    } finally {
      this.activeChildren.delete(id);
      this.onJobChange?.();
    }
  }
}

/** Local helper for testing/fallback when running a scene locally vs offloaded. */
export { buildStudio3DScene };
