// Detects whether the computer running Rubicon is currently idle (no recent keyboard/mouse input, low CPU
// load, and no active playback) so automatic library scans only run when the PC isn't in use.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Default system-wide CPU usage ceiling (25%) above which the PC is considered busy even without input. */
export const DEFAULT_MAX_CPU_USAGE = 0.25;
/** Default cooldown after Rubicon HTTP/API/UI/agent activity before automatic scans may run (2 minutes). */
export const DEFAULT_APP_COOLDOWN_MS = 2 * 60_000;
/** Default lease duration written by standalone Rubicon tools (MCP / CLI 3D renderer) in os.tmpdir(). */
export const TOOL_ACTIVITY_LEASE_MS = 90_000;
/** Minimum gap between two os.cpus() samples for a meaningful CPU utilization reading. */
const CPU_SAMPLE_WINDOW_MS = 200;
/**
 * Bounds for the wait before checking again while someone is using the computer. The upper one keeps a different
 * reason for being busy from going unnoticed, and stays below the 60s after which a CPU sample is too old to reuse.
 */
const MIN_RETRY_MS = 15_000;
const MAX_RETRY_MS = 45_000;

/** Shared temp-dir lease file so standalone tools (MCP / render CLI) signal activity without touching Rubicon's data folder. */
export function defaultToolActivityFile(): string {
  return path.join(os.tmpdir(), 'rubicon-tool-activity.json');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Record that a standalone Rubicon tool (e.g. MCP 3D model renderer or CLI render) is actively using the PC.
 * Writes only `{ pid, until }` (no file names or private data) to a temp file so the running server pauses auto-scans.
 */
export async function markExternalToolActive(
  leaseMs = TOOL_ACTIVITY_LEASE_MS,
  file = defaultToolActivityFile(),
): Promise<void> {
  const payload = JSON.stringify({ pid: process.pid, until: Date.now() + leaseMs });
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, payload, 'utf8');
    await fs.promises.rename(tmp, file);
  } catch {
    // Best-effort hint; never fail a render over a temp file error.
  }
}

