// One heavy render at a time on this computer, whichever agent asks. The job queue limits the jobs sent to it, but each
// MCP server and each command has a queue of its own, and a direct tool call doesn't pass through any. So with several
// agents at work, several renders used to start at once, with nobody looking at the free memory.
import { computeDefaultLimits, estimateWorkloadProfile, sampleSystemMemory, type SystemMemorySnapshot } from './job-queue.ts';
import { takeSlot } from './machine-slots.ts';

/** After this long, a render starts beside the one that is running: a long build must not hold up a quick preview. */
const TURN_WAIT_MS = 15_000;
/** Below the usual one-minute limit of MCP clients, so that the reason reaches the agent. */
const MEMORY_WAIT_MS = 45_000;

export interface HeavyTurnOptions {
  signal?: AbortSignal;
  onWait?: (reason: string) => void;
  /** The job queue has looked at the memory already. */
  memoryChecked?: boolean;
  memorySampler?: () => SystemMemorySnapshot;
  folder?: string;
  turnWaitMs?: number;
  memoryWaitMs?: number;
  pollMs?: number;
}

/**
 * Waits for a turn when this work is heavy and runs here. Call the result when the work is done. Throws only when the
 * memory it needs isn't there even without the reserve, because starting then risks the whole desktop.
 */
export async function heavyTurn(kind: string, args: Record<string, unknown>, opts: HeavyTurnOptions = {}): Promise<() => void> {
  const profile = estimateWorkloadProfile(kind, args, process.env.RUBICON_OFFLOAD_DEVICE?.trim() || undefined);
  if (profile.lane !== 'local_heavy') return () => {};
  const sample = opts.memorySampler ?? sampleSystemMemory;
  const limits = computeDefaultLimits(sample());
  const need = profile.estimatedMemMb;
  const started = Date.now();
  let told = '';
  for (;;) {
    opts.signal?.throwIfAborted();
    const waited = Date.now() - started;
    const memory = sample();
    // Only Linux says how much memory a new program could get. Elsewhere "free" leaves out what can be reclaimed.
    const free = opts.memoryChecked || memory.source !== 'proc_meminfo' ? Infinity : memory.availableMb;
    const memoryLate = waited >= (opts.memoryWaitMs ?? MEMORY_WAIT_MS);
    if (memoryLate && free < need) {
      throw new Error(`Not enough free memory: this needs about ${need} MB and ${free} MB is available. Nothing was started. `
        + 'Try again later, send it with job_submit, which waits longer, or render on another computer with compute_offload_3d.');
    }
    let reason = `waiting for memory: need ${need} MB + ${limits.reserveMb} MB reserve, ${free} MB available`;
    if (free >= need + limits.reserveMb || memoryLate) {
      const release = takeSlot('heavy', limits.maxLocalHeavy, opts.folder);
      if (release) return release;
      if (waited >= (opts.turnWaitMs ?? TURN_WAIT_MS)) return () => {};
      reason = 'waiting for another heavy job on this computer';
    }
    if (reason !== told) opts.onWait?.(told = reason);
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 250));
  }
}
