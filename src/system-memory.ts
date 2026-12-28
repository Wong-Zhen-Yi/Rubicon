// Live host RAM & swap sampling and local workload memory estimation (zero dependencies).
// Used by heavy-turn, child-limits, model-render, studio3d parts builder, and the test runner.
import fs from 'node:fs';
import os from 'node:os';

export type WorkloadLane = 'local_light' | 'local_heavy';

export interface SystemMemorySnapshot {
  totalMb: number;
  availableMb: number;
  freeMb: number;
  usedPct: number;
  swapTotalMb: number;
  swapFreeMb: number;
  hasSwap: boolean;
  cpus: number;
  source: 'proc_meminfo' | 'os';
}

export interface LocalConcurrencyLimits {
  /** Minimum live available RAM (MB) that must remain free after accounting for a starting local job. */
  reserveMb: number;
  /** Max simultaneous heavy local jobs (3D renders, animations, Chromium snapshots, photo batches). */
  maxLocalHeavy: number;
  /** Max simultaneous light local jobs (Bob solid builds/checks, single photo edits). */
  maxLocalLight: number;
}

function envInt(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

/**
 * Sample live host RAM and swap without external subprocesses.
 * On Linux, reads `/proc/meminfo` (`MemAvailable` + swap) so reclaimable page cache is counted accurately
 * and swapless machines are detected immediately.
 */
export function sampleSystemMemory(): SystemMemorySnapshot {
  const cpus = Math.max(1, os.cpus()?.length || 1);
  const osTotalMb = Math.round(os.totalmem() / (1024 * 1024));
  const osFreeMb = Math.round(os.freemem() / (1024 * 1024));

  if (process.platform === 'linux') {
    try {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const kb = (key: string): number | null => {
        const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm').exec(text);
        return m ? Number(m[1]) : null;
      };
      const memTotalKb = kb('MemTotal');
      const memAvailKb = kb('MemAvailable');
      const memFreeKb = kb('MemFree');
      const swapTotalKb = kb('SwapTotal') ?? 0;
      const swapFreeKb = kb('SwapFree') ?? 0;
      if (memTotalKb && memTotalKb > 0) {
        const totalMb = Math.round(memTotalKb / 1024);
        const freeMb = Math.round((memFreeKb ?? 0) / 1024);
        const availableMb = Math.round((memAvailKb ?? memFreeKb ?? 0) / 1024);
        const swapTotalMb = Math.round(swapTotalKb / 1024);
        const swapFreeMb = Math.round(swapFreeKb / 1024);
        const usedPct = Number((((totalMb - availableMb) / Math.max(1, totalMb)) * 100).toFixed(1));
        return {
          totalMb,
          availableMb,
          freeMb,
          usedPct,
          swapTotalMb,
          swapFreeMb,
          hasSwap: swapTotalMb > 64,
          cpus,
          source: 'proc_meminfo',
        };
      }
    } catch {
      // Fall back to Node's os module below.
    }
  }

  const usedPct = Number((((osTotalMb - osFreeMb) / Math.max(1, osTotalMb)) * 100).toFixed(1));
  return {
    totalMb: osTotalMb,
    availableMb: osFreeMb,
    freeMb: osFreeMb,
    usedPct,
    swapTotalMb: 0,
    swapFreeMb: 0,
    hasSwap: process.platform !== 'linux',
    cpus,
    source: 'os',
  };
}

/**
 * Compute conservative default concurrency & memory-reserve limits tailored to this machine's RAM and swap.
 * Swapless Linux boxes (e.g. 16 GB with no swap) default to a 20% RAM reserve and max 1 heavy local job.
 */
export function computeDefaultLimits(mem: SystemMemorySnapshot = sampleSystemMemory()): LocalConcurrencyLimits {
  const defaultReserveMb = mem.hasSwap
    ? Math.max(1536, Math.round(mem.totalMb * 0.12))
    : Math.max(2048, Math.round(mem.totalMb * 0.20));
  const defaultMaxHeavy = !mem.hasSwap || mem.totalMb <= 20_480 ? 1 : 2;
  const defaultMaxLight = Math.max(2, Math.min(4, Math.floor(mem.cpus / 2) || 2));

  return {
    reserveMb: envInt('RUBICON_QUEUE_RESERVE_MB') ?? defaultReserveMb,
    maxLocalHeavy: envInt('RUBICON_QUEUE_MAX_HEAVY') ?? defaultMaxHeavy,
    maxLocalLight: envInt('RUBICON_QUEUE_MAX_LIGHT') ?? defaultMaxLight,
  };
}

/**
 * Estimate lane, peak local RAM footprint (MB), and safe timeout for a local Rubicon 3D, animation, or photo workload.
 */
export function estimateWorkloadProfile(
  kind: string,
  args: Record<string, unknown> = {},
): { lane: WorkloadLane; estimatedMemMb: number; timeoutMs: number } {
  const width = typeof args.width === 'number' && Number.isFinite(args.width) ? args.width : 800;
  const height = typeof args.height === 'number' && Number.isFinite(args.height) ? args.height : 600;
  const frames = typeof args.frames === 'number' && Number.isFinite(args.frames) ? Math.max(1, Math.round(args.frames)) : 1;
  const pixels = width * height;

  if (kind === 'studio3d_build_parts') {
    return { lane: 'local_heavy', estimatedMemMb: 1024, timeoutMs: 30 * 60_000 };
  }

  if (kind === 'studio3d_pipe' || kind === 'studio3d_render') {
    const wantsRender = kind === 'studio3d_render' || Boolean(args.render_path) || Boolean(args.preview);
    const engine = kind === 'studio3d_render' && args.engine === 'three' ? 'three' : 'bob';
    if (!wantsRender) {
      return { lane: 'local_light', estimatedMemMb: 256, timeoutMs: 120_000 };
    }
    const resScale = Math.max(1, Math.min(4, pixels / (1024 * 768)));
    const baseMem = engine === 'three' ? 768 : (frames > 1 ? 1280 : 768);
    return {
      lane: 'local_heavy',
      estimatedMemMb: Math.round(baseMem * Math.sqrt(resScale)),
      timeoutMs: frames > 1 ? 15 * 60_000 : 5 * 60_000,
    };
  }

  if (kind === 'render_3d_turntable') {
    return { lane: 'local_heavy', estimatedMemMb: 1280, timeoutMs: 5 * 60_000 };
  }

  if (kind === 'render_3d_model' || kind === 'compare_3d_models' || kind === 'compare_3d_to_drawing') {
    const p = typeof args.path === 'string' ? args.path.toLowerCase() : '';
    const isBlend = p.endsWith('.blend');
    return { lane: 'local_heavy', estimatedMemMb: isBlend ? 1536 : 768, timeoutMs: 5 * 60_000 };
  }

  if (kind === 'photo_batch') {
    const count = Array.isArray(args.files) ? args.files.length : 1;
    return count > 5
      ? { lane: 'local_heavy', estimatedMemMb: 512, timeoutMs: 10 * 60_000 }
      : { lane: 'local_light', estimatedMemMb: 256, timeoutMs: 120_000 };
  }

  return { lane: 'local_light', estimatedMemMb: 256, timeoutMs: 120_000 };
}