/** Whether an external Rubicon tool (MCP / CLI 3D renderer) is currently active or within its cooldown lease. */
export async function isExternalToolActive(
  file = defaultToolActivityFile(),
  nowMs = Date.now(),
): Promise<boolean> {
  try {
    const raw = await fs.promises.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown; until?: unknown };
    if (typeof parsed.until !== 'number' || !Number.isFinite(parsed.until)) return false;
    if (nowMs >= parsed.until) return false;
    // If the lease is still fresh (<30s past a dead PID's last mark), respect the cooldown; for long leases verify PID.
    if (typeof parsed.pid === 'number' && parsed.pid !== process.pid && parsed.until - nowMs > 30_000 && !isPidAlive(parsed.pid)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface IdleSnapshot {
  idle: boolean;
  /** Seconds of user-input inactivity (desktop) or continuous low-CPU/quiet time (headless fallback). */
  idleSeconds: number;
  /** Whether OS input-idle time ('input') or CPU/activity fallback ('cpu') determined idleness. */
  source: 'input' | 'cpu';
  /** System CPU usage fraction (0..1) over the latest sample window. */
  cpuUsage: number;
  /** Why the PC is currently considered busy, or null when idle. */
  reason: 'userActive' | 'cpuBusy' | 'playbackActive' | 'rubiconActive' | null;
  /** How long to wait before checking again, when recent keyboard or mouse input is all that makes the PC busy. */
  retryMs?: number;
}

export interface CpuTotals {
  idle: number;
  total: number;
}

/** Aggregate idle and total CPU ticks across all logical cores. */
export function cpuTotals(cpus: readonly os.CpuInfo[]): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** System CPU busy fraction (0..1) between two snapshots. */
export function cpuBusyFraction(prev: CpuTotals, next: CpuTotals): number {
  const dTotal = next.total - prev.total;
  if (dTotal <= 0) return 0;
  const dIdle = Math.max(0, next.idle - prev.idle);
  return Math.min(1, Math.max(0, 1 - dIdle / dTotal));
}

/** Parse macOS `ioreg -c IOHIDSystem` output for HIDIdleTime (nanoseconds -> seconds). */
export function parseMacHidIdle(stdout: string): number | null {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
  if (!m) return null;
  const ns = Number(m[1]);
  return Number.isFinite(ns) && ns >= 0 ? ns / 1e9 : null;
}

/** Parse GNOME Mutter `gdbus ... GetIdletime` output (e.g. "(uint64 42500,)") -> seconds. */
export function parseGdbusIdle(stdout: string): number | null {
  const m = /(?:uint64\s+|\(\s*)(\d+)/.exec(stdout);
  if (!m) return null;
  const ms = Number(m[1]);
  return Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null;
}

/** Parse `xprintidle` output (milliseconds) -> seconds. */
export function parseMillisIdle(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const ms = Number(trimmed);
  return Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null;
}

/** Parse `loginctl show-session` key=value output (`IdleHint`, `IdleSinceHintMonotonic`) -> seconds. */
export function parseLoginctlIdle(stdout: string, uptimeSeconds: number): number | null {
  let hint: string | null = null;
  let sinceUs: number | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('IdleHint=')) hint = line.slice('IdleHint='.length).trim();
    else if (line.startsWith('IdleSinceHintMonotonic=')) {
      const n = Number(line.slice('IdleSinceHintMonotonic='.length).trim());
      if (Number.isFinite(n) && n >= 0) sinceUs = n;
    }
  }
  if (hint === 'no') return 0;
  if (hint === 'yes' && sinceUs !== null && sinceUs > 0) {
    return Math.max(0, uptimeSeconds - sinceUs / 1e6);
  }
  return null;
}

const WIN_IDLE_PS = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class RubiconIdle {
  [StructLayout(LayoutKind.Sequential)]
  struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  public static long IdleMs() {
    var lii = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
    if (!GetLastInputInfo(ref lii)) return -1;
    return (long)(unchecked((uint)Environment.TickCount - lii.dwTime));
  }
}
"@
[RubiconIdle]::IdleMs()
`.trim();

/**
 * Query OS user-input inactivity time in seconds, or null if unavailable (e.g. headless Linux server without
 * a desktop session). Never throws.
 */
export async function readInputIdleSeconds(platform: NodeJS.Platform = process.platform): Promise<number | null> {
  if (platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { timeout: 3000 });
      return parseMacHidIdle(stdout);
    } catch {
      return null;
    }
  }
  if (platform === 'win32') {
    try {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const { stdout } = await execFileAsync(
        powershell,
        ['-NoProfile', '-NonInteractive', '-Command', WIN_IDLE_PS],
        { windowsHide: true, timeout: 4000 },
      );
      return parseMillisIdle(stdout);
    } catch {
      return null;
    }
  }
  if (platform === 'linux') {
    if (process.env.DBUS_SESSION_BUS_ADDRESS) {
      try {
        const { stdout } = await execFileAsync(
          'gdbus',
          [
            'call', '--session',
            '--dest', 'org.gnome.Mutter.IdleMonitor',
            '--object-path', '/org/gnome/Mutter/IdleMonitor/Core',
            '--method', 'org.gnome.Mutter.IdleMonitor.GetIdletime',
          ],
          { timeout: 2500 },
        );
        const sec = parseGdbusIdle(stdout);
        if (sec !== null) return sec;
      } catch {}
    }
    if (process.env.DISPLAY) {
      try {
        const { stdout } = await execFileAsync('xprintidle', [], { timeout: 2500 });
        const sec = parseMillisIdle(stdout);
        if (sec !== null) return sec;
      } catch {}
    }
    if (process.env.XDG_SESSION_ID) {
      try {
        const { stdout } = await execFileAsync(
          'loginctl',
          ['show-session', process.env.XDG_SESSION_ID, '-p', 'IdleHint', '-p', 'IdleSinceHintMonotonic'],
          { timeout: 2500 },
        );
        const sec = parseLoginctlIdle(stdout, os.uptime());
        if (sec !== null) return sec;
      } catch {}
    }
    return null;
  }
  return null;
}

/** Free memory (MB) needed before drawing covers, and to carry on. A headless browser drawing a big model can use 3 GB. */
const COVER_START_MB = 4096;
const COVER_KEEP_MB = 2048;

/**
 * Whether 3D covers may be drawn: only while nobody is using the computer and memory is plentiful. Drawing keeps the
 * CPU busy itself, so once it has started a busy CPU alone doesn't stop it.
 */
export function coversMayRun(
  snapshot: IdleSnapshot,
  drawing: boolean,
  thresholdSeconds: number,
  memory: { totalMb: number; availableMb: number } | null,
): boolean {
  if (memory) {
    const needed = drawing ? Math.min(COVER_KEEP_MB, memory.totalMb / 4) : Math.min(COVER_START_MB, memory.totalMb / 2);
    if (memory.availableMb < needed) return false;
  }
  if (snapshot.idle) return true;
  return drawing && snapshot.reason === 'cpuBusy' && (snapshot.source === 'cpu' || snapshot.idleSeconds >= thresholdSeconds);
}

export interface PcIdleMonitorOptions {
  /** Required idle duration in seconds before the PC counts as idle. */
  thresholdSeconds: () => number;
  /** Maximum system CPU busy fraction (0..1) allowed while idle. Defaults to 0.25. */
  maxCpuUsage?: number;
  /** Returns true when Rubicon is actively streaming/transcoding/converting media. */
  isPlaybackBusy?: () => boolean;
  /** Returns true when Rubicon is actively serving requests or was recently used (API, UI, CLI, agent). */
  isRubiconActive?: () => boolean;
  /** Optional path to the external tool activity lease file (pass `null` to disable file check). */
  toolActivityFile?: string | null;
  /** Injectable OS input-idle reader for testing. */
  readInputIdle?: () => Promise<number | null>;
  /** Injectable CPU info reader for testing. */
  readCpus?: () => os.CpuInfo[];
  /** Injectable monotonic clock in ms for testing. */
  now?: () => number;
  /** Sample delay when no prior CPU snapshot exists (ms). Defaults to 200. */
  sampleWindowMs?: number;
}

/**
 * Evaluates whether this computer is idle by combining OS keyboard/mouse inactivity (when available),
 * system CPU utilization, Rubicon's playback/API/agent activity, and external Rubicon tool leases
 * (MCP / CLI 3D renderer). On headless servers without a desktop session, falls back cleanly to
 * sustained low CPU and quiet Rubicon activity.
 */
export class PcIdleMonitor {
  private thresholdSeconds: () => number;
  private maxCpuUsage: number;
  private isPlaybackBusy: () => boolean;
  private isRubiconActive: () => boolean;
  private toolActivityFile: string | null;
  private readInputIdle: () => Promise<number | null>;
  private readCpus: () => os.CpuInfo[];
  private now: () => number;
  private sampleWindowMs: number;
  private prevCpu: { totals: CpuTotals; at: number } | null = null;
  private quietSince: number | null = null;
  lastSnapshot: IdleSnapshot | null = null;

  constructor(opts: PcIdleMonitorOptions) {
    this.thresholdSeconds = opts.thresholdSeconds;
    this.maxCpuUsage = opts.maxCpuUsage ?? DEFAULT_MAX_CPU_USAGE;
    this.isPlaybackBusy = opts.isPlaybackBusy ?? (() => false);
    this.isRubiconActive = opts.isRubiconActive ?? (() => false);
    this.toolActivityFile = opts.toolActivityFile === undefined ? defaultToolActivityFile() : opts.toolActivityFile;
    this.readInputIdle = opts.readInputIdle ?? (() => readInputIdleSeconds());
    this.readCpus = opts.readCpus ?? (() => os.cpus());
    this.now = opts.now ?? Date.now;
    this.sampleWindowMs = opts.sampleWindowMs ?? CPU_SAMPLE_WINDOW_MS;
  }

  private async sampleCpu(): Promise<number> {
    const t = this.now();
    let prev = this.prevCpu;
    // Take a fresh short baseline if we have no prior snapshot or it is older than 60s.
    if (!prev || t - prev.at > 60_000) {
      prev = { totals: cpuTotals(this.readCpus()), at: t };
      if (this.sampleWindowMs > 0) await new Promise((r) => setTimeout(r, this.sampleWindowMs));
    }
    const nextTotals = cpuTotals(this.readCpus());
    const nextAt = this.now();
    const usage = cpuBusyFraction(prev.totals, nextTotals);
    this.prevCpu = { totals: nextTotals, at: nextAt };
    return usage;
  }

  /** Probe current PC idle status. Only runs OS commands when called. */
  async check(): Promise<IdleSnapshot> {
    const t = this.now();
    const [inputIdle, cpuUsage, externalToolActive] = await Promise.all([
      this.readInputIdle(),
      this.sampleCpu(),
      this.toolActivityFile ? isExternalToolActive(this.toolActivityFile, t) : Promise.resolve(false),
    ]);
    // Read after the slow part, so a setting changed meanwhile counts at once.
    const threshold = Math.max(0, this.thresholdSeconds());
    const playbackBusy = this.isPlaybackBusy();
    const rubiconActive = externalToolActive || this.isRubiconActive();

    if (inputIdle !== null) {
      this.quietSince = null;
      let reason: IdleSnapshot['reason'] = null;
      if (playbackBusy) reason = 'playbackActive';
      else if (rubiconActive) reason = 'rubiconActive';
      else if (cpuUsage > this.maxCpuUsage) reason = 'cpuBusy';
      else if (inputIdle < threshold) reason = 'userActive';
      const snap: IdleSnapshot = {
        idle: reason === null,
        idleSeconds: Math.floor(inputIdle),
        source: 'input',
        cpuUsage,
        reason,
      };
      // The PC can't become idle before the threshold is reached, and on Windows each check starts PowerShell.
      if (reason === 'userActive') {
        snap.retryMs = Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, (threshold - snap.idleSeconds) * 1000));
      }
      this.lastSnapshot = snap;
      return snap;
    }

    // Headless fallback (no desktop input monitor): require sustained low CPU and quiet Rubicon activity.
    if (playbackBusy || rubiconActive || cpuUsage > this.maxCpuUsage) {
      this.quietSince = null;
      const reason: IdleSnapshot['reason'] = playbackBusy
        ? 'playbackActive'
        : rubiconActive
          ? 'rubiconActive'
          : 'cpuBusy';
      const snap: IdleSnapshot = {
        idle: false,
        idleSeconds: 0,
        source: 'cpu',
        cpuUsage,
        reason,
      };
      this.lastSnapshot = snap;
      return snap;
    }
    this.quietSince ??= t;
    const quietSeconds = Math.max(0, (t - this.quietSince) / 1000);
    const snap: IdleSnapshot = {
      idle: quietSeconds >= threshold,
      idleSeconds: Math.floor(quietSeconds),
      source: 'cpu',
      cpuUsage,
      reason: quietSeconds >= threshold ? null : 'userActive',
    };
    this.lastSnapshot = snap;
    return snap;
  }
}
