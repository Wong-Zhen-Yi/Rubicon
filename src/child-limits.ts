// One shared limit for every program Rubicon runs in the background: thumbnails, previews, scans, Blender, captions
// and the hidden browser that draws 3D covers. However many are asked for, together they get a few places, a quarter
// of the memory and half of the processor, so the computer stays usable. Playback conversions are not counted here:
// they have their own limit (`maxTranscodes`) and must never wait behind a thumbnail.
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { sampleSystemMemory } from './system-memory.ts';

/** Background programs running at once. The hidden browser needs one while Blender and ffmpeg work for it. */
export const MAX_HELPERS = 4;
/** Free memory (MB) needed before starting Blender or anything else that can use gigabytes. */
const HEAVY_START_MB = 2048;
/** Below this much free memory (MB), background programs are ended, the hungriest kind first. */
const CRITICAL_MB = 768;
const WATCH_MS = 1000;
const SLICE = 'app-rubicon.slice';

export interface HelperOptions {
  /** Can use gigabytes: only started while memory is plentiful, and the first to go when it runs out. */
  heavy?: boolean;
  /** The longest it may run. Where systemd starts it, this also holds if Rubicon itself crashes. */
  maxMs?: number;
  signal?: AbortSignal;
}

let active = 0;
const waiting: (() => void)[] = [];
const running = new Map<ChildProcess, boolean>();
let watch: NodeJS.Timeout | null = null;

export const helperCount = () => active;

/** Free memory in MB, or null where the system's figure says little (macOS counts reclaimable memory as used). */
function freeMemory(): { totalMb: number; availableMb: number } | null {
  return process.platform === 'darwin' ? null : sampleSystemMemory();
}

/** Whether there is room for a program that can use gigabytes. */
export function memoryForHeavy(memory = freeMemory()): boolean {
  return !memory || memory.availableMb >= Math.min(HEAVY_START_MB, memory.totalMb / 4);
}

export class LowMemoryError extends Error {
  constructor() {
    super('The computer is low on memory. Close something, then try again.');
  }
}

/** Which background program to end: none while memory is fine, else a heavy one, else the newest. */
export function pickVictim<T>(list: Iterable<[T, boolean]>, memory: { totalMb: number; availableMb: number } | null): T | null {
  if (!memory || memory.availableMb >= Math.min(CRITICAL_MB, memory.totalMb / 8)) return null;
  const all = [...list];
  return (all.findLast(([, heavy]) => heavy) ?? all.at(-1))?.[0] ?? null;
}

function watchMemory() {
  watch ??= setInterval(() => {
    const victim = pickVictim(running, freeMemory());
    if (!victim) return;
    running.delete(victim);
    console.error('[background] Stopped a background job: the computer is almost out of memory.');
    victim.kill('SIGKILL');
  }, WATCH_MS).unref();
}

async function takePlace(signal?: AbortSignal) {
  if (active >= MAX_HELPERS) {
    await new Promise<void>((resolve, reject) => {
      const go = () => { signal?.removeEventListener('abort', stop); resolve(); };
      const stop = () => {
        waiting.splice(waiting.indexOf(go), 1);
        reject(new Error('Stopped while waiting to start.'));
      };
      waiting.push(go);
      signal?.addEventListener('abort', stop, { once: true });
    });
    return; // The place was handed over, so `active` already counts it.
  }
  active++;
}

function leavePlace() {
  const next = waiting.shift();
  if (next) next();
  else active--;
}

export function sharedLimits(memoryMb = os.totalmem() / 1048576, cores = os.availableParallelism()) {
  return [
    `MemoryMax=${Math.round(Math.min(6144, Math.max(2048, memoryMb / 4)))}M`,
    'MemorySwapMax=512M', `CPUQuota=${Math.max(100, cores * 50)}%`, 'CPUWeight=20', 'TasksMax=1024',
  ];
}

let slice: Promise<boolean> | null = null;

/**
 * Linux: systemd holds all of Rubicon's background programs to one shared amount of memory and processor time, and
 * ends only them when they want more. False where there is no systemd user session.
 */
function sliceReady(): Promise<boolean> {
  return slice ??= (async () => {
    if (process.platform !== 'linux' || !process.env.XDG_RUNTIME_DIR) return false;
    const exec = promisify(execFile);
    try {
      await exec('systemctl', ['--user', 'set-property', '--runtime', SLICE, ...sharedLimits()], { timeout: 5000 });
      await exec('systemd-run', [...scopeArgs(10_000), 'true'], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  })();
}

function scopeArgs(maxMs: number) {
  return ['--user', '--scope', '--quiet', '--collect', `--slice=${SLICE}`, '-p', `RuntimeMaxSec=${Math.ceil(maxMs / 1000)}`, '--'];
}

/** systemd-run reports a missing program in its own way; starting it directly keeps the usual ENOENT error. */
function installed(bin: string) {
  if (path.isAbsolute(bin)) return existsSync(bin);
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir && existsSync(path.join(dir, bin)));
}

/** Starts a background program once there is a place for it. Rejects with `LowMemoryError` when a heavy one doesn't fit. */
export async function startHelper(bin: string, args: string[], stdio: SpawnOptions['stdio'], opts: HelperOptions = {}): Promise<ChildProcess> {
  opts.signal?.throwIfAborted();
  await takePlace(opts.signal);
  let child: ChildProcess;
  try {
    if (opts.heavy && !memoryForHeavy()) throw new LowMemoryError();
    const wrap = installed(bin) && await sliceReady();
    opts.signal?.throwIfAborted();
    // Chrome asks the desktop session to move it to a scope of its own, out of the limit, so it isn't given the session.
    child = wrap
      ? spawn('systemd-run', [...scopeArgs((opts.maxMs ?? 10 * 60_000) + 10_000),
        ...(opts.heavy ? ['env', 'DBUS_SESSION_BUS_ADDRESS=disabled:'] : []), bin, ...args], { windowsHide: true, stdio })
      : spawn(bin, args, { windowsHide: true, stdio });
  } catch (err) {
    leavePlace();
    throw err;
  }
  running.set(child, !!opts.heavy);
  watchMemory();
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    running.delete(child);
    if (!running.size && watch) {
      clearInterval(watch);
      watch = null;
    }
    leavePlace();
  };
  child.once('exit', leave);
  child.once('error', leave);
  if (child.pid) {
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      // Not allowed on this system: keep the normal priority.
    }
  }
  return child;
}
